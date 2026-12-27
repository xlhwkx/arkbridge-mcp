import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const require = createRequire(import.meta.url);
let sqliteVecMod = null;
try {
  sqliteVecMod = require("sqlite-vec");
} catch {
  sqliteVecMod = null;
}

const DOC_EXTS = new Set([".md", ".mdx", ".txt", ".rst"]);
const SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "build", "bin", "obj", "out",
  "target", ".next", "vendor", "__pycache__", ".venv", "venv",
  "trash", "edit_backups", "checkpoints", "tmp_captures"
]);
const MAX_DOC_BYTES = 1_500_000;
const VEC_DIM = 64;

function fnv1a32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Deterministic zero-GPU 64-dim signed feature-hashing vector over words + CJK/Latin char 3-grams.
 * Pairs with SQLite FTS5 BM25 via Reciprocal Rank Fusion (RRF) for hybrid keyword + fuzzy/CJK recall.
 */
export function computeTextVector(text) {
  const vec = new Float32Array(VEC_DIM);
  const clean = String(text || "").toLowerCase().replace(/\s+/g, " ").trim().slice(0, 6000);
  if (!clean) return vec;

  const addFeature = (feat, weight) => {
    const h = fnv1a32(feat);
    const idx = h % VEC_DIM;
    const sign = (h & 0x80000000) ? -1 : 1;
    vec[idx] += sign * weight;
  };

  // Word tokens (higher weight)
  const words = clean.split(/[\s,.;:!?/\\()[\]{}"'`\-_]+/).filter((w) => w.length >= 2);
  for (let i = 0; i < words.length && i < 400; i++) {
    addFeature(`w:${words[i]}`, 2.0);
  }

  // Character bi-grams (great for CJK) & tri-grams (great for Latin/fuzzy/morphology)
  const compact = clean.replace(/\s+/g, "");
  for (let i = 0; i < compact.length - 1 && i < 1200; i++) {
    const code = compact.charCodeAt(i);
    if (code >= 0x4e00 && code <= 0x9fff) {
      addFeature(`c2:${compact.slice(i, i + 2)}`, 1.6);
    }
    if (i < compact.length - 2) {
      addFeature(`c3:${compact.slice(i, i + 3)}`, 1.0);
    }
  }

  let normSq = 0;
  for (let i = 0; i < VEC_DIM; i++) normSq += vec[i] * vec[i];
  const norm = Math.sqrt(normSq);
  if (norm > 1e-8) {
    for (let i = 0; i < VEC_DIM; i++) vec[i] /= norm;
  }
  return vec;
}

function isSensitiveCheck(isSensitivePathSafe, targetPath) {
  if (typeof isSensitivePathSafe !== "function") return false;
  try {
    const r = isSensitivePathSafe(targetPath);
    return typeof r === "boolean" ? r : Boolean(r?.blocked);
  } catch {
    return true;
  }
}

function collectDocFiles(rootDir, maxFiles, { resolvePathSafe, isSensitivePathSafe }) {
  const resolved = resolvePathSafe(rootDir);
  if (!fs.existsSync(resolved)) throw new Error(`Directory not found: ${resolved}`);
  const st = fs.statSync(resolved);
  if (st.isFile()) {
    if (st.size > MAX_DOC_BYTES) return [];
    if (isSensitiveCheck(isSensitivePathSafe, resolved)) throw new Error(`Access denied (SensitivePathGuard): ${resolved}`);
    return [{ absPath: resolved, relPath: path.basename(resolved), mtimeMs: st.mtimeMs, size: st.size }];
  }

  const out = [];
  const walk = (dir) => {
    if (out.length >= maxFiles) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= maxFiles) break;
      if (e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue;
        walk(full);
      } else if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        if (!DOC_EXTS.has(ext)) continue;
        try {
          const fst = fs.statSync(full);
          if (fst.size === 0 || fst.size > MAX_DOC_BYTES) continue;
          const safe = resolvePathSafe(full);
          if (isSensitiveCheck(isSensitivePathSafe, safe)) continue;
          const relPath = path.relative(resolved, safe).replace(/\\/g, "/");
          out.push({ absPath: safe, relPath, mtimeMs: fst.mtimeMs, size: fst.size });
        } catch {}
      }
    }
  };
  walk(resolved);
  return out;
}

function chunkMarkdown(content, fallbackTitle) {
  const lines = String(content || "").replace(/^\uFEFF/, "").split(/\r?\n/);
  const chunks = [];
  let curHeading = fallbackTitle;
  let curStart = 1;
  let buf = [];

  const flush = (endLine) => {
    const body = buf.join("\n").trim();
    if (body) {
      chunks.push({ heading: curHeading, body: body.slice(0, 8000), startLine: curStart, endLine });
    }
    buf = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const line = lines[i];
    const hm = line.match(/^(#{1,4})\s+(.+?)\s*#*$/);
    if (hm) {
      if (buf.length > 0) flush(lineNo - 1);
      curHeading = hm[2].trim().slice(0, 160);
      curStart = lineNo;
      buf.push(line);
      continue;
    }
    buf.push(line);
    if (buf.length >= 45) {
      flush(lineNo);
      curStart = lineNo + 1;
    }
  }
  if (buf.length > 0) flush(lines.length);
  return chunks;
}

function buildFtsQuery(query, op = "AND") {
  const tokens = String(query || "")
    .trim()
    .split(/[\s,.;:!?/\\()[\]{}"'`]+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 12);
  if (!tokens.length) return "";
  return tokens.map((t) => `"${t.replace(/"/g, '""')}"`).join(` ${op} `);
}

export function searchLocalDocs({
  rootDir,
  query,
  dataDir,
  limit = 10,
  maxFiles = 300,
  resolvePathSafe,
  isSensitivePathSafe = null,
  redactText = (s) => s
} = {}) {
  const resolvedRoot = resolvePathSafe(rootDir);
  const qRaw = String(query || "").trim();
  if (!qRaw) throw new Error("Query is required for doc_search.");
  const cap = Math.max(1, Math.min(30, Number(limit) || 10));

  const files = collectDocFiles(resolvedRoot, maxFiles, { resolvePathSafe, isSensitivePathSafe });
  const hash = crypto.createHash("sha1").update(resolvedRoot.toLowerCase()).digest("hex").slice(0, 12);
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, `doc-index-${hash}.sqlite`);

  let vecEnabled = false;
  const db = sqliteVecMod
    ? new DatabaseSync(dbPath, { allowExtension: true })
    : new DatabaseSync(dbPath);

  try {
    if (sqliteVecMod) {
      try {
        sqliteVecMod.load(db);
        vecEnabled = true;
      } catch {
        vecEnabled = false;
      }
    }

    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS files (
        rel_path TEXT PRIMARY KEY,
        mtime_ms REAL NOT NULL,
        size INTEGER NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks USING fts5(
        rel_path UNINDEXED,
        heading,
        body,
        start_line UNINDEXED,
        end_line UNINDEXED,
        tokenize='unicode61'
      );
    `);

    if (vecEnabled) {
      try {
        db.exec(`
          CREATE VIRTUAL TABLE IF NOT EXISTS chunk_vecs USING vec0(
            chunk_rowid INTEGER PRIMARY KEY,
            embedding float[${VEC_DIM}]
          );
        `);
      } catch {
        vecEnabled = false;
      }
    }

    const existingRows = db.prepare("SELECT rel_path, mtime_ms, size FROM files").all();
    const existingMap = new Map(existingRows.map((r) => [r.rel_path, r]));
    const currentSet = new Set(files.map((f) => f.relPath));

    const toDelete = existingRows.filter((r) => !currentSet.has(r.rel_path)).map((r) => r.rel_path);
    const toUpdate = files.filter((f) => {
      const prev = existingMap.get(f.relPath);
      return !prev || Math.abs(prev.mtime_ms - f.mtimeMs) > 1 || prev.size !== f.size;
    });

    // Backfill vectors if an existing DB was created before sqlite-vec was enabled
    let needsVecBackfill = false;
    if (vecEnabled && toDelete.length === 0 && toUpdate.length === 0) {
      try {
        const cCount = Number(db.prepare("SELECT COUNT(*) AS c FROM chunks").get()?.c || 0);
        const vCount = Number(db.prepare("SELECT COUNT(*) AS c FROM chunk_vecs").get()?.c || 0);
        if (cCount > 0 && vCount < cCount) needsVecBackfill = true;
      } catch {}
    }

    if (toDelete.length > 0 || toUpdate.length > 0) {
      const delFile = db.prepare("DELETE FROM files WHERE rel_path = ?");
      const selChunkIds = db.prepare("SELECT rowid FROM chunks WHERE rel_path = ?");
      const delChunks = db.prepare("DELETE FROM chunks WHERE rel_path = ?");
      const delVec = vecEnabled ? db.prepare("DELETE FROM chunk_vecs WHERE chunk_rowid = ?") : null;
      const insFile = db.prepare("INSERT OR REPLACE INTO files (rel_path, mtime_ms, size) VALUES (?, ?, ?)");
      const insChunk = db.prepare("INSERT INTO chunks (rel_path, heading, body, start_line, end_line) VALUES (?, ?, ?, ?, ?)");
      const insVec = vecEnabled ? db.prepare("INSERT INTO chunk_vecs (chunk_rowid, embedding) VALUES (?, ?)") : null;

      db.exec("BEGIN");
      try {
        for (const rel of toDelete) {
          if (delVec) {
            for (const row of selChunkIds.all(rel)) delVec.run(BigInt(row.rowid));
          }
          delChunks.run(rel);
          delFile.run(rel);
        }
        for (const f of toUpdate) {
          if (delVec) {
            for (const row of selChunkIds.all(f.relPath)) delVec.run(BigInt(row.rowid));
          }
          delChunks.run(f.relPath);
          let text = "";
          try { text = fs.readFileSync(f.absPath, "utf8"); } catch { continue; }
          const chunks = chunkMarkdown(text, path.basename(f.relPath));
          for (const ch of chunks) {
            const info = insChunk.run(f.relPath, ch.heading, ch.body, ch.startLine, ch.endLine);
            if (insVec && info?.lastInsertRowid !== undefined) {
              const vec = computeTextVector(`${ch.heading}\n${ch.body}`);
              insVec.run(BigInt(info.lastInsertRowid), new Uint8Array(vec.buffer));
            }
          }
          insFile.run(f.relPath, f.mtimeMs, f.size);
        }
        db.exec("COMMIT");
      } catch (err) {
        try { db.exec("ROLLBACK"); } catch {}
        throw err;
      }
    } else if (needsVecBackfill && vecEnabled) {
      try {
        const allChunks = db.prepare("SELECT rowid, heading, body FROM chunks").all();
        const insVec = db.prepare("INSERT OR REPLACE INTO chunk_vecs (chunk_rowid, embedding) VALUES (?, ?)");
        db.exec("BEGIN");
        for (const ch of allChunks) {
          const vec = computeTextVector(`${ch.heading}\n${ch.body}`);
          insVec.run(BigInt(ch.rowid), new Uint8Array(vec.buffer));
        }
        db.exec("COMMIT");
      } catch {
        try { db.exec("ROLLBACK"); } catch {}
      }
    }

    const totalChunks = Number(db.prepare("SELECT COUNT(*) AS c FROM chunks").get()?.c || 0);
    const candCap = Math.min(60, cap * 2);
    let ftsRows = [];
    const ftsAnd = buildFtsQuery(qRaw, "AND");
    const stmt = db.prepare(`
      SELECT rowid, rel_path, heading, start_line, end_line,
             snippet(chunks, 2, '«', '»', '…', 24) AS excerpt,
             bm25(chunks) AS score
      FROM chunks
      WHERE chunks MATCH ?
      ORDER BY score
      LIMIT ?
    `);
    if (ftsAnd) {
      try { ftsRows = stmt.all(ftsAnd, candCap); } catch { ftsRows = []; }
    }
    if (ftsRows.length === 0) {
      const ftsOr = buildFtsQuery(qRaw, "OR");
      if (ftsOr && ftsOr !== ftsAnd) {
        try { ftsRows = stmt.all(ftsOr, candCap); } catch { ftsRows = []; }
      }
    }

    let searchMode = "fts5-bm25";
    let rows = [];

    if (vecEnabled && totalChunks > 0) {
      let vecHits = [];
      try {
        const qVec = computeTextVector(qRaw);
        vecHits = db.prepare(`
          SELECT chunk_rowid, distance
          FROM chunk_vecs
          WHERE embedding MATCH ?
          ORDER BY distance
          LIMIT ?
        `).all(new Uint8Array(qVec.buffer), candCap);
      } catch {
        vecHits = [];
      }

      if (ftsRows.length > 0 || vecHits.length > 0) {
        searchMode = ftsRows.length > 0 ? "hybrid-fts5-vec" : "sqlite-vec";
        const rrfMap = new Map();
        const RRF_K = 60;

        ftsRows.forEach((r, idx) => {
          const id = Number(r.rowid);
          rrfMap.set(id, {
            row: r,
            rrf: 1.4 / (RRF_K + idx + 1)
          });
        });

        const getChunkByRowid = db.prepare("SELECT rowid, rel_path, heading, body, start_line, end_line FROM chunks WHERE rowid = ?");
        vecHits.forEach((vh, idx) => {
          const id = Number(vh.chunk_rowid);
          const vecBoost = 1.0 / (RRF_K + idx + 1);
          const existing = rrfMap.get(id);
          if (existing) {
            existing.rrf += vecBoost;
          } else {
            const ch = getChunkByRowid.get(id);
            if (ch) {
              rrfMap.set(id, {
                row: {
                  rel_path: ch.rel_path,
                  heading: ch.heading,
                  start_line: ch.start_line,
                  end_line: ch.end_line,
                  excerpt: String(ch.body || "").slice(0, 220).replace(/\s+/g, " ").trim(),
                  score: -vecBoost
                },
                rrf: vecBoost
              });
            }
          }
        });

        rows = [...rrfMap.values()]
          .sort((a, b) => b.rrf - a.rrf)
          .slice(0, cap)
          .map((item) => ({ ...item.row, score: -item.rrf }));
      }
    } else {
      rows = ftsRows.slice(0, cap);
    }

    // CJK / substring fallback when both FTS5 and vector search return 0 rows
    if (rows.length === 0) {
      searchMode = "substring-fallback";
      const terms = qRaw.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
      const firstLike = `%${terms[0].replace(/[%_]/g, "")}%`;
      const candRows = db.prepare(`
        SELECT rel_path, heading, body, start_line, end_line
        FROM chunks
        WHERE LOWER(heading) LIKE ? OR LOWER(body) LIKE ?
        LIMIT 80
      `).all(firstLike, firstLike);
      const scored = [];
      for (const r of candRows) {
        const hay = `${r.heading}\n${r.body}`.toLowerCase();
        if (!terms.every((t) => hay.includes(t))) continue;
        const pos = r.body.toLowerCase().indexOf(terms[0]);
        const s = pos >= 0 ? Math.max(0, pos - 60) : 0;
        const excerpt = r.body.slice(s, s + 220).replace(/\s+/g, " ").trim();
        const headingBonus = terms.reduce((acc, t) => acc + (r.heading.toLowerCase().includes(t) ? 10 : 0), 0);
        scored.push({
          rel_path: r.rel_path,
          heading: r.heading,
          start_line: r.start_line,
          end_line: r.end_line,
          excerpt,
          score: -(1 + headingBonus)
        });
      }
      scored.sort((a, b) => a.score - b.score);
      rows = scored.slice(0, cap);
    }

    const redact = typeof redactText === "function" ? redactText : (s) => s;
    const results = rows.map((r) => ({
      file: r.rel_path,
      heading: redact(String(r.heading || "")),
      lines: `${r.start_line}-${r.end_line}`,
      startLine: Number(r.start_line),
      endLine: Number(r.end_line),
      score: Number(Number(r.score || 0).toFixed(4)),
      excerpt: redact(String(r.excerpt || "").slice(0, 320))
    }));

    return {
      ok: true,
      rootDir: resolvedRoot,
      searchMode,
      vectorBackend: vecEnabled ? "sqlite-vec" : "disabled",
      filesIndexed: files.length,
      updatedFiles: toUpdate.length,
      totalChunks,
      count: results.length,
      results
    };
  } finally {
    try { db.close(); } catch {}
  }
}
