// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// ArkBridge v1.5 High-Fidelity Agent-Computer Interface (ACI) Enhancer:
// Implements lossless/reversible high-signal transformations inspired by SWE-agent ACI,
// Playwright MCP / agent-web-interface compact snapshots & UI diffing, Manus reversible
// JSON spooling, Cline/Attractor self-healing edit diagnostics, and enclosing AST scope headers.

const uiSnapshotBaselines = new Map(); // key -> { ts, pkg, act, sigMap: Map<key, line>, total }
const MAX_UI_BASELINES = 32;

function pruneUiBaselines(now, ttlMs) {
  for (const [k, v] of uiSnapshotBaselines.entries()) {
    if (now - v.ts > ttlMs) uiSnapshotBaselines.delete(k);
  }
  while (uiSnapshotBaselines.size > MAX_UI_BASELINES) {
    const first = uiSnapshotBaselines.keys().next().value;
    if (!first) break;
    uiSnapshotBaselines.delete(first);
  }
}

export function formatCompactAndroidNodeLine(n) {
  const ref = n.ref || `e${n.index ?? 0}`;
  const cls = n.class || "View";
  const parts = [`[${ref}] ${cls}`];
  const txt = typeof n.text === "string" ? n.text.replace(/\s+/g, " ").trim() : "";
  const desc = typeof n.desc === "string" ? n.desc.replace(/\s+/g, " ").trim() : "";
  if (txt) parts.push(JSON.stringify(txt.length > 72 ? `${txt.slice(0, 71)}…` : txt));
  if (desc && desc !== txt) parts.push(`desc=${JSON.stringify(desc.length > 56 ? `${desc.slice(0, 55)}…` : desc)}`);
  if (n.id) parts.push(`id=${n.id}`);
  if (Array.isArray(n.center) && n.center.length === 2) {
    parts.push(`@(${n.center[0]},${n.center[1]})`);
  }
  if (n.bounds && Number.isFinite(n.bounds.x1)) {
    parts.push(`[${n.bounds.x1},${n.bounds.y1}..${n.bounds.x2},${n.bounds.y2}]`);
  }
  const flags = [];
  if (n.clickable) flags.push("clk");
  if (n.longClickable) flags.push("long");
  if (n.editable) flags.push("edit");
  if (n.scrollable) flags.push("scr");
  if (n.focused) flags.push("foc");
  if (n.checked) flags.push("chk");
  if (n.selected) flags.push("sel");
  if (n.enabled === false) flags.push("dis");
  if (flags.length > 0) parts.push(flags.join(","));
  return parts.join(" ");
}

function makeAndroidNodeSemanticKey(n, idx) {
  const cx = Array.isArray(n.center) ? Math.round(n.center[0] / 6) : 0;
  const cy = Array.isArray(n.center) ? Math.round(n.center[1] / 6) : 0;
  const idPart = n.id || "";
  const txtPart = String(n.text || n.desc || "").trim().slice(0, 40);
  return `${n.class || "V"}|${idPart}|${txtPart}|${cx},${cy}|${n.ref || idx}`;
}

export function distillAndroidUiSnapshotForLlm(
  snap,
  { full = false, rawNodes = false, sessionKey = "default", diffTtlMs = 90_000 } = {}
) {
  if (!snap || typeof snap !== "object" || !Array.isArray(snap.nodes)) return snap;
  if (rawNodes === true) return snap;

  const nodes = snap.nodes;
  const compactLines = [];
  const alerts = [];
  const nextSigMap = new Map();

  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    const line = formatCompactAndroidNodeLine(n);
    compactLines.push(line);
    const semKey = makeAndroidNodeSemanticKey(n, i);
    nextSigMap.set(semKey, line);

    const hay = `${n.class || ""} ${n.fullClass || ""} ${n.id || ""} ${n.text || ""} ${n.desc || ""}`;
    if (/dialog|alert|toast|snackbar|popup|permissioncontroller|modal/i.test(hay)) {
      if (alerts.length < 8) alerts.push(line);
    }
  }

  const now = Date.now();
  pruneUiBaselines(now, diffTtlMs);
  const pkg = snap.foreground?.packageName || "";
  const act = snap.foreground?.activity || "";
  const cacheKey = `${sessionKey}::${snap.serial || "dev"}::${pkg}`;
  const prev = uiSnapshotBaselines.get(cacheKey);

  if (!full && prev && prev.act === act && (now - prev.ts) <= diffTtlMs && prev.total >= 6) {
    const added = [];
    let unchangedCount = 0;
    for (const [k, line] of nextSigMap.entries()) {
      if (prev.sigMap.has(k)) unchangedCount += 1;
      else added.push(line);
    }
    let removedCount = 0;
    for (const k of prev.sigMap.keys()) {
      if (!nextSigMap.has(k)) removedCount += 1;
    }
    const denom = Math.max(prev.total, compactLines.length, 1);
    const deltaRatio = (added.length + removedCount) / denom;
    if (deltaRatio <= 0.38) {
      uiSnapshotBaselines.set(cacheKey, { ts: now, pkg, act, sigMap: nextSigMap, total: compactLines.length });
      return {
        ok: snap.ok !== false,
        mode: unchangedCount === compactLines.length && removedCount === 0 ? "ui_unchanged" : "ui_diff",
        serial: snap.serial,
        dumpMode: snap.dumpMode,
        durationMs: snap.durationMs,
        foreground: snap.foreground,
        totalRawNodes: snap.totalRawNodes,
        returnedNodes: snap.returnedNodes,
        unchangedCount,
        addedNodes: added,
        removedCount,
        ...(alerts.length > 0 ? { alerts } : {}),
        hint: "Pass full=true to force full baseline uiTree."
      };
    }
  }

  uiSnapshotBaselines.set(cacheKey, { ts: now, pkg, act, sigMap: nextSigMap, total: compactLines.length });
  return {
    ok: snap.ok !== false,
    mode: "ui_baseline",
    serial: snap.serial,
    dumpMode: snap.dumpMode,
    ...(snap.activeAccessibilityCoexistence ? { activeAccessibilityCoexistence: true } : {}),
    durationMs: snap.durationMs,
    foreground: snap.foreground,
    totalRawNodes: snap.totalRawNodes,
    returnedNodes: snap.returnedNodes,
    truncated: Boolean(snap.truncated),
    ...(alerts.length > 0 ? { alerts } : {}),
    uiTree: compactLines
  };
}

export function clearAndroidUiSnapshotCache() {
  uiSnapshotBaselines.clear();
}

function diceBigramScore(aRaw, bRaw) {
  const a = String(aRaw || "").toLowerCase().replace(/\s+/g, "");
  const b = String(bRaw || "").toLowerCase().replace(/\s+/g, "");
  if (!a || !b) return 0;
  if (b.includes(a) || a.includes(b)) {
    return Math.min(0.99, 0.72 + (Math.min(a.length, b.length) / Math.max(a.length, b.length)) * 0.27);
  }
  if (a.length === 1 || b.length === 1) {
    let common = 0;
    for (const ch of a) if (b.includes(ch)) common += 1;
    return common / Math.max(a.length, b.length);
  }
  const gramsA = new Map();
  for (let i = 0; i < a.length - 1; i++) {
    const g = a.slice(i, i + 2);
    gramsA.set(g, (gramsA.get(g) || 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const g = b.slice(i, i + 2);
    const c = gramsA.get(g) || 0;
    if (c > 0) {
      overlap += 1;
      gramsA.set(g, c - 1);
    }
  }
  // Also reward shared single CJK characters when 2-char bigrams miss due to 1-char OCR glitch
  let charHits = 0;
  for (const ch of new Set(a)) {
    if (b.includes(ch)) charHits += 1;
  }
  const bigramDice = (2 * overlap) / ((a.length - 1) + (b.length - 1));
  const charScore = charHits / Math.max(new Set(a).size, 1);
  return Math.max(bigramDice, charScore * 0.78);
}

function stripOcrBox(box) {
  if (!box || typeof box !== "object") return box;
  const cx = Math.round(Number(box.cx ?? box.centerX ?? ((Number(box.x) || 0) + (Number(box.width) || 0) / 2)));
  const cy = Math.round(Number(box.cy ?? box.centerY ?? ((Number(box.y) || 0) + (Number(box.height) || 0) / 2)));
  return {
    text: String(box.text || "").trim(),
    cx,
    cy,
    x: Math.round(Number(box.x) || 0),
    y: Math.round(Number(box.y) || 0),
    width: Math.round(Number(box.width) || 0),
    height: Math.round(Number(box.height) || 0)
  };
}

export function distillDesktopOcrResult(res, { query = "", full = false, includeWords = false } = {}) {
  if (!res || typeof res !== "object") return res;
  if (full === true && includeWords === true) return res;

  const q = String(query || res.query || "").trim();
  const rawLines = Array.isArray(res.lines) ? res.lines : [];
  const rawMatches = Array.isArray(res.matches) ? res.matches : [];
  const cleanLines = rawLines.map(stripOcrBox).filter((l) => l && l.text);
  const cleanMatches = rawMatches.map(stripOcrBox).filter((m) => m && m.text);

  const baseMeta = {
    ok: res.ok !== false,
    ...(res.engine ? { engine: res.engine } : {}),
    width: res.width,
    height: res.height,
    ...(res.originX ? { originX: res.originX } : {}),
    ...(res.originY ? { originY: res.originY } : {}),
    ...(res.scaleX && res.scaleX !== 1 ? { scaleX: res.scaleX } : {}),
    ...(res.scaleY && res.scaleY !== 1 ? { scaleY: res.scaleY } : {}),
    lineCount: res.lineCount ?? cleanLines.length,
    ...(q ? { query: q } : {}),
    ...(res.clicked ? { clicked: res.clicked } : {})
  };

  if (full === true) {
    return { ...baseMeta, matches: cleanMatches, lines: cleanLines };
  }

  if (q && cleanMatches.length > 0) {
    const matchSet = new Set(cleanMatches.map((m) => `${m.text}@${m.cx},${m.cy}`));
    const nearby = [];
    for (const ln of cleanLines) {
      const key = `${ln.text}@${ln.cx},${ln.cy}`;
      if (matchSet.has(key)) continue;
      if (cleanMatches.some((m) => Math.abs(ln.cy - m.cy) <= 72)) {
        nearby.push(`${ln.text} @(${ln.cx},${ln.cy})`);
        if (nearby.length >= 14) break;
      }
    }
    return {
      ...baseMeta,
      matchCount: cleanMatches.length,
      matches: cleanMatches,
      ...(nearby.length > 0 ? { nearbyContext: nearby } : {})
    };
  }

  if (q && cleanMatches.length === 0) {
    const scored = cleanLines
      .map((ln) => ({ ...ln, score: Number(diceBigramScore(q, ln.text).toFixed(2)) }))
      .filter((ln) => ln.score >= 0.18)
      .sort((a, b) => b.score - a.score)
      .slice(0, 12);
    const seen = new Set();
    const screenTextIndex = [];
    for (const ln of cleanLines) {
      const label = `${ln.text} @(${ln.cx},${ln.cy})`;
      if (seen.has(ln.text) && screenTextIndex.length >= 25) continue;
      seen.add(ln.text);
      screenTextIndex.push(label);
      if (screenTextIndex.length >= 70) break;
    }
    return {
      ...baseMeta,
      matchCount: 0,
      matches: [],
      closestCandidates: scored,
      screenTextIndex
    };
  }

  // No query: full-screen OCR overview -> compact single-line entries preserving 100% coordinates
  return {
    ...baseMeta,
    compactLines: cleanLines.slice(0, 160).map((ln) => `${ln.text} @(${ln.cx},${ln.cy}) [${ln.width}x${ln.height}]`),
    ...(cleanLines.length > 160 ? { truncatedLines: cleanLines.length - 160 } : {})
  };
}

export function buildMultiMatchDisambiguationHint(normRaw, normTarget, { contextLines = 2, maxOccurrences = 4 } = {}) {
  if (!normRaw || !normTarget) return { matchLines: [], summary: "" };
  const allLines = normRaw.split("\n");
  const targetLineCount = normTarget.split("\n").length;

  // Build line start char offsets
  const lineOffsets = [0];
  for (let i = 0; i < allLines.length; i++) {
    lineOffsets.push(lineOffsets[i] + allLines[i].length + 1);
  }
  const offsetToLine = (charPos) => {
    let lo = 0;
    let hi = allLines.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lineOffsets[mid] <= charPos) {
        if (mid === allLines.length - 1 || lineOffsets[mid + 1] > charPos) return mid + 1;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return 1;
  };

  const matchLines = [];
  let searchFrom = 0;
  while (searchFrom <= normRaw.length) {
    const idx = normRaw.indexOf(normTarget, searchFrom);
    if (idx === -1) break;
    matchLines.push(offsetToLine(idx));
    searchFrom = idx + Math.max(1, normTarget.length);
  }

  const previews = matchLines.slice(0, maxOccurrences).map((startLn, idx) => {
    const endLn = Math.min(allLines.length, startLn + targetLineCount - 1);
    const from = Math.max(1, startLn - contextLines);
    const to = Math.min(allLines.length, endLn + contextLines);
    const snippet = [];
    for (let ln = from; ln <= to; ln++) {
      const mark = ln >= startLn && ln <= endLn ? ">" : " ";
      snippet.push(`${mark} ${ln}: ${allLines[ln - 1].slice(0, 140)}`);
    }
    return `[Match #${idx + 1} @ L${startLn}${endLn > startLn ? `-L${endLn}` : ""}]:\n${snippet.join("\n")}`;
  });

  const lineList = matchLines.slice(0, 10).map((l) => `L${l}`).join(", ") + (matchLines.length > 10 ? ", ..." : "");
  const summary = matchLines.length > 0
    ? ` Matched at ${lineList}.\n${previews.join("\n")}`
    : "";
  return { matchLines, summary };
}

export function buildPostEditContextWindow(nextNorm, normReplacement, { contextLines = 4, maxWindowLines = 18 } = {}) {
  if (!nextNorm || typeof normReplacement !== "string" || normReplacement.length > 2600) return null;
  const idx = normReplacement.length > 0 ? nextNorm.indexOf(normReplacement) : -1;
  if (idx < 0) return null;
  const prefix = nextNorm.slice(0, idx);
  const startLine = prefix.split("\n").length;
  const repLineCount = normReplacement.split("\n").length;
  const endLine = startLine + repLineCount - 1;
  const allLines = nextNorm.split("\n");
  const from = Math.max(1, startLine - contextLines);
  const to = Math.min(allLines.length, Math.min(from + maxWindowLines - 1, endLine + contextLines));
  const out = [];
  const scope = findEnclosingSignatureHeader(allLines, from);
  if (scope && scope.line < from) {
    out.push(`[Scope L${scope.line}: ${scope.signature}]`);
  }
  for (let ln = from; ln <= to; ln++) {
    out.push(`${ln}: ${allLines[ln - 1].slice(0, 160)}`);
  }
  return {
    startLine: from,
    endLine: to,
    totalLines: allLines.length,
    snippet: out.join("\n")
  };
}

const SCOPE_DECL_RE = /^(\s*)(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\b|class\b|interface\b|type\s+\w+\s*=|enum\b|struct\b|impl\b|pub\s+(?:async\s+)?fn\b|fn\s+\w+|func\s+|def\s+\w+|(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)/;

export function findEnclosingSignatureHeader(allLines, startLine) {
  if (!Array.isArray(allLines) || startLine <= 1 || allLines.length === 0) return null;
  const targetIdx = Math.min(allLines.length - 1, Math.max(0, startLine - 1));
  let refIndent = Infinity;
  for (let k = targetIdx; k < Math.min(allLines.length, targetIdx + 8); k++) {
    const ln = allLines[k];
    if (ln && ln.trim().length > 0) {
      refIndent = (ln.match(/^\s*/)?.[0]?.length) ?? 0;
      break;
    }
  }
  if (!Number.isFinite(refIndent)) refIndent = 999;

  const minScan = Math.max(0, targetIdx - 280);
  for (let i = targetIdx - 1; i >= minScan; i--) {
    const raw = allLines[i];
    if (!raw || !raw.trim()) continue;
    const m = raw.match(SCOPE_DECL_RE);
    if (!m) continue;
    const indent = m[1].length;
    if (indent < refIndent || indent === 0) {
      return {
        line: i + 1,
        signature: raw.trim().replace(/\s+/g, " ").slice(0, 140)
      };
    }
  }
  return null;
}

function isFlatScalarLeafObject(obj, maxKeys) {
  const keys = Object.keys(obj);
  if (keys.length === 0 || keys.length > maxKeys) return false;
  return keys.every((k) => {
    const v = obj[k];
    return v === null || v === undefined || typeof v === "number" || typeof v === "boolean" || typeof v === "string";
  });
}

export function summarizeJsonValue(val, depth = 0, tight = false) {
  if (val === null || val === undefined || typeof val === "number" || typeof val === "boolean") return val;
  const maxStr = tight ? 140 : 300;
  const maxDepth = tight ? 2 : 3;
  if (typeof val === "string") {
    return val.length > maxStr ? `${val.slice(0, maxStr)}... [len=${val.length}]` : val;
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return [];
    if (depth >= maxDepth) return `[Array(${val.length})]`;
    const smallCap = tight ? 3 : 5;
    if (val.length <= smallCap) return val.map((x) => summarizeJsonValue(x, depth + 1, tight));
    const sampleKeys = val[0] && typeof val[0] === "object" && !Array.isArray(val[0])
      ? Object.keys(val[0]).slice(0, 14)
      : undefined;
    const errSamples = val.filter((item) =>
      item && typeof item === "object" && (item.ok === false || item.error || item.error_code || item.errorSummary || item.fail > 0 || item.errs > 0)
    ).slice(0, 2).map((x) => summarizeJsonValue(x, depth + 1, tight));
    const headCount = tight ? 2 : 3;
    return {
      _arrayCount: val.length,
      ...(sampleKeys ? { itemKeys: sampleKeys } : {}),
      firstSamples: val.slice(0, headCount).map((x) => summarizeJsonValue(x, depth + 1, tight)),
      ...(errSamples.length > 0 ? { errorSamples: errSamples } : {}),
      last1: summarizeJsonValue(val[val.length - 1], depth + 1, tight)
    };
  }
  if (typeof val === "object") {
    const keys = Object.keys(val);
    if (depth >= maxDepth) {
      if (depth === maxDepth && isFlatScalarLeafObject(val, tight ? 6 : 10)) {
        const leafStrCap = tight ? 80 : 140;
        const leaf = {};
        for (const k of keys) {
          const v = val[k];
          leaf[k] = typeof v === "string" && v.length > leafStrCap
            ? `${v.slice(0, leafStrCap)}... [len=${v.length}]`
            : v;
        }
        return leaf;
      }
      return `{Object(${keys.length}) keys=[${keys.slice(0, 8).join(",")}${keys.length > 8 ? ",..." : ""}]}`;
    }
    const limit = depth === 0 ? (tight ? 14 : 22) : (tight ? 6 : 10);
    const out = {};
    for (const k of keys.slice(0, limit)) {
      out[k] = summarizeJsonValue(val[k], depth + 1, tight);
    }
    if (keys.length > limit) {
      out._omittedKeys = { totalKeys: keys.length, omittedCount: keys.length - limit, sampleMoreKeys: keys.slice(limit, limit + 10) };
    }
    return out;
  }
  return String(val);
}

export function tryDistillOversizedJsonPayload(
  rawBody,
  { spillPath = "", payloadId = "", minCharsToDistill = 9000 } = {}
) {
  if (typeof rawBody !== "string" || rawBody.length < minCharsToDistill) return null;

  let prefixHeader = "";
  let suffixFooter = "";
  let jsonCandidate = rawBody.trim();

  // Handle exec_run STDOUT envelope wrapping a large JSON dump (including trailing [RTK compact: ...] tag)
  const stdoutMarker = "--- STDOUT ---\n";
  const stderrMarker = "\n--- STDERR ---";
  const outIdx = rawBody.indexOf(stdoutMarker);
  if (outIdx >= 0) {
    const errIdx = rawBody.lastIndexOf(stderrMarker);
    if (errIdx > outIdx) {
      const innerRaw = rawBody.slice(outIdx + stdoutMarker.length, errIdx).trim();
      const innerCleaned = innerRaw.replace(/\n\[RTK compact[^\n]*\]\s*$/i, "").trim();
      const tailAfter = rawBody.slice(errIdx);
      if ((innerCleaned.startsWith("{") && innerCleaned.endsWith("}")) || (innerCleaned.startsWith("[") && innerCleaned.endsWith("]"))) {
        prefixHeader = rawBody.slice(0, outIdx + stdoutMarker.length);
        jsonCandidate = innerCleaned;
        suffixFooter = tailAfter;
      }
    }
  } else {
    jsonCandidate = jsonCandidate.replace(/\n\[RTK compact[^\n]*\]\s*$/i, "").trim();
  }

  if (!((jsonCandidate.startsWith("{") && jsonCandidate.endsWith("}")) || (jsonCandidate.startsWith("[") && jsonCandidate.endsWith("]")))) {
    return null;
  }

  let parsed;
  try {
    parsed = JSON.parse(jsonCandidate);
  } catch {
    return null;
  }

  const metaHeader = {
    fullVerbatimChars: rawBody.length,
    ...(spillPath ? { spillPath } : {}),
    ...(payloadId ? { payloadId } : {}),
    drillDownHint: payloadId
      ? `Full lossless JSON saved. Search via fs_read(action="search_output", payloadId="${payloadId}", query="...") or slice via fs_read(action="read_output", payloadId="${payloadId}", startLine=1, endLine=120)${spillPath ? ` or SQL via data_query(filePath=${JSON.stringify(spillPath)}, sql="SELECT * FROM data LIMIT 20")` : ""}.`
      : (spillPath ? `Full lossless JSON saved at ${spillPath}.` : "Summarized large JSON structure.")
  };

  let compactJson = JSON.stringify({ _reversibleJsonDigest: metaHeader, data: summarizeJsonValue(parsed, 0, false) }, null, 2);
  if (compactJson.length > 7600) {
    compactJson = JSON.stringify({ _reversibleJsonDigest: metaHeader, data: summarizeJsonValue(parsed, 0, true) }, null, 2);
  }
  const finalOut = `${prefixHeader}${compactJson}${suffixFooter ? `\n${suffixFooter.trimStart()}` : ""}`;
  if (finalOut.length >= rawBody.length * 0.82) return null;
  return finalOut;
}

const SAFE_DIAGNOSTIC_BASENAMES = new Set([
  "hub-audit.sqlite",
  "hub-audit.sqlite-wal",
  "hub-audit.sqlite-shm",
  "nerve-cockpit.sqlite",
  "nerve-cockpit.sqlite-wal",
  "nerve-cockpit.sqlite-shm",
  "audit.jsonl",
  "file-receipts.jsonl",
  "telemetry-metrics.json",
  "sync-deploy.log",
  "hub-daemon.log"
]);

const SAFE_TEMP_IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif"]);

function isInsideDirNoEscape(parentDir, candidateAbs) {
  if (!parentDir) return false;
  const absParent = path.resolve(parentDir);
  const rel = path.relative(absParent, candidateAbs);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  return true;
}

function assertRegularNonSymlinkFile(absPath) {
  const lst = fs.lstatSync(absPath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`Diagnostic path must be a regular non-symlink file: ${absPath}`);
  }
  return absPath;
}

export function tryResolveSafeReadOnlyDiagnosticPath(
  rawPath,
  { dataDir = "", tmpCapturesDir = "", allowTempImages = false } = {}
) {
  if (!rawPath || typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  let absCand;
  try {
    absCand = path.resolve(trimmed);
  } catch {
    return null;
  }
  if (!fs.existsSync(absCand)) return null;

  try {
    if (tmpCapturesDir && isInsideDirNoEscape(tmpCapturesDir, absCand)) {
      return assertRegularNonSymlinkFile(absCand);
    }
    if (dataDir) {
      const absData = path.resolve(dataDir);
      if (
        isInsideDirNoEscape(path.join(absData, "tmp_spill"), absCand) ||
        isInsideDirNoEscape(path.join(absData, "tmp_captures"), absCand)
      ) {
        return assertRegularNonSymlinkFile(absCand);
      }
      if (path.dirname(absCand).toLowerCase() === absData.toLowerCase()) {
        const base = path.basename(absCand).toLowerCase();
        if (SAFE_DIAGNOSTIC_BASENAMES.has(base)) {
          return assertRegularNonSymlinkFile(absCand);
        }
      }
    }
    if (allowTempImages) {
      const ext = path.extname(absCand).toLowerCase();
      if (SAFE_TEMP_IMAGE_EXTS.has(ext) && isInsideDirNoEscape(os.tmpdir(), absCand)) {
        return assertRegularNonSymlinkFile(absCand);
      }
    }
  } catch {
    return null;
  }
  return null;
}
