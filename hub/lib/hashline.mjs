// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { atomicWriteFilePreserveMode, saveEditBackup } from "./exec-utils.mjs";
import { runInstantSyntaxDiagnostics } from "./post-edit-diagnostics.mjs";

// Hashline Anchored Read & Edit Engine (inspired by OpenCode / Oh-My-OpenCode / Trueline)
// - Every line read in hashline mode is tagged as `<line>:<3-char-hash>| <content>`
// - Edits target `startRef` (and optional `endRef`) instead of echoing large old text blocks
// - Strict content-hash verification with ±5 line drift relocation prevents stale-file corruption

export function computeLineHash(lineText) {
  const clean = String(lineText ?? "").replace(/\r$/, "");
  const h = crypto.createHash("sha1").update(clean, "utf8").digest();
  // 15 bits -> 3 lowercase base36 chars (36^3 = 46,656 buckets, collision negligible within ±5 lines)
  const num = ((h[0] << 8) | h[1]) % 46656;
  return num.toString(36).padStart(3, "0");
}

export function formatLinesWithHashline(lines, startLine = 1) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const ln = startLine + i;
    const text = lines[i];
    out.push(`${ln}:${computeLineHash(text)}| ${text}`);
  }
  return out.join("\n");
}

export function parseHashRef(ref) {
  const s = String(ref || "").trim();
  const m = /^(\d+):([0-9a-z]{3,6})$/i.exec(s);
  if (!m) {
    throw new Error(`Invalid hashline ref "${s}". Expected format "<line>:<hash>" (e.g. "42:a7f").`);
  }
  return { line: Number(m[1]), hash: m[2].toLowerCase() };
}

function resolveAnchoredLineIndex(lines, ref, driftRadius = 5) {
  const { line, hash } = parseHashRef(ref);
  const idx = line - 1;
  if (idx >= 0 && idx < lines.length && computeLineHash(lines[idx]) === hash) {
    return { ok: true, index: idx, drifted: false };
  }
  // Safe ±5 line drift relocation ONLY if hash match is unique within the local window
  const lo = Math.max(0, idx - driftRadius);
  const hi = Math.min(lines.length - 1, idx + driftRadius);
  const hits = [];
  for (let i = lo; i <= hi; i++) {
    if (computeLineHash(lines[i]) === hash) hits.push(i);
  }
  if (hits.length === 1) {
    return { ok: true, index: hits[0], drifted: true };
  }
  const winLo = Math.max(0, Math.min(lines.length - 1, idx - 3));
  const winHi = Math.min(lines.length - 1, Math.max(0, idx + 3));
  const preview = [];
  for (let i = winLo; i <= winHi; i++) {
    preview.push(`${i + 1}:${computeLineHash(lines[i])}| ${lines[i]}`);
  }
  return {
    ok: false,
    error: `Stale or mismatched hashline ref "${ref}" (file has ${lines.length} lines). Current window:\n${preview.join("\n")}`
  };
}

export function applyHashlineEditsSafe({
  filePath,
  hashEdits = [],
  dryRun = false
} = {}) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }
  const list = Array.isArray(hashEdits) ? hashEdits : [];
  if (list.length === 0) {
    throw new Error("hashEdits array must contain at least 1 edit.");
  }

  const rawBuf = fs.readFileSync(filePath);
  const hasBom = rawBuf.length >= 3 && rawBuf[0] === 0xef && rawBuf[1] === 0xbb && rawBuf[2] === 0xbf;
  const rawStr = rawBuf.toString("utf8").replace(/^\uFEFF/, "");
  const eol = rawStr.includes("\r\n") ? "\r\n" : "\n";
  const hadTrailingEol = rawStr.endsWith("\n");
  const lines = rawStr.length === 0 ? [] : rawStr.split(/\r?\n/);
  if (hadTrailingEol && lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  // Phase 1: Resolve and verify ALL anchors atomically before mutating anything
  const resolvedOps = [];
  let driftedCount = 0;
  for (let i = 0; i < list.length; i++) {
    const item = list[i] || {};
    const mode = String(item.mode || "replace").toLowerCase();
    const startCheck = resolveAnchoredLineIndex(lines, item.startRef);
    if (!startCheck.ok) {
      return { ok: false, filePath, failedEditIndex: i, error: startCheck.error };
    }
    if (startCheck.drifted) driftedCount += 1;

    let endIndex = startCheck.index;
    if (item.endRef) {
      const endCheck = resolveAnchoredLineIndex(lines, item.endRef);
      if (!endCheck.ok) {
        return { ok: false, filePath, failedEditIndex: i, error: endCheck.error };
      }
      if (endCheck.drifted) driftedCount += 1;
      endIndex = endCheck.index;
      if (endIndex < startCheck.index) {
        return {
          ok: false,
          filePath,
          failedEditIndex: i,
          error: `endRef "${item.endRef}" resolves before startRef "${item.startRef}".`
        };
      }
    }

    const repRaw = String(item.replacement ?? "");
    const repLines = repRaw === "" ? [] : repRaw.replace(/\r\n/g, "\n").split("\n");
    resolvedOps.push({
      startIndex: startCheck.index,
      endIndex,
      mode,
      repLines
    });
  }

  // Reject overlapping ranges
  const sortedAsc = [...resolvedOps].sort((a, b) => a.startIndex - b.startIndex);
  for (let i = 1; i < sortedAsc.length; i++) {
    const prev = sortedAsc[i - 1];
    const cur = sortedAsc[i];
    if (prev.mode !== "insert_after" && cur.startIndex <= prev.endIndex) {
      return {
        ok: false,
        filePath,
        error: `Overlapping hashline edit ranges at line ${cur.startIndex + 1}.`
      };
    }
  }

  // Phase 2: Apply bottom-to-top so indices stay exact
  const nextLines = [...lines];
  const sortedDesc = [...resolvedOps].sort((a, b) => b.startIndex - a.startIndex);
  for (const op of sortedDesc) {
    if (op.mode === "insert_after") {
      nextLines.splice(op.endIndex + 1, 0, ...op.repLines);
    } else {
      const delCount = op.endIndex - op.startIndex + 1;
      nextLines.splice(op.startIndex, delCount, ...op.repLines);
    }
  }

  const nextBody = (hasBom ? "\uFEFF" : "") + nextLines.join(eol) + (hadTrailingEol && nextLines.length > 0 ? eol : "");
  const nextBuf = Buffer.from(nextBody, "utf8");
  const sha256Before = crypto.createHash("sha256").update(rawBuf).digest("hex");
  const sha256After = crypto.createHash("sha256").update(nextBuf).digest("hex");

  let backupPath = null;
  let diagnostics = null;
  if (!dryRun) {
    try { backupPath = saveEditBackup(filePath, rawBuf); } catch {}
    let origMode = null;
    try { origMode = fs.statSync(filePath).mode & 0o777; } catch {}
    atomicWriteFilePreserveMode(filePath, nextBuf, origMode);
    try { diagnostics = runInstantSyntaxDiagnostics(filePath); } catch {}
  }

  return {
    ok: true,
    dryRun: Boolean(dryRun),
    filePath,
    editsApplied: resolvedOps.length,
    driftedRelocations: driftedCount,
    linesBefore: lines.length,
    linesAfter: nextLines.length,
    bytesBefore: rawBuf.length,
    bytesAfter: nextBuf.length,
    sha256Before,
    sha256After,
    ...(backupPath ? { backupPath } : {}),
    ...(diagnostics ? { diagnostics } : {})
  };
}
