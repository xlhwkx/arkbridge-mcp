import fs from "node:fs";
import path from "node:path";
import { allocateFairQuotas } from "./exec-utils.mjs";

export function codeOutlineSafe(filePath, { maxItems = 200, maxChars = 12000 } = {}) {
  const st = fs.statSync(filePath);
  if (!st.isFile()) throw new Error(`Not a regular file: ${filePath}`);
  if (st.size > 5 * 1024 * 1024) {
    throw new Error(`File too large for code_outline (${(st.size / (1024 * 1024)).toFixed(1)} MB > 5 MB limit). Use read_file with line ranges.`);
  }
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  const lines = raw.length === 0 ? [] : raw.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const ext = path.extname(filePath).toLowerCase();
  const items = [];
  let hitMaxItems = false;

  if (ext === ".json") {
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const keys = Object.keys(obj);
        if (keys.length > maxItems) hitMaxItems = true;
        // Single-pass top-level key-to-line lookup to avoid O(keys * lines) scans
        const keyLineMap = new Map();
        for (let i = 0; i < lines.length; i++) {
          const m = lines[i].match(/^\s{0,4}"([^"\\]+)"\s*:/);
          if (m && !keyLineMap.has(m[1])) keyLineMap.set(m[1], i + 1);
        }
        for (const key of keys.slice(0, maxItems)) {
          const val = obj[key];
          const kind = Array.isArray(val) ? `array(${val.length})` : (val === null ? "null" : typeof val);
          items.push({ line: keyLineMap.get(key) || 1, kind: "key", text: `${key}: ${kind}` });
        }
      }
    } catch {}
  } else if (ext === ".md" || ext === ".markdown") {
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^(#{1,4})\s+(.+?)\s*$/);
      if (m) {
        if (items.length >= maxItems) {
          hitMaxItems = true;
          break;
        }
        items.push({ line: i + 1, kind: `h${m[1].length}`, text: m[0].slice(0, 120) });
      }
    }
  } else {
    const patterns = [
      { kind: "class", re: /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:public\s+|private\s+|internal\s+)?class\s+([A-Za-z_$][\w$]*)/ },
      { kind: "interface", re: /^\s*(?:export\s+)?(?:interface|type|enum|struct|trait)\s+([A-Za-z_$][\w$]*)/ },
      { kind: "function", re: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)\s*\(/ },
      { kind: "def", re: /^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/ },
      { kind: "func", re: /^\s*func\s+(?:\([^)]+\)\s+)?([A-Za-z_][\w]*)\s*\(/ },
      { kind: "const_fn", re: /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/ },
      { kind: "method", re: /^\s*(?:(?:public|private|protected|static|async|override|readonly)\s+){0,4}(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*\([^)]{0,240}\)\s*(?::\s*[^={}\r\n]{1,120})?\s*\{/ },
      { kind: "ps_fn", re: /^\s*function\s+([A-Za-z_-][\w-]*)/i },
      { kind: "mcp_tool", re: /^\s*server\.tool\(\s*["']([^"']+)["']/ }
    ];
    const skipNames = new Set(["if", "for", "while", "switch", "catch", "constructor", "return", "else", "try"]);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.length > 1500) continue;
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*")) continue;
      for (const p of patterns) {
        const m = line.match(p.re);
        if (m) {
          if (p.kind === "method" && skipNames.has(m[1])) break;
          if (items.length >= maxItems) {
            hitMaxItems = true;
            break;
          }
          items.push({ line: i + 1, kind: p.kind, text: line.trim().slice(0, 120) });
          break;
        }
      }
      if (hitMaxItems) break;
    }
  }

  const outLines = items.map((it) => `L${it.line} [${it.kind}] ${it.text}`);
  let outline = outLines.join("\n");
  let truncated = hitMaxItems;
  if (outline.length > maxChars) {
    outline = outline.slice(0, maxChars) + "\n... [outline truncated]";
    truncated = true;
  }

  return {
    filePath,
    totalLines: lines.length,
    symbolCount: items.length,
    truncated,
    outline: outline || "(no structural symbols detected; use read_file with line ranges)"
  };
}

const SYMBOL_SKIP_NAMES = new Set([
  "if", "for", "while", "switch", "catch", "return", "else", "try", "do", "with",
  "super", "new", "typeof", "await", "throw", "case", "yield", "foreach", "using", "lock", "fixed"
]);

const CS_NON_TYPE_PREFIXES = new Set([
  "return", "throw", "await", "new", "case", "else", "yield", "delete", "typeof",
  "sizeof", "nameof", "if", "for", "while", "switch", "catch", "foreach", "using",
  "lock", "fixed", "in", "is", "as", "var"
]);

function measureLineIndent(line) {
  let n = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === " ") n += 1;
    else if (ch === "\t") n += 4;
    else break;
  }
  return n;
}

function extractOutlineSymbolName(outlineLine) {
  const m = outlineLine.match(/^L\d+\s+\[([^\]]+)\]\s+(.*)$/);
  if (!m) return null;
  const kind = m[1];
  const text = m[2].trim();
  let nm = null;
  if (kind === "class") nm = text.match(/\bclass\s+([A-Za-z_$][\w$]*)/)?.[1];
  else if (kind === "interface") nm = text.match(/\b(?:interface|type|enum|struct|trait|record)\s+([A-Za-z_$][\w$]*)/)?.[1];
  else if (kind === "function") nm = text.match(/\bfunction\s*\*?\s+([A-Za-z_$][\w$]*)/)?.[1];
  else if (kind === "def") nm = text.match(/\bdef\s+([A-Za-z_][\w]*)/)?.[1];
  else if (kind === "func") nm = text.match(/\bfunc\s+(?:\([^)]+\)\s+)?([A-Za-z_][\w]*)/)?.[1];
  else if (kind === "const_fn") nm = text.match(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)/)?.[1];
  else if (kind === "method") nm = text.match(/(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*\(/)?.[1];
  else if (kind === "ps_fn") nm = text.match(/\bfunction\s+(?:[a-z]+:)?([A-Za-z_-][\w-]*)/i)?.[1];
  else if (kind === "mcp_tool") nm = text.match(/server\.tool\(\s*["']([^"']+)["']/)?.[1];
  else if (kind === "key") nm = text.match(/^([^:]+):/)?.[1]?.trim();
  else if (/^h[1-4]$/.test(kind)) nm = text.replace(/^#+\s+/, "").trim();
  return nm || null;
}

function collectSymbolDefinitions(lines, ext) {
  const isPy = ext === ".py" || ext === ".pyi" || ext === ".pyw";
  const isGo = ext === ".go";
  const isCs = ext === ".cs";
  const isPs = ext === ".ps1" || ext === ".psm1" || ext === ".psd1";
  const isJsLike = !isPy && !isGo && !isCs && !isPs;
  const defs = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.length > 1500) continue;
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (isPy || isPs) {
      if (trimmed.startsWith("#")) continue;
    } else if (trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*")) {
      continue;
    }

    if (isPy) {
      let m = line.match(/^\s*(?:async\s+)?def\s+([A-Za-z_][\w]*)\s*\(/);
      if (m) {
        defs.push({ name: m[1], kind: "def", lineIdx: i, priority: 10 });
        continue;
      }
      m = line.match(/^\s*class\s+([A-Za-z_][\w]*)\b/);
      if (m) {
        defs.push({ name: m[1], kind: "class", lineIdx: i, priority: 10 });
        continue;
      }
      continue;
    }

    if (isGo) {
      let m = line.match(/^\s*func\s+(?:\([^)]+\)\s+)?([A-Za-z_][\w]*)\s*(?:\[[^\]]+\])?\s*\(/);
      if (m) {
        defs.push({ name: m[1], kind: "func", lineIdx: i, priority: 10 });
        continue;
      }
      m = line.match(/^\s*type\s+([A-Za-z_][\w]*)\s+(?:struct|interface|\[|[A-Za-z_*=])/);
      if (m) {
        defs.push({ name: m[1], kind: "type", lineIdx: i, priority: 10 });
        continue;
      }
      continue;
    }

    if (isPs) {
      let m = line.match(/^\s*(?:function|filter|workflow)\s+(?:[A-Za-z]+:)?([A-Za-z_-][\w-]*)/i);
      if (m) {
        defs.push({ name: m[1], kind: "ps_fn", lineIdx: i, priority: 10 });
        continue;
      }
      m = line.match(/^\s*class\s+([A-Za-z_][\w]*)/i);
      if (m) {
        defs.push({ name: m[1], kind: "class", lineIdx: i, priority: 10 });
        continue;
      }
      continue;
    }

    if (isCs) {
      let m = line.match(/^\s*(?:(?:public|private|protected|internal|static|sealed|abstract|partial|readonly|ref|new|file|unsafe)\s+){0,6}(class|struct|interface|record|enum)\s+([A-Za-z_][\w]*)\b/);
      if (m) {
        defs.push({ name: m[2], kind: m[1], lineIdx: i, priority: 10 });
        continue;
      }
      m = line.match(/^\s*(?:(?:public|private|protected|internal|static|virtual|override|abstract|sealed|async|extern|unsafe|new|partial|readonly)\s+){0,6}([A-Za-z_][\w.]*(?:<[^<>\r\n]{1,60}>)?(?:\[\])*\??)\s+([A-Za-z_][\w]*)\s*(?:<[^<>\r\n]{1,60}>)?\s*\(/);
      if (m && !CS_NON_TYPE_PREFIXES.has(m[1]) && !SYMBOL_SKIP_NAMES.has(m[2])) {
        defs.push({ name: m[2], kind: "method", lineIdx: i, priority: 8 });
        continue;
      }
      continue;
    }

    // JS/TS and other brace-delimited languages (Java, Rust, C/C++)
    if (isJsLike) {
      let m = line.match(/^\s*server\.tool\(\s*["']([^"']+)["']/);
      if (m) {
        defs.push({ name: m[1], kind: "mcp_tool", lineIdx: i, priority: 11 });
        continue;
      }
      if (/^\s*server\.tool\(\s*$/.test(line) && i + 1 < lines.length) {
        const nextM = lines[i + 1].match(/^\s*["']([^"']+)["']\s*,?/);
        if (nextM) {
          defs.push({ name: nextM[1], kind: "mcp_tool", lineIdx: i, priority: 11 });
          continue;
        }
      }
      m = line.match(/^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:public\s+|private\s+|internal\s+)?class\s+([A-Za-z_$][\w$]*)\b/);
      if (m) {
        defs.push({ name: m[1], kind: "class", lineIdx: i, priority: 10 });
        continue;
      }
      m = line.match(/^\s*(?:export\s+)?(?:declare\s+)?(interface|type|enum|struct|trait)\s+([A-Za-z_$][\w$]*)\b/);
      if (m) {
        defs.push({ name: m[2], kind: m[1], lineIdx: i, priority: 10 });
        continue;
      }
      m = line.match(/^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)\s*(?:<[^<>\r\n]{1,80}>)?\s*\(/);
      if (m) {
        defs.push({ name: m[1], kind: "function", lineIdx: i, priority: 10 });
        continue;
      }
      m = line.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][\w]*)\s*(?:<[^<>\r\n]{1,80}>)?\s*\(/);
      if (m) {
        defs.push({ name: m[1], kind: "function", lineIdx: i, priority: 10 });
        continue;
      }
      m = line.match(/^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:\s*[^=\r\n]{1,120})?\s*=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::\s*[^=\r\n]{1,120})?\s*=>|[A-Za-z_$][\w$]*\s*=>)/);
      if (m) {
        defs.push({ name: m[1], kind: "const_fn", lineIdx: i, priority: 9 });
        continue;
      }
      m = line.match(/^\s*(?:(?:public|private|protected|static|async|override|readonly|abstract|declare)\s+){0,4}(?:get\s+|set\s+)?\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^<>\r\n]{1,80}>)?\s*\([^)]{0,240}\)\s*(?::\s*[^={}\r\n]{1,120})?\s*\{/);
      if (m && !SYMBOL_SKIP_NAMES.has(m[1])) {
        defs.push({ name: m[1], kind: "method", lineIdx: i, priority: 8 });
        continue;
      }
      // Multi-line JS/TS class method header: `async foo(\n  a,\n  b\n) {`
      m = line.match(/^\s*(?:(?:public|private|protected|static|async|override|readonly)\s+){0,4}(?:get\s+|set\s+)?\*?\s*([A-Za-z_$][\w$]*)\s*(?:<[^<>\r\n]{1,80}>)?\s*\([^)]*$/);
      if (m && !SYMBOL_SKIP_NAMES.has(m[1]) && !/[=;]/.test(line.slice(0, line.indexOf("(")))) {
        let looksLikeMethod = false;
        for (let k = i + 1; k < Math.min(lines.length, i + 12); k++) {
          if (/\)\s*(?::\s*[^={}\r\n]{1,120})?\s*\{/.test(lines[k])) {
            looksLikeMethod = true;
            break;
          }
          if (/[;{}]/.test(lines[k])) break;
        }
        if (looksLikeMethod) {
          defs.push({ name: m[1], kind: "method", lineIdx: i, priority: 8 });
          continue;
        }
      }
      // General const/let/var declarations (lower priority than explicit fn/class/method)
      m = line.match(/^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)(?:\s*:\s*[^=\r\n]{1,120})?\s*=/);
      if (m) {
        defs.push({ name: m[1], kind: "const", lineIdx: i, priority: 5 });
        continue;
      }
    }
  }

  return defs;
}

function scanPythonBlock(lines, defLineIdx) {
  // Include contiguous @decorator lines directly above def/class (including multi-line decorators)
  let startIdx = defLineIdx;
  while (startIdx > 0) {
    const prevTrim = lines[startIdx - 1].trim();
    if (prevTrim.startsWith("@")) {
      startIdx--;
      continue;
    }
    if (prevTrim.endsWith(")")) {
      // Check if closing a multi-line @decorator(...)
      let depth = 0;
      let foundDec = -1;
      for (let k = startIdx - 1; k >= Math.max(0, startIdx - 20); k--) {
        const ln = lines[k];
        for (let c = ln.length - 1; c >= 0; c--) {
          if (ln[c] === ")") depth++;
          else if (ln[c] === "(") depth--;
        }
        if (depth <= 0) {
          if (ln.trim().startsWith("@")) foundDec = k;
          break;
        }
      }
      if (foundDec >= 0) {
        startIdx = foundDec;
        continue;
      }
    }
    break;
  }

  const defIndent = measureLineIndent(lines[defLineIdx]);
  // Advance past multi-line header until ":" at paren/bracket depth 0
  let parenDepth = 0;
  let headerEndIdx = defLineIdx;
  let sawHeaderColon = false;
  for (let i = defLineIdx; i < Math.min(lines.length, defLineIdx + 25); i++) {
    const ln = lines[i];
    let inStr = null;
    let lastHeaderColon = -1;
    let commentStart = ln.length;
    for (let c = 0; c < ln.length; c++) {
      const ch = ln[c];
      if (inStr) {
        if (ch === "\\") { c++; continue; }
        if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === "#") { commentStart = c; break; }
      if (ch === "'" || ch === '"') { inStr = ch; continue; }
      if (ch === "(" || ch === "[" || ch === "{") parenDepth++;
      else if (ch === ")" || ch === "]" || ch === "}") parenDepth = Math.max(0, parenDepth - 1);
      else if (ch === ":" && parenDepth === 0) {
        headerEndIdx = i;
        sawHeaderColon = true;
        lastHeaderColon = c;
      }
    }
    if (sawHeaderColon && parenDepth === 0 && lastHeaderColon >= 0) {
      // Check for single-line suite like `def foo(prefix="#"): return 1`
      const afterColon = ln.slice(lastHeaderColon + 1, commentStart).trim();
      if (afterColon.length > 0) {
        return { blockStartIdx: startIdx, blockEndIdx: i };
      }
      break;
    }
  }

  let endIdx = headerEndIdx;
  let tripleQuote = null;
  for (let i = headerEndIdx + 1; i < lines.length; i++) {
    const ln = lines[i];
    const trimmed = ln.trim();
    if (!tripleQuote) {
      if (!trimmed || trimmed.startsWith("#")) {
        // Keep blank/comment lines provisionally; trim trailing ones below
        continue;
      }
      if (measureLineIndent(ln) <= defIndent) {
        break;
      }
      endIdx = i;
    } else {
      endIdx = i;
    }
    // Track triple-quoted strings (""" or ''')
    for (let c = 0; c < ln.length; c++) {
      const ch = ln[c];
      if (tripleQuote) {
        if (ch === "\\") { c++; continue; }
        if (ln.startsWith(tripleQuote, c)) {
          tripleQuote = null;
          c += 2;
        }
      } else {
        if (ch === "#") break;
        if (ln.startsWith('"""', c)) { tripleQuote = '"""'; c += 2; continue; }
        if (ln.startsWith("'''", c)) { tripleQuote = "'''"; c += 2; continue; }
        if (ch === "'" || ch === '"') {
          const q = ch;
          c++;
          while (c < ln.length) {
            if (ln[c] === "\\") { c += 2; continue; }
            if (ln[c] === q) break;
            c++;
          }
        }
      }
    }
  }

  return { blockStartIdx: startIdx, blockEndIdx: endIdx };
}

function scanDelimitedBlock(lines, defLineIdx, { ext = "", targetDelimiter = "brace" } = {}) {
  const isPs = ext === ".ps1" || ext === ".psm1" || ext === ".psd1";
  const isGo = ext === ".go";
  const isCs = ext === ".cs";
  const isJsLike = !isPs && !isGo && !isCs;
  const openCh = targetDelimiter === "paren" ? "(" : "{";
  const closeCh = targetDelimiter === "paren" ? ")" : "}";

  let depth = 0;
  let auxParenDepth = 0;
  let sawOpen = false;
  let inBlockComment = false;
  let inString = null; // "'", '"', '`', '@"'
  const templateBraceStack = []; // tracks brace depth inside JS `${...}` interpolations
  const maxSignatureLines = 15;
  const maxFallbackLines = 30;
  let hitSemicolonBeforeOpen = -1;

  for (let i = defLineIdx; i < lines.length; i++) {
    const ln = lines[i];
    let lastCodeChar = "";
    let lastWord = "";
    let sawSpaceAfterWord = false;

    for (let c = 0; c < ln.length; c++) {
      const ch = ln[c];
      const next = ln[c + 1] || "";

      if (inBlockComment) {
        if (isPs) {
          if (ch === "#" && next === ">") { inBlockComment = false; c++; }
        } else if (ch === "*" && next === "/") {
          inBlockComment = false;
          c++;
        }
        continue;
      }

      if (inString) {
        if (inString === '@"') {
          if (ch === '"' && next === '"') { c++; continue; }
          if (ch === '"') inString = null;
          continue;
        }
        if (inString === "`" && isGo) {
          if (ch === "`") inString = null;
          continue;
        }
        if (isPs) {
          if (inString === "'" && ch === "'" && next === "'") { c++; continue; }
          if (inString === '"' && ch === "`") { c++; continue; }
          if (ch === inString) inString = null;
          continue;
        }
        if (ch === "\\") { c++; continue; }
        if (inString === "`" && isJsLike && ch === "$" && next === "{") {
          templateBraceStack.push(0);
          inString = null;
          c++;
          lastCodeChar = "{";
          lastWord = "";
          continue;
        }
        if (ch === inString) {
          inString = null;
        }
        continue;
      }

      // Comments
      if (isPs) {
        if (ch === "<" && next === "#") { inBlockComment = true; c++; continue; }
        if (ch === "#") break;
      } else {
        if (ch === "/" && next === "/") break;
        if (ch === "/" && next === "*") { inBlockComment = true; c++; continue; }
      }

      // JS/TS regex literal skipper (single-line only)
      if (isJsLike && ch === "/" && next !== "/" && next !== "*") {
        const regexStartAllowed =
          !lastCodeChar ||
          "([,{;:=!&|?+-*%^~<>".includes(lastCodeChar) ||
          /^(?:return|case|throw|typeof|in|of|yield|await|void|delete|else)$/.test(lastWord);
        if (regexStartAllowed) {
          let inCls = false;
          let k = c + 1;
          let closed = false;
          while (k < ln.length) {
            const rc = ln[k];
            if (rc === "\\") { k += 2; continue; }
            if (rc === "[") { inCls = true; k++; continue; }
            if (rc === "]") { inCls = false; k++; continue; }
            if (rc === "/" && !inCls) { closed = true; break; }
            k++;
          }
          if (closed) {
            c = k;
            lastCodeChar = "/";
            lastWord = "";
            continue;
          }
        }
      }

      // Strings
      if (isCs && ch === "@" && next === '"') {
        inString = '@"';
        c++;
        continue;
      }
      if (ch === "'" || ch === '"' || (!isPs && !isCs && ch === "`")) {
        inString = ch;
        lastCodeChar = ch;
        lastWord = "";
        continue;
      }

      // Handle JS `${...}` interpolation brace balance separately from outer block braces
      if (templateBraceStack.length > 0) {
        if (ch === "{") {
          templateBraceStack[templateBraceStack.length - 1]++;
          lastCodeChar = ch;
          lastWord = "";
          continue;
        }
        if (ch === "}") {
          const top = templateBraceStack[templateBraceStack.length - 1];
          if (top === 0) {
            templateBraceStack.pop();
            inString = "`";
            continue;
          }
          templateBraceStack[templateBraceStack.length - 1] = top - 1;
          lastCodeChar = ch;
          lastWord = "";
          continue;
        }
      }

      if (targetDelimiter === "brace") {
        if (ch === "(" || ch === "[") auxParenDepth++;
        else if (ch === ")" || ch === "]") auxParenDepth = Math.max(0, auxParenDepth - 1);
      }

      if (ch === openCh && (sawOpen || targetDelimiter !== "brace" || auxParenDepth === 0)) {
        depth++;
        sawOpen = true;
      } else if (ch === closeCh && sawOpen) {
        depth--;
        if (depth === 0) {
          // Handle TS inline object return types like `function foo(): { ok: boolean } {`
          const tail = ln.slice(c + 1).trim();
          if (targetDelimiter === "brace" && tail.startsWith("{")) {
            sawOpen = false;
          } else {
            return { blockStartIdx: defLineIdx, blockEndIdx: i };
          }
        }
      } else if (!sawOpen && targetDelimiter === "brace" && ch === ";" && auxParenDepth === 0) {
        hitSemicolonBeforeOpen = i;
        break;
      }

      if (/[A-Za-z0-9_$]/.test(ch)) {
        lastWord = sawSpaceAfterWord ? ch : (lastWord + ch);
        sawSpaceAfterWord = false;
        lastCodeChar = ch;
      } else if (!/\s/.test(ch)) {
        lastWord = "";
        sawSpaceAfterWord = false;
        lastCodeChar = ch;
      } else if (lastWord) {
        sawSpaceAfterWord = true;
      }
    }

    if (hitSemicolonBeforeOpen >= 0) {
      return { blockStartIdx: defLineIdx, blockEndIdx: hitSemicolonBeforeOpen };
    }
    if (!sawOpen && i - defLineIdx >= maxSignatureLines) {
      break;
    }
    // Single-line strings (non-backtick, non-verbatim) cannot span lines in JS/Go/C#
    if (inString === "'" || inString === '"') {
      inString = null;
    }
  }

  // Fallback for declarations without `{` (e.g. `const x = ...;` or `type Foo = ...`):
  // capture through semicolon, blank line, or up to 30 lines
  let endIdx = defLineIdx;
  const limit = Math.min(lines.length - 1, defLineIdx + maxFallbackLines - 1);
  for (let i = defLineIdx; i <= limit; i++) {
    const trimmed = lines[i].trim();
    if (i > defLineIdx && trimmed === "") {
      endIdx = i - 1;
      break;
    }
    endIdx = i;
    if (trimmed.endsWith(";")) break;
  }
  return { blockStartIdx: defLineIdx, blockEndIdx: endIdx };
}

export function findSymbolRangeSafe(filePath, symbol, { maxLines = 220, contextBefore = 2 } = {}) {
  const st = fs.statSync(filePath);
  if (!st.isFile()) throw new Error(`Not a regular file: ${filePath}`);
  if (st.size > 5 * 1024 * 1024) {
    throw new Error(`File too large for symbol lookup (${(st.size / (1024 * 1024)).toFixed(1)} MB > 5 MB limit). Use read_file with line ranges.`);
  }
  const target = String(symbol || "").trim();
  const raw = fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
  const lines = raw.length === 0 ? [] : raw.split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  const totalLines = lines.length;
  const ext = path.extname(filePath).toLowerCase();

  const defs = collectSymbolDefinitions(lines, ext);
  const exactMatches = target ? defs.filter((d) => d.name === target) : [];
  const ciMatches = (!exactMatches.length && target)
    ? defs.filter((d) => d.name.toLowerCase() === target.toLowerCase())
    : [];
  const matched = (exactMatches.length ? exactMatches : ciMatches)
    .slice()
    .sort((a, b) => (b.priority - a.priority) || (a.lineIdx - b.lineIdx));

  if (matched.length === 0) {
    const seen = new Set();
    const allNames = [];
    try {
      const outlineRes = codeOutlineSafe(filePath, { maxItems: 120, maxChars: 24000 });
      if (outlineRes && typeof outlineRes.outline === "string" && !outlineRes.outline.startsWith("(no structural")) {
        for (const ln of outlineRes.outline.split(/\r?\n/)) {
          const nm = extractOutlineSymbolName(ln);
          if (nm && !seen.has(nm)) {
            seen.add(nm);
            allNames.push(nm);
          }
        }
      }
    } catch {}
    for (const d of defs) {
      if (d.name && !seen.has(d.name)) {
        seen.add(d.name);
        allNames.push(d.name);
      }
    }
    const qLower = target.toLowerCase();
    const ranked = qLower
      ? [
          ...allNames.filter((n) => n.toLowerCase().includes(qLower)),
          ...allNames.filter((n) => !n.toLowerCase().includes(qLower))
        ]
      : allNames;
    return {
      found: false,
      symbol: target,
      suggestions: ranked.slice(0, 15)
    };
  }

  const primary = matched[0];
  const isPy = ext === ".py" || ext === ".pyi" || ext === ".pyw";
  const span = isPy
    ? scanPythonBlock(lines, primary.lineIdx)
    : scanDelimitedBlock(lines, primary.lineIdx, {
        ext,
        targetDelimiter: primary.kind === "mcp_tool" ? "paren" : "brace"
      });

  const ctxBefore = Math.max(0, Number(contextBefore) || 0);
  const cap = Math.max(1, Number(maxLines) || 220);
  const blockStartLine = span.blockStartIdx + 1;
  const startLine = Math.max(1, blockStartLine - ctxBefore);
  let endLine = Math.min(totalLines, Math.max(blockStartLine, span.blockEndIdx + 1));
  let truncatedBlock = false;
  if (endLine - startLine + 1 > cap) {
    endLine = startLine + cap - 1;
    truncatedBlock = true;
  }

  return {
    found: true,
    symbol: primary.name,
    kind: primary.kind,
    startLine,
    endLine,
    totalLines,
    truncatedBlock,
    otherMatches: matched.slice(1, 11).map((m) => ({
      symbol: m.name,
      kind: m.kind,
      line: m.lineIdx + 1
    }))
  };
}

export function batchOutlineSafe(filePaths, resolvePathSafe, { maxItemsPerFile = 60, maxTotalChars = 16000 } = {}) {
  const prepared = [];
  for (const rawPath of filePaths) {
    try {
      const resolved = resolvePathSafe(rawPath);
      const res = codeOutlineSafe(resolved, { maxItems: maxItemsPerFile, maxChars: maxTotalChars });
      prepared.push({ ok: true, res });
    } catch (err) {
      prepared.push({ ok: false, filePath: rawPath, error: err?.message || String(err) });
    }
  }

  // Max-min fair water-filling quota via shared allocateFairQuotas
  const okEntries = prepared.filter((p) => p.ok);
  const grants = allocateFairQuotas(
    okEntries.map((p) => (p.res.outline || "").length),
    maxTotalChars
  );
  const allocations = new Map();
  okEntries.forEach((p, idx) => allocations.set(p, grants[idx]));

  let usedChars = 0;
  let truncatedCount = 0;
  const suffix = "\n... [fair-quota outline truncated]";
  const results = prepared.map((p) => {
    if (!p.ok) return { filePath: p.filePath, ok: false, error: p.error };
    const quota = allocations.get(p) ?? 0;
    let outline = p.res.outline || "";
    let truncated = Boolean(p.res.truncated);
    if (outline.length > quota) {
      truncated = true;
      if (quota <= suffix.length) {
        outline = outline.slice(0, Math.max(0, quota));
      } else {
        const sliceLimit = quota - suffix.length;
        let cut = outline.slice(0, sliceLimit);
        const lastNl = cut.lastIndexOf("\n");
        if (lastNl > Math.floor(sliceLimit * 0.7)) cut = cut.slice(0, lastNl);
        outline = `${cut}${suffix}`;
        if (outline.length > quota) outline = outline.slice(0, quota);
      }
    }
    if (truncated) truncatedCount++;
    usedChars += outline.length;
    return { ok: true, ...p.res, truncated, outline };
  });

  return { count: results.length, usedChars, maxTotalChars, truncatedCount, results };
}
