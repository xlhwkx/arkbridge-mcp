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

function isExcludedDirName(name, excludes) {
  const lower = String(name || "").toLowerCase();
  return excludes.has(lower) || lower.startsWith("_backup");
}

function shouldSkipHubAuditFile(name, fileGlob) {
  const lower = String(name || "").toLowerCase();
  if (lower !== "audit.log" && lower !== "audit.jsonl") return false;
  const g = String(fileGlob || "*").toLowerCase();
  return !g.includes("audit") && !g.includes(".log") && !g.includes(".jsonl");
}

function normalizeGlobPattern(pattern) {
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

function makeSensitiveCheck(isSensitivePath) {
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
      const args = ["--files", "--hidden", "--no-ignore", "--null"];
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

// ---- Ripgrep fast path (supports contextLines > 0 via -C, sync + async streaming with early kill) ----
let RG_PATH_CACHE;
export function resolveRipgrepPath(configured = "") {
  if (configured && fs.existsSync(configured)) return configured;
  if (RG_PATH_CACHE !== undefined) return RG_PATH_CACHE;
  RG_PATH_CACHE = null;
  try {
    const locator = process.platform === "win32" ? "where.exe" : "which";
    const r = spawnSync(locator, ["rg"], { encoding: "utf8", windowsHide: true, timeout: 3000 });
    if (r.status === 0) {
      const hit = r.stdout.split(/\r?\n/).map((s) => s.trim()).find((p) => p && fs.existsSync(p));
      if (hit) RG_PATH_CACHE = hit;
    }
  } catch {}
  if (!RG_PATH_CACHE && process.platform !== "win32") {
    for (const p of ["/opt/homebrew/bin/rg", "/usr/local/bin/rg", "/usr/bin/rg"]) {
      if (fs.existsSync(p)) { RG_PATH_CACHE = p; break; }
    }
  }
  return RG_PATH_CACHE;
}

function buildRipgrepArgs({ query, isRegex, caseSensitive, fileGlob, maxResults, excludeDirs, contextLines, filesOnly }) {
  const ctx = filesOnly ? 0 : Math.max(0, Math.min(5, Number(contextLines) || 0));
  const args = [
    "--no-heading",
    "--color", "never",
    "--hidden",
    "--no-ignore",
    "--null",
    "--encoding", "auto",
    "--max-filesize", "2M",
    "--max-columns", "400",
    "--max-columns-preview"
  ];
  if (!caseSensitive) args.push("-i");
  if (!isRegex) args.push("-F");
  if (filesOnly) {
    args.push("-l");
  } else {
    args.push("-n", "-m", String(Math.max(1, maxResults + 1)));
    if (ctx > 0) args.push("-C", String(ctx));
  }
  const normGlob = normalizeGlobPattern(fileGlob);
  if (normGlob && normGlob !== "*") args.push("-g", normGlob);
  for (const d of [...DEFAULT_EXCLUDES, ...excludeDirs]) args.push("--iglob", `!**/${d}/**`);
  args.push("--iglob", "!**/_backup*/**");
  const gLower = String(fileGlob || "*").toLowerCase();
  if (!gLower.includes("audit") && !gLower.includes(".log") && !gLower.includes(".jsonl")) {
    args.push("-g", "!audit.log", "-g", "!audit.jsonl");
  }
  args.push("-e", query, "--", ".");
  return { args, ctx };
}

function parseRgLine(line, normRel) {
  const nulIdx = line.indexOf("\0");
  if (nulIdx <= 0) return null;
  const rel = normRel(line.slice(0, nulIdx));
  const rest = line.slice(nulIdx + 1);
  const m = /^(\d+)([:-])(.*)$/.exec(rest);
  if (!m) return null;
  return { rel, lineNo: m[1], isHit: m[2] === ":", text: m[3] };
}

export function grepSearchRipgrep({
  rgPath,
  rootDir,
  query,
  isRegex = false,
  caseSensitive = false,
  fileGlob = "*",
  maxResults = 80,
  excludeDirs = [],
  contextLines = 0,
  filesOnly = false,
  maxScanMs = 15000,
  isSensitivePath = null
}) {
  if (!rgPath || !fs.existsSync(rootDir)) return null;
  if (typeof query !== "string" || query.length === 0) return null;
  if (isRegex) assertSafeRegex(query);
  const sensitiveCheck = makeSensitiveCheck(isSensitivePath);
  const { args, ctx } = buildRipgrepArgs({ query, isRegex, caseSensitive, fileGlob, maxResults, excludeDirs, contextLines, filesOnly });
  const r = spawnSync(rgPath, args, { cwd: rootDir, encoding: "utf8", windowsHide: true, timeout: maxScanMs, maxBuffer: 16 * 1024 * 1024 });
  if (r.error || (r.status !== 0 && r.status !== 1)) return null;

  const normRel = (p) => p.replace(/^\.[\\/]/, "").replace(/\\/g, "/");
  const matches = [];
  let realMatchCount = 0;
  let hitMax = false;
  const MAX_EMITTED_LINES = ctx > 0 ? Math.max(maxResults * (ctx * 2 + 2), 200) : maxResults;

  if (filesOnly) {
    const rawPaths = (r.stdout || "").split("\0").filter(Boolean);
    for (const rawPath of rawPaths) {
      const rel = normRel(rawPath);
      if (sensitiveCheck(path.resolve(rootDir, rel))) continue;
      if (realMatchCount >= maxResults) { hitMax = true; break; }
      matches.push(rel);
      realMatchCount++;
    }
  } else {
    const lines = (r.stdout || "").split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      const parsed = parseRgLine(line, normRel);
      if (!parsed) continue;
      if (sensitiveCheck(path.resolve(rootDir, parsed.rel))) continue;
      if (parsed.isHit) {
        if (realMatchCount >= maxResults) { hitMax = true; break; }
        if (matches.length >= MAX_EMITTED_LINES) { hitMax = true; break; }
        matches.push(`${parsed.rel}:${parsed.lineNo}: ${parsed.text.trim().slice(0, 220)}`);
        realMatchCount++;
      } else if (ctx > 0) {
        if (matches.length >= MAX_EMITTED_LINES) { hitMax = true; break; }
        matches.push(`${parsed.rel}-${parsed.lineNo}- ${parsed.text.trim().slice(0, 220)}`);
      }
    }
  }
  return {
    rootDir,
    query,
    matchCount: realMatchCount,
    ...(ctx > 0 ? { returnedLines: matches.length } : {}),
    engine: "ripgrep",
    truncated: hitMax,
    ...(hitMax ? { limitReason: "maxResults" } : {}),
    matches
  };
}

// Async streaming ripgrep with early kill() once maxResults exceeded (zero ENOBUFS, zero event-loop blocking)
export async function grepSearchRipgrepAsync({
  rgPath,
  rootDir,
  query,
  isRegex = false,
  caseSensitive = false,
  fileGlob = "*",
  maxResults = 80,
  excludeDirs = [],
  contextLines = 0,
  filesOnly = false,
  maxScanMs = 15000,
  isSensitivePath = null
}) {
  if (!rgPath || !fs.existsSync(rootDir)) return null;
  if (typeof query !== "string" || query.length === 0) return null;
  if (isRegex) assertSafeRegex(query);
  const sensitiveCheck = makeSensitiveCheck(isSensitivePath);
  const { args, ctx } = buildRipgrepArgs({ query, isRegex, caseSensitive, fileGlob, maxResults, excludeDirs, contextLines, filesOnly });
  const MAX_EMITTED_LINES = ctx > 0 ? Math.max(maxResults * (ctx * 2 + 2), 200) : maxResults;
  const normRel = (p) => p.replace(/^\.[\\/]/, "").replace(/\\/g, "/");

  return await new Promise((resolve) => {
    let child;
    try {
      child = spawn(rgPath, args, {
        cwd: rootDir,
        windowsHide: true,
        shell: false,
        stdio: ["ignore", "pipe", "ignore"]
      });
    } catch {
      resolve(null);
      return;
    }

    const matches = [];
    let realMatchCount = 0;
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
          query,
          matchCount: realMatchCount,
          ...(ctx > 0 ? { returnedLines: matches.length } : {}),
          engine: "ripgrep",
          truncated: true,
          limitReason: "maxScanMs",
          matches
        });
      }, maxScanMs);
      if (typeof timer.unref === "function") timer.unref();
    }

    const processFilesOnlyEntry = (rawPath) => {
      if (!rawPath || killedEarly) return;
      const rel = normRel(rawPath);
      if (sensitiveCheck(path.resolve(rootDir, rel))) return;
      if (realMatchCount >= maxResults) {
        stopEarly("maxResults");
        return;
      }
      matches.push(rel);
      realMatchCount++;
    };

    const processLine = (line) => {
      if (!line || killedEarly) return;
      const parsed = parseRgLine(line, normRel);
      if (!parsed) return;
      if (sensitiveCheck(path.resolve(rootDir, parsed.rel))) return;
      if (parsed.isHit) {
        if (realMatchCount >= maxResults || matches.length >= MAX_EMITTED_LINES) {
          stopEarly("maxResults");
          return;
        }
        matches.push(`${parsed.rel}:${parsed.lineNo}: ${parsed.text.trim().slice(0, 220)}`);
        realMatchCount++;
      } else if (ctx > 0) {
        if (matches.length >= MAX_EMITTED_LINES) {
          stopEarly("maxResults");
          return;
        }
        matches.push(`${parsed.rel}-${parsed.lineNo}- ${parsed.text.trim().slice(0, 220)}`);
      }
    };

    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      if (killedEarly || settled) return;
      buf += chunk;
      if (filesOnly) {
        let idx;
        while ((idx = buf.indexOf("\0")) >= 0) {
          const entry = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          processFilesOnlyEntry(entry);
          if (killedEarly) break;
        }
      } else {
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).replace(/\r$/, "");
          buf = buf.slice(idx + 1);
          processLine(line);
          if (killedEarly) break;
        }
      }
    });

    child.on("error", () => finish(null));
    child.on("close", (code) => {
      if (!killedEarly && buf) {
        if (filesOnly) processFilesOnlyEntry(buf);
        else processLine(buf.replace(/\r$/, ""));
        buf = "";
      }
      // If rg rejected regex syntax or encountered fatal error without hitting our early-stop, return null to fall back to pure JS
      if (!killedEarly && code !== 0 && code !== 1) {
        finish(null);
        return;
      }
      finish({
        rootDir,
        query,
        matchCount: realMatchCount,
        ...(ctx > 0 ? { returnedLines: matches.length } : {}),
        engine: "ripgrep",
        truncated,
        ...(limitReason ? { limitReason } : {}),
        matches
      });
    });
  });
}

export function looksLikeRegexPattern(query) {
  const q = String(query || "");
  if (q.length < 2) return false;
  const hasAlternation = /[^\\|]\|[^|]/.test(q);
  const hasEscapedMeta = /\\[.sdwbSDWB()[\]+*?^$]/.test(q);
  const hasCharClass = /(^|[^\\])\[[^\]\s]{2,}\]/.test(q);
  let hasGroup = false;
  let inGroup = false;
  let sawPipeInGroup = false;
  for (let i = 0; i < q.length; i++) {
    const ch = q[i];
    if (ch === "\\") {
      i++;
      continue;
    }
    if (ch === "(") {
      inGroup = true;
      sawPipeInGroup = false;
    } else if (ch === "|" && inGroup) {
      sawPipeInGroup = true;
    } else if (ch === ")" && inGroup) {
      if (sawPipeInGroup) {
        hasGroup = true;
        break;
      }
      inGroup = false;
    }
  }
  if (!hasAlternation && !hasEscapedMeta && !hasCharClass && !hasGroup) return false;
  try {
    new RegExp(q);
    return true;
  } catch {
    return false;
  }
}

export async function grepSearchSmart({
  rgPath = null,
  rootDir,
  query,
  isRegex,
  caseSensitive = false,
  fileGlob = "*",
  maxResults = 80,
  excludeDirs = [],
  contextLines = 0,
  filesOnly = false,
  maxScanMs = 15000,
  isSensitivePath = null
}) {
  const effectiveRg = rgPath || resolveRipgrepPath();
  const runOnce = async (regexFlag) => {
    let res = null;
    if (effectiveRg) {
      res = await grepSearchRipgrepAsync({
        rgPath: effectiveRg,
        rootDir,
        query,
        isRegex: regexFlag,
        caseSensitive,
        fileGlob,
        maxResults,
        excludeDirs,
        contextLines,
        filesOnly,
        maxScanMs,
        isSensitivePath
      });
    }
    if (!res) {
      res = grepSearchSafe({
        rootDir,
        query,
        isRegex: regexFlag,
        caseSensitive,
        fileGlob,
        maxResults,
        excludeDirs,
        contextLines,
        filesOnly,
        maxScanMs,
        isSensitivePath
      });
    }
    return res;
  };

  if (typeof isRegex === "boolean") {
    return await runOnce(isRegex);
  }

  const literalRes = await runOnce(false);
  if (literalRes && literalRes.matchCount === 0 && looksLikeRegexPattern(query)) {
    try {
      const regexRes = await runOnce(true);
      if (regexRes && regexRes.matchCount > 0) {
        return { ...regexRes, isRegex: true, autoRegexFallback: true };
      }
    } catch {}
  }
  return literalRes;
}

export function codeOutlineSafe(filePath, { maxItems = 200, maxChars = 12000 } = {}) {
  const st = fs.statSync(filePath);
  if (!st.isFile()) throw new Error(`Not a regular file: ${filePath}`);
  if (st.size > 5 * 1024 * 1024) {
    throw new Error(`File too large for code_outline (${(st.size / (1024 * 1024)).toFixed(1)} MB > 5 MB limit). Use read_file with line ranges.`);
  }
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  const lines = raw.length === 0 ? [] : raw.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const ext = path.extname(filePath).toLowerCase();
  const items = [];
  let hitMaxItems = false;

  if (ext === ".json") {
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const keys = Object.keys(obj);
        if (keys.length > maxItems) hitMaxItems = true;
        // Single-pass top-level key-to-line lookup to avoid O(keys * lines) scans
        const keyLineMap = new Map();
        for (let i = 0; i < lines.length; i++) {
          const m = lines[i].match(/^\s{0,4}"([^"\\]+)"\s*:/);
          if (m && !keyLineMap.has(m[1])) keyLineMap.set(m[1], i + 1);
        }
        for (const key of keys.slice(0, maxItems)) {
          const val = obj[key];
          const kind = Array.isArray(val) ? `array(${val.length})` : (val === null ? "null" : typeof val);
          items.push({ line: keyLineMap.get(key) || 1, kind: "key", text: `${key}: ${kind}` });
        }
      }
    } catch {}
  } else if (ext === ".md" || ext === ".markdown") {
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^(#{1,4})\s+(.+?)\s*$/);
      if (m) {
        if (items.length >= maxItems) {
          hitMaxItems = true;
          break;
        }
        items.push({ line: i + 1, kind: `h${m[1].length}`, text: m[0].slice(0, 120) });
      }
    }
  } else {
    const patterns = [
      { kind: "class", re: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:public\s+|private\s+|internal\s+)?class\s+([A-Za-z_$][\w$]*)/ },
      { kind: "interface", re: /^\s*(?:export\s+)?(?:interface|type|enum|struct|trait)\s+([A-Za-z_$][\w$]*)/ },
      { kind: "function", re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)\s*\(/ },
      { kind: "def", re: /^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/ },
      { kind: "func", re: /^\s*func\s+(?:\([^)]+\)\s+)?([A-Za-z_][\w]*)\s*\(/ },
      { kind: "const_fn", re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/ },
      { kind: "method", re: /^\s*(?:(?:public|private|protected|static|async|override|readonly)\s+){0,4}(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*\([^)]{0,240}\)\s*(?::\s*[^={}\r\n]{1,120})?\s*\{/ },
      { kind: "ps_fn", re: /^\s*function\s+([A-Za-z_-][\w-]*)/i },
      { kind: "mcp_tool", re: /^\s*server\.tool\(\s*["']([^"']+)["']/ }
    ];
    const skipNames = new Set(["if", "for", "while", "switch", "catch", "constructor", "return", "else", "try"]);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.length > 1500) continue;
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
      for (const p of patterns) {
        const m = line.match(p.re);
        if (m) {
          if (p.kind === "method" && skipNames.has(m[1])) break;
          if (items.length >= maxItems) {
            hitMaxItems = true;
            break;
          }
          items.push({ line: i + 1, kind: p.kind, text: line.trim().slice(0, 120) });
          break;
        }
      }
      if (hitMaxItems) break;
    }
  }

  const outLines = items.map((it) => `L${it.line} [${it.kind}] ${it.text}`);
  let outline = outLines.join("\n");
  let truncated = hitMaxItems;
  if (outline.length > maxChars) {
    outline = outline.slice(0, maxChars) + "\n... [outline truncated]";
    truncated = true;
  }

  return {
    filePath,
    totalLines: lines.length,
    symbolCount: items.length,
    truncated,
    outline: outline || "(no structural symbols detected; use read_file with line ranges)"
  };
}

const SYMBOL_SKIP_NAMES = new Set([
  "if", "for", "while", "switch", "catch", "return", "else", "try", "do", "with",
  "super", "new", "typeof", "await", "throw", "case", "yield", "foreach", "using", "lock", "fixed"
]);

const CS_NON_TYPE_PREFIXES = new Set([
  "return", "throw", "await", "new", "case", "else", "yield", "delete", "typeof",
  "sizeof", "nameof", "if", "for", "while", "switch", "catch", "foreach", "using",
  "lock", "fixed", "in", "is", "as", "var"
]);

function measureLineIndent(line) {
  let n = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === " ") n += 1;
    else if (ch === "\t") n += 4;
    else break;
  }
  return n;
}

function extractOutlineSymbolName(outlineLine) {
  const m = outlineLine.match(/^L\d+\s+\[([^\]]+)\]\s+(.*)$/);
  if (!m) return null;
  const kind = m[1];
  const text = m[2].trim();
  let nm = null;
  if (kind === "class") nm = text.match(/\bclass\s+([A-Za-z_$][\w$]*)/)?.[1];
  else if (kind === "interface") nm = text.match(/\b(?:interface|type|enum|struct|trait|record)\s+([A-Za-z_$][\w$]*)/)?.[1];
  else if (kind === "function") nm = text.match(/\bfunction\s*\*?\s+([A-Za-z_$][\w$]*)/)?.[1];
  else if (kind === "def") nm = text.match(/\bdef\s+([A-Za-z_][\w]*)/)?.[1];
  else if (kind === "func") nm = text.match(/\bfunc\s+(?:\([^)]+\)\s+)?([A-Za-z_][\w]*)/)?.[1];
  else if (kind === "const_fn") nm = text.match(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)/)?.[1];
  else if (kind === "method") nm = text.match(/(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*\(/)?.[1];
  else if (kind === "ps_fn") nm = text.match(/\bfunction\s+(?:[a-z]+:)?([A-Za-z_-][\w-]*)/i)?.[1];
  else if (kind === "mcp_tool") nm = text.match(/server\.tool\(\s*["']([^"']+)["']/)?.[1];
  else if (kind === "key") nm = text.match(/^([^:]+):/)?.[1]?.trim();
  else if (/^h[1-4]$/.test(kind)) nm = text.replace(/^#+\s+/, "").trim();
  return nm || null;
}

function collectSymbolDefinitions(lines, ext) {
  const isPy = ext === ".py" || ext === ".pyi" || ext === ".pyw";
  const isGo = ext === ".go";
  const isCs = ext === ".cs";
  const isPs = ext === ".ps1" || ext === ".psm1" || ext === ".psd1";
  const isJsLike = !isPy && !isGo && !isCs && !isPs;
  const defs = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > 1500) continue;
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (isPy || isPs) {
      if (trimmed.startsWith("#")) continue;
    } else if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) {
      continue;
    }

    if (isPy) {
      let m = line.match(/^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/);
      if (m) {
        defs.push({ name: m[1], kind: "def", lineIdx: i, priority: 10 });
        continue;
      }
      m = line.match(/^\s*class\s+([A-Za-z_][\w]*)\b/);
      if (m) {
        defs.push({ name: m[1], kind: "class", lineIdx: i, priority: 10 });
        continue;
      }
      continue;
    }

    if (isGo) {
      let m = line.match(/^\s*func\s+(?:\([^)]+\)\s+)?([A-Za-z_][\w]*)\s*(?:\[[^\]]+\])?\s*\(/);
      if (m) {
        defs.push({ name: m[1], kind: "func", lineIdx: i, priority: 10 });
        continue;
      }
      m = line.match(/^\s*type\s+([A-Za-z_][\w]*)\s+(?:struct|interface|\[|[A-Za-z_*=])/);
      if (m) {
        defs.push({ name: m[1], kind: "type", lineIdx: i, priority: 10 });
        continue;
      }
      continue;
    }

    if (isPs) {
      let m = line.match(/^\s*(?:function|filter|workflow)\s+(?:[A-Za-z]+:)?([A-Za-z_-][\w-]*)/i);
      if (m) {
        defs.push({ name: m[1], kind: "ps_fn", lineIdx: i, priority: 10 });
        continue;
      }
      m = line.match(/^\s*class\s+([A-Za-z_][\w]*)/i);
      if (m) {
        defs.push({ name: m[1], kind: "class", lineIdx: i, priority: 10 });
        continue;
      }
      continue;
    }

    if (isCs) {
      let m = line.match(/^\s*(?:(?:public|private|protected|internal|static|sealed|abstract|partial|readonly|ref|new|file|unsafe)\s+){0,6}(class|struct|interface|record|enum)\s+([A-Za-z_][\w]*)\b/);
      if (m) {
        defs.push({ name: m[2], kind: m[1], lineIdx: i, priority: 10 });
        continue;
      }
      m = line.match(/^\s*(?:(?:public|private|protected|internal|static|virtual|override|abstract|sealed|async|extern|unsafe|new|partial|readonly)\s+){0,6}([A-Za-z_][\w.]*(?:<[^<>\r\n]{1,60}>)?(?:\[\])*\??)\s+([A-Za-z_][\w]*)\s*(?:<[^<>\r\n]{1,60}>)?\s*\(/);
      if (m && !CS_NON_TYPE_PREFIXES.has(m[1]) && !SYMBOL_SKIP_NAMES.has(m[2])) {
        defs.push({ name: m[2], kind: "method", lineIdx: i, priority: 8 });
        continue;
      }
      continue;
    }

    // JS/TS and other brace-delimited languages (Java, Rust, C/C++)
    if (isJsLike) {
      let m = line.match(/^\s*server\.tool\(\s*["']([^"']+)["']/);
      if (m) {
        defs.push({ name: m[1], kind: "mcp_tool", lineIdx: i, priority: 11 });
        continue;
      }
      if (/^\s*server\.tool\(\s*$/.test(line) && i + 1 < lines.length) {
        const nextM = lines[i + 1].match(/^\s*["']([^"']+)["']\s*,?/);
        if (nextM) {
          defs.push({ name: nextM[1], kind: "mcp_tool", lineIdx: i, priority: 11 });
          continue;
        }
      }
      m = line.match(/^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:public\s+|private\s+|internal\s+)?class\s+([A-Za-z_$][\w$]*)\b/);
      if (m) {
        defs.push({ name: m[1], kind: "class", lineIdx: i, priority: 10 });
        continue;
      }
      m = line.match(/^\s*(?:export\s+)?(?:declare\s+)?(interface|type|enum|struct|trait)\s+([A-Za-z_$][\w$]*)\b/);
      if (m) {
        defs.push({ name: m[2], kind: m[1], lineIdx: i, priority: 10 });
        continue;
      }
      m = line.match(/^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)\s*(?:<[^<>\r\n]{1,80}>)?\s*\(/);
      if (m) {
        defs.push({ name: m[1], kind: "function", lineIdx: i, priority: 10 });
        continue;
      }
      m = line.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]*)\s*(?:<[^<>\r\n]{1,80}>)?\s*\(/);
      if (m) {
        defs.push({ name: m[1], kind: "function", lineIdx: i, priority: 10 });
        continue;
      }
      m = line.match(/^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:\s*[^=\r\n]{1,120})?\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::\s*[^=\r\n]{1,120})?\s*=>|[A-Za-z_$][\w$]*\s*=>)/);
      if (m) {
        defs.push({ name: m[1], kind: "const_fn", lineIdx: i, priority: 9 });
        continue;
      }
      m = line.match(/^\s*(?:(?:public|private|protected|static|async|override|readonly|abstract|declare)\s+){0,4}(?:get\s+|set\s+)?\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^<>\r\n]{1,80}>)?\s*\([^)]{0,240}\)\s*(?::\s*[^={}\r\n]{1,120})?\s*\{/);
      if (m && !SYMBOL_SKIP_NAMES.has(m[1])) {
        defs.push({ name: m[1], kind: "method", lineIdx: i, priority: 8 });
        continue;
      }
      // Multi-line JS/TS class method header: `async foo(\n  a,\n  b\n) {`
      m = line.match(/^\s*(?:(?:public|private|protected|static|async|override|readonly)\s+){0,4}(?:get\s+|set\s+)?\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^<>\r\n]{1,80}>)?\s*\([^)]*$/);
      if (m && !SYMBOL_SKIP_NAMES.has(m[1]) && !/[=;]/.test(line.slice(0, line.indexOf("(")))) {
        let looksLikeMethod = false;
        for (let k = i + 1; k < Math.min(lines.length, i + 12); k++) {
          if (/\)\s*(?::\s*[^={}\r\n]{1,120})?\s*\{/.test(lines[k])) {
            looksLikeMethod = true;
            break;
          }
          if (/[;{}]/.test(lines[k])) break;
        }
        if (looksLikeMethod) {
          defs.push({ name: m[1], kind: "method", lineIdx: i, priority: 8 });
          continue;
        }
      }
      // General const/let/var declarations (lower priority than explicit fn/class/method)
      m = line.match(/^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:\s*[^=\r\n]{1,120})?\s*=/);
      if (m) {
        defs.push({ name: m[1], kind: "const", lineIdx: i, priority: 5 });
        continue;
      }
    }
  }

  return defs;
}

function scanPythonBlock(lines, defLineIdx) {
  // Include contiguous @decorator lines directly above def/class (including multi-line decorators)
  let startIdx = defLineIdx;
  while (startIdx > 0) {
    const prevTrim = lines[startIdx - 1].trim();
    if (prevTrim.startsWith("@")) {
      startIdx--;
      continue;
    }
    if (prevTrim.endsWith(")")) {
      // Check if closing a multi-line @decorator(...)
      let depth = 0;
      let foundDec = -1;
      for (let k = startIdx - 1; k >= Math.max(0, startIdx - 20); k--) {
        const ln = lines[k];
        for (let c = ln.length - 1; c >= 0; c--) {
          if (ln[c] === ")") depth++;
          else if (ln[c] === "(") depth--;
        }
        if (depth <= 0) {
          if (ln.trim().startsWith("@")) foundDec = k;
          break;
        }
      }
      if (foundDec >= 0) {
        startIdx = foundDec;
        continue;
      }
    }
    break;
  }

  const defIndent = measureLineIndent(lines[defLineIdx]);
  // Advance past multi-line header until ":" at paren/bracket depth 0
  let parenDepth = 0;
  let headerEndIdx = defLineIdx;
  let sawHeaderColon = false;
  for (let i = defLineIdx; i < Math.min(lines.length, defLineIdx + 25); i++) {
    const ln = lines[i];
    let inStr = null;
    let lastHeaderColon = -1;
    let commentStart = ln.length;
    for (let c = 0; c < ln.length; c++) {
      const ch = ln[c];
      if (inStr) {
        if (ch === "\\") { c++; continue; }
        if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === "#") { commentStart = c; break; }
      if (ch === "'" || ch === '"') { inStr = ch; continue; }
      if (ch === "(" || ch === "[" || ch === "{") parenDepth++;
      else if (ch === ")" || ch === "]" || ch === "}") parenDepth = Math.max(0, parenDepth - 1);
      else if (ch === ":" && parenDepth === 0) {
        headerEndIdx = i;
        sawHeaderColon = true;
        lastHeaderColon = c;
      }
    }
    if (sawHeaderColon && parenDepth === 0 && lastHeaderColon >= 0) {
      // Check for single-line suite like `def foo(prefix="#"): return 1`
      const afterColon = ln.slice(lastHeaderColon + 1, commentStart).trim();
      if (afterColon.length > 0) {
        return { blockStartIdx: startIdx, blockEndIdx: i };
      }
      break;
    }
  }

  let endIdx = headerEndIdx;
  let tripleQuote = null;
  for (let i = headerEndIdx + 1; i < lines.length; i++) {
    const ln = lines[i];
    const trimmed = ln.trim();
    if (!tripleQuote) {
      if (!trimmed || trimmed.startsWith("#")) {
        // Keep blank/comment lines provisionally; trim trailing ones below
        continue;
      }
      if (measureLineIndent(ln) <= defIndent) {
        break;
      }
      endIdx = i;
    } else {
      endIdx = i;
    }
    // Track triple-quoted strings (""" or ''')
    for (let c = 0; c < ln.length; c++) {
      const ch = ln[c];
      if (tripleQuote) {
        if (ch === "\\") { c++; continue; }
        if (ln.startsWith(tripleQuote, c)) {
          tripleQuote = null;
          c += 2;
        }
      } else {
        if (ch === "#") break;
        if (ln.startsWith('"""', c)) { tripleQuote = '"""'; c += 2; continue; }
        if (ln.startsWith("'''", c)) { tripleQuote = "'''"; c += 2; continue; }
        if (ch === "'" || ch === '"') {
          const q = ch;
          c++;
          while (c < ln.length) {
            if (ln[c] === "\\") { c += 2; continue; }
            if (ln[c] === q) break;
            c++;
          }
        }
      }
    }
  }

  return { blockStartIdx: startIdx, blockEndIdx: endIdx };
}

function scanDelimitedBlock(lines, defLineIdx, { ext = "", targetDelimiter = "brace" } = {}) {
  const isPs = ext === ".ps1" || ext === ".psm1" || ext === ".psd1";
  const isGo = ext === ".go";
  const isCs = ext === ".cs";
  const isJsLike = !isPs && !isGo && !isCs;
  const openCh = targetDelimiter === "paren" ? "(" : "{";
  const closeCh = targetDelimiter === "paren" ? ")" : "}";

  let depth = 0;
  let auxParenDepth = 0;
  let sawOpen = false;
  let inBlockComment = false;
  let inString = null; // "'", '"', '`', '@"'
  const templateBraceStack = []; // tracks brace depth inside JS `${...}` interpolations
  const maxSignatureLines = 15;
  const maxFallbackLines = 30;
  let hitSemicolonBeforeOpen = -1;

  for (let i = defLineIdx; i < lines.length; i++) {
    const ln = lines[i];
    let lastCodeChar = "";
    let lastWord = "";
    let sawSpaceAfterWord = false;

    for (let c = 0; c < ln.length; c++) {
      const ch = ln[c];
      const next = ln[c + 1] || "";

      if (inBlockComment) {
        if (isPs) {
          if (ch === "#" && next === ">") { inBlockComment = false; c++; }
        } else if (ch === "*" && next === "/") {
          inBlockComment = false;
          c++;
        }
        continue;
      }

      if (inString) {
        if (inString === '@"') {
          if (ch === '"' && next === '"') { c++; continue; }
          if (ch === '"') inString = null;
          continue;
        }
        if (inString === "`" && isGo) {
          if (ch === "`") inString = null;
          continue;
        }
        if (isPs) {
          if (inString === "'" && ch === "'" && next === "'") { c++; continue; }
          if (inString === '"' && ch === "`") { c++; continue; }
          if (ch === inString) inString = null;
          continue;
        }
        if (ch === "\\") { c++; continue; }
        if (inString === "`" && isJsLike && ch === "$" && next === "{") {
          templateBraceStack.push(0);
          inString = null;
          c++;
          lastCodeChar = "{";
          lastWord = "";
          continue;
        }
        if (ch === inString) {
          inString = null;
        }
        continue;
      }

      // Comments
      if (isPs) {
        if (ch === "<" && next === "#") { inBlockComment = true; c++; continue; }
        if (ch === "#") break;
      } else {
        if (ch === "/" && next === "/") break;
        if (ch === "/" && next === "*") { inBlockComment = true; c++; continue; }
      }

      // JS/TS regex literal skipper (single-line only)
      if (isJsLike && ch === "/" && next !== "/" && next !== "*") {
        const regexStartAllowed =
          !lastCodeChar ||
          "([,{;:=!&|?+-*%^~<>".includes(lastCodeChar) ||
          /^(?:return|case|throw|typeof|in|of|yield|await|void|delete|else)$/.test(lastWord);
        if (regexStartAllowed) {
          let inCls = false;
          let k = c + 1;
          let closed = false;
          while (k < ln.length) {
            const rc = ln[k];
            if (rc === "\\") { k += 2; continue; }
            if (rc === "[") { inCls = true; k++; continue; }
            if (rc === "]") { inCls = false; k++; continue; }
            if (rc === "/" && !inCls) { closed = true; break; }
            k++;
          }
          if (closed) {
            c = k;
            lastCodeChar = "/";
            lastWord = "";
            continue;
          }
        }
      }

      // Strings
      if (isCs && ch === "@" && next === '"') {
        inString = '@"';
        c++;
        continue;
      }
      if (ch === "'" || ch === '"' || (!isPs && !isCs && ch === "`")) {
        inString = ch;
        lastCodeChar = ch;
        lastWord = "";
        continue;
      }

      // Handle JS `${...}` interpolation brace balance separately from outer block braces
      if (templateBraceStack.length > 0) {
        if (ch === "{") {
          templateBraceStack[templateBraceStack.length - 1]++;
          lastCodeChar = ch;
          lastWord = "";
          continue;
        }
        if (ch === "}") {
          const top = templateBraceStack[templateBraceStack.length - 1];
          if (top === 0) {
            templateBraceStack.pop();
            inString = "`";
            continue;
          }
          templateBraceStack[templateBraceStack.length - 1] = top - 1;
          lastCodeChar = ch;
          lastWord = "";
          continue;
        }
      }

      if (targetDelimiter === "brace") {
        if (ch === "(" || ch === "[") auxParenDepth++;
        else if (ch === ")" || ch === "]") auxParenDepth = Math.max(0, auxParenDepth - 1);
      }

      if (ch === openCh && (sawOpen || targetDelimiter !== "brace" || auxParenDepth === 0)) {
        depth++;
        sawOpen = true;
      } else if (ch === closeCh && sawOpen) {
        depth--;
        if (depth === 0) {
          // Handle TS inline object return types like `function foo(): { ok: boolean } {`
          const tail = ln.slice(c + 1).trim();
          if (targetDelimiter === "brace" && tail.startsWith("{")) {
            sawOpen = false;
          } else {
            return { blockStartIdx: defLineIdx, blockEndIdx: i };
          }
        }
      } else if (!sawOpen && targetDelimiter === "brace" && ch === ";" && auxParenDepth === 0) {
        hitSemicolonBeforeOpen = i;
        break;
      }

      if (/[A-Za-z0-9_$]/.test(ch)) {
        lastWord = sawSpaceAfterWord ? ch : (lastWord + ch);
        sawSpaceAfterWord = false;
        lastCodeChar = ch;
      } else if (!/\s/.test(ch)) {
        lastWord = "";
        sawSpaceAfterWord = false;
        lastCodeChar = ch;
      } else if (lastWord) {
        sawSpaceAfterWord = true;
      }
    }

    if (hitSemicolonBeforeOpen >= 0) {
      return { blockStartIdx: defLineIdx, blockEndIdx: hitSemicolonBeforeOpen };
    }
    if (!sawOpen && i - defLineIdx >= maxSignatureLines) {
      break;
    }
    // Single-line strings (non-backtick, non-verbatim) cannot span lines in JS/Go/C#
    if (inString === "'" || inString === '"') {
      inString = null;
    }
  }

  // Fallback for declarations without `{` (e.g. `const x = ...;` or `type Foo = ...`):
  // capture through semicolon, blank line, or up to 30 lines
  let endIdx = defLineIdx;
  const limit = Math.min(lines.length - 1, defLineIdx + maxFallbackLines - 1);
  for (let i = defLineIdx; i <= limit; i++) {
    const trimmed = lines[i].trim();
    if (i > defLineIdx && trimmed === "") {
      endIdx = i - 1;
      break;
    }
    endIdx = i;
    if (trimmed.endsWith(";")) break;
  }
  return { blockStartIdx: defLineIdx, blockEndIdx: endIdx };
}

export function findSymbolRangeSafe(filePath, symbol, { maxLines = 220, contextBefore = 2 } = {}) {
  const st = fs.statSync(filePath);
  if (!st.isFile()) throw new Error(`Not a regular file: ${filePath}`);
  if (st.size > 5 * 1024 * 1024) {
    throw new Error(`File too large for symbol lookup (${(st.size / (1024 * 1024)).toFixed(1)} MB > 5 MB limit). Use read_file with line ranges.`);
  }
  const target = String(symbol || "").trim();
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  const lines = raw.length === 0 ? [] : raw.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const totalLines = lines.length;
  const ext = path.extname(filePath).toLowerCase();

  const defs = collectSymbolDefinitions(lines, ext);
  const exactMatches = target ? defs.filter((d) => d.name === target) : [];
  const ciMatches = (!exactMatches.length && target)
    ? defs.filter((d) => d.name.toLowerCase() === target.toLowerCase())
    : [];
  const matched = (exactMatches.length ? exactMatches : ciMatches)
    .slice()
    .sort((a, b) => (b.priority - a.priority) || (a.lineIdx - b.lineIdx));

  if (matched.length === 0) {
    const seen = new Set();
    const allNames = [];
    try {
      const outlineRes = codeOutlineSafe(filePath, { maxItems: 120, maxChars: 24000 });
      if (outlineRes && typeof outlineRes.outline === "string" && !outlineRes.outline.startsWith("(no structural")) {
        for (const ln of outlineRes.outline.split(/\r?\n/)) {
          const nm = extractOutlineSymbolName(ln);
          if (nm && !seen.has(nm)) {
            seen.add(nm);
            allNames.push(nm);
          }
        }
      }
    } catch {}
    for (const d of defs) {
      if (d.name && !seen.has(d.name)) {
        seen.add(d.name);
        allNames.push(d.name);
      }
    }
    const qLower = target.toLowerCase();
    const ranked = qLower
      ? [
          ...allNames.filter((n) => n.toLowerCase().includes(qLower)),
          ...allNames.filter((n) => !n.toLowerCase().includes(qLower))
        ]
      : allNames;
    return {
      found: false,
      symbol: target,
      suggestions: ranked.slice(0, 15)
    };
  }

  const primary = matched[0];
  const isPy = ext === ".py" || ext === ".pyi" || ext === ".pyw";
  const span = isPy
    ? scanPythonBlock(lines, primary.lineIdx)
    : scanDelimitedBlock(lines, primary.lineIdx, {
        ext,
        targetDelimiter: primary.kind === "mcp_tool" ? "paren" : "brace"
      });

  const ctxBefore = Math.max(0, Number(contextBefore) || 0);
  const cap = Math.max(1, Number(maxLines) || 220);
  const blockStartLine = span.blockStartIdx + 1;
  const startLine = Math.max(1, blockStartLine - ctxBefore);
  let endLine = Math.min(totalLines, Math.max(blockStartLine, span.blockEndIdx + 1));
  let truncatedBlock = false;
  if (endLine - startLine + 1 > cap) {
    endLine = startLine + cap - 1;
    truncatedBlock = true;
  }

  return {
    found: true,
    symbol: primary.name,
    kind: primary.kind,
    startLine,
    endLine,
    totalLines,
    truncatedBlock,
    otherMatches: matched.slice(1, 11).map((m) => ({
      symbol: m.name,
      kind: m.kind,
      line: m.lineIdx + 1
    }))
  };
}

export function batchOutlineSafe(filePaths, resolvePathSafe, { maxItemsPerFile = 60, maxTotalChars = 16000 } = {}) {
  const prepared = [];
  for (const rawPath of filePaths) {
    try {
      const resolved = resolvePathSafe(rawPath);
      const res = codeOutlineSafe(resolved, { maxItems: maxItemsPerFile, maxChars: maxTotalChars });
      prepared.push({ ok: true, res });
    } catch (err) {
      prepared.push({ ok: false, filePath: rawPath, error: err?.message || String(err) });
    }
  }

  // Max-min fair water-filling quota via shared allocateFairQuotas
  const okEntries = prepared.filter((p) => p.ok);
  const grants = allocateFairQuotas(
    okEntries.map((p) => (p.res.outline || "").length),
    maxTotalChars
  );
  const allocations = new Map();
  okEntries.forEach((p, idx) => allocations.set(p, grants[idx]));

  let usedChars = 0;
  let truncatedCount = 0;
  const suffix = "\n... [fair-quota outline truncated]";
  const results = prepared.map((p) => {
    if (!p.ok) return { filePath: p.filePath, ok: false, error: p.error };
    const quota = allocations.get(p) ?? 0;
    let outline = p.res.outline || "";
    let truncated = Boolean(p.res.truncated);
    if (outline.length > quota) {
      truncated = true;
      if (quota <= suffix.length) {
        outline = outline.slice(0, Math.max(0, quota));
      } else {
        const sliceLimit = quota - suffix.length;
        let cut = outline.slice(0, sliceLimit);
        const lastNl = cut.lastIndexOf("\n");
        if (lastNl > Math.floor(sliceLimit * 0.7)) cut = cut.slice(0, lastNl);
        outline = `${cut}${suffix}`;
        if (outline.length > quota) outline = outline.slice(0, quota);
      }
    }
    if (truncated) truncatedCount++;
    usedChars += outline.length;
    return { ok: true, ...p.res, truncated, outline };
  });

  return { count: results.length, usedChars, maxTotalChars, truncatedCount, results };
}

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
    try {
      const rootDir = resolvePathSafe(q.rootDir);
      let data;
      if (q.kind === "grep") {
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
      } else if (q.kind === "find") {
        data = await findFilesSmartAsync({
          rgPath,
          rootDir,
          pattern: q.pattern || "*",
          maxResults: q.maxResults || 60,
          isSensitivePath
        });
      } else if (q.kind === "git") {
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
        throw new Error(`Unsupported batch_search kind: ${q.kind}`);
      }
      const rawSize = JSON.stringify({ kind: q.kind, ok: true, ...data }).length;
      return { ok: true, kind: q.kind, data, rawSize };
    } catch (err) {
      const rawErr = String(err?.message || err || "Unknown error").replace(/\s+/g, " ").trim();
      const shortErr = rawErr.length > 500 ? rawErr.slice(0, 500) + "... [truncated]" : rawErr;
      const errObj = { kind: q.kind, ok: false, error: shortErr };
      return { ok: false, kind: q.kind, errObj, rawSize: JSON.stringify(errObj).length };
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
