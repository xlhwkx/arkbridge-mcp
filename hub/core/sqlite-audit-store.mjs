// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const AUDIT_DB_NAME = "hub-audit.sqlite";

const EXTRA_V2_COLUMNS = [
  ["error_code", "TEXT NOT NULL DEFAULT ''"],
  ["error_summary", "TEXT NOT NULL DEFAULT ''"],
  ["in_chars", "INTEGER NOT NULL DEFAULT 0"],
  ["out_chars", "INTEGER NOT NULL DEFAULT 0"],
  ["est_tokens", "INTEGER NOT NULL DEFAULT 0"]
];

export function createSqliteAuditStore({
  dataDir,
  flushIntervalMs = 300,
  maxRows = 100_000,
  retentionDays = 30,
  removeLegacyTextAuditLog = true
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, AUDIT_DB_NAME);

  if (removeLegacyTextAuditLog) {
    try {
      const legacyLog = path.join(dataDir, "audit.log");
      const jsonlLog = path.join(dataDir, "audit.jsonl");
      if (fs.existsSync(legacyLog) && fs.existsSync(jsonlLog)) {
        fs.rmSync(legacyLog, { force: true });
      }
    } catch {}
  }

  let schemaInitialized = false;
  const queue = [];
  let flushTimer = null;
  let closed = false;
  let writeCount = 0;

  function openConn() {
    const conn = new DatabaseSync(dbPath);
    conn.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;");
    if (!schemaInitialized) {
      conn.exec(`
        CREATE TABLE IF NOT EXISTS audit_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts TEXT NOT NULL,
          epoch_ms INTEGER NOT NULL,
          tool TEXT NOT NULL,
          principal TEXT NOT NULL DEFAULT '',
          ok INTEGER NOT NULL DEFAULT 1,
          duration_ms INTEGER NOT NULL DEFAULT 0,
          blocked_by TEXT NOT NULL DEFAULT '',
          redacted_count INTEGER NOT NULL DEFAULT 0,
          detail_json TEXT NOT NULL DEFAULT '{}',
          error_code TEXT NOT NULL DEFAULT '',
          error_summary TEXT NOT NULL DEFAULT '',
          in_chars INTEGER NOT NULL DEFAULT 0,
          out_chars INTEGER NOT NULL DEFAULT 0,
          est_tokens INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_audit_epoch ON audit_events(epoch_ms DESC);
        CREATE INDEX IF NOT EXISTS idx_audit_tool_epoch ON audit_events(tool, epoch_ms DESC);
      `);
      // Seamless forward migration for existing v1 hub-audit.sqlite databases
      try {
        const cols = new Set(
          conn.prepare("PRAGMA table_info(audit_events)").all().map((c) => String(c.name || "").toLowerCase())
        );
        for (const [colName, colDef] of EXTRA_V2_COLUMNS) {
          if (!cols.has(colName)) {
            conn.exec(`ALTER TABLE audit_events ADD COLUMN ${colName} ${colDef}`);
          }
        }
      } catch {}
      schemaInitialized = true;
    }
    return conn;
  }

  function flush() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (closed || queue.length === 0) return 0;
    const batch = queue.splice(0, queue.length);
    let conn = null;
    try {
      conn = openConn();
      const insertStmt = conn.prepare(`
        INSERT INTO audit_events (
          ts, epoch_ms, tool, principal, ok, duration_ms, blocked_by, redacted_count,
          detail_json, error_code, error_summary, in_chars, out_chars, est_tokens
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      conn.exec("BEGIN IMMEDIATE");
      try {
        for (const row of batch) {
          insertStmt.run(
            row.ts,
            row.epochMs,
            row.tool,
            row.principal,
            row.ok ? 1 : 0,
            row.durationMs,
            row.blockedBy,
            row.redactedCount,
            row.detailJson,
            row.errorCode,
            row.errorSummary,
            row.inChars,
            row.outChars,
            row.estTokens
          );
        }
        writeCount += batch.length;
        if (writeCount >= 500) {
          writeCount = 0;
          const cutoff = Date.now() - retentionDays * 86400_000;
          conn.prepare("DELETE FROM audit_events WHERE epoch_ms < ?").run(cutoff);
          conn.prepare(`
            DELETE FROM audit_events
            WHERE id NOT IN (SELECT id FROM audit_events ORDER BY id DESC LIMIT ?)
          `).run(maxRows);
        }
        conn.exec("COMMIT");
      } catch (txErr) {
        try { conn.exec("ROLLBACK"); } catch {}
        throw txErr;
      }
      return batch.length;
    } catch {
      return 0;
    } finally {
      try { conn?.close(); } catch {}
    }
  }

  function record(tool, detail = {}, meta = {}) {
    if (closed) return;
    const now = Date.now();
    let detailJson = "{}";
    try {
      detailJson = typeof detail === "string" ? detail.slice(0, 1800) : JSON.stringify(detail ?? {}).slice(0, 1800);
    } catch {}
    queue.push({
      ts: meta.ts || new Date(now).toISOString(),
      epochMs: now,
      tool: String(tool || "unknown").slice(0, 80),
      principal: String(meta.principal || "").slice(0, 120),
      ok: meta.ok !== false,
      durationMs: Math.max(0, Math.round(Number(meta.durationMs) || 0)),
      blockedBy: String(meta.blockedBy || "").slice(0, 60),
      redactedCount: Math.max(0, Math.round(Number(meta.redactedCount) || 0)),
      detailJson,
      errorCode: String(meta.errorCode || "").slice(0, 48),
      errorSummary: String(meta.errorSummary || "").slice(0, 420),
      inChars: Math.max(0, Math.round(Number(meta.inChars) || 0)),
      outChars: Math.max(0, Math.round(Number(meta.outChars) || 0)),
      estTokens: Math.max(0, Math.round(Number(meta.estTokens) || 0))
    });
    if (queue.length >= 64) {
      flush();
    } else if (!flushTimer && flushIntervalMs > 0) {
      flushTimer = setTimeout(() => flush(), flushIntervalMs);
      if (typeof flushTimer.unref === "function") flushTimer.unref();
    }
  }

  function queryRecent({ tool = "", onlyErrors = false, limit = 50 } = {}) {
    flush();
    let conn = null;
    try {
      conn = openConn();
      const cap = Math.max(1, Math.min(500, Math.round(Number(limit) || 50)));
      const clauses = [];
      const params = [];
      if (tool) {
        clauses.push("tool = ?");
        params.push(String(tool));
      }
      if (onlyErrors) {
        clauses.push("ok = 0");
      }
      const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
      return conn.prepare(`SELECT * FROM audit_events ${where} ORDER BY id DESC LIMIT ?`).all(...params, cap);
    } finally {
      try { conn?.close(); } catch {}
    }
  }

  function summarizeDiagnostics({ sinceEpochMs = Date.now() - 86400_000 } = {}) {
    flush();
    let conn = null;
    try {
      conn = openConn();
      const cutoff = Math.max(0, Math.round(Number(sinceEpochMs) || 0));
      const topTools = conn.prepare(`
        SELECT tool,
               COUNT(*) AS calls,
               SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS errors,
                CAST(AVG(duration_ms) AS INTEGER) AS avg_ms,
               MAX(duration_ms) AS max_ms,
               SUM(est_tokens) AS total_tokens
        FROM audit_events
        WHERE epoch_ms >= ?
        GROUP BY tool
        ORDER BY calls DESC
        LIMIT 20
      `).all(cutoff);

      const recentErrors = conn.prepare(`
        SELECT id, ts, tool, duration_ms, error_code, error_summary, blocked_by
        FROM audit_events
        WHERE epoch_ms >= ? AND ok = 0
        ORDER BY id DESC
        LIMIT 15
      `).all(cutoff);

      return { sinceEpochMs: cutoff, topTools, recentErrors };
    } catch {
      return { sinceEpochMs, topTools: [], recentErrors: [] };
    } finally {
      try { conn?.close(); } catch {}
    }
  }

  function getStats() {
    flush();
    let conn = null;
    try {
      conn = openConn();
      const row = conn.prepare(`
        SELECT COUNT(*) AS cnt,
               SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS errs,
               SUM(est_tokens) AS tokens
        FROM audit_events
      `).get();
      let sizeBytes = 0;
      try { sizeBytes = fs.statSync(dbPath).size; } catch {}
      return {
        dbPath,
        rows: Number(row?.cnt || 0),
        errors: Number(row?.errs || 0),
        totalTokens: Number(row?.tokens || 0),
        sizeBytes
      };
    } catch {
      return { dbPath, rows: 0, errors: 0, totalTokens: 0, sizeBytes: 0 };
    } finally {
      try { conn?.close(); } catch {}
    }
  }

  function close() {
    flush();
    closed = true;
  }

  return {
    record,
    flush,
    queryRecent,
    summarizeDiagnostics,
    getStats,
    close
  };
}
