import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import * as localTools from "../local-tools.mjs";
import { atomicWriteFilePreserveMode, readAndVerifyEditBackup } from "../lib/exec-utils.mjs";
import { compactCommandOutput } from "../lib/output-compactor.mjs";

function normalizeProxyUrl(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return trimmed;
  return `http://${trimmed}`;
}

export function parseWindowsSystemProxyOutput(regStdout) {
  const text = String(regStdout || "");
  if (!/ProxyEnable\s+REG_DWORD\s+0x0*1\b/i.test(text)) return null;
  const serverMatch = text.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
  if (!serverMatch) return null;
  const rawServer = serverMatch[1].trim();
  if (!rawServer) return null;

  let httpUrl = null;
  let httpsUrl = null;
  if (rawServer.includes("=")) {
    for (const part of rawServer.split(";")) {
      const idx = part.indexOf("=");
      if (idx <= 0) continue;
      const proto = part.slice(0, idx).trim().toLowerCase();
      const val = normalizeProxyUrl(part.slice(idx + 1));
      if (!val) continue;
      if (proto === "http") httpUrl = val;
      else if (proto === "https") httpsUrl = val;
      else if ((proto === "socks" || proto === "socks5") && !httpsUrl) {
        const socksVal = val.replace(/^http:\/\//i, "socks5://");
        httpUrl = httpUrl || socksVal;
        httpsUrl = socksVal;
      }
    }
    if (!httpsUrl && httpUrl) httpsUrl = httpUrl;
    if (!httpUrl && httpsUrl) httpUrl = httpsUrl;
  } else {
    const unified = normalizeProxyUrl(rawServer);
    httpUrl = unified;
    httpsUrl = unified;
  }

  if (!httpUrl && !httpsUrl) return null;
  return { http: httpUrl || httpsUrl, https: httpsUrl || httpUrl };
}

async function resolveGitNetworkProxyEnv(baseEnv, repoDir, execFileAsync) {
  if (
    baseEnv.HTTPS_PROXY || baseEnv.https_proxy ||
    baseEnv.HTTP_PROXY || baseEnv.http_proxy ||
    baseEnv.ALL_PROXY || baseEnv.all_proxy
  ) {
    return { env: baseEnv, proxySource: "env" };
  }

  // Respect explicit git http.proxy / https.proxy config if already set
  for (const key of ["https.proxy", "http.proxy"]) {
    try {
      const cfgRes = await execFileAsync("git", ["config", "--get", key], {
        cwd: repoDir,
        timeout: 3000,
        env: baseEnv
      });
      if (String(cfgRes?.stdout || "").trim()) {
        return { env: baseEnv, proxySource: "git-config" };
      }
    } catch {
      // Key not set -> continue checking system proxy
    }
  }

  if (process.platform === "win32") {
    try {
      const regRes = await execFileAsync(
        "reg",
        ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
        { timeout: 3000, windowsHide: true }
      );
      const parsed = parseWindowsSystemProxyOutput(regRes?.stdout);
      if (parsed) {
        return {
          env: {
            ...baseEnv,
            HTTP_PROXY: parsed.http,
            HTTPS_PROXY: parsed.https,
            http_proxy: parsed.http,
            https_proxy: parsed.https
          },
          proxySource: "wininet",
          proxy: parsed.https
        };
      }
    } catch {
      // Ignore registry read errors and fall back to direct connection
    }
  }

  return { env: baseEnv, proxySource: "none" };
}

export function readTailLinesSafe(filePath, tailLines, maxWindowBytes = 512 * 1024) {
  const st = fs.statSync(filePath);
  if (st.size === 0) return [];
  const readBytes = Math.min(st.size, maxWindowBytes);
  const startPos = st.size - readBytes;
  const buf = Buffer.alloc(readBytes);
  const fd = fs.openSync(filePath, "r");
  let bytesRead = 0;
  try {
    bytesRead = fs.readSync(fd, buf, 0, readBytes, startPos);
  } finally {
    fs.closeSync(fd);
  }
  let text = buf.subarray(0, bytesRead).toString("utf8");
  if (startPos > 0) {
    const firstNl = text.indexOf("\n");
    if (firstNl >= 0) text = text.slice(firstNl + 1);
  }
  return text.trim().split(/\r?\n/).filter(Boolean).slice(-tailLines);
}

export function readFileLineRangeSafe(filePath, startLine, endLine, maxFullReadBytes = 10 * 1024 * 1024) {
  const st = fs.statSync(filePath);
  if (!st.isFile()) {
    throw new Error(`Path is not a regular file: ${filePath}`);
  }
  const s = Number(startLine);
  const eRaw = endLine !== undefined && endLine !== null ? Number(endLine) : (s + 249);
  if (!Number.isInteger(s) || s < 1) {
    throw new Error(`Invalid line range: startLine (${startLine}) must be an integer >= 1.`);
  }
  if (!Number.isInteger(eRaw) || eRaw < 1) {
    throw new Error(`Invalid line range: endLine (${endLine}) must be an integer >= 1.`);
  }
  if (eRaw < s) {
    throw new Error(`Invalid line range: endLine (${eRaw}) is less than startLine (${s}).`);
  }
  if (st.size <= maxFullReadBytes) {
    if (st.size === 0) {
      if (s > 1) {
        throw new Error(`Line range out of bounds: startLine (${s}) exceeds file length (0 lines).`);
      }
      return { startLine: 1, endLine: 0, totalLines: 0, totalLinesExact: true, lines: [] };
    }
    const allLines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
    if (allLines.length > 1 && allLines[allLines.length - 1] === "") allLines.pop();
    if (s > allLines.length) {
      throw new Error(`Line range out of bounds: startLine (${s}) exceeds file length (${allLines.length} lines).`);
    }
    const e = Math.min(allLines.length, eRaw);
    return {
      startLine: s,
      endLine: e,
      totalLines: allLines.length,
      totalLinesExact: true,
      lines: allLines.slice(s - 1, e)
    };
  }
  const e = eRaw;
  const collected = [];
  const decoder = new StringDecoder("utf8");
  const CHUNK = 256 * 1024;
  const MAX_SCAN_BYTES = 16 * 1024 * 1024;
  const buf = Buffer.allocUnsafe(CHUNK);
  let pos = 0;
  let lineNo = 1;
  let leftover = "";
  let hitScanLimit = false;
  const fd = fs.openSync(filePath, "r");
  try {
    while (pos < st.size && lineNo <= e) {
      if (pos >= MAX_SCAN_BYTES) {
        hitScanLimit = true;
        break;
      }
      const n = fs.readSync(fd, buf, 0, Math.min(CHUNK, st.size - pos), pos);
      if (n <= 0) break;
      pos += n;
      const chunkStr = leftover + decoder.write(buf.subarray(0, n));
      const parts = chunkStr.split(/\r?\n/);
      leftover = parts.pop() || "";
      for (const ln of parts) {
        if (lineNo >= s && lineNo <= e) collected.push(ln);
        lineNo++;
        if (lineNo > e) break;
      }
    }
    if (pos >= st.size) leftover += decoder.end();
    if (!hitScanLimit && pos >= st.size && leftover.length > 0 && lineNo >= s && lineNo <= e) {
      collected.push(leftover);
      lineNo++;
    }
  } finally {
    fs.closeSync(fd);
  }
  if (!hitScanLimit && s > lineNo - 1) {
    throw new Error(`Line range out of bounds: startLine (${s}) exceeds file length (${lineNo - 1} lines).`);
  }
  if (hitScanLimit && collected.length === 0) {
    return {
      startLine: s,
      endLine: 0,
      totalLines: `>${lineNo - 1} (file ${(st.size / (1024 * 1024)).toFixed(1)}MB; startLine ${s} lies beyond 16MB scan cap — use grep_search or run_shell)`,
      totalLinesExact: false,
      lines: []
    };
  }
  return {
    startLine: s,
    endLine: Math.min(e, s + Math.max(0, collected.length - 1)),
    totalLines: hitScanLimit ? `>${lineNo - 1} (file ${(st.size / (1024 * 1024)).toFixed(1)}MB; scan capped at 16MB)` : lineNo - 1,
    totalLinesExact: false,
    lines: collected
  };
}

function buildFallbackCompactDiff(beforeText, afterText, filePath, maxChars = 6000) {
  if (typeof localTools.buildCompactUnifiedDiff === "function") {
    try {
      return localTools.buildCompactUnifiedDiff(beforeText, afterText, { filePath, maxChars });
    } catch {}
  }
  if (beforeText === afterText) return "";
  const a = String(beforeText || "").split(/\r?\n/);
  const b = String(afterText || "").split(/\r?\n/);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < (a.length - prefix) &&
    suffix < (b.length - prefix) &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }
  const ctx = 2;
  const startA = Math.max(0, prefix - ctx);
  const endA = Math.min(a.length, a.length - suffix + ctx);
  const startB = Math.max(0, prefix - ctx);
  const endB = Math.min(b.length, b.length - suffix + ctx);
  const lines = [
    `--- a/${path.basename(filePath || "file")}`,
    `+++ b/${path.basename(filePath || "file")}`,
    `@@ -${startA + 1},${Math.max(0, endA - startA)} +${startB + 1},${Math.max(0, endB - startB)} @@`
  ];
  for (let i = startA; i < prefix; i++) lines.push(` ${a[i]}`);
  for (let i = prefix; i < a.length - suffix; i++) lines.push(`-${a[i]}`);
  for (let i = prefix; i < b.length - suffix; i++) lines.push(`+${b[i]}`);
  for (let i = a.length - suffix; i < endA; i++) lines.push(` ${a[i]}`);
  const out = lines.join("\n");
  return out.length > maxChars ? `${out.slice(0, maxChars)}\n...[diff truncated at ${maxChars} chars]` : out;
}

function truncateTextCap(str, cap) {
  const s = String(str || "").trim();
  if (s.length <= cap) return s;
  return `${s.slice(0, cap)}\n...[truncated at ${cap} chars]`;
}

const LIST_DIR_SCHEMA = {
  dirPath: z.string().describe("Absolute directory path"),
  maxEntries: z.number().int().min(1).max(300).optional().default(100)
};

const READ_FILE_SCHEMA = {
  filePath: z.string().describe("Absolute file path"),
  startLine: z.number().int().min(1).optional().default(1),
  endLine: z.number().int().min(1).optional().describe("Inclusive end line (default startLine+249)"),
  symbol: z.string().optional().describe("Function/class/method name to jump directly to its definition block")
};

const WRITE_FILE_SCHEMA = {
  filePath: z.string().describe("Absolute file path"),
  content: z.string().describe("Full UTF-8 content"),
  append: z.boolean().optional().default(false),
  idempotencyKey: z.string().optional().describe("Optional deduplication key")
};

const RUN_SHELL_SCHEMA = {
  command: z.string().describe("PowerShell command"),
  cwd: z.string().optional().describe("Working directory"),
  asyncMode: z.boolean().optional().default(false),
  timeoutSec: z.number().int().min(5).max(60).optional().default(30),
  asyncTimeoutSec: z.number().int().min(0).max(3600).optional().default(0),
  compact: z.boolean().optional().describe("RTK output compaction: strip ANSI & fold verbose passing lines (auto on >2.5KB noisy output)")
};

const RUN_SCRIPT_SCHEMA = {
  runtime: z.enum(["node", "python"]),
  code: z.string().min(1).describe("UTF-8 script source"),
  args: z.array(z.string()).optional().default([]),
  cwd: z.string().optional(),
  esm: z.boolean().optional().default(false).describe("Node ES module (.mjs)"),
  asyncMode: z.boolean().optional().default(false),
  timeoutSec: z.number().int().min(5).max(120).optional().default(30),
  compact: z.boolean().optional().describe("RTK output compaction (auto on >2.5KB noisy output)")
};

const EDIT_FILE_SCHEMA = {
  filePath: z.string().describe("Absolute file path"),
  target: z.string().describe("Text block to replace"),
  replacement: z.string().describe("Replacement text"),
  replaceAll: z.boolean().optional().default(false),
  dryRun: z.boolean().optional().default(false),
  fuzzyMatch: z.boolean().optional().default(true).describe("Allow unique trimmed-whitespace match"),
  returnDiff: z.boolean().optional().default(false),
  expectedSha256: z.string().optional(),
  idempotencyKey: z.string().optional(),
  verifyCommand: z.string().optional().describe("Optional post-edit check command (uses warm shell pool)"),
  verifyCwd: z.string().optional(),
  verifyTimeoutSec: z.number().int().min(5).max(55).optional().default(25),
  rollbackOnFail: z.boolean().optional().default(false)
};

const FIND_FILES_SCHEMA = {
  rootDir: z.string().describe("Absolute root directory"),
  pattern: z.string().optional().default("*").describe("Wildcard pattern (* and ?)"),
  maxResults: z.number().int().min(1).max(300).optional().default(100),
  excludeDirs: z.array(z.string()).optional().default([])
};

const GREP_SEARCH_SCHEMA = {
  rootDir: z.string().describe("Absolute root directory"),
  query: z.string().describe("Text or regex pattern"),
  isRegex: z.boolean().optional(),
  caseSensitive: z.boolean().optional().default(false),
  fileGlob: z.string().optional().default("*"),
  maxResults: z.number().int().min(1).max(200).optional().default(80),
  excludeDirs: z.array(z.string()).optional().default([]),
  contextLines: z.number().int().min(0).max(5).optional().default(0),
  filesOnly: z.boolean().optional().default(false)
};

const GIT_INSPECT_SCHEMA = {
  repoDir: z.string().describe("Absolute git repo path"),
  mode: z.enum(["status", "diff_stat", "diff", "log", "bootstrap"]).optional().default("status"),
  filePath: z.string().optional().describe("Relative file path for mode='diff'"),
  limit: z.number().int().min(1).max(50).optional().default(10)
};

const CODE_OUTLINE_SCHEMA = {
  filePath: z.string().describe("Absolute file path"),
  maxItems: z.number().int().min(10).max(500).optional().default(200)
};

const BATCH_READ_SCHEMA = {
  items: z.array(z.object({
    filePath: z.string().describe("Absolute file path"),
    startLine: z.number().int().min(1).optional().default(1),
    endLine: z.number().int().min(1).optional()
  })).min(1).max(10),
  maxTotalChars: z.number().int().min(1000).max(32000).optional().default(16000)
};

const BATCH_EDIT_SCHEMA = {
  edits: z.array(z.object({
    filePath: z.string().describe("Absolute file path"),
    target: z.string().describe("Text block to replace"),
    replacement: z.string().describe("Replacement text"),
    replaceAll: z.boolean().optional().default(false),
    fuzzyMatch: z.boolean().optional().default(true),
    expectedSha256: z.string().optional()
  })).min(1).max(20),
  dryRun: z.boolean().optional().default(false),
  returnDiff: z.boolean().optional().default(false),
  rollbackOnFail: z.boolean().optional().default(false),
  verify: z.object({
    command: z.string().describe("Post-edit verification command"),
    cwd: z.string().optional(),
    timeoutSec: z.number().int().min(5).max(55).optional().default(30)
  }).optional()
};

const GIT_ACTION_SCHEMA = {
  repoDir: z.string().describe("Absolute git repo path"),
  action: z.enum(["add", "commit", "push", "pull", "stash", "checkout", "branch"]),
  paths: z.array(z.string()).optional(),
  message: z.string().optional(),
  remote: z.string().optional().default("origin"),
  branchName: z.string().optional(),
  extraArgs: z.array(z.string()).optional().default([])
};

const PROJECT_DIAGNOSTICS_SCHEMA = {
  projectDir: z.string().describe("Absolute project root"),
  kind: z.enum(["auto", "tsc", "eslint", "node_syntax"]).optional().default("auto"),
  timeoutSec: z.number().int().min(5).max(55).optional().default(45)
};

const BATCH_OUTLINE_SCHEMA = {
  filePaths: z.array(z.string()).min(1).max(40),
  maxItemsPerFile: z.number().int().min(5).max(200).optional().default(60),
  maxTotalChars: z.number().int().min(1000).max(24000).optional().default(16000)
};

const BATCH_SEARCH_SCHEMA = {
  queries: z.array(z.object({
    kind: z.enum(["grep", "find", "git"]),
    rootDir: z.string().describe("Absolute root directory"),
    query: z.string().optional(),
    pattern: z.string().optional(),
    fileGlob: z.string().optional(),
    isRegex: z.boolean().optional(),
    caseSensitive: z.boolean().optional(),
    contextLines: z.number().int().min(0).max(5).optional(),
    filesOnly: z.boolean().optional(),
    mode: z.enum(["status", "diff_stat", "log"]).optional(),
    maxResults: z.number().int().min(1).max(100).optional()
  })).min(1).max(10),
  maxTotalChars: z.number().int().min(1000).max(24000).optional().default(16000)
};

const RUN_CHECKS_SCHEMA = {
  checks: z.array(z.object({
    name: z.string().optional(),
    command: z.string().describe("PowerShell command"),
    cwd: z.string().optional(),
    timeoutSec: z.number().int().min(5).max(55).optional()
  })).min(1).max(6),
  timeoutSec: z.number().int().min(5).max(55).optional().default(45)
};

const PROJECT_BOOTSTRAP_SCHEMA = {
  projectDir: z.string().describe("Absolute project directory"),
  maxChars: z.number().int().min(2000).max(24000).optional().default(14000)
};

export function registerCoreFsGitTools(server, ctx) {
  const {
    IS_WIN,
    TMP_CAPTURES_DIR,
    requestPrincipal,
    getConfig,
    getMemoryPaths,
    audit,
    resolvePathSafe,
    isSensitivePathSafe,
    assertPathNotSensitiveSafe,
    checkSensitiveParentSafe,
    canClientAccessSharedMemory,
    getEffectiveDefaultCwd,
    execFileAsync,
    buildShellInvocation,
    prepareTempScriptFile,
    spawnAsyncJob,
    runManagedSyncProcess,
    runWarmShell,
    runWarmPython,
    recordCallProgress,
    fileReceipts,
    checkpointStore,
    resolveRipgrepPath,
    formatReadFileRangeOutput
  } = ctx;

  const config = new Proxy({}, { get: (_, prop) => getConfig()?.[prop] });

  // 1. Full filesystem: list
  server.tool(
    "list_dir",
    "List files and subdirectories with sizes and modified timestamps.",
    LIST_DIR_SCHEMA,
    async ({ dirPath, maxEntries }) => {
      const resolved = resolvePathSafe(dirPath);
      audit("list_dir", resolved);
      if (!fs.existsSync(resolved)) {
        return { content: [{ type: "text", text: `Directory not found: ${resolved}` }], isError: true };
      }
      if (!fs.statSync(resolved).isDirectory()) {
        return { content: [{ type: "text", text: `Path is not a directory: ${resolved}` }], isError: true };
      }
      const allEntries = fs.readdirSync(resolved, { withFileTypes: true });
      const totalCount = allEntries.length;
      const entries = allEntries.slice(0, maxEntries);
      const lines = entries.map((e) => {
        const full = path.join(resolved, e.name);
        const tag = e.isDirectory() ? "[DIR] " : (e.isSymbolicLink() ? "[LINK]" : "[FILE]");
        try {
          const st = fs.lstatSync(full);
          const mtime = localTools.formatLocalTimestamp(st.mtime);
          if (st.isDirectory()) return `${tag} ${e.name}  (${mtime})`;
          return `${tag} ${e.name}  (${localTools.formatBytesHuman(st.size)} / ${st.size} B | ${mtime})`;
        } catch {
          return `${tag} ${e.name}`;
        }
      });
      const shownNote = totalCount > lines.length ? `${lines.length} shown / ${totalCount} total` : `${lines.length} shown`;
      return { content: [{ type: "text", text: `Directory: ${resolved} (${shownNote})\n\n${lines.join("\n")}` }] };
    }
  );

  // 2. Full filesystem: read
  server.tool(
    "read_file",
    "Read a text file with optional line range or symbol jump (streams >10MB files safely).",
    READ_FILE_SCHEMA,
    async ({ filePath, startLine, endLine, symbol }) => {
      const resolved = resolvePathSafe(filePath);
      const trimmedSymbol = typeof symbol === "string" ? symbol.trim() : "";
      const effectiveEndLine = endLine !== undefined ? endLine : (startLine + 249);
      audit("read_file", { resolved, startLine, endLine: effectiveEndLine, ...(trimmedSymbol ? { symbol: trimmedSymbol } : {}) });
      if (!fs.existsSync(resolved)) {
        return { content: [{ type: "text", text: `File not found: ${resolved}` }], isError: true };
      }
      try {
        const st = fs.statSync(resolved);
        if (!st.isFile()) {
          return { content: [{ type: "text", text: `Path is not a regular file: ${resolved}` }], isError: true };
        }
        const ext = path.extname(resolved).toLowerCase();
        const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".ico"]);
        const enc = localTools.detectFileEncoding(resolved, 4096);
        if (IMAGE_EXTS.has(ext) || enc === "binary") {
          const mtime = localTools.formatLocalTimestamp(st.mtime);
          const hint = IMAGE_EXTS.has(ext)
            ? `Use vision_inspect(imagePath=${JSON.stringify(resolved)}, prompt="...") to inspect its visual contents, or system_inspect(action="file_stat", filePath=${JSON.stringify(resolved)}, includeSha256=true) for metadata.`
            : `Use system_inspect(action="file_stat", filePath=${JSON.stringify(resolved)}, includeSha256=true) for metadata instead of read_file.`;
          return {
            content: [{
              type: "text",
              text: `[Binary${IMAGE_EXTS.has(ext) ? " image" : ""} file] ${resolved} (${localTools.formatBytesHuman(st.size)} / ${st.size} B | encoding=${enc} | mtime=${mtime})\n${hint}`
            }]
          };
        }
        if (trimmedSymbol) {
          const sym = localTools.findSymbolRangeSafe(resolved, trimmedSymbol);
          if (!sym.found) {
            const sugText = Array.isArray(sym.suggestions) && sym.suggestions.length > 0
              ? `\nAvailable symbols: ${sym.suggestions.join(", ")}`
              : "\nNo symbols detected in file (try code_outline or read_file with line ranges).";
            return {
              content: [{ type: "text", text: `Symbol "${sym.symbol || trimmedSymbol}" not found in ${resolved}.${sugText}` }],
              isError: true
            };
          }
          const res = readFileLineRangeSafe(resolved, sym.startLine, sym.endLine);
          const { rangeNote, out } = formatReadFileRangeOutput(res);
          const symHeader = `Symbol: ${sym.symbol} (${sym.kind}, lines ${sym.startLine}-${sym.endLine}${sym.truncatedBlock ? ", truncated" : ""})`;
          const otherNote = Array.isArray(sym.otherMatches) && sym.otherMatches.length > 0
            ? `\nOther matches: ${sym.otherMatches.map((m) => `${m.symbol} (${m.kind} L${m.line})`).join(", ")}`
            : "";
          return {
            content: [{
              type: "text",
              text: `File: ${resolved} (${rangeNote})\n${symHeader}${otherNote}\n\n${out}`
            }]
          };
        }
        const res = readFileLineRangeSafe(resolved, startLine, effectiveEndLine);
        const { rangeNote, out } = formatReadFileRangeOutput(res);
        return { content: [{ type: "text", text: `File: ${resolved} (${rangeNote})\n\n${out}` }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[read_file error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 3. Full filesystem: write
  server.tool(
    "write_file",
    "Create, overwrite, or append a UTF-8 file with SHA-256 receipt & retry deduplication.",
    WRITE_FILE_SCHEMA,
    async ({ filePath, content, append, idempotencyKey }) => {
      const resolved = resolvePathSafe(filePath);
      audit("write_file", { resolved, len: content.length, append, ...(idempotencyKey ? { idempotencyKey } : {}) });
      const op = append ? "write_file:append" : "write_file:overwrite";
      const dupCheck = (append || idempotencyKey)
        ? fileReceipts.checkDuplicate({ op, filePath: resolved, payload: content, idempotencyKey })
        : { duplicate: false, key: "", payloadHash: "" };
      if (dupCheck.conflict) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              ok: false,
              conflict: true,
              error: `Idempotency key "${idempotencyKey}" was already used for "${resolved}" with different content (prior receipt: ${dupCheck.priorReceipt?.id}). Use a new idempotencyKey for modified content.`,
              priorReceipt: dupCheck.priorReceipt
            })
          }],
          isError: true
        };
      }
      if (dupCheck.duplicate) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              ok: true,
              changed: false,
              duplicateOf: dupCheck.priorReceipt.id,
              filePath: resolved,
              receipt: dupCheck.priorReceipt,
              note: "Skipped duplicate write retry because file still matches prior receipt."
            })
          }]
        };
      }
      const bytesBefore = fs.existsSync(resolved) ? fs.statSync(resolved).size : 0;
      const sha256Before = fileReceipts.computeFileSha256(resolved);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      if (append) {
        fs.appendFileSync(resolved, content, "utf8");
      } else {
        fs.writeFileSync(resolved, content, "utf8");
      }
      const bytesAfter = fs.statSync(resolved).size;
      const sha256After = fileReceipts.computeFileSha256(resolved);
      const receipt = fileReceipts.record({
        op,
        filePath: resolved,
        sha256Before,
        sha256After,
        bytesBefore,
        bytesAfter,
        changed: sha256Before !== sha256After,
        key: dupCheck.key,
        payloadHash: dupCheck.payloadHash
      });
      return {
        content: [{
          type: "text",
          text: `${append ? "Appended" : "Wrote"} ${content.length} chars to ${resolved} (receipt: ${receipt.id}, sha256: ${sha256After?.slice(0, 12)})`
        }]
      };
    }
  );

  // 4. Local shell execution
  server.tool(
    "run_shell",
    "Run a PowerShell command (UTF-16LE -EncodedCommand). Prefer run_script for Node/Python; use asyncMode=true for long jobs.",
    RUN_SHELL_SCHEMA,
    async ({ command, cwd, asyncMode, timeoutSec, asyncTimeoutSec, compact }, extra) => {
      const resolvedCwd = resolvePathSafe(cwd || getEffectiveDefaultCwd());
      audit("run_shell", { cwd: resolvedCwd, asyncMode, command: command.slice(0, 300) });
      const maxOutputChars = Number(config.maxOutputChars) > 0 ? Number(config.maxOutputChars) : 32000;
      const compactMode = compact === undefined ? "auto" : compact;

      if (IS_WIN && !asyncMode && typeof runWarmShell === "function") {
        const warmRes = await runWarmShell({
          command,
          cwd: resolvedCwd,
          timeoutMs: timeoutSec * 1000,
          maxOutputChars,
          signal: extra?.signal,
          onProgressTail: typeof recordCallProgress === "function" ? recordCallProgress : null
        });
        if (warmRes) {
          const outText = compactCommandOutput(warmRes.stdout, { mode: compactMode }).text;
          const errText = compactCommandOutput(warmRes.stderr, { mode: compactMode }).text;
          return {
            content: [{
              type: "text",
              text: `ExitCode: ${warmRes.exitCode}\n--- STDOUT ---\n${outText}\n--- STDERR ---\n${errText}`
            }],
            isError: warmRes.isError
          };
        }
      }

      const inv = buildShellInvocation(command, { tmpDir: TMP_CAPTURES_DIR, prefix: "hub_sh" });

      if (asyncMode) {
        const task = spawnAsyncJob({
          prefix: "sh",
          exe: inv.exe,
          args: inv.args,
          cwd: resolvedCwd,
          label: command.slice(0, 100),
          timeoutMs: asyncTimeoutSec > 0 ? asyncTimeoutSec * 1000 : 0,
          onFinish: () => inv.cleanup()
        });
        return { content: [{ type: "text", text: JSON.stringify({ taskId: task.id, status: "running", shellMode: inv.mode }) }] };
      }

      try {
        const res = await runManagedSyncProcess({
          exe: inv.exe,
          args: inv.args,
          cwd: resolvedCwd,
          timeoutMs: timeoutSec * 1000,
          maxOutputChars,
          signal: extra?.signal
        });
        const outText = compactCommandOutput(res.stdout, { mode: compactMode }).text;
        const errText = compactCommandOutput(res.stderr, { mode: compactMode }).text;
        return {
          content: [{
            type: "text",
            text: `ExitCode: ${res.exitCode}\n--- STDOUT ---\n${outText}\n--- STDERR ---\n${errText}`
          }],
          isError: res.isError
        };
      } finally {
        inv.cleanup();
      }
    }
  );

  // 5. Native Node.js / Python script execution
  server.tool(
    "run_script",
    "Run Node.js or Python code directly via temp UTF-8 file (zero shell quoting issues; uses warm Python worker when available).",
    RUN_SCRIPT_SCHEMA,
    async ({ runtime, code, args, cwd, esm, asyncMode, timeoutSec, compact }, extra) => {
      const resolvedCwd = resolvePathSafe(cwd || getEffectiveDefaultCwd());
      audit("run_script", { runtime, cwd: resolvedCwd, esm, asyncMode, argCount: args.length, codeLen: code.length });
      const maxOutputChars = Number(config.maxOutputChars) > 0 ? Number(config.maxOutputChars) : 32000;
      const compactMode = compact === undefined ? "auto" : compact;

      if (runtime === "python" && !asyncMode && typeof runWarmPython === "function") {
        const warmRes = await runWarmPython({
          code,
          args,
          cwd: resolvedCwd,
          timeoutMs: timeoutSec * 1000,
          maxOutputChars,
          signal: extra?.signal,
          onProgressTail: typeof recordCallProgress === "function" ? recordCallProgress : null
        });
        if (warmRes) {
          const outText = compactCommandOutput(warmRes.stdout, { mode: compactMode }).text;
          const errText = compactCommandOutput(warmRes.stderr, { mode: compactMode }).text;
          return {
            content: [{
              type: "text",
              text: `Runtime: python\nExitCode: ${warmRes.exitCode}\n--- STDOUT ---\n${outText}\n--- STDERR ---\n${errText}`
            }],
            isError: warmRes.isError
          };
        }
      }

      const tmp = prepareTempScriptFile({ runtime, code, esm, tmpDir: TMP_CAPTURES_DIR });

      const rawExe = runtime === "node" ? process.execPath : (config.pythonPath || (IS_WIN ? "python" : "python3"));
      const rawArgs = [tmp.filePath, ...args];
      const extraEnv = runtime === "node"
        ? {
            NODE_PATH: [
              path.join(resolvedCwd, "node_modules"),
              process.env.NODE_PATH || ""
            ].filter(Boolean).join(path.delimiter)
          }
        : {
            PYTHONIOENCODING: "utf-8",
            PYTHONUTF8: "1",
            PYTHONPATH: [
              resolvedCwd,
              process.env.PYTHONPATH || ""
            ].filter(Boolean).join(path.delimiter)
          };

      if (asyncMode) {
        const firstLine = code.trim().split(/\r?\n/)[0]?.slice(0, 80) || "";
        const task = spawnAsyncJob({
          prefix: "script",
          exe: rawExe,
          args: rawArgs,
          cwd: resolvedCwd,
          label: `[${runtime}${runtime === "node" && esm ? ":esm" : ""}] ${firstLine}`,
          env: extraEnv,
          timeoutMs: timeoutSec * 1000,
          onFinish: () => tmp.cleanup()
        });
        return {
          content: [{
            type: "text",
            text: JSON.stringify({ taskId: task.id, status: "running", runtime, cwd: resolvedCwd, timeoutSec })
          }]
        };
      }

      try {
        const res = await runManagedSyncProcess({
          exe: rawExe,
          args: rawArgs,
          cwd: resolvedCwd,
          env: { ...process.env, ...extraEnv },
          timeoutMs: timeoutSec * 1000,
          maxOutputChars,
          signal: extra?.signal
        });
        const outText = compactCommandOutput(res.stdout, { mode: compactMode }).text;
        const errText = compactCommandOutput(res.stderr, { mode: compactMode }).text;
        return {
          content: [{
            type: "text",
            text: `Runtime: ${runtime}\nExitCode: ${res.exitCode}\n--- STDOUT ---\n${outText}\n--- STDERR ---\n${errText}`
          }],
          isError: res.isError
        };
      } finally {
        tmp.cleanup();
      }
    }
  );

  // 6. Surgical edit_file
  server.tool(
    "edit_file",
    "Replace a substring in a file preserving CRLF/LF & BOM, with backup, fuzzyMatch, dryRun, diff & optional post-edit verify/rollback.",
    EDIT_FILE_SCHEMA,
    async ({ filePath, target, replacement, replaceAll, dryRun, fuzzyMatch, returnDiff, expectedSha256, idempotencyKey, verifyCommand, verifyCwd, verifyTimeoutSec, rollbackOnFail }, extra) => {
      const resolved = resolvePathSafe(filePath);
      const trimmedVerifyCmd = typeof verifyCommand === "string" ? verifyCommand.trim() : "";
      audit("edit_file", {
        resolved,
        replaceAll,
        dryRun,
        fuzzyMatch,
        returnDiff,
        hasVerify: Boolean(trimmedVerifyCmd),
        rollbackOnFail,
        targetLen: target.length,
        repLen: replacement.length
      });
      try {
        const verifyDir = (!dryRun && trimmedVerifyCmd)
          ? resolvePathSafe(verifyCwd || path.dirname(resolved))
          : null;
        let dupCheck = { duplicate: false, key: "", payloadHash: "" };
        if (!dryRun && idempotencyKey) {
          dupCheck = fileReceipts.checkDuplicate({ op: "edit_file", filePath: resolved, payload: `${target}\0${replacement}`, idempotencyKey });
          if (dupCheck.duplicate) {
            return {
              content: [{
                type: "text",
                text: JSON.stringify({ ok: true, changed: false, duplicateOf: dupCheck.priorReceipt.id, filePath: resolved, receipt: dupCheck.priorReceipt })
              }]
            };
          }
          if (dupCheck.conflict) {
            return {
              content: [{
                type: "text",
                text: JSON.stringify({ ok: false, error: `Idempotency key conflict: key "${idempotencyKey}" was already used with a different edit payload.`, priorReceipt: dupCheck.priorReceipt })
              }],
              isError: true
            };
          }
        }
        const beforeText = (returnDiff && fs.existsSync(resolved)) ? fs.readFileSync(resolved, "utf8") : null;
        const sha256Before = !dryRun ? fileReceipts.computeFileSha256(resolved) : null;
        const res = localTools.editFileSafe({ filePath: resolved, target, replacement, replaceAll, dryRun, fuzzyMatch, expectedSha256, returnDiff });
        if (returnDiff && res.ok && !res.diff && beforeText !== null && !dryRun && fs.existsSync(resolved)) {
          const afterText = fs.readFileSync(resolved, "utf8");
          res.diff = buildFallbackCompactDiff(beforeText, afterText, resolved);
        }
        if (res.ok && !dryRun) {
          const sha256After = fileReceipts.computeFileSha256(resolved);
          const receipt = fileReceipts.record({
            op: "edit_file",
            filePath: resolved,
            sha256Before,
            sha256After,
            bytesBefore: res.bytesBefore,
            bytesAfter: res.bytesAfter,
            changed: sha256Before !== sha256After,
            key: dupCheck.key,
            payloadHash: dupCheck.payloadHash
          });
          res.receiptId = receipt.id;
          res.sha256After = sha256After || res.sha256After;

          if (trimmedVerifyCmd) {
            const maxOutputChars = Number(config.maxOutputChars) > 0 ? Number(config.maxOutputChars) : 32000;
            const timeoutMs = (verifyTimeoutSec || 25) * 1000;
            let vRes = null;
            if (IS_WIN && typeof runWarmShell === "function") {
              vRes = await runWarmShell({
                command: trimmedVerifyCmd,
                cwd: verifyDir,
                timeoutMs,
                maxOutputChars,
                signal: extra?.signal,
                onProgressTail: typeof recordCallProgress === "function" ? recordCallProgress : null
              });
            }
            if (!vRes) {
              const inv = buildShellInvocation(trimmedVerifyCmd, { tmpDir: TMP_CAPTURES_DIR, prefix: "hub_edv" });
              try {
                vRes = await runManagedSyncProcess({
                  exe: inv.exe,
                  args: inv.args,
                  cwd: verifyDir,
                  timeoutMs,
                  maxOutputChars,
                  signal: extra?.signal
                });
              } finally {
                inv.cleanup();
              }
            }
            res.verify = {
              ok: !vRes.isError && vRes.exitCode === 0,
              exitCode: vRes.exitCode,
              stdout: String(vRes.stdout || "").slice(0, 6000),
              stderr: String(vRes.stderr || "").slice(0, 4000),
              warmHit: Boolean(vRes.warmHit)
            };

            if (!res.verify.ok) {
              if (rollbackOnFail) {
                if (res.backupPath && fs.existsSync(res.backupPath)) {
                  try {
                    if (!fs.existsSync(resolved)) {
                      res.ok = false;
                      res.rolledBack = false;
                      res.rollbackError = `Refused rollback for ${resolved}: file was deleted on disk after edit_file. Backup kept at ${res.backupPath}.`;
                    } else {
                      const currentSha = crypto.createHash("sha256").update(fs.readFileSync(resolved)).digest("hex");
                      if (res.sha256After && currentSha !== res.sha256After) {
                        res.ok = false;
                        res.rolledBack = false;
                        res.rollbackError = `Refused rollback for ${resolved}: file was modified on disk after edit_file (expected sha256 ${res.sha256After.slice(0, 12)}, found ${currentSha.slice(0, 12)}). Backup kept at ${res.backupPath}.`;
                      } else {
                        const verifiedBackup = readAndVerifyEditBackup(res.backupPath, { expectedSha256: res.sha256Before || sha256Before || null });
                        let origMode = verifiedBackup.originalMode;
                        if (origMode === null) {
                          try { origMode = fs.statSync(resolved).mode & 0o777; } catch {}
                        }
                        atomicWriteFilePreserveMode(resolved, verifiedBackup.buf, origMode);
                        res.ok = false;
                        res.rolledBack = true;
                      }
                    }
                  } catch (rbErr) {
                    res.ok = false;
                    res.rolledBack = false;
                    res.rollbackError = rbErr?.message || String(rbErr);
                  }
                } else {
                  res.ok = false;
                  res.rolledBack = false;
                  res.rollbackError = `Backup missing for ${resolved}; cannot roll back.`;
                }
                return {
                  content: [{ type: "text", text: JSON.stringify(res) }],
                  isError: true
                };
              }
              if (res.backupPath) {
                const cp = checkpointStore.recordCheckpoint({ tool: "edit_file", files: [res] });
                res.checkpointId = cp.id;
              }
              res.ok = false;
              res.rolledBack = false;
              return {
                content: [{ type: "text", text: JSON.stringify(res) }],
                isError: true
              };
            }
          }

          if (res.backupPath) {
            const cp = checkpointStore.recordCheckpoint({ tool: "edit_file", files: [res] });
            res.checkpointId = cp.id;
          }
        }
        return {
          content: [{ type: "text", text: JSON.stringify(res) }],
          isError: !res.ok
        };
      } catch (err) {
        return { content: [{ type: "text", text: `[edit_file error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 7. Fast recursive find_files
  server.tool(
    "find_files",
    "Recursively find files by wildcard pattern (uses ripgrep when available; skips node_modules/.git/dist).",
    FIND_FILES_SCHEMA,
    async ({ rootDir, pattern, maxResults, excludeDirs }) => {
      const resolved = resolvePathSafe(rootDir);
      audit("find_files", { resolved, pattern, maxResults });
      try {
        const findFn = typeof localTools.findFilesSmartAsync === "function"
          ? localTools.findFilesSmartAsync
          : localTools.findFilesSafe;
        const res = await findFn({
          rootDir: resolved,
          pattern,
          maxResults,
          excludeDirs,
          rgPath: resolveRipgrepPath(config.rgPath || ""),
          isSensitivePath: isSensitivePathSafe
        });
        return { content: [{ type: "text", text: JSON.stringify(res) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[find_files error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 8. High-speed grep_search
  server.tool(
    "grep_search",
    "Search text or regex across files (ripgrep + Node fallback; auto-retries regex if literal finds 0 matches).",
    GREP_SEARCH_SCHEMA,
    async ({ rootDir, query, isRegex, caseSensitive, fileGlob, maxResults, excludeDirs, contextLines, filesOnly }) => {
      const resolved = resolvePathSafe(rootDir);
      audit("grep_search", { resolved, query, isRegex: isRegex ?? "auto", fileGlob, maxResults, contextLines, filesOnly });
      try {
        const rgPath = resolveRipgrepPath(config.rgPath || "");
        const res = await localTools.grepSearchSmart({
          rgPath,
          rootDir: resolved,
          query,
          isRegex,
          caseSensitive,
          fileGlob,
          maxResults,
          excludeDirs,
          contextLines,
          filesOnly,
          isSensitivePath: isSensitivePathSafe
        });
        return { content: [{ type: "text", text: JSON.stringify(res) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[grep_search error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 9. Read-only git_inspect
  server.tool(
    "git_inspect",
    "Read-only git inspection (status, diff_stat, diff, log).",
    GIT_INSPECT_SCHEMA,
    async ({ repoDir, mode, filePath, limit }, extra) => {
      if (mode === "bootstrap") {
        return await ctx.invokeInternalTool("project_bootstrap", { rootDir: repoDir }, extra);
      }
      const resolved = resolvePathSafe(repoDir);
      const normGitCmp = (p) => (IS_WIN ? p.toLowerCase() : p);
      let realRepo = resolved;
      try { realRepo = fs.realpathSync(resolved); } catch {}
      const realRepoPrefix = normGitCmp(realRepo).endsWith(path.sep) ? normGitCmp(realRepo) : normGitCmp(realRepo) + path.sep;
      if (mode === "diff" && filePath) {
        if (filePath.startsWith("-")) {
          return { content: [{ type: "text", text: `[git_inspect error] Invalid filePath: ${filePath}` }], isError: true };
        }
        const cand = path.resolve(resolved, filePath);
        const safeCand = resolvePathSafe(cand);
        let realCand = safeCand;
        try { if (fs.existsSync(safeCand)) realCand = fs.realpathSync(safeCand); } catch {}
        const nc = normGitCmp(realCand);
        if (nc !== normGitCmp(realRepo) && !nc.startsWith(realRepoPrefix)) {
          return { content: [{ type: "text", text: `[git_inspect error] filePath escapes repoDir: ${filePath}` }], isError: true };
        }
      } else if (mode === "diff" && !filePath && checkSensitiveParentSafe(resolved).blocked) {
        try {
          const { stdout: dirtyList } = await execFileAsync("git", ["-c", "core.quotepath=false", "-C", resolved, "diff", "--name-only", "-z"], { timeout: 8000, signal: extra?.signal });
          for (const rel of (dirtyList || "").split("\0").filter(Boolean)) {
            const fullDirty = path.resolve(resolved, rel);
            if (isSensitivePathSafe(fullDirty)) {
              return { content: [{ type: "text", text: `[git_inspect error] Access denied (SensitivePathGuard): dirty diff includes sensitive file "${rel}". Pass a non-sensitive filePath explicitly.` }], isError: true };
            }
          }
        } catch (err) {
          return { content: [{ type: "text", text: `[git_inspect error] Failed to pre-check dirty files under sensitive parent dir: ${err?.stderr || err?.message || err}` }], isError: true };
        }
      }
      audit("git_inspect", { resolved, mode, filePath, limit });
      let args;
      if (mode === "status") args = ["-C", resolved, "status", "--short", "-b"];
      else if (mode === "diff_stat") args = ["-C", resolved, "diff", "--stat"];
      else if (mode === "diff") args = filePath ? ["-C", resolved, "diff", "--", filePath] : ["-C", resolved, "diff"];
      else args = ["-C", resolved, "log", "--oneline", "-n", String(limit)];

      try {
        const { stdout, stderr } = await execFileAsync("git", args, { timeout: 15000, signal: extra?.signal });
        const cap = Number(config.maxOutputChars) > 0 ? Number(config.maxOutputChars) : 32000;
        const rawText = stdout || stderr || "(clean / empty)";
        const text = compactCommandOutput(rawText, { mode: "auto" }).text.slice(0, cap);
        return { content: [{ type: "text", text }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[git_inspect error] ${err?.stderr || err?.message || err}` }], isError: true };
      }
    }
  );

  // 10. Structural code outline
  server.tool(
    "code_outline",
    "Extract structural outline (classes, functions, headings, JSON keys) with line numbers.",
    CODE_OUTLINE_SCHEMA,
    async ({ filePath, maxItems }) => {
      const resolved = resolvePathSafe(filePath);
      audit("code_outline", { resolved, maxItems });
      try {
        const res = localTools.codeOutlineSafe(resolved, { maxItems, maxChars: 12000 });
        return { content: [{ type: "text", text: JSON.stringify(res) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[code_outline error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 11. Batch read multiple files
  server.tool(
    "batch_read",
    "Read up to 10 files/line ranges in one call with fair per-item char budgeting.",
    BATCH_READ_SCHEMA,
    async ({ items, maxTotalChars }) => {
      audit("batch_read", { count: items.length, maxTotalChars });
      try {
        const res = localTools.batchReadSafe(items, resolvePathSafe, { maxTotalChars });
        return { content: [{ type: "text", text: JSON.stringify(res) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[batch_read error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 12. Atomic multi-file batch_edit
  server.tool(
    "batch_edit",
    "Apply atomic multi-file replacements with optional returnDiff, post-edit verify & auto-rollback.",
    BATCH_EDIT_SCHEMA,
    async ({ edits, dryRun, returnDiff, rollbackOnFail, verify }) => {
      audit("batch_edit", { count: edits.length, dryRun, returnDiff, hasVerify: Boolean(verify), rollbackOnFail });
      try {
        const preValidatedVerifyCwd = (!dryRun && verify?.command && verify.cwd) ? resolvePathSafe(verify.cwd) : null;
        const preTexts = new Map();
        if (returnDiff && !dryRun) {
          for (const e of edits) {
            try {
              const rp = resolvePathSafe(e.filePath);
              if (!preTexts.has(rp) && fs.existsSync(rp)) preTexts.set(rp, fs.readFileSync(rp, "utf8"));
            } catch {}
          }
        }
        const res = localTools.batchEditSafe(edits, resolvePathSafe, { dryRun, returnDiff });
        if (returnDiff && !dryRun && Array.isArray(res.files)) {
          for (const f of res.files) {
            if (!f.diff && preTexts.has(f.filePath) && fs.existsSync(f.filePath)) {
              try {
                const afterText = fs.readFileSync(f.filePath, "utf8");
                f.diff = buildFallbackCompactDiff(preTexts.get(f.filePath), afterText, f.filePath, 4000);
              } catch {}
            }
          }
        }
        if (!dryRun && Array.isArray(res.files) && res.files.length) {
          for (const f of res.files) {
            try {
              fileReceipts.record({
                op: "batch_edit",
                filePath: f.filePath,
                sha256Before: f.sha256Before || null,
                sha256After: f.sha256After || null,
                bytesBefore: f.bytesBefore ?? 0,
                bytesAfter: f.bytesAfter ?? 0,
                backupPath: f.backupPath || null,
                principal: requestPrincipal
              });
            } catch {}
          }
        }
        if (!dryRun && verify?.command) {
          const vCwd = preValidatedVerifyCwd || path.dirname(resolvePathSafe(edits[0].filePath));
          const checkRes = await localTools.runChecksSafe(
            [{ name: "verify", command: verify.command, cwd: vCwd, timeoutSec: verify.timeoutSec || 30 }],
            resolvePathSafe,
            { timeoutSec: verify.timeoutSec || 30, runWarmShell }
          );
          res.verify = checkRes.results[0];
          const verifyPassed = Boolean(res.verify && (res.verify.ok ?? res.verify.passed));
          if (res.verify) res.verify.passed = verifyPassed;
          res.verifyPassed = verifyPassed;
          if (res.verify && !verifyPassed) {
            if (rollbackOnFail) {
              const restoredFiles = [];
              const rollbackErrors = [];
              const rollbackPlan = [];
              for (const f of res.files || []) {
                if (!f.backupPath || !fs.existsSync(f.backupPath)) {
                  rollbackErrors.push(`Backup missing for ${f.filePath}`);
                  continue;
                }
                try {
                  if (!fs.existsSync(f.filePath)) {
                    rollbackErrors.push(`Refused rollback for ${f.filePath}: file was deleted on disk after batch_edit. Backup kept at ${f.backupPath}.`);
                    continue;
                  }
                  if (f.sha256After) {
                    const currentSha = crypto.createHash("sha256").update(fs.readFileSync(f.filePath)).digest("hex");
                    if (currentSha !== f.sha256After) {
                      rollbackErrors.push(`Refused rollback for ${f.filePath}: file was modified on disk after batch_edit (expected sha256 ${f.sha256After.slice(0, 12)}, found ${currentSha.slice(0, 12)}). Backup kept at ${f.backupPath}.`);
                      continue;
                    }
                  }
                  const verified = readAndVerifyEditBackup(f.backupPath, { expectedSha256: f.sha256Before || null });
                  let origMode = verified.originalMode;
                  if (origMode === null) {
                    try { origMode = fs.statSync(f.filePath).mode & 0o777; } catch {}
                  }
                  rollbackPlan.push({ f, verified, origMode });
                } catch (rbErr) {
                  rollbackErrors.push(`${f.filePath}: ${rbErr?.message || rbErr}`);
                }
              }
              if (rollbackErrors.length === 0) {
                for (const item of rollbackPlan) {
                  try {
                    atomicWriteFilePreserveMode(item.f.filePath, item.verified.buf, item.origMode);
                    restoredFiles.push(item.f.filePath);
                  } catch (rbErr) {
                    rollbackErrors.push(`${item.f.filePath}: ${rbErr?.message || rbErr}`);
                  }
                }
              }
              const restoredSet = new Set(restoredFiles);
              const unrestoredFiles = (res.files || []).map((f) => f.filePath).filter((p) => !restoredSet.has(p));
              res.ok = false;
              res.editsApplied = true;
              res.rolledBack = rollbackErrors.length === 0 && unrestoredFiles.length === 0;
              res.partialRollback = restoredFiles.length > 0 && unrestoredFiles.length > 0;
              res.restoredFiles = restoredFiles;
              res.unrestoredFiles = unrestoredFiles;
              if (rollbackErrors.length) res.rollbackErrors = rollbackErrors;
              return { content: [{ type: "text", text: JSON.stringify(res) }], isError: true };
            }
            if (res.files?.length) {
              const cp = checkpointStore.recordCheckpoint({ tool: "batch_edit", files: res.files });
              res.checkpointId = cp.id;
            }
            res.ok = false;
            res.editsApplied = true;
            res.rolledBack = false;
            return { content: [{ type: "text", text: JSON.stringify(res) }], isError: true };
          }
        }
        if (!dryRun && res.ok && res.files?.length) {
          const cp = checkpointStore.recordCheckpoint({ tool: "batch_edit", files: res.files });
          res.checkpointId = cp.id;
        }
        return { content: [{ type: "text", text: JSON.stringify(res) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[batch_edit error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 13. Structured Git write operations
  server.tool(
    "git_action",
    "Run structured Git mutations (add, commit, push, pull, stash, checkout, branch) safely via execFile.",
    GIT_ACTION_SCHEMA,
    async ({ repoDir, action, paths, message, remote, branchName, extraArgs }, extra) => {
      const resolved = resolvePathSafe(repoDir);
      audit("git_action", { resolved, action, branchName });
      const ACTION_SAFE_FLAGS = {
        add: new Set(["-u", "-A"]),
        commit: new Set(["--no-verify", "--amend", "--allow-empty", "-a"]),
        push: new Set(["-u", "--set-upstream", "--force-with-lease", "--tags", "--no-verify"]),
        pull: new Set(["--rebase", "--autostash", "--tags"]),
        stash: new Set(["-u", "pop", "list", "apply", "drop"]),
        checkout: new Set(["-b"]),
        branch: new Set(["-a", "-d", "-D"])
      };
      const allowedForAction = ACTION_SAFE_FLAGS[action] || new Set();
      for (const flag of extraArgs || []) {
        if (!allowedForAction.has(flag)) {
          return { content: [{ type: "text", text: `Disallowed git extraArg for action='${action}': ${flag}` }], isError: true };
        }
      }
      if (remote && remote.startsWith("-")) {
        return { content: [{ type: "text", text: `Invalid remote name: ${remote}` }], isError: true };
      }
      if (branchName && branchName.startsWith("-")) {
        return { content: [{ type: "text", text: `Invalid branchName: ${branchName}` }], isError: true };
      }
      const normGitPath = (p) => (IS_WIN ? p.toLowerCase() : p);
      let realRepoRoot = resolved;
      try { realRepoRoot = fs.realpathSync(resolved); } catch {}
      const normRepo = normGitPath(resolved);
      const normRepoPrefix = normRepo.endsWith(path.sep) ? normRepo : normRepo + path.sep;
      const normRealRepo = normGitPath(realRepoRoot);
      const normRealRepoPrefix = normRealRepo.endsWith(path.sep) ? normRealRepo : normRealRepo + path.sep;
      const validateRepoPaths = (list) => {
        for (const p of list) {
          if (p.startsWith("-")) return `Invalid path: ${p}`;
          const rawAbs = path.resolve(resolved, p);
          const absP = normGitPath(rawAbs);
          if (absP !== normRepo && !absP.startsWith(normRepoPrefix)) return `Path escapes repoDir: ${p}`;
          try {
            const safeP = resolvePathSafe(rawAbs);
            let realP = safeP;
            if (fs.existsSync(safeP)) {
              try { realP = fs.realpathSync(safeP); } catch {}
            }
            const normRealP = normGitPath(realP);
            if (normRealP !== normRealRepo && !normRealP.startsWith(normRealRepoPrefix)) {
              return `Path resolves via symlink outside repoDir: ${p}`;
            }
          } catch (err) {
            return err?.message || `Blocked path: ${p}`;
          }
        }
        return null;
      };
      const collectPorcelainPaths = async (untrackedFlag) => {
        const { stdout: stOut } = await execFileAsync("git", ["-c", "core.quotepath=false", "-C", resolved, "status", "--porcelain", "-z", untrackedFlag], { timeout: 10000, signal: extra?.signal });
        const entries = (stOut || "").split("\0");
        const candidateRels = [];
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          if (entry.length < 4) continue;
          const xy = entry.slice(0, 2);
          const rel = entry.slice(3);
          if (rel) candidateRels.push(rel);
          if ((xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") && i + 1 < entries.length) {
            const origRel = entries[++i];
            if (origRel) candidateRels.push(origRel);
          }
        }
        return candidateRels;
      };
      const gitArgs = ["-C", resolved];
      if (action === "add") {
        if (paths && paths.length) {
          const pathErr = validateRepoPaths(paths);
          if (pathErr) return { content: [{ type: "text", text: `git add error: ${pathErr}` }], isError: true };
          gitArgs.push("add", ...extraArgs, "--", ...paths);
        } else {
          const extraPathArgs = (extraArgs || []).filter((a) => typeof a === "string" && a.length > 0 && !a.startsWith("-"));
          if (extraPathArgs.length) {
            const extraPathErr = validateRepoPaths(extraPathArgs);
            if (extraPathErr) return { content: [{ type: "text", text: `git add error: ${extraPathErr}` }], isError: true };
          }
          if (checkSensitiveParentSafe(resolved).blocked) {
            try {
              const candidateRels = await collectPorcelainPaths("-uall");
              const bulkErr = validateRepoPaths(candidateRels);
              if (bulkErr) return { content: [{ type: "text", text: `git add blocked: ${bulkErr}` }], isError: true };
            } catch (err) {
              return { content: [{ type: "text", text: `git add blocked: failed to pre-check sensitive paths (${err?.stderr || err?.message || err})` }], isError: true };
            }
          }
          if (extraArgs && extraArgs.length) gitArgs.push("add", ...extraArgs);
          else gitArgs.push("add", "-A");
        }
      } else if (action === "commit") {
        if (!message) return { content: [{ type: "text", text: "message is required for git_action commit" }], isError: true };
        if ((extraArgs || []).includes("-a") && checkSensitiveParentSafe(resolved).blocked) {
          try {
            const candidateRels = await collectPorcelainPaths("-uno");
            const bulkErr = validateRepoPaths(candidateRels);
            if (bulkErr) return { content: [{ type: "text", text: `git commit -a blocked: ${bulkErr}` }], isError: true };
          } catch (err) {
            return { content: [{ type: "text", text: `git commit -a blocked: failed to pre-check sensitive paths (${err?.stderr || err?.message || err})` }], isError: true };
          }
        }
        gitArgs.push("commit", "-m", message, ...extraArgs);
      } else if (action === "push") {
        gitArgs.push("push", ...extraArgs, "--", remote, ...(branchName ? [branchName] : []));
      } else if (action === "pull") {
        gitArgs.push("pull", ...extraArgs, "--", remote, ...(branchName ? [branchName] : []));
      } else if (action === "stash") {
        const subCmds = (extraArgs || []).filter((f) => ["pop", "list", "apply", "drop"].includes(f));
        if (subCmds.length > 1) {
          return { content: [{ type: "text", text: `Conflicting stash subcommands: ${subCmds.join(", ")}` }], isError: true };
        }
        if (subCmds.length === 1) {
          if (message) {
            return { content: [{ type: "text", text: `Cannot combine message with git stash '${subCmds[0]}'. Omit message or use stash push.` }], isError: true };
          }
          gitArgs.push("stash", subCmds[0]);
        } else {
          if ((!paths || !paths.length) && checkSensitiveParentSafe(resolved).blocked) {
            try {
              const includeUntracked = (extraArgs || []).includes("-u");
              const candidateRels = await collectPorcelainPaths(includeUntracked ? "-uall" : "-uno");
              const bulkErr = validateRepoPaths(candidateRels);
              if (bulkErr) return { content: [{ type: "text", text: `git stash blocked: ${bulkErr}` }], isError: true };
            } catch (err) {
              return { content: [{ type: "text", text: `git stash blocked: failed to pre-check sensitive paths (${err?.stderr || err?.message || err})` }], isError: true };
            }
          }
          gitArgs.push("stash", "push", ...(extraArgs || []), ...(message ? ["-m", message] : []));
          if (paths && paths.length) {
            const pathErr = validateRepoPaths(paths);
            if (pathErr) return { content: [{ type: "text", text: `git stash error: ${pathErr}` }], isError: true };
            gitArgs.push("--", ...paths);
          }
        }
      } else if (action === "checkout") {
        if (!branchName) return { content: [{ type: "text", text: "branchName is required for git_action checkout" }], isError: true };
        gitArgs.push("checkout", ...extraArgs, branchName);
      } else if (action === "branch") {
        gitArgs.push("branch", ...extraArgs, ...(branchName ? [branchName] : []));
      }
      const cap = Number(config.maxOutputChars) > 0 ? Number(config.maxOutputChars) : 32000;
      const halfCap = Math.max(2000, Math.floor(cap / 2));
      const isNetworkOp = action === "push" || action === "pull";
      let gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
      let proxySource = null;
      if (isNetworkOp) {
        const proxyInfo = await resolveGitNetworkProxyEnv(gitEnv, resolved, execFileAsync);
        gitEnv = proxyInfo.env;
        proxySource = proxyInfo.proxySource;
      }
      try {
        const { stdout, stderr } = await execFileAsync("git", gitArgs, {
          cwd: resolved,
          timeout: isNetworkOp ? 60000 : 45000,
          signal: extra?.signal,
          env: gitEnv
        });
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              ok: true,
              action,
              ...(proxySource ? { proxySource } : {}),
              stdout: truncateTextCap(stdout, cap),
              stderr: truncateTextCap(stderr, halfCap)
            })
          }]
        };
      } catch (err) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              ok: false,
              action,
              ...(proxySource ? { proxySource } : {}),
              error: err?.message,
              stdout: truncateTextCap(err.stdout, halfCap),
              stderr: truncateTextCap(err.stderr, halfCap)
            })
          }],
          isError: true
        };
      }
    }
  );

  // 14. Project diagnostics
  server.tool(
    "project_diagnostics",
    "Run static project diagnostics (auto-detects tsc --noEmit, eslint, or node --check).",
    PROJECT_DIAGNOSTICS_SCHEMA,
    async ({ projectDir, kind, timeoutSec }) => {
      const resolved = resolvePathSafe(projectDir);
      audit("project_diagnostics", { resolved, kind });
      try {
        const res = await localTools.runProjectDiagnostics({ projectDir: resolved, kind, timeoutMs: timeoutSec * 1000, isSensitivePath: isSensitivePathSafe });
        return { content: [{ type: "text", text: JSON.stringify(res) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[project_diagnostics error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 15. Batch structural outline
  server.tool(
    "batch_outline",
    "Extract structural code outlines across up to 40 files in one call.",
    BATCH_OUTLINE_SCHEMA,
    async ({ filePaths, maxItemsPerFile, maxTotalChars }) => {
      audit("batch_outline", { count: filePaths.length, maxTotalChars });
      try {
        const res = localTools.batchOutlineSafe(filePaths, resolvePathSafe, { maxItemsPerFile, maxTotalChars });
        return { content: [{ type: "text", text: JSON.stringify(res) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[batch_outline error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 16. Batch read-only search
  server.tool(
    "batch_search",
    "Run up to 10 read-only queries (grep, find, git) in a single call.",
    BATCH_SEARCH_SCHEMA,
    async ({ queries, maxTotalChars }) => {
      audit("batch_search", { count: queries.length, maxTotalChars });
      try {
        const res = await localTools.batchSearchSafe(queries, resolvePathSafe, {
          maxTotalChars,
          rgPath: resolveRipgrepPath(config.rgPath || ""),
          isSensitivePath: isSensitivePathSafe
        });
        return { content: [{ type: "text", text: JSON.stringify(res) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[batch_search error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 17. Parallel verification checks
  server.tool(
    "run_checks",
    "Run up to 6 verification commands concurrently and return pass/fail summary.",
    RUN_CHECKS_SCHEMA,
    async ({ checks, timeoutSec }) => {
      audit("run_checks", { count: checks.length });
      try {
        const res = await localTools.runChecksSafe(checks, resolvePathSafe, { timeoutSec, defaultCwd: getEffectiveDefaultCwd(), runWarmShell });
        if (res && Array.isArray(res.results)) {
          for (const r of res.results) {
            if (typeof r?.stdout === "string") r.stdout = compactCommandOutput(r.stdout, { mode: "auto" }).text;
            if (typeof r?.stderr === "string") r.stderr = compactCommandOutput(r.stderr, { mode: "auto" }).text;
          }
        }
        return {
          content: [{ type: "text", text: JSON.stringify(res) }],
          ...(res && res.allPassed === false ? { isError: true } : {})
        };
      } catch (err) {
        return { content: [{ type: "text", text: `[run_checks error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 18. One-shot project context bootstrap
  server.tool(
    "project_bootstrap",
    "One-shot project snapshot: files, git status/log, package scripts, README/AGENTS excerpts & memory.",
    PROJECT_BOOTSTRAP_SCHEMA,
    async ({ projectDir, maxChars }) => {
      const resolved = resolvePathSafe(projectDir);
      audit("project_bootstrap", { resolved });
      try {
        const allowMem = canClientAccessSharedMemory();
        const { memoryPath, sidecarPath } = allowMem ? getMemoryPaths() : { memoryPath: "", sidecarPath: "" };
        const isSensitiveDeep = (p) => {
          if (isSensitivePathSafe(p)) return true;
          try {
            assertPathNotSensitiveSafe(p);
            return false;
          } catch {
            return true;
          }
        };
        const res = await localTools.projectBootstrapSafe(resolved, {
          memoryPath,
          sidecarPath,
          maxChars,
          resolvePathSafe,
          isSensitivePath: isSensitiveDeep
        });
        return { content: [{ type: "text", text: JSON.stringify(res) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[project_bootstrap error] ${err?.message || err}` }], isError: true };
      }
    }
  );
}
