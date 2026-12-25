import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { computeTextVector } from "./doc-search.mjs";

const require = createRequire(import.meta.url);
let sqliteVec = null;
try { sqliteVec = require("sqlite-vec"); } catch { sqliteVec = null; }

const DB_FILENAME = "semantic-memory.sqlite";
const VEC_DIM = 128;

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
      updated_at TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      id UNINDEXED,
      scope,
      category,
      tags,
      content,
      tokenize = 'unicode61'
    );
  `);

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

export function rememberSemanticMemory({ dataDir, content, scope = "global", category = "fact", tags = [], author = "hub", id = "" }) {
  const cleanContent = String(content || "").trim();
  if (!cleanContent) throw new Error("content is required for remember");
  const { db, vecEnabled } = openSemanticDb(dataDir);
  try {
    const nowIso = new Date().toISOString();
    const memId = String(id || "").trim() || `mem_${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
    const cleanScope = String(scope || "global").trim() || "global";
    const cleanCategory = String(category || "fact").trim() || "fact";
    const cleanTags = Array.isArray(tags)
      ? tags.map((t) => String(t || "").trim()).filter(Boolean).join(", ")
      : String(tags || "").trim();

    db.prepare(`
      INSERT INTO memories (id, scope, category, tags, content, author, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        scope = excluded.scope,
        category = excluded.category,
        tags = excluded.tags,
        content = excluded.content,
        author = excluded.author,
        updated_at = excluded.updated_at
    `).run(memId, cleanScope, cleanCategory, cleanTags, cleanContent, String(author || "hub"), nowIso, nowIso);

    db.prepare("DELETE FROM memories_fts WHERE id = ?").run(memId);
    db.prepare("INSERT INTO memories_fts (id, scope, category, tags, content) VALUES (?, ?, ?, ?, ?)")
      .run(memId, cleanScope, cleanCategory, cleanTags, cleanContent);

    if (vecEnabled) {
      try {
        const vec = computeTextVector(`${cleanScope} ${cleanCategory} ${cleanTags} ${cleanContent}`, VEC_DIM);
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
      tags: cleanTags,
      vectorBackend: vecEnabled ? "sqlite-vec" : "fts5-only",
      updatedAt: nowIso
    };
  } finally {
    try { db.close(); } catch {}
  }
}

export function recallSemanticMemory({ dataDir, query = "", scope = "", category = "", limit = 10 }) {
  const maxRows = Math.max(1, Math.min(50, Math.round(Number(limit) || 10)));
  const { db, vecEnabled } = openSemanticDb(dataDir);
  try {
    const q = String(query || "").trim();
    const cleanScope = String(scope || "").trim();
    const cleanCategory = String(category || "").trim();

    if (!q) {
      const clauses = [];
      const params = [];
      if (cleanScope) { clauses.push("scope = ?"); params.push(cleanScope); }
      if (cleanCategory) { clauses.push("category = ?"); params.push(cleanCategory); }
      const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = db.prepare(`SELECT * FROM memories ${where} ORDER BY updated_at DESC LIMIT ?`).all(...params, maxRows);
      return {
        ok: true,
        action: "recall",
        mode: "recent",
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
        `).all(ftsQuery, maxRows * 3);
        for (const r of ftsRows) {
          if (cleanScope && r.scope !== cleanScope) continue;
          if (cleanCategory && r.category !== cleanCategory) continue;
          const bm25Score = 1 / (1 + Math.max(0, Number(r.rank) || 0));
          scoreMap.set(r.id, { row: r, score: bm25Score * 0.65, matchType: "fts5" });
        }
      } catch {}
    }

    // Substring fallback for CJK/multi-term phrases that unicode61 may not split cleanly
    if (scoreMap.size < maxRows) {
      const subTokens = q.split(/\s+/).map((t) => t.trim()).filter((t) => t.length >= 2).slice(0, 6);
      const terms = subTokens.length ? subTokens : [q];
      const likeClauses = terms.map(() => "(content LIKE ? OR tags LIKE ?)").join(" OR ");
      const likeParams = terms.flatMap((t) => [`%${t}%`, `%${t}%`]);
      const likeRows = db.prepare(`SELECT * FROM memories WHERE ${likeClauses} ORDER BY updated_at DESC LIMIT ?`)
        .all(...likeParams, maxRows * 2);
      for (const r of likeRows) {
        if (cleanScope && r.scope !== cleanScope) continue;
        if (cleanCategory && r.category !== cleanCategory) continue;
        const hay = `${r.content || ""} ${r.tags || ""}`.toLowerCase();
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
        `).all(Buffer.from(qVec.buffer), maxRows * 3);
        const byId = db.prepare("SELECT * FROM memories WHERE id = ?");
        for (const vr of vecRows) {
          const row = byId.get(vr.mem_id);
          if (!row) continue;
          if (cleanScope && row.scope !== cleanScope) continue;
          if (cleanCategory && row.category !== cleanCategory) continue;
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

    const sorted = [...scoreMap.values()]
      .sort((a, b) => b.score - a.score)
      .slice(0, maxRows)
      .map((x) => ({
        id: x.row.id,
        scope: x.row.scope,
        category: x.row.category,
        tags: x.row.tags,
        content: x.row.content,
        author: x.row.author,
        updatedAt: x.row.updated_at,
        matchType: x.matchType,
        score: Number(x.score.toFixed(4))
      }));

    return {
      ok: true,
      action: "recall",
      mode: vecEnabled ? "hybrid-fts5-vec" : "fts5-substring",
      vectorBackend: vecEnabled ? "sqlite-vec" : "fts5-only",
      count: sorted.length,
      memories: sorted
    };
  } finally {
    try { db.close(); } catch {}
  }
}

export function forgetSemanticMemory({ dataDir, id }) {
  const memId = String(id || "").trim();
  if (!memId) throw new Error("id is required for forget");
  const { db, vecEnabled } = openSemanticDb(dataDir);
  try {
    const info = db.prepare("DELETE FROM memories WHERE id = ?").run(memId);
    db.prepare("DELETE FROM memories_fts WHERE id = ?").run(memId);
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
    const row = db.prepare("SELECT COUNT(*) AS cnt FROM memories").get();
    const scopes = db.prepare("SELECT scope, COUNT(*) AS cnt FROM memories GROUP BY scope ORDER BY cnt DESC LIMIT 12").all();
    const sizeBytes = fs.existsSync(dbPath) ? fs.statSync(dbPath).size : 0;
    return {
      ok: true,
      action: "stats",
      count: Number(row?.cnt || 0),
      scopes,
      sizeBytes,
      vectorBackend: vecEnabled ? "sqlite-vec" : "fts5-only"
    };
  } finally {
    try { db.close(); } catch {}
  }
}
