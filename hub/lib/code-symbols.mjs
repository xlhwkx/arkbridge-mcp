// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { findSymbolRangeSafe, codeOutlineSafe } from "./code-outline.mjs";
import { saveEditBackup, atomicWriteFilePreserveMode } from "./exec-utils.mjs";
import { buildCompactUnifiedDiff } from "./file-edit.mjs";
import { runInstantSyntaxDiagnostics } from "./post-edit-diagnostics.mjs";

// Clean-room Apache-2.0 Multi-Language Symbolic Retrieval & Replacement Engine
// Extends symbol awareness to Kotlin (.kt), Vue (.vue), CSS (.css), GDScript (.gd) alongside TS/JS/Go/C#/Python/Rust/PS1.

const SUPPORTED_SYMBOL_EXTS = new Set([
  ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".mts", ".cts",
  ".py", ".go", ".cs", ".rs", ".kt", ".kts", ".vue", ".css", ".scss", ".gd", ".ps1"
]);

export function detectSymbolLanguage(filePath = "") {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  return SUPPORTED_SYMBOL_EXTS.has(ext) ? ext : "";
}

function scanIndentSpanFromLine(lines, startIdx) {
  const baseLine = lines[startIdx] || "";
  const baseIndent = (baseLine.match(/^(\s*)/)?.[1] || "").replace(/\t/g, "    ").length;
  let lastContentLine = startIdx + 1;
  for (let i = startIdx + 1; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = (lines[i].match(/^(\s*)/)?.[1] || "").replace(/\t/g, "    ").length;
    if (indent <= baseIndent) break;
    lastContentLine = i + 1;
  }
  return { endLine: Math.max(startIdx + 1, lastContentLine) };
}

export function scanSymbolsFromText(rawText = "", langOrExt = "") {
  const clean = String(rawText || "").replace(/^\uFEFF/, "");
  const lines = clean.split(/\r?\n/);
  const ext = String(langOrExt || "").startsWith(".")
    ? String(langOrExt).toLowerCase()
    : `.${String(langOrExt || "").toLowerCase()}`;

  const extDefs = collectExtendedSymbols(lines, ext);
  if (extDefs.length > 0) {
    return extDefs.map((d) => {
      const span = d.kind === "vue_section"
        ? { endLine: Math.min(lines.length, d.lineIdx + 20) }
        : scanBraceSpanFromLine(lines, d.defIdx);
      return {
        name: d.name,
        kind: d.kind,
        startLine: d.lineIdx + 1,
        endLine: Math.min(lines.length, Math.max(d.lineIdx + 1, span.endLine)),
        signature: d.signature
      };
    });
  }

  const isIndentLang = ext === ".py" || ext === ".gd";
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("/*") || trimmed.startsWith("*")) {
      continue;
    }
    let m = null;
    let kind = "function";

    if (ext === ".py") {
      m = line.match(/^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/);
      if (m) kind = "function";
      else {
        m = line.match(/^\s*class\s+([A-Za-z_][\w]*)\b/);
        if (m) kind = "class";
      }
    } else if (ext === ".gd") {
      m = line.match(/^\s*(?:static\s+)?func\s+([A-Za-z_][\w]*)\s*\(/);
      if (m) kind = "function";
      else {
        m = line.match(/^\s*class\s+([A-Za-z_][\w]*)\b/);
        if (m) kind = "class";
      }
    } else if (ext === ".go") {
      m = line.match(/^\s*func\s+(?:\([^)]+\)\s*)?([A-Za-z_][\w]*)\s*\(/);
      if (m) kind = "function";
      else {
        m = line.match(/^\s*type\s+([A-Za-z_][\w]*)\s+(?:struct|interface)\b/);
        if (m) kind = "type";
      }
    } else if (ext === ".rs") {
      m = line.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]*)\b/);
      if (m) kind = "function";
      else {
        m = line.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait)\s+([A-Za-z_][\w]*)\b/);
        if (m) kind = "type";
      }
    } else if (ext === ".cs") {
      m = line.match(/^\s*(?:(?:public|private|protected|internal|abstract|sealed|static|partial)\s+)*(?:class|interface|struct|record|enum)\s+([A-Za-z_][\w]*)\b/);
      if (m) kind = "class";
      else {
        m = line.match(/^\s*(?:(?:public|private|protected|internal|static|virtual|override|async)\s+)+[A-Za-z0-9_<>,.?[\]]+\s+([A-Za-z_][\w]*)\s*\(/);
        if (m) kind = "method";
      }
    } else {
      m = line.match(/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*[(<]/);
      if (m) kind = "function";
      if (!m) {
        m = line.match(/^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(class|interface|type|enum)\s+([A-Za-z_$][\w$]*)\b/);
        if (m) {
          kind = m[1];
          m = [m[0], m[2]];
        }
      }
      if (!m) {
        m = line.match(/^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/);
        if (m) kind = "const_fn";
      }
    }

    if (m && m[1]) {
      const span = isIndentLang ? scanIndentSpanFromLine(lines, i) : scanBraceSpanFromLine(lines, i);
      out.push({
        name: m[1],
        kind,
        startLine: i + 1,
        endLine: Math.min(lines.length, Math.max(i + 1, span.endLine)),
        signature: trimmed.slice(0, 140)
      });
    }
  }
  return out;
}

function scanBraceSpanFromLine(lines, startIdx) {
  let depth = 0;
  let sawOpen = false;
  let inBlockComment = false;
  let inStr = null;

  for (let i = startIdx; i < lines.length; i++) {
    const ln = lines[i];
    for (let c = 0; c < ln.length; c++) {
      const ch = ln[c];
      const next = ln[c + 1] || "";
      const next2 = ln[c + 2] || "";

      if (inBlockComment) {
        if (ch === "*" && next === "/") { inBlockComment = false; c++; }
        continue;
      }
      if (inStr) {
        if (inStr === '"""') {
          if (ch === '"' && next === '"' && next2 === '"') { inStr = null; c += 2; }
          continue;
        }
        if (ch === "\\") { c++; continue; }
        if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === "/" && next === "/") break;
      if (ch === "/" && next === "*") { inBlockComment = true; c++; continue; }
      if (ch === '"' && next === '"' && next2 === '"') { inStr = '"""'; c += 2; continue; }
      if (ch === '"' || ch === "'" || ch === "`") { inStr = ch; continue; }

      if (ch === "{") {
        depth += 1;
        sawOpen = true;
      } else if (ch === "}" && sawOpen) {
        depth -= 1;
        if (depth === 0) {
          return { startLine: startIdx + 1, endLine: i + 1 };
        }
      }
    }
    if (inStr === '"' || inStr === "'") inStr = null;
    if (!sawOpen && i - startIdx > 18) break;
  }
  return { startLine: startIdx + 1, endLine: Math.min(lines.length, startIdx + 25) };
}

function collectExtendedSymbols(lines, ext) {
  const defs = [];
  if (ext === ".kt" || ext === ".kts") {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
      let m = line.match(/^\s*(?:(?:public|private|protected|internal|open|abstract|final|override|suspend|inline|operator|infix|tailrec|external)\s+)*fun\s+(?:<[^>]+>\s+)?(?:[A-Za-z_][\w.<>?]*\.)?([A-Za-z_][\w]*)\s*\(/);
      if (m) {
        // Include preceding @Annotation lines
        let startIdx = i;
        while (startIdx > 0 && lines[startIdx - 1].trim().startsWith("@")) startIdx--;
        defs.push({ name: m[1], kind: "kotlin_fun", lineIdx: startIdx, defIdx: i, signature: trimmed.slice(0, 140) });
        continue;
      }
      m = line.match(/^\s*(?:(?:public|private|protected|internal|open|abstract|sealed|data|enum|annotation|value|inner)\s+)*(class|interface|object)\s+([A-Za-z_][\w]*)/);
      if (m) {
        let startIdx = i;
        while (startIdx > 0 && lines[startIdx - 1].trim().startsWith("@")) startIdx--;
        defs.push({ name: m[2], kind: `kotlin_${m[1]}`, lineIdx: startIdx, defIdx: i, signature: trimmed.slice(0, 140) });
      }
    }
    return defs;
  }

  if (ext === ".css" || ext === ".scss") {
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith("/*") || trimmed.startsWith("*") || trimmed.startsWith("//")) continue;
      const m = trimmed.match(/^([.#@][A-Za-z0-9_.:#>\s,\-[\]="'()+~*]+?)\s*\{/);
      if (m) {
        const selector = m[1].replace(/\s+/g, " ").trim();
        defs.push({ name: selector, kind: "css_rule", lineIdx: i, defIdx: i, signature: selector.slice(0, 140) });
      }
    }
    return defs;
  }

  if (ext === ".vue") {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("<!--")) continue;
      let m = line.match(/^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/);
      if (m) {
        defs.push({ name: m[1], kind: "vue_fn", lineIdx: i, defIdx: i, signature: trimmed.slice(0, 140) });
        continue;
      }
      m = line.match(/^\s*(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/);
      if (m) {
        defs.push({ name: m[1], kind: "vue_arrow_fn", lineIdx: i, defIdx: i, signature: trimmed.slice(0, 140) });
        continue;
      }
      m = trimmed.match(/^<(template|script|style)\b[^>]*>/i);
      if (m) {
        defs.push({ name: `<${m[1].toLowerCase()}>`, kind: "vue_section", lineIdx: i, defIdx: i, signature: trimmed });
      }
    }
    return defs;
  }

  return defs;
}

export function locateSymbolBlockSafe(filePath, symbolQuery, { maxLines = 450 } = {}) {
  if (!fs.existsSync(filePath)) throw new Error(`File not found: ${filePath}`);
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  const lines = raw.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const ext = path.extname(filePath).toLowerCase();
  const target = String(symbolQuery || "").trim();
  if (!target) throw new Error("symbol is required");

  // 1. Check Kotlin / CSS / Vue extended symbol definitions first
  const extDefs = collectExtendedSymbols(lines, ext);
  if (extDefs.length > 0) {
    const exact = extDefs.filter((d) => d.name === target);
    const fuzzy = exact.length ? exact : extDefs.filter((d) =>
      d.name.toLowerCase() === target.toLowerCase() ||
      (ext === ".css" && d.name.toLowerCase().includes(target.toLowerCase()))
    );
    if (fuzzy.length > 0) {
      const hit = fuzzy[0];
      if (hit.kind === "vue_section") {
        const closeTag = `</${hit.name.replace(/[<>]/g, "")}>`;
        let endIdx = hit.lineIdx;
        for (let k = hit.lineIdx + 1; k < lines.length; k++) {
          if (lines[k].toLowerCase().includes(closeTag)) { endIdx = k; break; }
        }
        return {
          found: true,
          symbol: hit.name,
          kind: hit.kind,
          startLine: hit.lineIdx + 1,
          endLine: Math.min(lines.length, endIdx + 1),
          totalLines: lines.length,
          lines
        };
      }
      const span = scanBraceSpanFromLine(lines, hit.defIdx);
      return {
        found: true,
        symbol: hit.name,
        kind: hit.kind,
        startLine: hit.lineIdx + 1,
        endLine: Math.min(lines.length, Math.max(hit.lineIdx + 1, span.endLine)),
        totalLines: lines.length,
        otherMatches: fuzzy.slice(1, 8).map((m) => ({ symbol: m.name, kind: m.kind, line: m.lineIdx + 1 })),
        lines
      };
    }
  }

  // 2. Delegate to standard multi-language findSymbolRangeSafe (TS/JS/Go/C#/Python/Rust/PS1) with contextBefore=0 for exact block boundary
  const base = findSymbolRangeSafe(filePath, target, { maxLines: Math.max(maxLines, 2000), contextBefore: 0 });
  if (!base.found) {
    const extSuggestions = extDefs.map((d) => d.name);
    return {
      found: false,
      symbol: target,
      suggestions: [...new Set([...extSuggestions, ...(base.suggestions || [])])].slice(0, 20)
    };
  }
  return {
    ...base,
    lines
  };
}

export function listSymbolsSafe(filePath, { maxItems = 200 } = {}) {
  if (!fs.existsSync(filePath)) throw new Error(`File not found: ${filePath}`);
  const ext = path.extname(filePath).toLowerCase();
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  const lines = raw.split(/\r?\n/);
  const extDefs = collectExtendedSymbols(lines, ext);
  if (extDefs.length > 0) {
    const symbols = extDefs.slice(0, maxItems).map((d) => ({
      name: d.name,
      kind: d.kind,
      line: d.lineIdx + 1,
      signature: d.signature
    }));
    return {
      ok: true,
      filePath,
      totalLines: lines.length,
      symbolCount: symbols.length,
      symbols
    };
  }
  const outline = codeOutlineSafe(filePath, { maxItems });
  return {
    ok: true,
    ...outline
  };
}

export function readSymbolSafe(filePath, symbolQuery, { maxLines = 450, includeLineNumbers = true } = {}) {
  const loc = locateSymbolBlockSafe(filePath, symbolQuery, { maxLines });
  if (!loc.found) {
    return {
      ok: false,
      found: false,
      filePath,
      symbol: symbolQuery,
      error: `Symbol "${symbolQuery}" not found in ${filePath}.`,
      suggestions: loc.suggestions || []
    };
  }

  const cap = Math.max(20, Math.min(1200, Number(maxLines) || 450));
  const actualEnd = Math.min(loc.endLine, loc.startLine + cap - 1);
  const truncated = actualEnd < loc.endLine;
  const slice = loc.lines.slice(loc.startLine - 1, actualEnd);
  const code = includeLineNumbers
    ? slice.map((ln, idx) => `${loc.startLine + idx}: ${ln}`).join("\n")
    : slice.join("\n");

  return {
    ok: true,
    found: true,
    filePath,
    symbol: loc.symbol,
    kind: loc.kind,
    startLine: loc.startLine,
    endLine: loc.endLine,
    returnedEndLine: actualEnd,
    totalLines: loc.totalLines,
    truncated,
    ...(loc.otherMatches?.length ? { otherMatches: loc.otherMatches } : {}),
    code
  };
}

export function editSymbolSafe({
  filePath,
  symbol,
  replacement,
  dryRun = false,
  returnDiff = false
} = {}) {
  if (!fs.existsSync(filePath)) throw new Error(`File not found: ${filePath}`);
  if (typeof replacement !== "string") throw new Error("replacement string is required for edit_symbol");

  const buf = fs.readFileSync(filePath);
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const raw = buf.subarray(hasBom ? 3 : 0).toString("utf8");
  const usesCrlf = raw.includes("\r\n");
  const sha256Before = crypto.createHash("sha256").update(buf).digest("hex");

  const loc = locateSymbolBlockSafe(filePath, symbol, { maxLines: 5000 });
  if (!loc.found) {
    return {
      ok: false,
      filePath,
      symbol,
      error: `Symbol "${symbol}" not found in ${filePath}.`,
      suggestions: loc.suggestions || []
    };
  }

  const normLines = raw.replace(/\r\n/g, "\n").split("\n");
  const repLines = replacement.replace(/\r\n/g, "\n").split("\n");
  const nextLines = [
    ...normLines.slice(0, loc.startLine - 1),
    ...repLines,
    ...normLines.slice(loc.endLine)
  ];
  const nextNorm = nextLines.join("\n");
  const outText = usesCrlf ? nextNorm.replace(/\n/g, "\r\n") : nextNorm;
  const outBuf = hasBom
    ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(outText, "utf8")])
    : Buffer.from(outText, "utf8");

  let backupPath = null;
  if (!dryRun) {
    let origMode = null;
    try { origMode = fs.statSync(filePath).mode & 0o777; } catch {}
    backupPath = saveEditBackup(filePath, buf);
    atomicWriteFilePreserveMode(filePath, outBuf, origMode);
  }

  const sha256After = crypto.createHash("sha256").update(outBuf).digest("hex");
  const diagnostics = runInstantSyntaxDiagnostics(filePath, nextNorm);
  const diff = returnDiff ? buildCompactUnifiedDiff(normLines.join("\n"), nextNorm, { filePath }) : undefined;

  return {
    ok: true,
    dryRun,
    filePath,
    symbol: loc.symbol,
    kind: loc.kind,
    replacedLines: [loc.startLine, loc.endLine],
    newLineCount: repLines.length,
    preservedEol: usesCrlf ? "CRLF" : "LF",
    preservedBom: hasBom,
    bytesBefore: buf.length,
    bytesAfter: outBuf.length,
    sha256Before,
    sha256After,
    diagnostics,
    ...(returnDiff ? { diff } : {}),
    ...(backupPath ? { backupPath } : {})
  };
}
