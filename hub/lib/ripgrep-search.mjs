import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { killProcessTreeBestEffort } from "./exec-utils.mjs";
import { findLocalBinary } from "./winget-bins.mjs";
import { assertSafeRegex } from "../security-core.mjs";
import { DEFAULT_EXCLUDES, isExcludedDirName, shouldSkipHubAuditFile, normalizeGlobPattern, makeSensitiveCheck, grepSearchSafe } from "./file-search.mjs";

// ---- Ripgrep fast path (supports contextLines > 0 via -C, sync + async streaming with early kill) ----
let RG_PATH_CACHE;
export function resolveRipgrepPath(configured = "") {
  if (configured && fs.existsSync(configured)) return configured;
  if (RG_PATH_CACHE !== undefined) return RG_PATH_CACHE;
  const localFast = findLocalBinary(process.platform === "win32" ? ["rg.exe", "rg"] : ["rg"]);
  if (localFast) {
    RG_PATH_CACHE = localFast;
    return RG_PATH_CACHE;
  }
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

function buildRipgrepArgs({ query, isRegex, caseSensitive, fileGlob, maxResults, excludeDirs, contextLines, filesOnly, includeIgnored = false }) {
  const ctx = filesOnly ? 0 : Math.max(0, Math.min(5, Number(contextLines) || 0));
  const args = [
    "--no-heading",
    "--color", "never",
    "--hidden",
    "--null",
    "--encoding", "auto",
    "--max-filesize", "2M",
    "--max-columns", "400",
    "--max-columns-preview"
  ];
  if (includeIgnored) args.push("--no-ignore");
  else args.push("--no-require-git");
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
  includeIgnored = false,
  maxScanMs = 15000,
  isSensitivePath = null
}) {
  if (!rgPath || !fs.existsSync(rootDir)) return null;
  if (typeof query !== "string" || query.length === 0) return null;
  if (isRegex) assertSafeRegex(query);
  const sensitiveCheck = makeSensitiveCheck(isSensitivePath);
  const { args, ctx } = buildRipgrepArgs({ query, isRegex, caseSensitive, fileGlob, maxResults, excludeDirs, contextLines, filesOnly, includeIgnored });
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
  includeIgnored = false,
  maxScanMs = 15000,
  isSensitivePath = null
}) {
  if (!rgPath || !fs.existsSync(rootDir)) return null;
  if (typeof query !== "string" || query.length === 0) return null;
  if (isRegex) assertSafeRegex(query);
  const sensitiveCheck = makeSensitiveCheck(isSensitivePath);
  const { args, ctx } = buildRipgrepArgs({ query, isRegex, caseSensitive, fileGlob, maxResults, excludeDirs, contextLines, filesOnly, includeIgnored });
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
  includeIgnored = false,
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
        includeIgnored,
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
        includeIgnored,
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
