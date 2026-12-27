// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import path from "node:path";

// Clean-room Session-Scoped File-Read SHA-256 Delta Cache.
// Prevents re-sending unchanged 250-line file blocks repeatedly in the same MCP session,
// returning either a 1-line UNCHANGED receipt or a compact unified diff when <65% of full size,
// while honoring `force: true` and a 20-minute TTL to prevent post-compaction amnesia.

const MAX_CACHE_ENTRIES = 400;
const DEFAULT_TTL_MS = 20 * 60 * 1000;
const snapshotMap = new Map();

function normalizePathKey(filePath) {
  const resolved = path.resolve(String(filePath || ""));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function makeCacheKey(sessionKey, filePath, rangeKey) {
  return `${String(sessionKey || "default")}::${normalizePathKey(filePath)}::${String(rangeKey || "all")}`;
}

function pruneIfNeeded() {
  const now = Date.now();
  for (const [k, v] of snapshotMap.entries()) {
    if (now - v.servedAt > DEFAULT_TTL_MS) {
      snapshotMap.delete(k);
    }
  }
  while (snapshotMap.size > MAX_CACHE_ENTRIES) {
    const oldestKey = snapshotMap.keys().next().value;
    if (!oldestKey) break;
    snapshotMap.delete(oldestKey);
  }
}

export function computeCompactLineDiff(prevText, nextText, { contextLines = 2, maxHunkLines = 220 } = {}) {
  const oldLines = String(prevText || "").split(/\r?\n/);
  const newLines = String(nextText || "").split(/\r?\n/);

  // Fast prefix & suffix trimming for O(delta) diffing on localized code edits
  let prefix = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }

  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= prefix && newEnd >= prefix && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  if (prefix === oldLines.length && prefix === newLines.length) {
    return "";
  }

  const ctxStart = Math.max(0, prefix - contextLines);
  const oldCtxEnd = Math.min(oldLines.length - 1, oldEnd + contextLines);
  const newCtxEnd = Math.min(newLines.length - 1, newEnd + contextLines);

  const out = [
    `@@ -${ctxStart + 1},${Math.max(0, oldCtxEnd - ctxStart + 1)} +${ctxStart + 1},${Math.max(0, newCtxEnd - ctxStart + 1)} @@`
  ];

  for (let i = ctxStart; i < prefix; i++) {
    out.push(`  ${oldLines[i]}`);
  }
  for (let i = prefix; i <= oldEnd; i++) {
    out.push(`- ${oldLines[i]}`);
    if (out.length > maxHunkLines) return null;
  }
  for (let i = prefix; i <= newEnd; i++) {
    out.push(`+ ${newLines[i]}`);
    if (out.length > maxHunkLines) return null;
  }
  for (let i = newEnd + 1; i <= newCtxEnd; i++) {
    out.push(`  ${newLines[i]}`);
  }

  return out.join("\n");
}

export function evaluateSessionReadDelta({
  sessionKey = "",
  filePath = "",
  rangeKey = "",
  rangeNote = "",
  formattedBody = "",
  force = false,
  enabled = true,
  minChars = 180,
  ttlMs = DEFAULT_TTL_MS
} = {}) {
  const cleanSession = String(sessionKey || "").trim();
  const body = String(formattedBody ?? "");
  const sha256 = crypto.createHash("sha256").update(body).digest("hex");

  if (!enabled || !cleanSession || body.length < Math.max(80, Number(minChars) || 180)) {
    return { mode: "full", sha256, savedChars: 0 };
  }

  pruneIfNeeded();
  const key = makeCacheKey(cleanSession, filePath, rangeKey);
  const now = Date.now();
  const prev = snapshotMap.get(key);

  if (force || !prev || (now - prev.servedAt > ttlMs)) {
    snapshotMap.set(key, { sha256, body, servedAt: now });
    return { mode: "full", sha256, savedChars: 0 };
  }

  if (prev.sha256 === sha256) {
    const ageSec = Math.max(1, Math.round((now - prev.servedAt) / 1000));
    const notice =
      `File: ${filePath} (${rangeNote})\n` +
      `[Delta Cache: UNCHANGED | sha256=${sha256.slice(0, 12)} | identical to snapshot served ${ageSec}s ago in this session. Pass force=true to re-read full content.]`;
    return {
      mode: "unchanged",
      sha256,
      text: notice,
      savedChars: Math.max(0, body.length - notice.length)
    };
  }

  const diff = computeCompactLineDiff(prev.body, body);
  snapshotMap.set(key, { sha256, body, servedAt: now });

  if (diff && diff.length > 0 && diff.length < Math.floor(body.length * 0.65)) {
    const diffMsg =
      `File: ${filePath} (${rangeNote})\n` +
      `[Delta Cache: MODIFIED DIFF | sha256=${prev.sha256.slice(0, 10)}->${sha256.slice(0, 10)} | pass force=true for full text]\n\n` +
      diff;
    if (diffMsg.length < body.length) {
      return {
        mode: "diff",
        sha256,
        prevSha256: prev.sha256,
        text: diffMsg,
        savedChars: body.length - diffMsg.length
      };
    }
  }

  return { mode: "full", sha256, savedChars: 0 };
}

export function clearSessionReadDeltaCache(sessionKey = "") {
  if (!sessionKey) {
    snapshotMap.clear();
    return;
  }
  const prefix = `${String(sessionKey)}::`;
  for (const k of snapshotMap.keys()) {
    if (k.startsWith(prefix)) snapshotMap.delete(k);
  }
}
