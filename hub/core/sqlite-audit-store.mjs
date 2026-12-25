import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const AUDIT_DB_NAME = "hub-audit.sqlite";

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
          detail_json TEXT NOT NULL DEFAULT '{}'
        );
        CREATE INDEX IF NOT EXISTS idx_audit_epoch ON audit_events(epoch_ms DESC);
        CREATE INDEX IF NOT EXISTS idx_audit_tool_epoch ON audit_events(tool, epoch_ms DESC);
      `);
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
        INSERT INTO audit_events (ts, epoch_ms, tool, principal, ok, duration_ms, blocked_by, redacted_count, detail_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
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
            row.detailJson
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
      detailJson = typeof detail === "string" ? detail.slice(0, 1200) : JSON.stringify(detail ?? {}).slice(0, 1200);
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
      detailJson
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

  function getStats() {
    flush();
    let conn = null;
    try {
      conn = openConn();
      const row = conn.prepare("SELECT COUNT(*) AS cnt, SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS errs FROM audit_events").get();
      let sizeBytes = 0;
      try { sizeBytes = fs.statSync(dbPath).size; } catch {}
      return {
        dbPath,
        rows: Number(row?.cnt || 0),
        errors: Number(row?.errs || 0),
        sizeBytes
      };
    } catch {
      return { dbPath, rows: 0, errors: 0, sizeBytes: 0 };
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
    getStats,
    close
  };
}
