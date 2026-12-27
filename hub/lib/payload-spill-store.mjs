// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

// Clean-room SQLite FTS5 Output Spill-Over Store (Node.js 24 built-in node:sqlite).
// Persists oversized MCP tool payloads in a bounded WAL FTS5 index so Web-hosted LLMs
// can BM25-search or slice-read exact lines by payloadId without flooding context.

const DB_NAME = "payload-spill.sqlite";
const MAX_STORED_PAYLOADS = 100;
const RETENTION_MS = 12 * 60 * 60 * 1000;

function resolveSpillDbDir(spillDir = "") {
  const dir = spillDir && String(spillDir).trim()
    ? path.resolve(String(spillDir).trim())
    : path.join(os.tmpdir(), "arkbridge-spill");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function openSpillDb(spillDir = "") {
  const dir = resolveSpillDbDir(spillDir);
  const dbPath = path.join(dir, DB_NAME);
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS spilled_payloads (
      id TEXT PRIMARY KEY,
      tool_name TEXT NOT NULL DEFAULT '',
      total_chars INTEGER NOT NULL DEFAULT 0,
      line_count INTEGER NOT NULL DEFAULT 0,
      spill_path TEXT NOT NULL DEFAULT '',
      created_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_spilled_created ON spilled_payloads(created_ms DESC);
    CREATE VIRTUAL TABLE IF NOT EXISTS spilled_chunks_fts USING fts5(
      payload_id UNINDEXED,
      chunk_idx UNINDEXED,
      start_line UNINDEXED,
      end_line UNINDEXED,
      content,
      tokenize = 'unicode61'
    );
  `);
  return { db, dir, dbPath };
}

function buildSafeFtsMatch(rawQuery) {
  const tokens = String(rawQuery || "")
    .replace(/["'`*():^~+\-\\]/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 1)
    .slice(0, 12);
  if (!tokens.length) return "";
  return tokens.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
}

function pruneOldSpills(db) {
  try {
    const cutoff = Date.now() - RETENTION_MS;
    const expired = db.prepare(`
      SELECT id, spill_path FROM spilled_payloads
      WHERE created_ms < ?
      UNION
      SELECT id, spill_path FROM spilled_payloads
      WHERE id NOT IN (
        SELECT id FROM spilled_payloads ORDER BY created_ms DESC LIMIT ?
      )
    `).all(cutoff, MAX_STORED_PAYLOADS);

    if (!expired.length) return;
    const delMeta = db.prepare("DELETE FROM spilled_payloads WHERE id = ?");
    const delFts = db.prepare("DELETE FROM spilled_chunks_fts WHERE payload_id = ?");
    for (const row of expired) {
      delMeta.run(row.id);
      delFts.run(row.id);
      if (row.spill_path && fs.existsSync(row.spill_path)) {
        try { fs.rmSync(row.spill_path, { force: true }); } catch {}
      }
    }
  } catch {}
}

export function indexSpilledPayload({
  spillDir = "",
  toolName = "tool",
  body = "",
  spillPath = "",
  chunkLines = 60
} = {}) {
  const text = String(body ?? "");
  if (!text) return null;
  const now = Date.now();
  const hash = crypto.createHash("sha256").update(text).digest("hex").slice(0, 8);
  const payloadId = `pay_${now.toString(36)}_${hash}`;
  const lines = text.split(/\r?\n/);
  const step = Math.max(15, Math.min(200, Number(chunkLines) || 60));

  const { db, dir } = openSpillDb(spillDir);
  try {
    let finalSpillPath = spillPath;
    if (!finalSpillPath) {
      finalSpillPath = path.join(dir, `${payloadId}_${String(toolName || "tool").replace(/[^a-z0-9_-]/gi, "_")}.txt`);
      fs.writeFileSync(finalSpillPath, text, "utf8");
    }

    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare(`
        INSERT OR REPLACE INTO spilled_payloads (id, tool_name, total_chars, line_count, spill_path, created_ms)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(payloadId, String(toolName || ""), text.length, lines.length, finalSpillPath, now);

      db.prepare("DELETE FROM spilled_chunks_fts WHERE payload_id = ?").run(payloadId);
      const insChunk = db.prepare(`
        INSERT INTO spilled_chunks_fts (payload_id, chunk_idx, start_line, end_line, content)
        VALUES (?, ?, ?, ?, ?)
      `);

      let chunkIdx = 0;
      for (let i = 0; i < lines.length; i += step) {
        const startLine = i + 1;
        const slice = lines.slice(i, i + step);
        const endLine = i + slice.length;
        insChunk.run(payloadId, chunkIdx++, startLine, endLine, slice.join("\n"));
      }
      db.exec("COMMIT");
    } catch (txErr) {
      try { db.exec("ROLLBACK"); } catch {}
      throw txErr;
    }

    pruneOldSpills(db);
    return {
      payloadId,
      toolName: String(toolName || ""),
      totalChars: text.length,
      lineCount: lines.length,
      spillPath: finalSpillPath
    };
  } finally {
    try { db.close(); } catch {}
  }
}

export function searchSpilledPayload({
  spillDir = "",
  payloadId = "",
  query = "",
  limit = 6
} = {}) {
  const cleanId = String(payloadId || "").trim();
  const cleanQuery = String(query || "").trim();
  if (!cleanId) throw new Error("payloadId is required for search_output");
  if (!cleanQuery) throw new Error("query is required for search_output");
  const cap = Math.max(1, Math.min(25, Number(limit) || 6));

  const { db } = openSpillDb(spillDir);
  try {
    const meta = db.prepare("SELECT * FROM spilled_payloads WHERE id = ?").get(cleanId);
    if (!meta) {
      return { ok: false, error: `Spilled payload not found or expired: ${cleanId}` };
    }

    const hitMap = new Map();
    const ftsQuery = buildSafeFtsMatch(cleanQuery);
    if (ftsQuery) {
      try {
        const rows = db.prepare(`
          SELECT chunk_idx, start_line, end_line, content, bm25(spilled_chunks_fts) AS rank
          FROM spilled_chunks_fts
          WHERE spilled_chunks_fts MATCH ? AND payload_id = ?
          ORDER BY rank ASC
          LIMIT ?
        `).all(ftsQuery, cleanId, cap * 2);
        for (const r of rows) {
          const score = Number((1 / (1 + Math.max(0, Number(r.rank) || 0))).toFixed(4));
          hitMap.set(Number(r.chunk_idx), {
            chunkIndex: Number(r.chunk_idx),
            startLine: Number(r.start_line),
            endLine: Number(r.end_line),
            score,
            matchType: "fts5-bm25",
            content: String(r.content || "")
          });
        }
      } catch {}
    }

    if (hitMap.size < cap) {
      const terms = cleanQuery.split(/\s+/).map((t) => t.trim()).filter(Boolean).slice(0, 6);
      const clauses = (terms.length ? terms : [cleanQuery]).map(() => "content LIKE ?").join(" OR ");
      const params = (terms.length ? terms : [cleanQuery]).map((t) => `%${t}%`);
      const likeRows = db.prepare(`
        SELECT chunk_idx, start_line, end_line, content
        FROM spilled_chunks_fts
        WHERE payload_id = ? AND (${clauses})
        LIMIT ?
      `).all(cleanId, ...params, cap * 2);
      for (const r of likeRows) {
        const idx = Number(r.chunk_idx);
        if (!hitMap.has(idx)) {
          hitMap.set(idx, {
            chunkIndex: idx,
            startLine: Number(r.start_line),
            endLine: Number(r.end_line),
            score: 0.45,
            matchType: "substring",
            content: String(r.content || "")
          });
        }
      }
    }

    const matches = [...hitMap.values()]
      .sort((a, b) => b.score - a.score || a.startLine - b.startLine)
      .slice(0, cap)
      .map((m) => {
        const numbered = m.content
          .split(/\r?\n/)
          .map((ln, i) => `${m.startLine + i}: ${ln}`)
          .join("\n");
        return {
          startLine: m.startLine,
          endLine: m.endLine,
          score: m.score,
          matchType: m.matchType,
          snippet: numbered
        };
      });

    return {
      ok: true,
      payloadId: cleanId,
      toolName: meta.tool_name,
      totalChars: meta.total_chars,
      totalLines: meta.line_count,
      query: cleanQuery,
      count: matches.length,
      matches
    };
  } finally {
    try { db.close(); } catch {}
  }
}

export function readSpilledPayloadSlice({
  spillDir = "",
  payloadId = "",
  startLine = 1,
  endLine = 160
} = {}) {
  const cleanId = String(payloadId || "").trim();
  if (!cleanId) throw new Error("payloadId is required for read_output");
  const sLine = Math.max(1, Math.trunc(Number(startLine) || 1));
  const eLine = Math.max(sLine, Math.min(sLine + 499, Math.trunc(Number(endLine) || (sLine + 159))));

  const { db } = openSpillDb(spillDir);
  try {
    const meta = db.prepare("SELECT * FROM spilled_payloads WHERE id = ?").get(cleanId);
    if (!meta) {
      return { ok: false, error: `Spilled payload not found or expired: ${cleanId}` };
    }

    let lines = null;
    if (meta.spill_path && fs.existsSync(meta.spill_path)) {
      lines = fs.readFileSync(meta.spill_path, "utf8").split(/\r?\n/);
    } else {
      const chunks = db.prepare(`
        SELECT start_line, content FROM spilled_chunks_fts
        WHERE payload_id = ?
        ORDER BY CAST(chunk_idx AS INTEGER) ASC
      `).all(cleanId);
      lines = chunks.flatMap((c) => String(c.content || "").split(/\r?\n/));
    }

    const clampedEnd = Math.min(lines.length, eLine);
    const slice = sLine <= lines.length ? lines.slice(sLine - 1, clampedEnd) : [];
    const numbered = slice.map((ln, idx) => `${sLine + idx}: ${ln}`).join("\n");

    return {
      ok: true,
      payloadId: cleanId,
      toolName: meta.tool_name,
      startLine: sLine,
      endLine: clampedEnd,
      totalLines: lines.length,
      totalChars: meta.total_chars,
      content: numbered
    };
  } finally {
    try { db.close(); } catch {}
  }
}
