import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { z } from "zod";

export const CODE_MODE_SCHEMA = {
  code: z.string().min(1).max(32000).optional().describe("Async JS function body using hub.call(tool, args), hub.parallel([{tool, args}], concurrency), hub.mcp(server, tool, args), hub.tools(). Return final distilled result."),
  steps: z.array(z.object({
    tool: z.string(),
    args: z.record(z.string(), z.any()).optional()
  })).max(15).optional().describe("Optional declarative pipeline steps (runs run_pipeline DAG when code is omitted)"),
  stopOnError: z.boolean().optional(),
  maxCalls: z.number().int().min(1).max(50).optional().default(25),
  timeoutSec: z.number().int().min(5).max(55).optional().default(25),
  maxOutputChars: z.number().int().min(2000).max(32000).optional().default(20000)
};

export const AST_LANGUAGES = [
  "javascript", "typescript", "tsx", "python", "go", "rust",
  "c", "cpp", "csharp", "java", "html", "css", "json"
];

export const AST_LANG_EXTS = {
  javascript: new Set([".js", ".mjs", ".cjs", ".jsx"]),
  typescript: new Set([".ts", ".mts", ".cts"]),
  tsx: new Set([".tsx"]),
  python: new Set([".py"]),
  go: new Set([".go"]),
  rust: new Set([".rs"]),
  c: new Set([".c", ".h"]),
  cpp: new Set([".cpp", ".cc", ".cxx", ".hpp", ".hh", ".h"]),
  csharp: new Set([".cs"]),
  java: new Set([".java"]),
  html: new Set([".html", ".htm"]),
  css: new Set([".css"]),
  json: new Set([".json"])
};

export const AST_SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "build", "bin", "obj", "out",
  "target", ".next", "vendor", "__pycache__", ".venv", "venv"
]);

export const AST_GREP_SCHEMA = {
  action: z.enum(["search", "rewrite"]).default("search"),
  rootDir: z.string().describe("Absolute file or directory path"),
  language: z.enum(AST_LANGUAGES),
  pattern: z.string().min(1).max(2000).describe("AST pattern with metavariables like $VAR or $$$ARGS"),
  replacement: z.string().max(4000).optional().describe("AST replacement template (required for action='rewrite')"),
  dryRun: z.boolean().optional().default(true).describe("Preview rewrites without modifying files (default true)"),
  maxResults: z.number().int().min(1).max(200).optional().default(60),
  maxFiles: z.number().int().min(1).max(500).optional().default(200)
};

export const READ_DOCUMENT_SCHEMA = {
  filePath: z.string().describe("Absolute path to PDF, DOCX, XLSX, PPTX, HTML, EPUB, CSV, XML, or ZIP file"),
  offsetChars: z.number().int().min(0).optional().default(0),
  maxChars: z.number().int().min(500).max(32000).optional().default(16000),
  ocrFallback: z.boolean().optional().default(true).describe("Auto-render & WinRT OCR scanned image-only PDFs when text extraction is empty"),
  maxOcrPages: z.number().int().min(1).max(15).optional().default(5)
};

export const CODE_GRAPH_SCHEMA = {
  action: z.enum(["overview", "callers", "callees", "impact"]).default("overview"),
  rootDir: z.string().describe("Absolute repository/folder path"),
  symbol: z.string().optional().describe("Function/class/method symbol name (required for callers/callees/impact)"),
  depth: z.number().int().min(1).max(3).optional().default(2).describe("Traversal hops for callers/callees/impact (1-3)"),
  maxFiles: z.number().int().min(1).max(400).optional().default(200)
};

export const WEB_FETCH_SCHEMA = {
  url: z.string().describe("HTTP/HTTPS URL (supports localhost/127.0.0.1 APIs & public docs)"),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]).optional().default("GET"),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.any().optional().describe("Request body (JSON object or string) for POST/PUT/PATCH"),
  extractMarkdown: z.boolean().optional().default(true).describe("Convert HTML responses to clean compact fit_markdown (default true)"),
  focusQuery: z.string().optional().describe("Optional BM25 focus query to filter HTML sections to matching topics"),
  renderJs: z.boolean().optional().default(false).describe("Use Crawl4AI headless browser fallback for JS-rendered SPA pages (GET only, requires Python crawl4ai)"),
  timeoutSec: z.number().int().min(2).max(45).optional().default(15),
  maxChars: z.number().int().min(500).max(32000).optional().default(16000)
};

export const DOC_SEARCH_SCHEMA = {
  rootDir: z.string().describe("Absolute directory containing .md/.txt/.rst documents"),
  query: z.string().min(1).max(300).describe("BM25 search query (English or Chinese)"),
  limit: z.number().int().min(1).max(30).optional().default(10),
  maxFiles: z.number().int().min(1).max(500).optional().default(300)
};

export const DATA_QUERY_SCHEMA = {
  sql: z.string().min(1).max(8000).describe("Read-only DuckDB SQL query (SELECT/WITH/DESCRIBE/SHOW/SUMMARIZE/EXPLAIN)"),
  filePath: z.string().optional().describe("Optional single local file (.csv/.tsv/.jsonl/.json/.parquet/.sqlite/.db) bound as table 'data'"),
  files: z.record(z.string(), z.string()).optional().describe("Optional map of { tableAlias: absoluteFilePath } for multi-file SQL JOINs"),
  maxRows: z.number().int().min(1).max(500).optional().default(100),
  format: z.enum(["markdown", "json"]).optional().default("markdown")
};

const pyScriptCache = new Map();
export function loadPyScript(filename) {
  if (!pyScriptCache.has(filename)) {
    const fileUrl = new URL(`../py/${filename}`, import.meta.url);
    pyScriptCache.set(filename, fs.readFileSync(fileUrl, "utf8"));
  }
  return pyScriptCache.get(filename);
}

export function isSensitiveCheck(isSensitivePathSafe, targetPath) {
  if (typeof isSensitivePathSafe !== "function") return false;
  try {
    const res = isSensitivePathSafe(targetPath);
    return typeof res === "boolean" ? res : Boolean(res?.blocked);
  } catch {
    return true;
  }
}

export function collectAstCandidateFiles(rootDir, language, maxFiles, { resolvePathSafe, isSensitivePathSafe }) {
  const resolved = resolvePathSafe(rootDir);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Path not found: ${resolved}`);
  }
  const st = fs.statSync(resolved);
  if (st.isFile()) {
    if (st.size > 2 * 1024 * 1024) throw new Error(`File exceeds 2MB AST limit: ${resolved}`);
    if (isSensitiveCheck(isSensitivePathSafe, resolved)) throw new Error(`Access denied (SensitivePathGuard): ${resolved}`);
    return [resolved];
  }
  const exts = AST_LANG_EXTS[language] || new Set();
  const out = [];
  const walk = (dir) => {
    if (out.length >= maxFiles) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= maxFiles) break;
      if (e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (AST_SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue;
        walk(full);
      } else if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        if (!exts.has(ext)) continue;
        try {
          const fst = fs.statSync(full);
          if (fst.size > 2 * 1024 * 1024) continue;
          const safe = resolvePathSafe(full);
          if (isSensitiveCheck(isSensitivePathSafe, safe)) continue;
          out.push(safe);
        } catch {}
      }
    }
  };
  walk(resolved);
  return out;
}

export function assertReadOnlySingleSql(sql) {
  let stripped = String(sql || "").trim();
  while (stripped) {
    if (stripped.startsWith("--")) {
      const nl = stripped.indexOf("\n");
      stripped = nl === -1 ? "" : stripped.slice(nl + 1).trim();
    } else if (stripped.startsWith("/*")) {
      const end = stripped.indexOf("*/");
      if (end === -1) throw new Error("Unterminated SQL block comment.");
      stripped = stripped.slice(end + 2).trim();
    } else {
      break;
    }
  }
  if (!stripped) throw new Error("SQL query is empty.");
  const firstWord = (stripped.match(/^([a-zA-Z_]+)/) || [])[1]?.toUpperCase() || "";
  const allowedLeading = new Set(["SELECT", "WITH", "DESCRIBE", "DESC", "SHOW", "SUMMARIZE", "EXPLAIN", "PRAGMA"]);
  if (!allowedLeading.has(firstWord)) {
    throw new Error(`Read-only SQL guard: statement starting with "${firstWord || "?"}" is blocked. Only SELECT/WITH/DESCRIBE/SHOW/SUMMARIZE/EXPLAIN/PRAGMA queries are allowed.`);
  }
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && stripped[i + 1] === "'") { i++; continue; }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      if (inDouble && stripped[i + 1] === '"') { i++; continue; }
      inDouble = !inDouble;
    } else if (ch === ";" && !inSingle && !inDouble) {
      const tail = stripped.slice(i + 1).trim();
      if (tail.length > 0) {
        throw new Error("Read-only SQL guard: multiple semicolon-separated statements are not allowed.");
      }
    }
  }
  if (/\b(?:COPY|ATTACH|DETACH|INSTALL|LOAD|EXPORT|IMPORT|INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE|SET)\b/i.test(stripped.replace(/'(?:''|[^'])*'/g, "''"))) {
    const withoutStrings = stripped.replace(/'(?:''|[^'])*'/g, "''");
    const forbidden = withoutStrings.match(/\b(COPY|ATTACH|DETACH|INSTALL|LOAD|EXPORT|IMPORT|INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE|SET)\b/i);
    if (forbidden) {
      throw new Error(`Read-only SQL guard: keyword "${forbidden[1].toUpperCase()}" is not permitted in read-only data_query.`);
    }
  }
}

export function extractMcpText(res) {
  if (!Array.isArray(res?.content)) return "";
  return res.content
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

const CODE_GRAPH_EXT_TO_LANG = {
  ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascript",
  ".ts": "typescript", ".mts": "typescript", ".cts": "typescript", ".tsx": "tsx",
  ".py": "python", ".go": "go", ".rs": "rust", ".cs": "csharp", ".java": "java"
};

export function collectCodeGraphFiles(rootDir, maxFiles, { resolvePathSafe, isSensitivePathSafe }) {
  const resolved = resolvePathSafe(rootDir);
  if (!fs.existsSync(resolved)) throw new Error(`Path not found: ${resolved}`);
  const st = fs.statSync(resolved);
  const out = [];
  if (st.isFile()) {
    const lang = CODE_GRAPH_EXT_TO_LANG[path.extname(resolved).toLowerCase()];
    if (lang && st.size <= 1_048_576 && !isSensitiveCheck(isSensitivePathSafe, resolved)) {
      out.push({ path: resolved, rel: path.basename(resolved), mtimeMs: st.mtimeMs, size: st.size, lang });
    }
    return { resolvedRoot: path.dirname(resolved), files: out };
  }
  const walk = (dir) => {
    if (out.length >= maxFiles) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= maxFiles) break;
      if (e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (AST_SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue;
        walk(full);
      } else if (e.isFile()) {
        const lang = CODE_GRAPH_EXT_TO_LANG[path.extname(e.name).toLowerCase()];
        if (!lang) continue;
        try {
          const fst = fs.statSync(full);
          if (fst.size === 0 || fst.size > 1_048_576) continue;
          const safe = resolvePathSafe(full);
          if (isSensitiveCheck(isSensitivePathSafe, safe)) continue;
          out.push({ path: safe, rel: path.relative(resolved, safe).replace(/\\/g, "/"), mtimeMs: fst.mtimeMs, size: fst.size, lang });
        } catch {}
      }
    }
  };
  walk(resolved);
  return { resolvedRoot: resolved, files: out };
}

export function isLoopbackHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h.endsWith(".localhost");
}

export function htmlToMarkdownClean(html) {
  let s = String(html || "");
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  s = s.replace(/<(script|style|noscript|svg|nav|footer|iframe|template)[^>]*>[\s\S]*?<\/\1>/gi, "\n");
  s = s.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, lvl, inner) => `\n${"#".repeat(Number(lvl))} ${inner.replace(/<[^>]+>/g, " ").trim()}\n`);
  s = s.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner) => `\n\`\`\`\n${inner.replace(/<[^>]+>/g, "")}\n\`\`\`\n`);
  s = s.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_, inner) => `\`${inner.replace(/<[^>]+>/g, "").trim()}\``);
  s = s.replace(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, txt) => {
    const cleanTxt = txt.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    return cleanTxt ? `[${cleanTxt}](${href})` : href;
  });
  s = s.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, inner) => `\n- ${inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()}`);
  s = s.replace(/<tr[^>]*>([\s\S]*?)<\/tr>/gi, (_, inner) => {
    const cells = [];
    inner.replace(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi, (__, c) => {
      cells.push(c.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
      return "";
    });
    return cells.length ? `\n| ${cells.join(" | ")} |` : "\n";
  });
  s = s.replace(/<(?:p|div|section|article|br|hr)[^>]*>/gi, "\n");
  s = s.replace(/<[^>]+>/g, " ");
  s = s
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
  return s
    .split(/\r?\n/)
    .map((l) => l.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function fetchDirectLoopback(targetUrl, { method, headers, bodyBuf, timeoutMs, maxBytes }) {
  return new Promise((resolve, reject) => {
    const mod = targetUrl.protocol === "https:" ? https : http;
    const req = mod.request(targetUrl, { method, headers }, (res) => {
      const chunks = [];
      let total = 0;
      let capped = false;
      res.on("data", (chunk) => {
        if (total + chunk.length > maxBytes) {
          const take = Math.max(0, maxBytes - total);
          if (take > 0) chunks.push(chunk.subarray(0, take));
          total = maxBytes;
          capped = true;
          res.destroy();
          return;
        }
        chunks.push(chunk);
        total += chunk.length;
      });
      const done = () => {
        resolve({
          status: res.statusCode || 0,
          statusText: res.statusMessage || "",
          contentType: String(res.headers["content-type"] || ""),
          text: Buffer.concat(chunks).toString("utf8"),
          bodyBytes: total,
          capped
        });
      };
      res.on("end", done);
      res.on("close", done);
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`));
    });
    req.on("error", reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}
