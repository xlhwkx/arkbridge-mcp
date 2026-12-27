// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { spawnSync } from "node:child_process";

const JS_EXTS = new Set([".js", ".mjs", ".cjs"]);
const BRACE_EXTS = new Set([".ts", ".tsx", ".jsx", ".kt", ".kts", ".go", ".cs", ".rs", ".java", ".css", ".scss"]);

function offsetToLineCol(text, offset) {
  let line = 1;
  let lastNl = -1;
  const cap = Math.min(text.length, Math.max(0, offset));
  for (let i = 0; i < cap; i++) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      lastNl = i;
    }
  }
  return { line, column: cap - lastNl };
}

export function checkLexicalDelimiterBalance(text, { ext = "" } = {}) {
  const isCss = ext === ".css" || ext === ".scss";
  const isGo = ext === ".go";
  const isCs = ext === ".cs";
  const isKt = ext === ".kt" || ext === ".kts";
  const isTsx = ext === ".tsx" || ext === ".jsx";

  // TSX/JSX angle brackets & JSX text expressions can contain raw quotes/apostrophes, so only check CSS/KT/GO/CS/TS
  if (isTsx) return { ok: true, issues: [] };

  const stack = [];
  const pairs = { "{": "}", "(": ")", "[": "]" };
  const closers = new Set(["}", ")", "]"]);
  let line = 1;
  let col = 0;
  let inLineComment = false;
  let inBlockComment = false;
  let inStr = null; // "'", '"', '`', '"""', '@"'

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1] || "";
    const next2 = text[i + 2] || "";

    if (ch === "\n") {
      line += 1;
      col = 0;
      inLineComment = false;
      if ((inStr === "'" || inStr === '"') && !isCss) {
        inStr = null;
      }
      continue;
    }
    col += 1;

    if (inLineComment) continue;
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i += 1;
        col += 1;
      }
      continue;
    }

    if (inStr) {
      if (inStr === '"""') {
        if (ch === '"' && next === '"' && next2 === '"') {
          inStr = null;
          i += 2;
          col += 2;
        }
        continue;
      }
      if (inStr === '@"') {
        if (ch === '"' && next === '"') {
          i += 1;
          col += 1;
          continue;
        }
        if (ch === '"') inStr = null;
        continue;
      }
      if (inStr === "`" && isGo) {
        if (ch === "`") inStr = null;
        continue;
      }
      if (ch === "\\") {
        i += 1;
        col += 1;
        continue;
      }
      if (ch === inStr) {
        inStr = null;
      }
      continue;
    }

    // Comment starts
    if (!isCss && ch === "/" && next === "/") {
      inLineComment = true;
      i += 1;
      col += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i += 1;
      col += 1;
      continue;
    }

    // String starts
    if (isKt && ch === '"' && next === '"' && next2 === '"') {
      inStr = '"""';
      i += 2;
      col += 2;
      continue;
    }
    if (isCs && ch === "@" && next === '"') {
      inStr = '@"';
      i += 1;
      col += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || (!isCss && !isCs && !isKt && ch === "`")) {
      // In Kotlin/Rust/C#, single quotes are char literals; in Rust lifetimes `'a` exist, skip Rust single quote
      if (ext === ".rs" && ch === "'") continue;
      inStr = ch;
      continue;
    }

    if (pairs[ch]) {
      stack.push({ ch, expected: pairs[ch], line, col });
    } else if (closers.has(ch)) {
      const top = stack.pop();
      if (!top) {
        return {
          ok: false,
          issues: [{ line, column: col, message: `Unmatched closing '${ch}' at L${line}:${col}` }]
        };
      }
      if (top.expected !== ch) {
        return {
          ok: false,
          issues: [{
            line,
            column: col,
            message: `Mismatched delimiter '${ch}' at L${line}:${col} (expected '${top.expected}' to close '${top.ch}' opened at L${top.line}:${top.col})`
          }]
        };
      }
    }
  }

  if (inBlockComment) {
    return { ok: false, issues: [{ line, column: col, message: "Unclosed block comment '/*'" }] };
  }
  if (stack.length > 0) {
    const top = stack[stack.length - 1];
    return {
      ok: false,
      issues: [{
        line: top.line,
        column: top.col,
        message: `Unclosed '${top.ch}' opened at L${top.line}:${top.col} (expected '${top.expected}')`
      }]
    };
  }
  return { ok: true, issues: [] };
}

export function runInstantSyntaxDiagnostics(filePath, contentText = null) {
  const started = performance.now();
  try {
    const ext = path.extname(filePath || "").toLowerCase();
    const raw = typeof contentText === "string"
      ? contentText
      : (fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "");
    const clean = raw.replace(/^\uFEFF/, "");

    if (ext === ".json") {
      try {
        JSON.parse(clean);
        return { ok: true, checker: "json-parse", elapsedMs: Math.round(performance.now() - started), issues: [] };
      } catch (err) {
        const msg = String(err?.message || err);
        const posMatch = msg.match(/position\s+(\d+)/i);
        const loc = posMatch ? offsetToLineCol(clean, Number(posMatch[1])) : { line: 1, column: 1 };
        return {
          ok: false,
          checker: "json-parse",
          elapsedMs: Math.round(performance.now() - started),
          issues: [{ line: loc.line, column: loc.column, message: msg }]
        };
      }
    }

    if (JS_EXTS.has(ext)) {
      // Fast CJS check via vm.Script if no ESM syntax, else `node --check` on disk file
      const looksEsm = /\b(?:import|export)\b/.test(clean) || ext === ".mjs";
      if (!looksEsm) {
        try {
          new vm.Script(clean, { filename: filePath });
          return { ok: true, checker: "vm-script", elapsedMs: Math.round(performance.now() - started), issues: [] };
        } catch (err) {
          const stackTop = String(err?.stack || "").split(/\r?\n/)[0] || "";
          const lineM = stackTop.match(/:(\d+)(?::(\d+))?$/);
          return {
            ok: false,
            checker: "vm-script",
            elapsedMs: Math.round(performance.now() - started),
            issues: [{
              line: lineM ? Number(lineM[1]) : 1,
              column: lineM && lineM[2] ? Number(lineM[2]) : 1,
              message: String(err?.message || err)
            }]
          };
        }
      }
      if (filePath && fs.existsSync(filePath)) {
        const chk = spawnSync(process.execPath, ["--check", filePath], {
          encoding: "utf8",
          timeout: 2500,
          windowsHide: true
        });
        if (chk.status === 0) {
          return { ok: true, checker: "node-check", elapsedMs: Math.round(performance.now() - started), issues: [] };
        }
        const errOut = String(chk.stderr || chk.stdout || "").trim();
        const lineM = errOut.match(/:(\d+)(?:\r?\n)/);
        const synM = errOut.match(/SyntaxError:[^\r\n]+/);
        return {
          ok: false,
          checker: "node-check",
          elapsedMs: Math.round(performance.now() - started),
          issues: [{
            line: lineM ? Number(lineM[1]) : 1,
            column: 1,
            message: synM ? synM[0] : errOut.slice(0, 260)
          }]
        };
      }
    }

    if (ext === ".vue" || ext === ".html") {
      // Check <style> block CSS brace balance
      const styleMatch = clean.match(/<style\b[^>]*>([\s\S]*?)<\/style>/i);
      if (styleMatch) {
        const beforeLines = clean.slice(0, styleMatch.index).split(/\r?\n/).length - 1;
        const cssCheck = checkLexicalDelimiterBalance(styleMatch[1], { ext: ".css" });
        if (!cssCheck.ok) {
          return {
            ok: false,
            checker: "embedded-style-balance",
            elapsedMs: Math.round(performance.now() - started),
            issues: cssCheck.issues.map((it) => ({
              ...it,
              line: it.line + beforeLines,
              message: `[<style>] ${it.message}`
            }))
          };
        }
      }
      return { ok: true, checker: "markup-check", elapsedMs: Math.round(performance.now() - started), issues: [] };
    }

    if (BRACE_EXTS.has(ext)) {
      const bal = checkLexicalDelimiterBalance(clean, { ext });
      return {
        ok: bal.ok,
        checker: "delimiter-balance",
        elapsedMs: Math.round(performance.now() - started),
        issues: bal.issues
      };
    }

    return { ok: true, checker: "none", elapsedMs: 0, issues: [] };
  } catch {
    return { ok: true, checker: "skipped", elapsedMs: 0, issues: [] };
  }
}
