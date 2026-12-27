// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import { scanSymbolsFromText, detectSymbolLanguage } from "./code-symbols.mjs";
import { estimateTextTokens } from "../core/live-telemetry.mjs";

// Clean-room AST Skeletonizer & Personalized PageRank RepoMap Engine (Apache-2.0)
// Inspired by Aider's RepoMap (Apache-2.0) & Repomix --compress (MIT):
//   1. `skeleton` mode: strips function/method bodies while preserving imports, exports,
//      signatures, and exact [Lstart-Lend] source coordinates (~70-82% token reduction).
//   2. `pagerank_map` mode: constructs a cross-file symbol definition/reference multi-graph,
//      runs power-iteration Personalized PageRank biased toward `focusFiles`, and binary-searches
//      the highest-ranked architectural skeleton that fits strictly inside `tokenBudget` (default 2,048 tokens).

const FILE_ANALYSIS_CACHE = new Map(); // absPath -> { sig, symbols, imports, identifiers, skeleton }
const MAX_CACHE_FILES = 1500;

const IDENT_RE = /\b[A-Za-z_$][A-Za-z0-9_$]{2,63}\b/g;
const IMPORT_LINE_RE = /^\s*(?:import\s+.+|from\s+\S+\s+import\s+.+|using\s+[A-Za-z0-9_.]+;|package\s+[A-Za-z0-9_.]+|use\s+[A-Za-z0-9_:]+|extends\s+[A-Za-z0-9_]+|class_name\s+[A-Za-z0-9_]+)/;

const STOP_IDENTS = new Set([
  "const", "let", "var", "function", "async", "await", "return", "export", "import", "from", "default",
  "class", "interface", "type", "enum", "struct", "impl", "pub", "fn", "def", "self", "this", "super",
  "true", "false", "null", "undefined", "void", "string", "number", "boolean", "object", "Array", "Map",
  "Set", "Promise", "Error", "Math", "JSON", "Date", "Buffer", "Object", "String", "Number", "Boolean",
  "console", "process", "window", "document", "for", "while", "switch", "case", "break", "continue",
  "try", "catch", "finally", "throw", "new", "typeof", "instanceof", "else", "elif", "None", "True", "False"
]);

function extractFileAnalysis(absPath, rawText, mtimeMs, size) {
  const sig = `${size}:${Math.trunc(mtimeMs)}`;
  const cached = FILE_ANALYSIS_CACHE.get(absPath);
  if (cached && cached.sig === sig) return cached;

  const lang = detectSymbolLanguage(absPath);
  const lines = rawText.split(/\r?\n/);
  const symbols = lang ? scanSymbolsFromText(rawText, lang) : [];

  const importLines = [];
  for (let i = 0; i < Math.min(lines.length, 80); i++) {
    const trimmed = lines[i].trim();
    if (IMPORT_LINE_RE.test(trimmed)) {
      importLines.push({ line: i + 1, text: trimmed.slice(0, 140) });
      if (importLines.length >= 16) break;
    }
  }

  // Extract identifier frequency map for cross-file reference edge scoring
  const identCounts = new Map();
  let match;
  IDENT_RE.lastIndex = 0;
  while ((match = IDENT_RE.exec(rawText)) !== null) {
    const tok = match[0];
    if (STOP_IDENTS.has(tok)) continue;
    identCounts.set(tok, (identCounts.get(tok) || 0) + 1);
  }

  // Build Repomix-style compressed skeleton (imports + signatures with exact Lstart-Lend)
  const skelLines = [];
  for (const imp of importLines) {
    skelLines.push(`L${imp.line}: ${imp.text}`);
  }
  if (importLines.length && symbols.length) skelLines.push("");
  for (const sym of symbols) {
    const sigLine = (lines[sym.startLine - 1] || sym.signature || sym.name).trim().replace(/\s*\{\s*$/, "");
    skelLines.push(`L${sym.startLine}-L${sym.endLine} [${sym.kind}] ${sigLine} { /* ... */ }`);
  }
  const skeleton = skelLines.length > 0
    ? skelLines.join("\n")
    : lines.slice(0, 25).map((l, idx) => `L${idx + 1}: ${l}`).join("\n");

  const entry = { sig, lang, lineCount: lines.length, symbols, importLines, identCounts, skeleton, lines };
  if (FILE_ANALYSIS_CACHE.size >= MAX_CACHE_FILES) {
    const first = FILE_ANALYSIS_CACHE.keys().next().value;
    if (first) FILE_ANALYSIS_CACHE.delete(first);
  }
  FILE_ANALYSIS_CACHE.set(absPath, entry);
  return entry;
}

export function runPersonalizedPageRank(nodeCount, outEdges, personalization, { damping = 0.85, iterations = 25 } = {}) {
  if (nodeCount === 0) return [];
  let ranks = new Float64Array(nodeCount);
  const pers = new Float64Array(nodeCount);
  let persSum = 0;
  for (let i = 0; i < nodeCount; i++) {
    pers[i] = personalization[i] > 0 ? personalization[i] : 1;
    persSum += pers[i];
  }
  for (let i = 0; i < nodeCount; i++) {
    pers[i] /= persSum;
    ranks[i] = pers[i];
  }

  for (let iter = 0; iter < iterations; iter++) {
    const next = new Float64Array(nodeCount);
    let danglingMass = 0;

    for (let u = 0; u < nodeCount; u++) {
      const rawEdges = outEdges[u];
      const targets = rawEdges instanceof Map ? rawEdges : rawEdges?.targets;
      const totalWeight = rawEdges instanceof Map
        ? [...rawEdges.values()].reduce((acc, v) => acc + v, 0)
        : (rawEdges?.totalWeight || 0);
      if (!targets || totalWeight <= 0) {
        danglingMass += ranks[u];
        continue;
      }
      const share = (damping * ranks[u]) / totalWeight;
      for (const [v, w] of targets.entries()) {
        next[v] += share * w;
      }
    }

    const baseFactor = (1 - damping) + damping * danglingMass;
    for (let i = 0; i < nodeCount; i++) {
      next[i] += baseFactor * pers[i];
    }
    ranks = next;
  }

  return Array.from(ranks);
}

export function buildRepoSkeletonOrPageRankMap({
  rootDir,
  files = [], // [{ rel, abs, raw, size, mtimeMs }]
  mode = "pagerank_map", // "skeleton" | "pagerank_map"
  focusFiles = [],
  tokenBudget = 2048,
  format = "markdown"
}) {
  const analyses = files.map((f) => ({
    ...f,
    analysis: extractFileAnalysis(f.abs, f.raw, f.mtimeMs || 0, f.size || f.raw.length)
  }));

  if (mode === "skeleton") {
    const chunks = [];
    let rawTokensTotal = 0;
    let skelTokensTotal = 0;

    for (const item of analyses) {
      const rawTok = estimateTextTokens(item.raw);
      const skelTok = estimateTextTokens(item.analysis.skeleton);
      rawTokensTotal += rawTok;
      skelTokensTotal += skelTok;
      chunks.push(
        format === "xml"
          ? `<file path="${item.rel}" mode="skeleton" rawTokens="${rawTok}" skeletonTokens="${skelTok}">\n${item.analysis.skeleton}\n</file>`
          : `## ${item.rel} (${skelTok} tok, raw ${rawTok} tok)\n\`\`\`\n${item.analysis.skeleton}\n\`\`\``
      );
    }

    const savedPct = rawTokensTotal > 0 ? Math.max(0, Math.round(((rawTokensTotal - skelTokensTotal) / rawTokensTotal) * 100)) : 0;
    const header =
      `# Repository AST Skeleton: ${path.basename(rootDir)}\n` +
      `Files: ${analyses.length} | Skeleton Tokens: ~${skelTokensTotal} (Raw ~${rawTokensTotal}, -${savedPct}%)\n` +
      `[Note: Function bodies elided. Use code_intel(action="read_symbol") or fs_read before line-range edits.]\n\n`;
    const digest = `${header}${chunks.join("\n\n")}`;
    return {
      ok: true,
      mode: "skeleton",
      fileCount: analyses.length,
      rawTokens: rawTokensTotal,
      estimatedTokens: estimateTextTokens(digest),
      savedPct,
      digest
    };
  }

  // mode === "pagerank_map": Aider-style cross-file Symbol Multi-Graph + Personalized PageRank
  const n = analyses.length;
  const defIndex = new Map(); // symbolName -> Set<fileIdx>
  for (let i = 0; i < n; i++) {
    for (const sym of analyses[i].analysis.symbols) {
      if (!sym.name || sym.name.length < 3 || STOP_IDENTS.has(sym.name)) continue;
      if (!defIndex.has(sym.name)) defIndex.set(sym.name, new Set());
      defIndex.get(sym.name).add(i);
    }
  }

  const outEdges = Array.from({ length: n }, () => ({ targets: new Map(), totalWeight: 0 }));
  for (let src = 0; src < n; src++) {
    const idents = analyses[src].analysis.identCounts;
    for (const [ident, freq] of idents.entries()) {
      const defs = defIndex.get(ident);
      if (!defs || defs.size === 0 || defs.size > 12) continue;
      // Specificity IDF weight: unique symbol names carry much stronger architectural coupling
      const idf = 1 / defs.size;
      const weight = Math.log2(1 + freq) * idf * (ident.length >= 8 ? 1.5 : 1.0);
      for (const dst of defs) {
        if (dst === src) continue;
        const prev = outEdges[src].targets.get(dst) || 0;
        outEdges[src].targets.set(dst, prev + weight);
        outEdges[src].totalWeight += weight;
      }
    }
  }

  const focusSet = new Set(
    (Array.isArray(focusFiles) ? focusFiles : [])
      .map((f) => String(f || "").replace(/\\/g, "/").toLowerCase())
      .filter(Boolean)
  );
  const personalization = analyses.map((item) => {
    const relLow = item.rel.toLowerCase();
    for (const f of focusSet) {
      if (relLow === f || relLow.endsWith(`/${f}`) || f.endsWith(relLow)) return 12.0;
    }
    return 1.0;
  });

  const fileRanks = runPersonalizedPageRank(n, outEdges, personalization);

  // Rank individual symbol definitions by (fileRank * symbolBoost)
  const rankedItems = [];
  let rawTokensTotal = 0;
  for (let i = 0; i < n; i++) {
    const item = analyses[i];
    rawTokensTotal += estimateTextTokens(item.raw);
    const fRank = fileRanks[i] || 0;
    const syms = item.analysis.symbols;
    if (syms.length === 0) {
      rankedItems.push({
        fileIdx: i,
        rel: item.rel,
        fileRank: fRank,
        score: fRank * 0.6,
        line: 1,
        entryText: `  (module file, ${item.analysis.lineCount} lines)`
      });
      continue;
    }
    for (const sym of syms) {
      const refCount = defIndex.has(sym.name) ? 1 : 0;
      const sigLine = (item.analysis.lines[sym.startLine - 1] || sym.signature || sym.name)
        .trim()
        .replace(/\s*\{\s*$/, "")
        .slice(0, 140);
      const exportBoost = /\bexport\b|\bpub\b|\bpublic\b/.test(sigLine) ? 1.45 : 1.0;
      const kindBoost = sym.kind === "class" || sym.kind === "interface" ? 1.25 : 1.0;
      rankedItems.push({
        fileIdx: i,
        rel: item.rel,
        fileRank: fRank,
        score: fRank * exportBoost * kindBoost * (1 + refCount * 0.1),
        line: sym.startLine,
        entryText: `  L${sym.startLine}-L${sym.endLine}: ${sigLine}`
      });
    }
  }

  rankedItems.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel) || a.line - b.line);

  const budget = Math.max(256, Math.min(32000, Number(tokenBudget) || 2048));
  const renderPrefix = (k) => {
    const slice = rankedItems.slice(0, k);
    const byFile = new Map();
    for (const it of slice) {
      if (!byFile.has(it.rel)) byFile.set(it.rel, { rank: it.fileRank, entries: [] });
      byFile.get(it.rel).entries.push(it);
    }
    const blocks = [];
    const sortedFiles = [...byFile.entries()].sort((a, b) => b[1].rank - a[1].rank);
    for (const [rel, group] of sortedFiles) {
      group.entries.sort((a, b) => a.line - b.line);
      blocks.push(`${rel} (rank=${(group.rank * 100).toFixed(2)}%)\n${group.entries.map((e) => e.entryText).join("\n")}`);
    }
    return { text: blocks.join("\n\n"), filesIncluded: sortedFiles.length, symbolsIncluded: slice.length };
  };

  // Binary search maximum prefix k fitting strictly inside `budget` tokens
  let lo = Math.min(1, rankedItems.length);
  let hi = rankedItems.length;
  let best = renderPrefix(lo);
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const cand = renderPrefix(mid);
    const tok = estimateTextTokens(cand.text) + 75; // reserve header budget
    if (tok <= budget || mid <= 1) {
      best = cand;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  const header =
    `# RepoMap (Personalized PageRank): ${path.basename(rootDir)}\n` +
    `Ranked Files: ${best.filesIncluded}/${analyses.length} | Ranked Symbols: ${best.symbolsIncluded}/${rankedItems.length} | Budget: <=${budget} tok (Raw repo ~${rawTokensTotal} tok)\n` +
    `[Tip: Use code_intel(action="read_symbol", filePath, symbol) to inspect any ranked symbol body.]\n\n`;
  const digest = `${header}${best.text}`;
  const estTok = estimateTextTokens(digest);
  const savedPct = rawTokensTotal > 0 ? Math.max(0, Math.round(((rawTokensTotal - estTok) / rawTokensTotal) * 100)) : 0;

  return {
    ok: true,
    mode: "pagerank_map",
    fileCount: analyses.length,
    filesIncluded: best.filesIncluded,
    symbolsIncluded: best.symbolsIncluded,
    totalSymbolsScanned: rankedItems.length,
    tokenBudget: budget,
    rawTokens: rawTokensTotal,
    estimatedTokens: estTok,
    savedPct,
    digest
  };
}
