// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { codeOutlineSafe } from "./code-outline.mjs";

// Zero-VLM L0/L1 Progressive Directory Sidecar & Large-File Symbol Map
// Inspired by OpenViking's L0 (.abstract) / L1 (.overview) / L2 (raw) hierarchy,
// implemented 100% deterministically in local SQLite (DATA_DIR) with ZERO git repo pollution.

export const DIR_SIDECAR_DB_NAME = "dir-sidecar.sqlite";

const CODE_EXTS = new Set([
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
  ".py", ".go", ".rs", ".cs", ".java", ".kt", ".cpp", ".c", ".h", ".ps1", ".vue"
]);

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "bin", "obj", ".next", ".venv", "__pycache__", "coverage"
]);

let cachedDbPath = "";
let cachedDb = null;

function openSidecarDb(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, DIR_SIDECAR_DB_NAME);
  if (cachedDb && cachedDbPath === dbPath) return cachedDb;
  if (cachedDb) {
    try { cachedDb.close(); } catch {}
  }
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 2000;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS dir_sidecars (
      dir_path TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL,
      l0_abstract TEXT NOT NULL,
      l1_overview TEXT NOT NULL,
      entry_count INTEGER NOT NULL DEFAULT 0,
      updated_ms INTEGER NOT NULL
    );
  `);
  cachedDbPath = dbPath;
  cachedDb = db;
  return db;
}

export function closeDirSidecarDb() {
  if (cachedDb) {
    try { cachedDb.close(); } catch {}
    cachedDb = null;
    cachedDbPath = "";
  }
}

function clamp(text, maxLen) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  return s.length > maxLen ? s.slice(0, Math.max(1, maxLen - 1)) + "…" : s;
}

function extractManifestSummary(dirPath) {
  const pkgPath = path.join(dirPath, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      const parts = [];
      if (pkg.name) parts.push(`pkg=${pkg.name}${pkg.version ? `@${pkg.version}` : ""}`);
      if (pkg.description) parts.push(clamp(pkg.description, 100));
      if (parts.length) return parts.join(" — ");
    } catch {}
  }
  const goModPath = path.join(dirPath, "go.mod");
  if (fs.existsSync(goModPath)) {
    try {
      const first = fs.readFileSync(goModPath, "utf8").split(/\r?\n/).find((l) => l.startsWith("module "));
      if (first) return `go:${first.slice(7).trim()}`;
    } catch {}
  }
  for (const name of ["README.md", "readme.md", "SKILL.md"]) {
    const p = path.join(dirPath, name);
    if (fs.existsSync(p)) {
      try {
        const lines = fs.readFileSync(p, "utf8").slice(0, 1200).split(/\r?\n/);
        const heading = lines.find((l) => /^#{1,2}\s+/.test(l.trim()));
        const body = lines.find((l) => {
          const t = l.trim();
          return t && !t.startsWith("#") && !t.startsWith("!") && !t.startsWith("[!") && !t.startsWith("---");
        });
        const summary = [heading?.replace(/^#+\s*/, ""), body].filter(Boolean).join(" — ");
        if (summary) return clamp(summary, 130);
      } catch {}
    }
  }
  return "";
}

function computeDirectoryDigest(dirPath, { sampleLimit = 20 } = {}) {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  const extCounts = new Map();
  const subdirs = [];
  const codeFiles = [];
  let maxMtime = 0;

  for (const e of entries) {
    if (e.name.startsWith(".") && e.name !== ".github") continue;
    const full = path.join(dirPath, e.name);
    try {
      const st = fs.lstatSync(full);
      if (st.mtimeMs > maxMtime) maxMtime = Math.trunc(st.mtimeMs);
      if (st.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) subdirs.push(e.name);
      } else if (st.isFile()) {
        const ext = path.extname(e.name).toLowerCase() || "(no-ext)";
        extCounts.set(ext, (extCounts.get(ext) || 0) + 1);
        if (CODE_EXTS.has(ext) && st.size > 0 && st.size <= 512 * 1024) {
          codeFiles.push({ name: e.name, full, size: st.size });
        }
      }
    } catch {}
  }

  const fingerprint = `${entries.length}:${subdirs.length}:${codeFiles.length}:${maxMtime}`;
  const topExts = [...extCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([ext, n]) => `${ext}×${n}`)
    .join(", ");

  const manifest = extractManifestSummary(dirPath);
  const l0Parts = [];
  if (manifest) l0Parts.push(manifest);
  if (subdirs.length > 0) l0Parts.push(`dirs(${subdirs.length}): ${subdirs.slice(0, 6).join(", ")}${subdirs.length > 6 ? "…" : ""}`);
  if (topExts) l0Parts.push(`files: ${topExts}`);
  const l0Abstract = clamp(l0Parts.join(" | "), 240);

  const sampled = codeFiles.slice(0, sampleLimit);
  const l1Lines = [];
  for (const f of sampled) {
    try {
      const out = codeOutlineSafe(f.full, { maxItems: 6, maxChars: 240 });
      const syms = String(out?.outline || "")
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(0, 4)
        .map((l) => l.replace(/^L(\d+)\s+\[[^\]]+\]\s+/, "L$1:").slice(0, 48));
      if (syms.length > 0) l1Lines.push(`- ${f.name}: ${syms.join("; ")}`);
    } catch {}
  }
  const l1Overview = clamp(l1Lines.join("\n"), 1400);

  return { fingerprint, l0Abstract, l1Overview, entryCount: entries.length };
}

export function getOrBuildDirectorySidecar({ dataDir, dirPath, level = "L0", sampleLimit = 20 } = {}) {
  if (!dirPath || !fs.existsSync(dirPath)) return null;
  const normDir = path.resolve(dirPath);
  try {
    const entries = fs.readdirSync(normDir, { withFileTypes: true });
    if (entries.length < 2) return null;
    let maxMtime = 0;
    for (const e of entries.slice(0, 64)) {
      try {
        const st = fs.lstatSync(path.join(normDir, e.name));
        if (st.mtimeMs > maxMtime) maxMtime = Math.trunc(st.mtimeMs);
      } catch {}
    }
    const quickSig = `${entries.length}:${maxMtime}`;

    if (dataDir) {
      const db = openSidecarDb(dataDir);
      const cached = db.prepare("SELECT fingerprint, l0_abstract, l1_overview, entry_count FROM dir_sidecars WHERE dir_path = ?").get(normDir);
      if (cached && cached.fingerprint.endsWith(`:${maxMtime}`) && Number(cached.entry_count) === entries.length) {
        return {
          cached: true,
          dirPath: normDir,
          l0: cached.l0_abstract,
          l1: level === "L1" ? cached.l1_overview : "",
          entryCount: Number(cached.entry_count)
        };
      }
      const fresh = computeDirectoryDigest(normDir, { sampleLimit });
      db.prepare(`
        INSERT INTO dir_sidecars (dir_path, fingerprint, l0_abstract, l1_overview, entry_count, updated_ms)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(dir_path) DO UPDATE SET
          fingerprint = excluded.fingerprint,
          l0_abstract = excluded.l0_abstract,
          l1_overview = excluded.l1_overview,
          entry_count = excluded.entry_count,
          updated_ms = excluded.updated_ms
      `).run(normDir, `${fresh.fingerprint}:${quickSig.split(":")[1]}`, fresh.l0Abstract, fresh.l1Overview, fresh.entryCount, Date.now());
      return {
        cached: false,
        dirPath: normDir,
        l0: fresh.l0Abstract,
        l1: level === "L1" ? fresh.l1Overview : "",
        entryCount: fresh.entryCount
      };
    }

    const fresh = computeDirectoryDigest(normDir, { sampleLimit });
    return {
      cached: false,
      dirPath: normDir,
      l0: fresh.l0Abstract,
      l1: level === "L1" ? fresh.l1Overview : "",
      entryCount: fresh.entryCount
    };
  } catch {
    return null;
  }
}

export function buildLargeFileOutlineHint(filePath, totalLines, { minLines = 220, maxSymbols = 14 } = {}) {
  if (!filePath || Number(totalLines) < minLines) return "";
  const ext = path.extname(filePath).toLowerCase();
  if (!CODE_EXTS.has(ext) && ext !== ".md") return "";
  try {
    const res = codeOutlineSafe(filePath, { maxItems: maxSymbols, maxChars: 900 });
    const lines = String(res?.outline || "").split(/\r?\n/).filter(Boolean).slice(0, maxSymbols);
    if (lines.length < 2) return "";
    const more = Number(res?.symbolCount || lines.length) > lines.length
      ? ` (+${Number(res.symbolCount) - lines.length} more)`
      : "";
    return `\n\n[Symbol Map (${lines.length}/${totalLines} lines${more}) — tip: use fs_read(symbol="...") or code_intel(read_symbol) to jump directly]\n${lines.join("\n")}`;
  } catch {
    return "";
  }
}
