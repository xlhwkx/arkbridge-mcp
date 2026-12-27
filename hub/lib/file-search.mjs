import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { execFileAsync, allocateFairQuotas, killProcessTreeBestEffort } from "./exec-utils.mjs";
import { compileSensitivePathMatcher, assertSafeRegex } from "../security-core.mjs";

export const DEFAULT_EXCLUDES = new Set([
  ".git",
  "node_modules",
  "library",
  "temp",
  "build",
  "dist",
  ".next",
  "__pycache__",
  ".venv",
  "venv",
  "tmp_captures",
  "trash",
  "edit_backups",
  "checkpoints",
  "_backup"
]);

export function isExcludedDirName(name, excludes) {
  const lower = String(name || "").toLowerCase();
  return excludes.has(lower) || lower.startsWith("_backup");
}

export function shouldSkipHubAuditFile(name, fileGlob) {
  const lower = String(name || "").toLowerCase();
  if (lower !== "audit.log" && lower !== "audit.jsonl") return false;
  const g = String(fileGlob || "*").toLowerCase();
  return !g.includes("audit") && !g.includes(".log") && !g.includes(".jsonl");
}

export function normalizeGlobPattern(pattern) {
  let s = String(pattern || "*");
  if (process.platform === "win32") {
    s = s.replace(/\\/g, "/");
  }
  s = s.replace(/^\.\//, "");
  return s || "*";
}

// Linear-time O(N*M) wildcard (* and ?) matcher — zero regex backtracking (immune to ReDoS)
function globToRegex(pattern) {
  const norm = normalizeGlobPattern(pattern).replace(/\*+/g, "*").toLowerCase();
  if (norm.length > 200) {
    throw new Error(`Unsafe glob pattern rejected: length ${norm.length} exceeds limit (200).`);
  }
  return {
    test(input) {
      const s = String(input || "").toLowerCase();
      let si = 0;
      let pi = 0;
      let starIdx = -1;
      let matchIdx = 0;
      while (si < s.length) {
        if (pi < norm.length && (norm[pi] === "?" || norm[pi] === s[si])) {
          si++;
          pi++;
        } else if (pi < norm.length && norm[pi] === "*") {
          starIdx = pi;
          matchIdx = si;
          pi++;
        } else if (starIdx !== -1) {
          pi = starIdx + 1;
          matchIdx++;
          si = matchIdx;
        } else {
          return false;
        }
      }
      while (pi < norm.length && norm[pi] === "*") pi++;
      return pi === norm.length;
    }
  };
}

export function makeSensitiveCheck(isSensitivePath) {
  if (typeof isSensitivePath === "function") return isSensitivePath;
  const compiledSens = compileSensitivePathMatcher();
  return (p) => compiledSens(p).blocked;
}

// Pure Node synchronous recursive find_files (backwards-compatible)
export function findFilesSafe({
  rootDir,
  pattern = "*",
  maxResults = 100,
  excludeDirs = [],
  maxDirsScanned = 15000,
  maxScanMs = 15000,
  isSensitivePath = null
}) {
  if (!fs.existsSync(rootDir)) {
    throw new Error(`Directory not found: ${rootDir}`);
  }
  const sensitiveCheck = makeSensitiveCheck(isSensitivePath);
  const excludes = new Set([...DEFAULT_EXCLUDES, ...excludeDirs.map((d) => d.toLowerCase())]);
  const re = globToRegex(pattern);
  const results = [];
  let scannedDirs = 0;
  let truncated = false;
  let limitReason = null;
  const deadline = Date.now() + maxScanMs;

  function walk(dir) {
    if (truncated) return;
    if (scannedDirs >= maxDirsScanned) {
      truncated = true;
      limitReason = limitReason || "maxDirsScanned";
      return;
    }
    if (scannedDirs > 0 && scannedDirs % 200 === 0 && Date.now() > deadline) {
      truncated = true;
      limitReason = limitReason || "maxScanMs";
      return;
    }
    scannedDirs++;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (truncated) return;
      const full = path.join(dir, e.name);
      if (sensitiveCheck(full)) continue;
      if (e.isDirectory()) {
        if (!isExcludedDirName(e.name, excludes)) {
          walk(full);
          if (truncated) return;
        }
      } else if (e.isFile()) {
        const rel = path.relative(rootDir, full).replace(/\\/g, "/");
        if (re.test(e.name) || re.test(rel)) {
          if (results.length >= maxResults) {
            truncated = true;
            limitReason = limitReason || "maxResults";
            return;
          }
          results.push(rel);
        }
      }
    }
  }

  walk(rootDir);
  return { rootDir, pattern, count: results.length, truncated, ...(limitReason ? { limitReason } : {}), scannedDirs, files: results };
}

// Async streaming ripgrep --files with early kill() (20x~50x faster, zero event-loop blocking)
export async function findFilesSmartAsync({
  rgPath = null,
  rootDir,
  pattern = "*",
  maxResults = 100,
  excludeDirs = [],
  includeIgnored = false,
  maxDirsScanned = 15000,
  maxScanMs = 15000,
  isSensitivePath = null
}) {
  if (!fs.existsSync(rootDir)) {
    throw new Error(`Directory not found: ${rootDir}`);
  }
  const effectiveRg = rgPath || resolveRipgrepPath();
  const re = globToRegex(pattern);
  const sensitiveCheck = makeSensitiveCheck(isSensitivePath);

  if (effectiveRg) {
    const rgRes = await new Promise((resolve) => {
      const args = ["--files", "--hidden", ...(includeIgnored ? ["--no-ignore"] : []), "--null"];
      const normPattern = normalizeGlobPattern(pattern);
      // Only push simple extension globs directly to rg so path-or-basename semantics match findFilesSafe 100%
      if (/^\*\.[a-z0-9_-]+$/i.test(normPattern)) {
        args.push("--iglob", normPattern);
      }
      for (const d of [...DEFAULT_EXCLUDES, ...excludeDirs]) {
        args.push("--iglob", `!**/${d}/**`);
      }
      args.push("--iglob", "!**/_backup*/**");
      args.push("--", ".");

      let child;
      try {
        child = spawn(effectiveRg, args, {
          cwd: rootDir,
          windowsHide: true,
          shell: false,
          stdio: ["ignore", "pipe", "ignore"]
        });
      } catch {
        resolve(null);
        return;
      }

      const results = [];
      let buf = "";
      let settled = false;
      let truncated = false;
      let limitReason = null;
      let killedEarly = false;
      let timer = null;

      const finish = (val) => {
        if (settled) return;
        settled = true;
        if (timer) { clearTimeout(timer); timer = null; }
        resolve(val);
      };

      const stopEarly = (reason) => {
        if (killedEarly) return;
        killedEarly = true;
        truncated = true;
        limitReason = limitReason || reason;
        try { child.stdout?.destroy(); } catch {}
        killProcessTreeBestEffort(child.pid, child);
      };

      if (maxScanMs > 0) {
        timer = setTimeout(() => {
          stopEarly("maxScanMs");
          finish({
            rootDir,
            pattern,
            count: results.length,
            engine: "ripgrep",
            truncated: true,
            limitReason: "maxScanMs",
            files: results
          });
        }, maxScanMs);
        if (typeof timer.unref === "function") timer.unref();
      }

      const processEntry = (rawPath) => {
        if (!rawPath || killedEarly) return;
        const rel = rawPath.replace(/^\.[\\/]/, "").replace(/\\/g, "/");
        if (!rel) return;
        const base = path.posix.basename(rel);
        if (!re.test(base) && !re.test(rel)) return;
        if (sensitiveCheck(path.resolve(rootDir, rel))) return;
        if (results.length >= maxResults) {
          stopEarly("maxResults");
          return;
        }
        results.push(rel);
      };

      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        if (killedEarly || settled) return;
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\0")) >= 0) {
          const entry = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          processEntry(entry);
          if (killedEarly) break;
        }
      });

      child.on("error", () => finish(null));
      child.on("close", (code) => {
        if (!killedEarly && buf) {
          processEntry(buf);
          buf = "";
        }
        if (!killedEarly && code !== 0 && code !== 1 && results.length === 0) {
          finish(null);
          return;
        }
        finish({
          rootDir,
          pattern,
          count: results.length,
          engine: "ripgrep",
          truncated,
          ...(limitReason ? { limitReason } : {}),
          files: results
        });
      });
    });
    if (rgRes) return rgRes;
  }

  return findFilesSafe({ rootDir, pattern, maxResults, excludeDirs, maxDirsScanned, maxScanMs, isSensitivePath });
}

// Pure Node zero-dependency grep_search (supports contextLines, path-aware fileGlob & filesOnly)
export function grepSearchSafe({
  rootDir,
  query,
  isRegex = false,
  caseSensitive = false,
  fileGlob = "*",
  maxResults = 80,
  excludeDirs = [],
  contextLines = 0,
  filesOnly = false,
  includeIgnored = false,
  maxFilesScanned = 8000,
  maxScanMs = 15000,
  isSensitivePath = null
}) {
  if (!fs.existsSync(rootDir)) {
    throw new Error(`Directory not found: ${rootDir}`);
  }
  const sensitiveCheck = makeSensitiveCheck(isSensitivePath);
  if (typeof query !== "string" || query.length === 0) {
    throw new Error("query must be a non-empty string.");
  }
  const ctx = Math.max(0, Math.min(5, Number(contextLines) || 0));
  const excludes = new Set([...DEFAULT_EXCLUDES, ...excludeDirs.map((d) => d.toLowerCase())]);
  const gitignoreFileRes = [];
  if (!includeIgnored) {
    const giPath = path.join(rootDir, ".gitignore");
    if (fs.existsSync(giPath)) {
      try {
        for (const rawLine of fs.readFileSync(giPath, "utf8").split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line || line.startsWith("#") || line.startsWith("!")) continue;
          const clean = line.replace(/^\/+/, "");
          if (clean.endsWith("/") && !clean.slice(0, -1).includes("/") && !clean.includes("*")) {
            excludes.add(clean.slice(0, -1).toLowerCase());
          } else {
            gitignoreFileRes.push(globToRegex(clean.replace(/\/+$/, "")));
          }
        }
      } catch {}
    }
  }
  const fileRe = globToRegex(fileGlob);
  if (isRegex) assertSafeRegex(query);
  const searchRe = isRegex
    ? new RegExp(query, caseSensitive ? "" : "i")
    : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), caseSensitive ? "" : "i");

  const matches = [];
  let realMatchCount = 0;
  let filesSearched = 0;
  let truncated = false;
  let limitReason = null;
  const MAX_FILE_BYTES = 2 * 1024 * 1024;
  const MAX_EMITTED_LINES = ctx > 0 ? Math.max(maxResults * (ctx * 2 + 2), 200) : maxResults;
  const deadline = Date.now() + maxScanMs;

  function walk(dir) {
    if (truncated) return;
    if (filesSearched >= maxFilesScanned) {
      truncated = true;
      limitReason = limitReason || "maxFilesScanned";
      return;
    }
    if (Date.now() > deadline) {
      truncated = true;
      limitReason = limitReason || "maxScanMs";
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (truncated) return;
      if (filesSearched >= maxFilesScanned) {
        truncated = true;
        limitReason = limitReason || "maxFilesScanned";
        return;
      }
      const full = path.join(dir, e.name);
      if (sensitiveCheck(full)) continue;
      if (e.isDirectory()) {
        if (!isExcludedDirName(e.name, excludes)) {
          walk(full);
          if (truncated) return;
        }
        continue;
      }
      if (!e.isFile()) continue;
      if (shouldSkipHubAuditFile(e.name, fileGlob)) continue;
      const rel = path.relative(rootDir, full).replace(/\\/g, "/");
      if (gitignoreFileRes.length > 0 && gitignoreFileRes.some((r) => r.test(e.name) || r.test(rel))) continue;
      if (!fileRe.test(e.name) && !fileRe.test(rel)) continue;

      let stat;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (stat.size === 0 || stat.size > MAX_FILE_BYTES) continue;

      let buf;
      try {
        buf = fs.readFileSync(full);
      } catch {
        continue;
      }
      // Skip binary files (NUL byte in first 4KB)
      const probeLen = Math.min(buf.length, 4096);
      let isBin = false;
      for (let i = 0; i < probeLen; i++) {
        if (buf[i] === 0) {
          isBin = true;
          break;
        }
      }
      if (isBin) continue;

      filesSearched++;
      const lines = buf.toString("utf8").split(/\r?\n/);
      const hitIndices = [];
      for (let i = 0; i < lines.length; i++) {
        if (searchRe.test(lines[i])) hitIndices.push(i);
      }
      if (hitIndices.length === 0) continue;
      if (filesOnly) {
        if (realMatchCount >= maxResults) {
          truncated = true;
          limitReason = limitReason || "maxResults";
          return;
        }
        matches.push(rel);
        realMatchCount++;
        continue;
      }
      const hitSet = ctx > 0 ? new Set(hitIndices) : null;
      const emittedLines = ctx > 0 ? new Set() : null;
      for (const i of hitIndices) {
        if (ctx > 0) {
          if (realMatchCount >= maxResults) {
            truncated = true;
            limitReason = limitReason || "maxResults";
            return;
          }
          const lo = Math.max(0, i - ctx);
          const hi = Math.min(lines.length - 1, i + ctx);
          for (let j = lo; j <= hi; j++) {
            if (emittedLines.has(j)) continue;
            const isHit = hitSet.has(j);
            if (isHit && realMatchCount >= maxResults) {
              truncated = true;
              limitReason = limitReason || "maxResults";
              return;
            }
            if (matches.length >= MAX_EMITTED_LINES) {
              truncated = true;
              limitReason = limitReason || "maxResults";
              return;
            }
            emittedLines.add(j);
            const mark = isHit ? ":" : "-";
            matches.push(`${rel}${mark}${j + 1}${mark} ${lines[j].trim().slice(0, 220)}`);
            if (isHit) realMatchCount++;
          }
        } else {
          if (realMatchCount >= maxResults) {
            truncated = true;
            limitReason = limitReason || "maxResults";
            return;
          }
          matches.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 220)}`);
          realMatchCount++;
        }
      }
    }
  }

  walk(rootDir);
  return {
    rootDir,
    query,
    matchCount: realMatchCount,
    ...(ctx > 0 ? { returnedLines: matches.length } : {}),
    filesSearched,
    truncated,
    ...(limitReason ? { limitReason } : {}),
    matches
  };
}

import { resolveRipgrepPath, grepSearchRipgrep, grepSearchRipgrepAsync, looksLikeRegexPattern, grepSearchSmart } from "./ripgrep-search.mjs";
import { codeOutlineSafe, findSymbolRangeSafe, batchOutlineSafe } from "./code-outline.mjs";
export { resolveRipgrepPath, grepSearchRipgrep, grepSearchRipgrepAsync, looksLikeRegexPattern, grepSearchSmart, codeOutlineSafe, findSymbolRangeSafe, batchOutlineSafe };

function trimStructuredSearchResult(kind, data, quota) {
  const fullJson = JSON.stringify({ kind, ok: true, ...data });
  if (fullJson.length <= quota) {
    return { item: { kind, ok: true, ...data }, size: fullJson.length };
  }
  const clone = { ...data, truncated: true };
  if (kind === "grep" && Array.isArray(data.matches)) {
    const kept = [];
    let used = 220;
    for (const m of data.matches) {
      if (used + m.length + 4 > quota && kept.length > 0) break;
      kept.push(m);
      used += m.length + 4;
    }
    clone.matches = kept;
    clone.matchCount = kept.length;
    clone.totalMatchesBeforeQuota = data.matches.length;
  } else if (kind === "find" && Array.isArray(data.files)) {
    const kept = [];
    let used = 220;
    for (const f of data.files) {
      if (used + f.length + 4 > quota && kept.length > 0) break;
      kept.push(f);
      used += f.length + 4;
    }
    clone.files = kept;
    clone.count = kept.length;
    clone.totalFilesBeforeQuota = data.files.length;
  } else if (kind === "git" && typeof data.output === "string") {
    const lim = Math.max(120, quota - 180);
    clone.output = data.output.slice(0, lim) + "\n... [fair-quota truncated]";
  }
  const outItem = { kind, ok: true, ...clone };
  return { item: outItem, size: JSON.stringify(outItem).length };
}

// Concurrent (concurrency = 4) batch search with shared allocateFairQuotas
export async function batchSearchSafe(queries, resolvePathSafe, { maxTotalChars = 16000, rgPath = null, isSensitivePath = null } = {}) {
  const list = Array.isArray(queries) ? queries : [];
  const prepared = new Array(list.length);
  const CONCURRENCY = Math.min(4, Math.max(1, list.length));
  let cursor = 0;

  const runOne = async (q) => {
    const rawKind = q?.kind || q?.action;
    const kind = rawKind === "find_files" ? "find" : rawKind;
    try {
      const rootDir = resolvePathSafe(q.rootDir);
      let data;
      if (kind === "grep") {
        if (!q.query) throw new Error("query is required for kind='grep'");
        data = await grepSearchSmart({
          rgPath,
          rootDir,
          query: q.query,
          isRegex: typeof q.isRegex === "boolean" ? q.isRegex : undefined,
          caseSensitive: Boolean(q.caseSensitive),
          fileGlob: q.fileGlob || "*",
          maxResults: q.maxResults || 40,
          contextLines: q.contextLines || 0,
          filesOnly: Boolean(q.filesOnly),
          isSensitivePath
        });
      } else if (kind === "find") {
        data = await findFilesSmartAsync({
          rgPath,
          rootDir,
          pattern: q.pattern || q.query || "*",
          maxResults: q.maxResults || 60,
          isSensitivePath
        });
      } else if (kind === "git") {
        const mode = q.mode || "status";
        const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
        try {
          await execFileAsync("git", ["-C", rootDir, "rev-parse", "--is-inside-work-tree"], { cwd: rootDir, timeout: 4000, env: gitEnv });
        } catch {
          throw new Error(`not a git repository: ${rootDir}`);
        }
        const args = ["-C", rootDir];
        if (mode === "status") args.push("status", "--short", "-b");
        else if (mode === "diff_stat") args.push("diff", "--stat");
        else if (mode === "log") args.push("log", `-n${Math.min(20, q.maxResults || 10)}`, "--oneline");
        else throw new Error(`Unsupported git mode in batch_search: ${mode}`);
        const { stdout } = await execFileAsync("git", args, { cwd: rootDir, timeout: 10000, env: gitEnv });
        data = { rootDir, mode, output: (stdout || "").trim() };
      } else {
        throw new Error(`Unsupported batch_search kind: ${kind}`);
      }
      const rawSize = JSON.stringify({ kind, ok: true, ...data }).length;
      return { ok: true, kind, data, rawSize };
    } catch (err) {
      const rawErr = String(err?.message || err || "Unknown error").replace(/\s+/g, " ").trim();
      const shortErr = rawErr.length > 500 ? rawErr.slice(0, 500) + "... [truncated]" : rawErr;
      const errObj = { kind, ok: false, error: shortErr };
      return { ok: false, kind, errObj, rawSize: JSON.stringify(errObj).length };
    }
  };

  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= list.length) break;
      prepared[idx] = await runOne(list[idx]);
    }
  }));

  // Water-filling fair budget across all ok queries via shared allocateFairQuotas
  const okEntries = prepared.filter((p) => p && p.ok);
  const grants = allocateFairQuotas(
    okEntries.map((p) => p.rawSize),
    maxTotalChars
  );
  const quotas = new Map();
  okEntries.forEach((p, idx) => quotas.set(p, Math.max(300, grants[idx])));

  let usedChars = 0;
  const results = prepared.map((p) => {
    if (!p.ok) {
      usedChars += p.rawSize;
      return p.errObj;
    }
    const { item, size } = trimStructuredSearchResult(p.kind, p.data, quotas.get(p) ?? maxTotalChars);
    usedChars += size;
    return item;
  });

  return { count: results.length, usedChars, maxTotalChars, results };
}
