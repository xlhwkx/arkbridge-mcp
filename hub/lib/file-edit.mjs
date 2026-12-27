import fs from "node:fs";
import crypto from "node:crypto";
import {
  saveEditBackup,
  atomicWriteFilePreserveMode
} from "./exec-utils.mjs";
import { runInstantSyntaxDiagnostics } from "./post-edit-diagnostics.mjs";
import {
  buildMultiMatchDisambiguationHint,
  buildPostEditContextWindow
} from "./aci-enhancer.mjs";

const MAX_EDIT_FILE_BYTES = 10 * 1024 * 1024;
const MAX_BATCH_EDIT_TOTAL_BYTES = 20 * 1024 * 1024;

function decodeUtf8StrictOrThrow(filePath, buf) {
  if (buf.length >= 2) {
    if (buf[0] === 0xff && buf[1] === 0xfe) {
      throw new Error(`Refusing to edit non-UTF-8 file (utf16le-bom): "${filePath}". Convert to UTF-8 explicitly or use a dedicated encoding-aware script.`);
    }
    if (buf[0] === 0xfe && buf[1] === 0xff) {
      throw new Error(`Refusing to edit non-UTF-8 file (utf16be-bom): "${filePath}". Convert to UTF-8 explicitly or use a dedicated encoding-aware script.`);
    }
  }
  if (buf.includes(0)) {
    throw new Error(`Refusing to edit non-UTF-8 file (binary): "${filePath}". Converting or editing it as UTF-8 would corrupt binary or UTF-16 contents.`);
  }
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const payload = hasBom ? buf.subarray(3) : buf;
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(payload);
    return { hasBom, text };
  } catch {
    throw new Error(
      `Refusing to edit non-UTF-8 file (invalid UTF-8 byte sequence): "${filePath}". Editing it as UTF-8 would corrupt characters into U+FFFD.`
    );
  }
}

function findUniqueTrimmedBlockMatch(normRaw, normTarget) {
  const rawLines = normRaw.split("\n");
  const targetLines = normTarget.split("\n");
  const trimmedTarget = targetLines.map((l) => l.trim());
  // Guard: require at least one meaningful non-empty line to avoid matching blank lines
  if (!trimmedTarget.some((l) => l.length > 0)) return { matches: [] };
  const matches = [];
  for (let i = 0; i <= rawLines.length - targetLines.length; i++) {
    let ok = true;
    for (let j = 0; j < targetLines.length; j++) {
      if (rawLines[i + j].trim() !== trimmedTarget[j]) {
        ok = false;
        break;
      }
    }
    if (ok) matches.push(i);
    if (matches.length > 1) break;
  }
  return { matches, rawLines, targetLines };
}

function findUniqueNonEmptyBlockMatch(normRaw, normTarget) {
  const rawLines = normRaw.split("\n");
  const targetNonEmpty = normTarget.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
  if (targetNonEmpty.length < 2) return { matches: [] };

  const nonEmptyRaw = [];
  for (let i = 0; i < rawLines.length; i++) {
    const t = rawLines[i].trim();
    if (t.length > 0) nonEmptyRaw.push({ rawIdx: i, trimmed: t });
  }
  if (nonEmptyRaw.length < targetNonEmpty.length) return { matches: [] };

  const matches = [];
  for (let i = 0; i <= nonEmptyRaw.length - targetNonEmpty.length; i++) {
    let ok = true;
    for (let j = 0; j < targetNonEmpty.length; j++) {
      if (nonEmptyRaw[i + j].trimmed !== targetNonEmpty[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      const startIdx = nonEmptyRaw[i].rawIdx;
      const endIdx = nonEmptyRaw[i + targetNonEmpty.length - 1].rawIdx;
      // Reject pathological span if empty lines exceed 3x non-empty count + 6
      if (endIdx - startIdx + 1 <= targetNonEmpty.length * 3 + 6) {
        matches.push({ startIdx, endIdx });
        if (matches.length > 1) break;
      }
    }
  }
  return { matches, rawLines };
}

function applyIndentationShift(replacementText, fileFirstLine, targetFirstLine) {
  if (replacementText === "") return "";
  const fileIndent = (fileFirstLine.match(/^([ \t]*)/) || ["", ""])[1];
  const targetIndent = (targetFirstLine.match(/^([ \t]*)/) || ["", ""])[1];
  if (fileIndent === targetIndent) return replacementText;
  const lines = replacementText.split("\n");
  if (fileIndent.startsWith(targetIndent)) {
    const delta = fileIndent.slice(targetIndent.length);
    return lines.map((line) => {
      if (!line.trim()) return line;
      if (targetIndent && line.startsWith(targetIndent)) {
        return fileIndent + line.slice(targetIndent.length);
      }
      return delta + line;
    }).join("\n");
  }
  if (targetIndent.startsWith(fileIndent)) {
    const drop = targetIndent.slice(fileIndent.length);
    return lines.map((line) => {
      if (!line.trim()) return line;
      if (line.startsWith(targetIndent)) {
        return fileIndent + line.slice(targetIndent.length);
      }
      return line.startsWith(drop) ? line.slice(drop.length) : line;
    }).join("\n");
  }
  const nonEmptyIndents = lines.filter((l) => l.trim().length > 0).map((l) => (l.match(/^([ \t]*)/) || ["", ""])[1]);
  let commonRepIndent = nonEmptyIndents[0] || "";
  for (let i = 1; i < nonEmptyIndents.length; i++) {
    const cur = nonEmptyIndents[i];
    let k = 0;
    while (k < commonRepIndent.length && k < cur.length && commonRepIndent[k] === cur[k]) k++;
    commonRepIndent = commonRepIndent.slice(0, k);
  }
  const baseToStrip = (targetIndent && nonEmptyIndents.every((ind) => ind.startsWith(targetIndent)))
    ? targetIndent
    : commonRepIndent;
  return lines.map((line) => {
    if (!line.trim()) return line;
    const stripped = baseToStrip && line.startsWith(baseToStrip) ? line.slice(baseToStrip.length) : line;
    return fileIndent + stripped;
  }).join("\n");
}

function extractSimilarityFeatures(line) {
  const s = line.trim().toLowerCase();
  if (!s) return [];
  const wordTokens = s.match(/[\p{L}\p{N}_$#-]{2,}/gu) || [];
  if (wordTokens.length >= 2) return wordTokens;
  const compact = s.replace(/\s+/g, "");
  const bigrams = [];
  for (let i = 0; i < Math.min(compact.length - 1, 48); i++) {
    bigrams.push(compact.slice(i, i + 2));
  }
  return [...wordTokens, ...bigrams];
}

function findClosestLineHint(normRaw, normTarget) {
  const rawLines = normRaw.split("\n");
  const targetLines = normTarget.split("\n").map((l) => l.trim()).filter((l) => l.length >= 2);
  if (!targetLines.length) return null;

  const anchorLines = targetLines.slice(0, 3);
  const targetFeatures = new Set();
  for (const al of anchorLines) {
    for (const f of extractSimilarityFeatures(al)) targetFeatures.add(f);
  }
  if (targetFeatures.size === 0) return null;

  let best = { line: 0, score: 0, preview: "" };
  for (let i = 0; i < rawLines.length; i++) {
    const trimmed = rawLines[i].trim();
    if (!trimmed) continue;
    const windowFeatures = new Set();
    for (let k = i; k < Math.min(rawLines.length, i + anchorLines.length); k++) {
      for (const f of extractSimilarityFeatures(rawLines[k])) windowFeatures.add(f);
    }
    if (!windowFeatures.size) continue;
    let overlap = 0;
    for (const tk of windowFeatures) if (targetFeatures.has(tk)) overlap++;
    const score = overlap / Math.max(targetFeatures.size, Math.min(windowFeatures.size, targetFeatures.size * 1.5));
    if (score > best.score) {
      best = { line: i + 1, score: Number(Math.min(0.99, score).toFixed(2)), preview: trimmed.slice(0, 160) };
    }
  }
  if (best.score < 0.25 || best.line <= 0) return null;

  const spanLen = Math.min(14, Math.max(6, normTarget.split("\n").length + 4));
  const startLine = Math.max(1, best.line - 2);
  const endLine = Math.min(rawLines.length, startLine + spanLen - 1);
  const actualSnippet = rawLines
    .slice(startLine - 1, endLine)
    .map((ln, idx) => `${startLine + idx}: ${ln.slice(0, 220)}`)
    .join("\n");

  return {
    ...best,
    startLine,
    endLine,
    actualSnippet
  };
}

/**
 * Generate a compact, bounded Unified Diff between two text snapshots.
 * Trims common prefix/suffix first so typical surgical edits run in O(1) memory.
 */
export function buildCompactUnifiedDiff(
  beforeText,
  afterText,
  { filePath = "", contextLines = 3, maxLines = 120, maxChars = 6000 } = {}
) {
  const aRaw = String(beforeText ?? "").replace(/\r\n/g, "\n");
  const bRaw = String(afterText ?? "").replace(/\r\n/g, "\n");
  if (aRaw === bRaw) return "";

  const splitLines = (txt) => {
    if (txt.length === 0) return [];
    const arr = txt.split("\n");
    if (arr.length > 0 && arr[arr.length - 1] === "") arr.pop();
    return arr;
  };
  const aLines = splitLines(aRaw);
  const bLines = splitLines(bRaw);
  const ctx = Math.max(0, Math.min(8, Number(contextLines) || 3));

  // Strip common prefix and suffix
  let prefix = 0;
  const minLen = Math.min(aLines.length, bLines.length);
  while (prefix < minLen && aLines[prefix] === bLines[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < (minLen - prefix) &&
    aLines[aLines.length - 1 - suffix] === bLines[bLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  const aMid = aLines.slice(prefix, aLines.length - suffix);
  const bMid = bLines.slice(prefix, bLines.length - suffix);

  // Build edit ops over the changed middle window: { type: ' '=' '-' '+', line, aIdx, bIdx }
  const ops = [];
  const ctxPreStart = Math.max(0, prefix - ctx);
  for (let i = ctxPreStart; i < prefix; i++) {
    ops.push({ type: " ", line: aLines[i], aIdx: i, bIdx: i });
  }

  const m = aMid.length;
  const n = bMid.length;
  if (m === 0) {
    for (let j = 0; j < n; j++) ops.push({ type: "+", line: bMid[j], aIdx: prefix, bIdx: prefix + j });
  } else if (n === 0) {
    for (let i = 0; i < m; i++) ops.push({ type: "-", line: aMid[i], aIdx: prefix + i, bIdx: prefix });
  } else if (m * n <= 250000) {
    // Exact LCS DP on the compact middle window
    const dp = new Int32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i--) {
      const row = i * stride;
      const nextRow = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j--) {
        if (aMid[i] === bMid[j]) {
          dp[row + j] = dp[nextRow + j + 1] + 1;
        } else {
          const down = dp[nextRow + j];
          const right = dp[row + j + 1];
          dp[row + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        ops.push({ type: " ", line: aMid[i], aIdx: prefix + i, bIdx: prefix + j });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
        ops.push({ type: "-", line: aMid[i], aIdx: prefix + i, bIdx: prefix + j });
        i++;
      } else {
        ops.push({ type: "+", line: bMid[j], aIdx: prefix + i, bIdx: prefix + j });
        j++;
      }
    }
    while (i < m) {
      ops.push({ type: "-", line: aMid[i], aIdx: prefix + i, bIdx: prefix + j });
      i++;
    }
    while (j < n) {
      ops.push({ type: "+", line: bMid[j], aIdx: prefix + i, bIdx: prefix + j });
      j++;
    }
  } else {
    // Large diff fallback: emit changed window directly without O(m*n) memory
    for (let i = 0; i < m; i++) ops.push({ type: "-", line: aMid[i], aIdx: prefix + i, bIdx: prefix });
    for (let j = 0; j < n; j++) ops.push({ type: "+", line: bMid[j], aIdx: prefix + m, bIdx: prefix + j });
  }

  const ctxSufEnd = Math.min(aLines.length, aLines.length - suffix + ctx);
  for (let i = aLines.length - suffix; i < ctxSufEnd; i++) {
    const bIdx = bLines.length - suffix + (i - (aLines.length - suffix));
    ops.push({ type: " ", line: aLines[i], aIdx: i, bIdx });
  }

  // Group ops into hunks with at most `ctx` unchanged lines around each change
  const changeIndices = [];
  for (let k = 0; k < ops.length; k++) {
    if (ops[k].type !== " ") changeIndices.push(k);
  }
  if (changeIndices.length === 0) return "";

  const ranges = [];
  let rStart = Math.max(0, changeIndices[0] - ctx);
  let rEnd = Math.min(ops.length - 1, changeIndices[0] + ctx);
  for (let c = 1; c < changeIndices.length; c++) {
    const s = Math.max(0, changeIndices[c] - ctx);
    const e = Math.min(ops.length - 1, changeIndices[c] + ctx);
    if (s <= rEnd + 1) {
      rEnd = Math.max(rEnd, e);
    } else {
      ranges.push([rStart, rEnd]);
      rStart = s;
      rEnd = e;
    }
  }
  ranges.push([rStart, rEnd]);

  const out = [];
  if (filePath) {
    out.push(`--- a/${filePath}`);
    out.push(`+++ b/${filePath}`);
  }
  let truncated = false;
  for (const [s, e] of ranges) {
    const slice = ops.slice(s, e + 1);
    const first = slice[0];
    let oldCount = 0;
    let newCount = 0;
    for (const op of slice) {
      if (op.type === " " || op.type === "-") oldCount++;
      if (op.type === " " || op.type === "+") newCount++;
    }
    const oldStart = oldCount === 0 ? first.aIdx : first.aIdx + 1;
    const newStart = newCount === 0 ? first.bIdx : first.bIdx + 1;
    out.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      if (out.length >= maxLines) {
        truncated = true;
        break;
      }
      out.push(`${op.type}${op.line}`);
    }
    if (truncated) break;
  }

  let diffText = out.join("\n");
  if (diffText.length > maxChars) {
    diffText = diffText.slice(0, Math.max(0, maxChars - 24)) + "\n... [diff truncated]";
  } else if (truncated) {
    diffText += "\n... [diff truncated]";
  }
  return diffText;
}

function buildFuzzyCandidateSummary(rawLines, startIndices, maxShow = 4) {
  if (!Array.isArray(startIndices) || startIndices.length === 0) return "";
  const shown = startIndices.slice(0, maxShow).map((idx, n) => {
    const start = Math.max(0, idx - 1);
    const end = Math.min(rawLines.length, idx + 2);
    const snippet = rawLines
      .slice(start, end)
      .map((ln, offset) => `  L${start + offset + 1}: ${ln.slice(0, 140)}`)
      .join("\n");
    return `Match #${n + 1} (around L${idx + 1}):\n${snippet}`;
  });
  const more = startIndices.length > maxShow ? `\n... (+${startIndices.length - maxShow} more matches)` : "";
  return `\n${shown.join("\n")}${more}`;
}

export function editFileSafe({
  filePath,
  target,
  replacement,
  replaceAll = false,
  dryRun = false,
  fuzzyMatch = true,
  expectedSha256 = "",
  returnDiff = false
}) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }
  const fileStat = fs.statSync(filePath);
  if (fileStat.size > MAX_EDIT_FILE_BYTES) {
    throw new Error(`Refusing to edit file larger than ${Math.round(MAX_EDIT_FILE_BYTES / (1024 * 1024))}MB (${(fileStat.size / (1024 * 1024)).toFixed(1)}MB): ${filePath}`);
  }
  const buf = fs.readFileSync(filePath);
  const sha256Before = crypto.createHash("sha256").update(buf).digest("hex");
  if (expectedSha256 && sha256Before !== String(expectedSha256).trim().toLowerCase()) {
    return {
      ok: false,
      conflict: true,
      error: `SHA-256 conflict on ${filePath}: expected ${expectedSha256}, actual ${sha256Before}. Re-read the file before editing.`,
      actualSha256: sha256Before
    };
  }
  const { hasBom, text: raw } = decodeUtf8StrictOrThrow(filePath, buf);
  const isCrlf = raw.includes("\r\n");

  // Normalize to LF for matching so callers never trip over CRLF vs LF
  const normRaw = raw.replace(/\r\n/g, "\n");
  const normTarget = String(target ?? "").replace(/\r\n/g, "\n");
  const normReplacement = String(replacement ?? "").replace(/\r\n/g, "\n");

  if (!normTarget) throw new Error("target must be a non-empty string.");

  let count = 0;
  let pos = 0;
  while (true) {
    const idx = normRaw.indexOf(normTarget, pos);
    if (idx === -1) break;
    count++;
    pos = idx + normTarget.length;
  }

  let matchMode = "exact";
  let nextNorm = null;
  let replacedCount = 0;

  if (count === 0) {
    if (fuzzyMatch && !replaceAll) {
      const fz = findUniqueTrimmedBlockMatch(normRaw, normTarget);
      if (fz.matches.length === 1) {
        const startIdx = fz.matches[0];
        const nonEmptyOffset = fz.targetLines.findIndex((l) => l.trim().length > 0);
        const refIdx = nonEmptyOffset >= 0 ? nonEmptyOffset : 0;
        const shiftedRep = applyIndentationShift(
          normReplacement,
          fz.rawLines[startIdx + refIdx] || "",
          fz.targetLines[refIdx] || ""
        );
        const repLines = shiftedRep === "" ? [] : shiftedRep.split("\n");
        const updatedLines = [
          ...fz.rawLines.slice(0, startIdx),
          ...repLines,
          ...fz.rawLines.slice(startIdx + fz.targetLines.length)
        ];
        nextNorm = updatedLines.join("\n");
        matchMode = "fuzzy-whitespace";
        replacedCount = 1;
      } else if (fz.matches.length > 1) {
        const candSummary = buildFuzzyCandidateSummary(fz.rawLines, fz.matches);
        return {
          ok: false,
          error: `Target not found verbatim, and whitespace-tolerant match was ambiguous (${fz.matches.length} locations). Provide more surrounding context.${candSummary}`,
          matchCount: fz.matches.length,
          matchLines: fz.matches.map((idx) => idx + 1)
        };
      } else {
        const fzNe = findUniqueNonEmptyBlockMatch(normRaw, normTarget);
        if (fzNe.matches.length === 1) {
          const { startIdx, endIdx } = fzNe.matches[0];
          const firstTargetNonEmpty = normTarget.split("\n").find((l) => l.trim().length > 0) || "";
          const shiftedRep = applyIndentationShift(normReplacement, fzNe.rawLines[startIdx] || "", firstTargetNonEmpty);
          const repLines = shiftedRep === "" ? [] : shiftedRep.split("\n");
          nextNorm = [
            ...fzNe.rawLines.slice(0, startIdx),
            ...repLines,
            ...fzNe.rawLines.slice(endIdx + 1)
          ].join("\n");
          matchMode = "fuzzy-nonempty-lines";
          replacedCount = 1;
        } else if (fzNe.matches.length > 1) {
          const indices = fzNe.matches.map((m) => m.startIdx);
          const candSummary = buildFuzzyCandidateSummary(fzNe.rawLines, indices);
          return {
            ok: false,
            error: `Target not found verbatim, and blankline-tolerant match was ambiguous (${fzNe.matches.length} locations). Provide more surrounding context.${candSummary}`,
            matchCount: fzNe.matches.length,
            matchLines: indices.map((idx) => idx + 1)
          };
        }
      }
    }
    if (nextNorm === null) {
      const hint = findClosestLineHint(normRaw, normTarget);
      const snippetSuffix = hint?.actualSnippet
        ? ` Closest lines L${hint.startLine}-L${hint.endLine} (${Math.round(hint.score * 100)}% match):\n${hint.actualSnippet}`
        : "";
      return {
        ok: false,
        error: `Target text not found in file.${snippetSuffix}`,
        matchCount: 0,
        ...(hint ? { closestMatchHint: hint } : {})
      };
    }
  } else if (count > 1 && !replaceAll) {
    const multi = buildMultiMatchDisambiguationHint(normRaw, normTarget);
    return {
      ok: false,
      error: `Target matched ${count} times. Provide more surrounding context or set replaceAll=true.${multi.summary}`,
      matchCount: count,
      matchLines: multi.matchLines
    };
  } else {
    nextNorm = replaceAll
      ? normRaw.split(normTarget).join(normReplacement)
      : normRaw.replace(normTarget, () => normReplacement);
    replacedCount = replaceAll ? count : 1;
  }

  const restored = isCrlf ? nextNorm.replace(/\n/g, "\r\n") : nextNorm;
  const outBuf = hasBom
    ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(restored, "utf8")])
    : Buffer.from(restored, "utf8");

  let backupPath = null;
  if (!dryRun) {
    let origMode = null;
    try { origMode = fs.statSync(filePath).mode & 0o777; } catch {}
    backupPath = saveEditBackup(filePath, buf);
    atomicWriteFilePreserveMode(filePath, outBuf, origMode);
  }
  const sha256After = crypto.createHash("sha256").update(outBuf).digest("hex");
  const diff = returnDiff ? buildCompactUnifiedDiff(normRaw, nextNorm, { filePath }) : undefined;
  const diagnostics = runInstantSyntaxDiagnostics(filePath, nextNorm);
  const updatedWindow = (!dryRun && replacedCount === 1 && !returnDiff)
    ? buildPostEditContextWindow(nextNorm, normReplacement)
    : null;
  return {
    ok: true,
    dryRun,
    filePath,
    matchMode,
    replacedCount,
    preservedEol: isCrlf ? "CRLF" : "LF",
    preservedBom: hasBom,
    bytesBefore: buf.length,
    bytesAfter: outBuf.length,
    sha256Before,
    sha256After,
    ...(diagnostics.checker !== "none" ? { diagnostics } : {}),
    ...(updatedWindow ? { updatedWindow } : {}),
    ...(returnDiff ? { diff } : {}),
    ...(backupPath ? { backupPath, undoHint: "Restore with fs_manage(action='restore_backup', sourcePath=backupPath)." } : {})
  };
}

// Atomic multi-file / multi-hunk surgical edit (preserves CRLF/LF & UTF-8 BOM, case-normalized on Windows, rollback on write failure)
export function batchEditSafe(edits, resolvePathSafe, { dryRun = false, returnDiff = false } = {}) {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new Error("edits array must be non-empty.");
  }
  if (edits.length > 60) {
    throw new Error("Maximum 60 edits per batch_edit call.");
  }

  // Stage 1: in-memory simulation across all files (atomic validation)
  const isCaseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const fileStates = new Map();
  const plan = [];

  for (let i = 0; i < edits.length; i++) {
    const e = edits[i];
    if (!e || typeof e.target !== "string" || !e.target.length) {
      throw new Error(`Edit #${i + 1}: target must be a non-empty string.`);
    }
    const resolved = resolvePathSafe(e.filePath);
    let stateKey = resolved;
    try {
      const real = (process.platform === "win32" && typeof fs.realpathSync?.native === "function")
        ? fs.realpathSync.native(resolved)
        : fs.realpathSync(resolved);
      stateKey = isCaseInsensitive ? real.toLowerCase() : real;
    } catch {
      stateKey = isCaseInsensitive ? resolved.toLowerCase() : resolved;
    }
    if (!fileStates.has(stateKey)) {
      const fileStat = fs.statSync(resolved);
      if (fileStat.size > MAX_EDIT_FILE_BYTES) {
        throw new Error(`Edit #${i + 1} (${resolved}): refusing to edit file larger than ${Math.round(MAX_EDIT_FILE_BYTES / (1024 * 1024))}MB (${(fileStat.size / (1024 * 1024)).toFixed(1)}MB). Atomic batch aborted.`);
      }
      let existingTotalBytes = 0;
      for (const prevState of fileStates.values()) existingTotalBytes += prevState.bytesBefore;
      if (existingTotalBytes + fileStat.size > MAX_BATCH_EDIT_TOTAL_BYTES) {
        throw new Error(`Edit #${i + 1} (${resolved}): batch total file size exceeds ${Math.round(MAX_BATCH_EDIT_TOTAL_BYTES / (1024 * 1024))}MB safety cap. Atomic batch aborted.`);
      }
      const rawBuf = fs.readFileSync(resolved);
      const origMode = fileStat.mode & 0o777;
      const { hasBom, text: rawText } = decodeUtf8StrictOrThrow(resolved, rawBuf);
      const usesCrlf = rawText.includes("\r\n");
      const norm = rawText.replace(/\r\n/g, "\n");
      const sha256Before = crypto.createHash("sha256").update(rawBuf).digest("hex");
      fileStates.set(stateKey, { filePath: resolved, origBuf: rawBuf, origNorm: norm, origMode, sha256Before, hasBom, usesCrlf, norm, bytesBefore: rawBuf.length, editCount: 0 });
    }

    const st = fileStates.get(stateKey);
    if (e.expectedSha256 && st.sha256Before !== String(e.expectedSha256).trim().toLowerCase()) {
      throw new Error(`Edit #${i + 1} (${st.filePath}): SHA-256 conflict (expected ${e.expectedSha256}, actual ${st.sha256Before}).`);
    }
    const normTarget = e.target.replace(/\r\n/g, "\n");
    const normRep = (e.replacement ?? "").replace(/\r\n/g, "\n");
    const parts = st.norm.split(normTarget);
    const matchCount = parts.length - 1;
    let matchMode = "exact";

    if (matchCount === 0) {
      if (e.fuzzyMatch !== false && !e.replaceAll) {
        const fz = findUniqueTrimmedBlockMatch(st.norm, normTarget);
        if (fz.matches.length === 1) {
          const startIdx = fz.matches[0];
          const nonEmptyOffset = fz.targetLines.findIndex((l) => l.trim().length > 0);
          const refIdx = nonEmptyOffset >= 0 ? nonEmptyOffset : 0;
          const shiftedRep = applyIndentationShift(
            normRep,
            fz.rawLines[startIdx + refIdx] || "",
            fz.targetLines[refIdx] || ""
          );
          const repLines = shiftedRep === "" ? [] : shiftedRep.split("\n");
          st.norm = [
            ...fz.rawLines.slice(0, startIdx),
            ...repLines,
            ...fz.rawLines.slice(startIdx + fz.targetLines.length)
          ].join("\n");
          matchMode = "fuzzy-whitespace";
        } else if (fz.matches.length > 1) {
          const candSummary = buildFuzzyCandidateSummary(fz.rawLines, fz.matches);
          throw new Error(`Edit #${i + 1} (${st.filePath}): target not found verbatim, and whitespace-tolerant match was ambiguous (${fz.matches.length} locations). Provide more context.${candSummary}\nAtomic batch aborted (no files modified).`);
        } else {
          const fzNe = findUniqueNonEmptyBlockMatch(st.norm, normTarget);
          if (fzNe.matches.length === 1) {
            const { startIdx, endIdx } = fzNe.matches[0];
            const firstTargetNonEmpty = normTarget.split("\n").find((l) => l.trim().length > 0) || "";
            const shiftedRep = applyIndentationShift(normRep, fzNe.rawLines[startIdx] || "", firstTargetNonEmpty);
            const repLines = shiftedRep === "" ? [] : shiftedRep.split("\n");
            st.norm = [
              ...fzNe.rawLines.slice(0, startIdx),
              ...repLines,
              ...fzNe.rawLines.slice(endIdx + 1)
            ].join("\n");
            matchMode = "fuzzy-nonempty-lines";
          } else if (fzNe.matches.length > 1) {
            const indices = fzNe.matches.map((m) => m.startIdx);
            const candSummary = buildFuzzyCandidateSummary(fzNe.rawLines, indices);
            throw new Error(`Edit #${i + 1} (${st.filePath}): target not found verbatim, and blankline-tolerant match was ambiguous (${fzNe.matches.length} locations). Provide more context.${candSummary}\nAtomic batch aborted (no files modified).`);
          } else {
            const hint = findClosestLineHint(st.norm, normTarget);
            const hintMsg = hint?.actualSnippet
              ? `\nClosest lines L${hint.startLine}-L${hint.endLine} (${Math.round(hint.score * 100)}% match):\n${hint.actualSnippet}\n`
              : (hint ? ` Closest line #${hint.line} (${Math.round(hint.score * 100)}%): ${hint.preview}. ` : " ");
            throw new Error(`Edit #${i + 1} (${st.filePath}): target text not found.${hintMsg}Atomic batch aborted (no files modified).`);
          }
        }
      } else {
        const hint = findClosestLineHint(st.norm, normTarget);
        const hintMsg = hint?.actualSnippet
          ? `\nClosest lines L${hint.startLine}-L${hint.endLine} (${Math.round(hint.score * 100)}% match):\n${hint.actualSnippet}\n`
          : " ";
        throw new Error(`Edit #${i + 1} (${st.filePath}): target text not found.${hintMsg}Atomic batch aborted (no files modified).`);
      }
    } else if (matchCount > 1 && !e.replaceAll) {
      const multi = buildMultiMatchDisambiguationHint(st.norm, normTarget);
      throw new Error(`Edit #${i + 1} (${st.filePath}): target matched ${matchCount} times; set replaceAll=true or provide more context.${multi.summary}\nAtomic batch aborted.`);
    } else {
      st.norm = e.replaceAll ? parts.join(normRep) : (parts[0] + normRep + parts.slice(1).join(normTarget));
    }
    st.editCount += 1;
    plan.push({ index: i + 1, filePath: st.filePath, matchMode, replacedCount: e.replaceAll ? matchCount : 1 });
  }

  // Stage 2: prepare all outputs and create all backups BEFORE modifying any target file
  const preparedCommits = [];
  for (const st of fileStates.values()) {
    const outText = st.usesCrlf ? st.norm.replace(/\n/g, "\r\n") : st.norm;
    const outBuf = st.hasBom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(outText, "utf8")]) : Buffer.from(outText, "utf8");
    const sha256After = crypto.createHash("sha256").update(outBuf).digest("hex");
    preparedCommits.push({ st, outBuf, sha256After, backupPath: null });
  }
  if (!dryRun) {
    for (const item of preparedCommits) {
      item.backupPath = saveEditBackup(item.st.filePath, item.st.origBuf);
    }
  }

  const filesSummary = [];
  const writtenBackups = [];
  const perFileDiffCap = returnDiff ? Math.max(1200, Math.floor(8000 / Math.max(1, preparedCommits.length))) : 0;
  try {
    for (const item of preparedCommits) {
      const { st, outBuf, sha256After, backupPath } = item;
      if (!dryRun) {
        atomicWriteFilePreserveMode(st.filePath, outBuf, st.origMode);
        writtenBackups.push({ filePath: st.filePath, origBuf: st.origBuf, origMode: st.origMode, backupPath });
      }
      const diag = runInstantSyntaxDiagnostics(st.filePath, st.norm);
      filesSummary.push({
        filePath: st.filePath,
        editsApplied: st.editCount,
        preservedEol: st.usesCrlf ? "CRLF" : "LF",
        preservedBom: st.hasBom,
        bytesBefore: st.bytesBefore,
        bytesAfter: outBuf.length,
        sha256Before: st.sha256Before,
        sha256After,
        ...(diag.checker !== "none" ? { diagnostics: diag } : {}),
        ...(returnDiff ? { diff: buildCompactUnifiedDiff(st.origNorm, st.norm, { filePath: st.filePath, maxChars: perFileDiffCap }) } : {}),
        ...(!dryRun && backupPath ? { backupPath } : {})
      });
    }
  } catch (writeErr) {
    let rolledBack = 0;
    for (let i = writtenBackups.length - 1; i >= 0; i--) {
      try {
        atomicWriteFilePreserveMode(writtenBackups[i].filePath, writtenBackups[i].origBuf, writtenBackups[i].origMode);
        rolledBack++;
      } catch {}
    }
    // Clean up uncommitted backup artifacts created in Stage 2 when the batch write failed and rolled back
    for (const item of preparedCommits) {
      if (item.backupPath) {
        try { fs.rmSync(item.backupPath, { force: true }); } catch {}
        try { fs.rmSync(`${item.backupPath}.json`, { force: true }); } catch {}
      }
    }
    throw new Error(`Batch write failed (${writeErr?.message || writeErr}); rolled back ${rolledBack}/${writtenBackups.length} previously written file(s).`);
  }

  return { ok: true, dryRun, totalEdits: plan.length, files: filesSummary, details: plan };
}
