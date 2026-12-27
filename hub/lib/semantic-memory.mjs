// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { computeTextVector } from "./doc-search.mjs";

// Bi-Temporal Hybrid Knowledge-Graph & Semantic Memory Engine (v1.4, Graphiti-inspired)
// - Tracks `valid_at`, `invalid_at`, `supersedes_id`, and `entity_key` on facts + `memory_edges` relations.
// - Automatically invalidates (`invalid_at = now`) superseded facts sharing `(scope, category, entity_key)`
//   or explicit `supersedesId` without deleting provenance history.
// - Query path (`recallSemanticMemory`) filters `invalid_at IS NULL` by default (0 LLM calls, <5ms)
//   and supports point-in-time `asOf` and full provenance `includeHistory: true`.

const require = createRequire(import.meta.url);
let sqliteVec = null;
try { sqliteVec = require("sqlite-vec"); } catch { sqliteVec = null; }

const DB_FILENAME = "semantic-memory.sqlite";
const VEC_DIM = 128;

const TEMPORAL_COLUMNS = [
  ["entity_key", "TEXT NOT NULL DEFAULT ''"],
  ["valid_at", "TEXT NOT NULL DEFAULT ''"],
  ["invalid_at", "TEXT DEFAULT NULL"],
  ["supersedes_id", "TEXT DEFAULT NULL"]
];

function openSemanticDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, DB_FILENAME);
  const db = new DatabaseSync(dbPath, { allowExtension: Boolean(sqliteVec) });
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");

  let vecEnabled = false;
  if (sqliteVec && typeof sqliteVec.load === "function") {
    try {
      sqliteVec.load(db);
      vecEnabled = true;
    } catch {
      vecEnabled = false;
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL DEFAULT 'global',
      category TEXT NOT NULL DEFAULT 'fact',
      tags TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      author TEXT NOT NULL DEFAULT 'hub',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      entity_key TEXT NOT NULL DEFAULT '',
      valid_at TEXT NOT NULL DEFAULT '',
      invalid_at TEXT DEFAULT NULL,
      supersedes_id TEXT DEFAULT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      id UNINDEXED,
      scope,
      category,
      tags,
      content,
      tokenize = 'unicode61'
    );
    CREATE TABLE IF NOT EXISTS memory_edges (
      src_id TEXT NOT NULL,
      relation TEXT NOT NULL,
      dst_id TEXT NOT NULL,
      valid_at TEXT NOT NULL,
      invalid_at TEXT DEFAULT NULL,
      PRIMARY KEY (src_id, relation, dst_id)
    );
  `);

  // Seamless forward migration for existing v1.0-v1.3 semantic-memory.sqlite files
  try {
    const existingCols = new Set(
      db.prepare("PRAGMA table_info(memories)").all().map((c) => String(c.name || "").toLowerCase())
    );
    for (const [colName, colDef] of TEMPORAL_COLUMNS) {
      if (!existingCols.has(colName)) {
        db.exec(`ALTER TABLE memories ADD COLUMN ${colName} ${colDef}`);
      }
    }
    db.exec("UPDATE memories SET valid_at = created_at WHERE valid_at = '' OR valid_at IS NULL");
    db.exec("CREATE INDEX IF NOT EXISTS idx_memories_entity_active ON memories(scope, category, entity_key, invalid_at)");
  } catch {}

  if (vecEnabled) {
    try {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS memories_vec USING vec0(
          mem_id TEXT PRIMARY KEY,
          embedding FLOAT[${VEC_DIM}]
        );
      `);
    } catch {
      vecEnabled = false;
    }
  }

  return { db, dbPath, vecEnabled };
}

function buildFtsQuery(raw) {
  const tokens = String(raw || "")
    .replace(/["'`*():^~+-]/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 1)
    .slice(0, 12);
  if (!tokens.length) return "";
  return tokens.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
}

function isRowTemporallyActive(row, { includeHistory = false, asOf = "" } = {}) {
  if (includeHistory) return true;
  if (asOf) {
    const validAt = row.valid_at || row.created_at || "";
    const invalidAt = row.invalid_at || null;
    if (validAt && validAt > asOf) return false;
    if (invalidAt && invalidAt <= asOf) return false;
    return true;
  }
  return !row.invalid_at;
}

export function rememberSemanticMemory({
  dataDir,
  content,
  scope = "global",
  category = "fact",
  tags = [],
  author = "hub",
  id = "",
  entityKey = "",
  supersedesId = "",
  relations = [],
  validAt = ""
}) {
  const cleanContent = String(content || "").trim();
  if (!cleanContent) throw new Error("content is required for remember");
  const { db, vecEnabled } = openSemanticDb(dataDir);
  try {
    const nowIso = new Date().toISOString();
    const effectiveValidAt = String(validAt || "").trim() || nowIso;
    const memId = String(id || "").trim() || `mem_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    const cleanScope = String(scope || "global").trim() || "global";
    const cleanCategory = String(category || "fact").trim() || "fact";
    const cleanEntityKey = String(entityKey || "").trim();
    const explicitSupersedes = String(supersedesId || "").trim();
    const cleanTags = Array.isArray(tags)
      ? tags.map((t) => String(t || "").trim()).filter(Boolean).join(", ")
      : String(tags || "").trim();

    const invalidatedIds = [];

    // 1. Explicit supersession (`supersedesId`)
    if (explicitSupersedes && explicitSupersedes !== memId) {
      const info = db.prepare(`
        UPDATE memories SET invalid_at = ?, updated_at = ?
        WHERE id = ? AND (invalid_at IS NULL OR invalid_at = '')
      `).run(effectiveValidAt, nowIso, explicitSupersedes);
      if (Number(info.changes) > 0) invalidatedIds.push(explicitSupersedes);
    }

    // 2. Automatic entity-key temporal supersession within (scope, category, entity_key)
    if (cleanEntityKey) {
      const activePeers = db.prepare(`
        SELECT id, content FROM memories
        WHERE scope = ? AND category = ? AND entity_key = ?
          AND id != ? AND (invalid_at IS NULL OR invalid_at = '')
      `).all(cleanScope, cleanCategory, cleanEntityKey, memId);
      for (const peer of activePeers) {
        if (peer.content !== cleanContent) {
          db.prepare("UPDATE memories SET invalid_at = ?, updated_at = ? WHERE id = ?")
            .run(effectiveValidAt, nowIso, peer.id);
          if (!invalidatedIds.includes(peer.id)) invalidatedIds.push(peer.id);
        }
      }
    }

    const primarySuperseded = explicitSupersedes || invalidatedIds[0] || null;

    db.prepare(`
      INSERT INTO memories (
        id, scope, category, tags, content, author, created_at, updated_at,
        entity_key, valid_at, invalid_at, supersedes_id
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
      ON CONFLICT(id) DO UPDATE SET
        scope = excluded.scope,
        category = excluded.category,
        tags = excluded.tags,
        content = excluded.content,
        author = excluded.author,
        updated_at = excluded.updated_at,
        entity_key = excluded.entity_key,
        valid_at = excluded.valid_at,
        invalid_at = NULL,
        supersedes_id = COALESCE(excluded.supersedes_id, memories.supersedes_id)
    `).run(
      memId, cleanScope, cleanCategory, cleanTags, cleanContent,
      String(author || "hub"), nowIso, nowIso,
      cleanEntityKey, effectiveValidAt, primarySuperseded
    );

    // Record bi-temporal SUPERSEDES & user-provided graph edges
    const upsertEdge = db.prepare(`
      INSERT OR REPLACE INTO memory_edges (src_id, relation, dst_id, valid_at, invalid_at)
      VALUES (?, ?, ?, ?, NULL)
    `);
    for (const oldId of invalidatedIds) {
      upsertEdge.run(memId, "SUPERSEDES", oldId, effectiveValidAt);
    }
    if (Array.isArray(relations)) {
      for (const rel of relations.slice(0, 16)) {
        const dst = String(rel?.targetId || rel?.dstId || "").trim();
        const type = String(rel?.relation || "RELATED_TO").trim().toUpperCase();
        if (dst && type) upsertEdge.run(memId, type, dst, effectiveValidAt);
      }
    }

    db.prepare("DELETE FROM memories_fts WHERE id = ?").run(memId);
    db.prepare("INSERT INTO memories_fts (id, scope, category, tags, content) VALUES (?, ?, ?, ?, ?)")
      .run(memId, cleanScope, cleanCategory, cleanTags, `${cleanEntityKey} ${cleanContent}`.trim());

    if (vecEnabled) {
      try {
        const vec = computeTextVector(`${cleanScope} ${cleanCategory} ${cleanEntityKey} ${cleanTags} ${cleanContent}`, VEC_DIM);
        db.prepare("DELETE FROM memories_vec WHERE mem_id = ?").run(memId);
        db.prepare("INSERT INTO memories_vec (mem_id, embedding) VALUES (?, ?)").run(memId, Buffer.from(vec.buffer));
      } catch {}
    }

    return {
      ok: true,
      action: "remember",
      id: memId,
      scope: cleanScope,
      category: cleanCategory,
      entityKey: cleanEntityKey || undefined,
      tags: cleanTags,
      validAt: effectiveValidAt,
      invalidatedIds: invalidatedIds.length ? invalidatedIds : undefined,
      vectorBackend: vecEnabled ? "sqlite-vec" : "fts5-only",
      updatedAt: nowIso
    };
  } finally {
    try { db.close(); } catch {}
  }
}

export function recallSemanticMemory({
  dataDir,
  query = "",
  scope = "",
  category = "",
  entityKey = "",
  includeHistory = false,
  asOf = "",
  limit = 10
}) {
  const maxRows = Math.max(1, Math.min(50, Math.round(Number(limit) || 10)));
  const { db, vecEnabled } = openSemanticDb(dataDir);
  try {
    const q = String(query || "").trim();
    const cleanScope = String(scope || "").trim();
    const cleanCategory = String(category || "").trim();
    const cleanEntityKey = String(entityKey || "").trim();
    const cleanAsOf = String(asOf || "").trim();
    const temporalOpts = { includeHistory: Boolean(includeHistory), asOf: cleanAsOf };

    if (!q) {
      const clauses = [];
      const params = [];
      if (cleanScope) { clauses.push("scope = ?"); params.push(cleanScope); }
      if (cleanCategory) { clauses.push("category = ?"); params.push(cleanCategory); }
      if (cleanEntityKey) { clauses.push("entity_key = ?"); params.push(cleanEntityKey); }
      if (!includeHistory && !cleanAsOf) {
        clauses.push("(invalid_at IS NULL OR invalid_at = '')");
      }
      const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
      const rawRows = db.prepare(`SELECT * FROM memories ${where} ORDER BY updated_at DESC LIMIT ?`).all(...params, maxRows * 3);
      const rows = rawRows.filter((r) => isRowTemporallyActive(r, temporalOpts)).slice(0, maxRows);
      return {
        ok: true,
        action: "recall",
        mode: "recent",
        temporalFilter: includeHistory ? "history" : (cleanAsOf ? `asOf:${cleanAsOf}` : "active-only"),
        vectorBackend: vecEnabled ? "sqlite-vec" : "fts5-only",
        count: rows.length,
        memories: rows
      };
    }

    const scoreMap = new Map();
    const ftsQuery = buildFtsQuery(q);
    if (ftsQuery) {
      try {
        const ftsRows = db.prepare(`
          SELECT m.*, bm25(memories_fts) AS rank
          FROM memories_fts f
          JOIN memories m ON m.id = f.id
          WHERE memories_fts MATCH ?
          ORDER BY rank ASC
          LIMIT ?
        `).all(ftsQuery, maxRows * 4);
        for (const r of ftsRows) {
          if (cleanScope && r.scope !== cleanScope) continue;
          if (cleanCategory && r.category !== cleanCategory) continue;
          if (cleanEntityKey && r.entity_key !== cleanEntityKey) continue;
          if (!isRowTemporallyActive(r, temporalOpts)) continue;
          const bm25Score = 1 / (1 + Math.max(0, Number(r.rank) || 0));
          scoreMap.set(r.id, { row: r, score: bm25Score * 0.65, matchType: "fts5" });
        }
      } catch {}
    }

    if (scoreMap.size < maxRows) {
      const subTokens = q.split(/\s+/).map((t) => t.trim()).filter((t) => t.length >= 2).slice(0, 6);
      const terms = subTokens.length ? subTokens : [q];
      const likeClauses = terms.map(() => "(content LIKE ? OR tags LIKE ? OR entity_key LIKE ?)").join(" OR ");
      const likeParams = terms.flatMap((t) => [`%${t}%`, `%${t}%`, `%${t}%`]);
      const likeRows = db.prepare(`SELECT * FROM memories WHERE ${likeClauses} ORDER BY updated_at DESC LIMIT ?`)
        .all(...likeParams, maxRows * 3);
      for (const r of likeRows) {
        if (cleanScope && r.scope !== cleanScope) continue;
        if (cleanCategory && r.category !== cleanCategory) continue;
        if (cleanEntityKey && r.entity_key !== cleanEntityKey) continue;
        if (!isRowTemporallyActive(r, temporalOpts)) continue;
        const hay = `${r.entity_key || ""} ${r.content || ""} ${r.tags || ""}`.toLowerCase();
        const hits = terms.filter((t) => hay.includes(t.toLowerCase())).length;
        const ratio = hits / Math.max(1, terms.length);
        if (!scoreMap.has(r.id)) {
          scoreMap.set(r.id, { row: r, score: 0.35 + ratio * 0.3, matchType: "substring" });
        }
      }
    }

    if (vecEnabled) {
      try {
        const qVec = computeTextVector(q, VEC_DIM);
        const vecRows = db.prepare(`
          SELECT mem_id, distance
          FROM memories_vec
          WHERE embedding MATCH ?
          ORDER BY distance ASC
          LIMIT ?
        `).all(Buffer.from(qVec.buffer), maxRows * 4);
        const byId = db.prepare("SELECT * FROM memories WHERE id = ?");
        for (const vr of vecRows) {
          const row = byId.get(vr.mem_id);
          if (!row) continue;
          if (cleanScope && row.scope !== cleanScope) continue;
          if (cleanCategory && row.category !== cleanCategory) continue;
          if (cleanEntityKey && row.entity_key !== cleanEntityKey) continue;
          if (!isRowTemporallyActive(row, temporalOpts)) continue;
          const sim = Math.max(0, 1 - Number(vr.distance || 1));
          const existing = scoreMap.get(row.id);
          if (existing) {
            existing.score += sim * 0.35;
            existing.matchType = "hybrid";
          } else if (sim > 0.12) {
            scoreMap.set(row.id, { row, score: sim * 0.35, matchType: "vector" });
          }
        }
      } catch {}
    }

    // 1-hop knowledge-graph neighbor boost for related active facts
    if (scoreMap.size > 0 && !includeHistory) {
      try {
        const topSeeds = [...scoreMap.values()].sort((a, b) => b.score - a.score).slice(0, 3);
        const edgeStmt = db.prepare(`
          SELECT dst_id AS peer, relation FROM memory_edges
          WHERE src_id = ? AND relation != 'SUPERSEDES' AND (invalid_at IS NULL OR invalid_at = '')
          UNION
          SELECT src_id AS peer, relation FROM memory_edges
          WHERE dst_id = ? AND relation != 'SUPERSEDES' AND (invalid_at IS NULL OR invalid_at = '')
        `);
        const byId = db.prepare("SELECT * FROM memories WHERE id = ?");
        for (const seed of topSeeds) {
          const edges = edgeStmt.all(seed.row.id, seed.row.id);
          for (const e of edges) {
            if (scoreMap.has(e.peer)) {
              scoreMap.get(e.peer).score += 0.08;
            } else {
              const peerRow = byId.get(e.peer);
              if (peerRow && isRowTemporallyActive(peerRow, temporalOpts)) {
                if (cleanScope && peerRow.scope !== cleanScope) continue;
                scoreMap.set(peerRow.id, { row: peerRow, score: seed.score * 0.45, matchType: `graph:${e.relation}` });
              }
            }
          }
        }
      } catch {}
    }

    const sorted = [...scoreMap.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, maxRows)
      .map((x) => ({
        id: x.row.id,
        scope: x.row.scope,
        category: x.row.category,
        ...(x.row.entity_key ? { entityKey: x.row.entity_key } : {}),
        tags: x.row.tags,
        content: x.row.content,
        author: x.row.author,
        validAt: x.row.valid_at || x.row.created_at,
        ...(x.row.invalid_at ? { invalidAt: x.row.invalid_at } : {}),
        ...(x.row.supersedes_id ? { supersedesId: x.row.supersedes_id } : {}),
        updatedAt: x.row.updated_at,
        matchType: x.matchType,
        score: Number(x.score.toFixed(4))
      }));

    return {
      ok: true,
      action: "recall",
      mode: vecEnabled ? "hybrid-fts5-vec-graph" : "fts5-substring-graph",
      temporalFilter: includeHistory ? "history" : (cleanAsOf ? `asOf:${cleanAsOf}` : "active-only"),
      vectorBackend: vecEnabled ? "sqlite-vec" : "fts5-only",
      count: sorted.length,
      memories: sorted
    };
  } finally {
    try { db.close(); } catch {}
  }
}

export function forgetSemanticMemory({ dataDir, id, softInvalidate = false }) {
  const memId = String(id || "").trim();
  if (!memId) throw new Error("id is required for forget");
  const { db, vecEnabled } = openSemanticDb(dataDir);
  try {
    if (softInvalidate) {
      const nowIso = new Date().toISOString();
      const info = db.prepare("UPDATE memories SET invalid_at = ?, updated_at = ? WHERE id = ?").run(nowIso, nowIso, memId);
      return { ok: true, action: "invalidate", id: memId, invalidated: Number(info.changes || 0), invalidAt: nowIso };
    }
    const info = db.prepare("DELETE FROM memories WHERE id = ?").run(memId);
    db.prepare("DELETE FROM memories_fts WHERE id = ?").run(memId);
    db.prepare("DELETE FROM memory_edges WHERE src_id = ? OR dst_id = ?").run(memId, memId);
    if (vecEnabled) {
      try { db.prepare("DELETE FROM memories_vec WHERE mem_id = ?").run(memId); } catch {}
    }
    return { ok: true, action: "forget", id: memId, deleted: Number(info.changes || 0) };
  } finally {
    try { db.close(); } catch {}
  }
}

export function statsSemanticMemory({ dataDir }) {
  const { db, dbPath, vecEnabled } = openSemanticDb(dataDir);
  try {
    const totalRow = db.prepare("SELECT COUNT(*) AS cnt FROM memories").get();
    const activeRow = db.prepare("SELECT COUNT(*) AS cnt FROM memories WHERE invalid_at IS NULL OR invalid_at = ''").get();
    const edgeRow = db.prepare("SELECT COUNT(*) AS cnt FROM memory_edges").get();
    const scopes = db.prepare("SELECT scope, COUNT(*) AS cnt FROM memories WHERE invalid_at IS NULL OR invalid_at = '' GROUP BY scope ORDER BY cnt DESC LIMIT 12").all();
    const sizeBytes = fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;
    return {
      ok: true,
      action: "stats",
      count: Number(activeRow?.cnt || 0),
      totalHistoricalCount: Number(totalRow?.cnt || 0),
      supersededCount: Math.max(0, Number(totalRow?.cnt || 0) - Number(activeRow?.cnt || 0)),
      edgeCount: Number(edgeRow?.cnt || 0),
      scopes,
      sizeBytes,
      vectorBackend: vecEnabled ? "sqlite-vec" : "fts5-only"
    };
  } finally {
    try { db.close(); } catch {}
  }
}

const VALID_SESSION_CATEGORIES = new Set(["preference", "entity", "event", "experience", "case", "fact"]);

export function commitSessionMemories({ dataDir, scope = "global", items = [], author = "session_commit" } = {}) {
  const list = Array.isArray(items) ? items.slice(0, 32) : [];
  if (list.length === 0) {
    return { ok: true, action: "session_commit", scope, inserted: 0, skippedDuplicate: 0, superseded: 0, ids: [] };
  }
  const cleanScope = String(scope || "global").trim() || "global";
  const { db } = openSemanticDb(dataDir);
  const existingExact = new Set();
  try {
    const rows = db.prepare(
      "SELECT scope, category, content FROM memories WHERE invalid_at IS NULL OR invalid_at = ''"
    ).all();
    for (const r of rows) {
      existingExact.add(`${r.scope}|${r.category}|${String(r.content || "").trim()}`);
    }
  } finally {
    try { db.close(); } catch {}
  }

  let inserted = 0;
  let skippedDuplicate = 0;
  let superseded = 0;
  const ids = [];

  for (const raw of list) {
    const text = String(raw?.content || raw?.entry || "").trim();
    if (!text) continue;
    const itemScope = String(raw?.scope || cleanScope).trim() || cleanScope;
    const rawCat = String(raw?.category || "experience").trim().toLowerCase();
    const itemCat = VALID_SESSION_CATEGORIES.has(rawCat) ? rawCat : "experience";
    const key = `${itemScope}|${itemCat}|${text}`;
    if (existingExact.has(key)) {
      skippedDuplicate += 1;
      continue;
    }
    const res = rememberSemanticMemory({
      dataDir,
      content: text,
      scope: itemScope,
      category: itemCat,
      tags: Array.isArray(raw?.tags) ? raw.tags : [],
      author,
      entityKey: String(raw?.entityKey || "").trim(),
      supersedesId: String(raw?.supersedesId || "").trim()
    });
    existingExact.add(key);
    inserted += 1;
    if (Array.isArray(res.invalidatedIds)) superseded += res.invalidatedIds.length;
    ids.push(res.id);
  }

  return {
    ok: true,
    action: "session_commit",
    scope: cleanScope,
    inserted,
    skippedDuplicate,
    superseded,
    ids
  };
}
