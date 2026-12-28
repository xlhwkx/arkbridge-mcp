import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import * as localTools from "../../local-tools.mjs";
import { atomicWriteFilePreserveMode, readAndVerifyEditBackup } from "../../lib/exec-utils.mjs";
import { compactCommandOutput } from "../../lib/output-compactor.mjs";
import { findEnclosingSignatureHeader } from "../../lib/aci-enhancer.mjs";

export function normalizeProxyUrl(raw) {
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

export async function resolveGitNetworkProxyEnv(baseEnv, repoDir, execFileAsync) {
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
      const clampedStart = Math.max(1, allLines.length - 59);
      const scope = clampedStart > 1 ? findEnclosingSignatureHeader(allLines, clampedStart) : null;
      return {
        startLine: clampedStart,
        endLine: allLines.length,
        totalLines: allLines.length,
        totalLinesExact: true,
        clampedFromStartLine: s,
        ...(scope ? { enclosingScope: scope } : {}),
        lines: allLines.slice(clampedStart - 1)
      };
    }
    const e = Math.min(allLines.length, eRaw);
    const scope = s > 1 ? findEnclosingSignatureHeader(allLines, s) : null;
    return {
      startLine: s,
      endLine: e,
      totalLines: allLines.length,
      totalLinesExact: true,
      ...(scope ? { enclosingScope: scope } : {}),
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

export function buildFallbackCompactDiff(beforeText, afterText, filePath, maxChars = 6000) {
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

export function truncateTextCap(str, cap) {
  const s = String(str || "").trim();
  if (s.length <= cap) return s;
  return `${s.slice(0, cap)}\n...[truncated at ${cap} chars]`;
}

export const HEAVY_BUILD_SHELL_RE = /\b(?:cargo\s+(?:build|test|check|clippy|bench|install)|tauri\s+build|dotnet\s+(?:build|publish|test|restore)|msbuild\b|(?:npm|pnpm|yarn|bun)\s+(?:install|ci|run\s+build|build|test)|go\s+(?:build|test)|gradle(?:w)?\b|mvn\b|flutter\s+build|cmake\s+--build|docker\s+(?:build|compose)|pip\s+install|uv\s+(?:sync|pip\s+install)|composer\s+install|pytest\b|playwright\s+test)/i;

export function resolveSyncExecBudget({ requestPrincipal, timeoutSec, isHeavyCommand = false }) {
  const principal = typeof requestPrincipal === "function" ? String(requestPrincipal() || "local") : "local";
  const isRemoteClient = principal !== "local" && !principal.startsWith("local:");
  const requestedMs = timeoutSec * 1000;
  // Bypass single-worker warm shell/python pools on long timeouts or heavy compiler/package builds
  // so runManagedSyncProcess can losslessly auto-promote >50s jobs before remote ~60s MCP RPC cutoffs.
  const bypassWarmWorker = timeoutSec > 45 || isHeavyCommand;
  const syncTimeoutMs = (isRemoteClient && (timeoutSec > 50 || (isHeavyCommand && timeoutSec >= 50)))
    ? Math.min(requestedMs, 50_000)
    : requestedMs;
  return {
    isRemoteClient,
    bypassWarmWorker,
    syncTimeoutMs,
    promoteOnTimeout: timeoutSec >= 15,
    backgroundTtlMs: Math.max(300_000, requestedMs)
  };
}

export function formatManagedExecReply({ runtime = "", res, outText, errText }) {
  const prefix = runtime ? `Runtime: ${runtime}\n` : "";
  const header = res?.promotedToBackground
    ? `${prefix}Status: backgrounded_on_timeout (taskId=${res.taskId})`
    : `${prefix}ExitCode: ${res.exitCode}`;
  return {
    content: [{ type: "text", text: `${header}\n--- STDOUT ---\n${outText}\n--- STDERR ---\n${errText}` }],
    isError: res.isError
  };
}
