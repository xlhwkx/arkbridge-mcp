import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runStructuredPython } from "../../lib/python-bridge.mjs";
import { searchLocalDocs } from "../../lib/doc-search.mjs";
import {
  DATA_QUERY_SCHEMA,
  DOC_SEARCH_SCHEMA,
  READ_DOCUMENT_SCHEMA,
  assertReadOnlySingleSql,
  loadPyScript
} from "./helpers.mjs";

export function registerDocAndDataTools(server, {
  DATA_DIR,
  TRASH_DIR,
  TMP_CAPTURES_DIR,
  DEFAULT_CWD,
  getConfig,
  audit,
  resolvePathSafe,
  isSensitivePathSafe,
  redact,
  runWarmPython,
  runWin32WorkerAction,
  recordCallProgress,
  execFileAsync
}) {
  server.tool(
    "read_document",
    "Convert local PDF (with automatic WinRT OCR fallback for scanned PDFs), DOCX, XLSX, PPTX, HTML, EPUB, CSV, XML, or ZIP into clean paginated Markdown (read-only, allowedRoots enforced).",
    READ_DOCUMENT_SCHEMA,
    async ({ filePath, offsetChars, maxChars, ocrFallback, maxOcrPages }) => {
      audit("read_document", { filePath, offsetChars, maxChars, ocrFallback, maxOcrPages });
      try {
        const resolved = resolvePathSafe(filePath);
        if (!fs.existsSync(resolved)) {
          return { content: [{ type: "text", text: `[read_document] File not found: ${resolved}` }], isError: true };
        }
        const st = fs.statSync(resolved);
        if (!st.isFile()) {
          return { content: [{ type: "text", text: `[read_document] Path is not a regular file: ${resolved}` }], isError: true };
        }
        if (st.size > 50 * 1024 * 1024) {
          return { content: [{ type: "text", text: `[read_document] File exceeds 50MB size limit (${(st.size / (1024 * 1024)).toFixed(1)}MB).` }], isError: true };
        }

        const cfg = getConfig() || {};
        const pyRes = await runStructuredPython({
          script: loadPyScript("read_document.py"),
          payload: { filePath: resolved, offsetChars, maxChars },
          runWarmPython,
          execFileAsync,
          pythonPath: cfg.pythonPath || "",
          cwd: DEFAULT_CWD,
          timeoutMs: 30_000,
          maxOutputChars: 512 * 1024
        });
        if (!pyRes.ok || !pyRes.data?.ok) {
          return { content: [{ type: "text", text: `[read_document error] ${redact(pyRes.data?.error || pyRes.error || "Conversion failed")}` }], isError: true };
        }
        const d = pyRes.data;
        const isPdf = path.extname(resolved).toLowerCase() === ".pdf";
        const extractedCompactLen = String(d.markdown || "").replace(/\s+/g, "").length;

        if (isPdf && ocrFallback !== false && offsetChars === 0 && extractedCompactLen < 40 && typeof runWin32WorkerAction === "function") {
          const outDir = TMP_CAPTURES_DIR || path.join(DATA_DIR || os.tmpdir(), "tmp_captures");
          const prefix = `pdf_ocr_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
          const renderedPaths = [];
          try {
            recordCallProgress?.("检测到扫描件 PDF，正在渲染页面用于 WinRT OCR...");
            const rendRes = await runStructuredPython({
              script: loadPyScript("pdf_render.py"),
              payload: { filePath: resolved, outDir, prefix, maxPages: maxOcrPages },
              runWarmPython,
              execFileAsync,
              pythonPath: cfg.pythonPath || "",
              cwd: DEFAULT_CWD,
              timeoutMs: 30_000,
              maxOutputChars: 128 * 1024
            });
            if (rendRes.ok && rendRes.data?.ok && Array.isArray(rendRes.data.rendered) && rendRes.data.rendered.length > 0) {
              const pageMd = [];
              for (const item of rendRes.data.rendered) {
                renderedPaths.push(item.path);
                recordCallProgress?.(`OCR 识别 PDF 第 ${item.page}/${rendRes.data.rendered.length} 页...`);
                const ocrRes = await runWin32WorkerAction({ Action: "ocr", ImagePath: item.path, NoCache: true }, 15000);
                const lines = Array.isArray(ocrRes?.lines)
                  ? ocrRes.lines.map((l) => String(l?.text ?? l?.Text ?? l ?? "").trim()).filter(Boolean)
                  : (typeof ocrRes?.text === "string" ? [ocrRes.text.trim()].filter(Boolean) : []);
                pageMd.push(`## Page ${item.page} (WinRT OCR)\n${lines.length ? lines.join("\n") : "(no text detected)"}`);
              }
              const combined = pageMd.join("\n\n");
              const chunk = combined.slice(0, maxChars);
              const hasMore = combined.length > chunk.length;
              const header = [
                `Document: ${resolved} (${(st.size / 1024).toFixed(1)} KB)`,
                `Engine: WinRT OCR fallback (${rendRes.data.rendered.length}/${rendRes.data.totalPages} pages)`,
                `Chars: 0-${chunk.length}/${combined.length}${hasMore ? ` (truncated at ${maxChars} chars)` : ""}`
              ].join("\n");
              return { content: [{ type: "text", text: `${header}\n\n${redact(chunk)}` }] };
            }
          } catch {}
          finally {
            for (const p of renderedPaths) {
              try { fs.rmSync(p, { force: true }); } catch {}
            }
          }
        }

        const header = [
          `Document: ${resolved} (${(st.size / 1024).toFixed(1)} KB)`,
          `Chars: ${d.offsetChars}-${d.offsetChars + d.returnedChars}/${d.totalChars}${d.hasMore ? ` (more available; next offsetChars=${d.nextOffsetChars})` : ""}`,
          ...(d.title ? [`Title: ${d.title}`] : [])
        ].join("\n");
        const safeMd = redact(d.markdown || "");
        return { content: [{ type: "text", text: `${header}\n\n${safeMd}` }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[read_document error] ${redact(String(err?.message || err))}` }], isError: true };
      }
    }
  );

  server.tool(
    "data_query",
    "Run fast read-only DuckDB SQL analytics (GROUP BY, JOIN, P95, SUMMARIZE) directly over local CSV/TSV/JSONL/JSON/Parquet/SQLite files with strict allowedRoots & external-access sandbox lock.",
    DATA_QUERY_SCHEMA,
    async ({ sql, filePath, files, maxRows, format }) => {
      audit("data_query", { filePath: filePath || null, fileCount: files ? Object.keys(files).length : 0, maxRows, format, sql: sql.slice(0, 120) });
      try {
        assertReadOnlySingleSql(sql);
        const bindings = [];
        const seenAliases = new Set();
        const addBinding = (alias, rawPath) => {
          if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(alias)) {
            throw new Error(`Invalid SQL table alias "${alias}". Use letters, digits, and underscores only.`);
          }
          const key = alias.toLowerCase();
          if (seenAliases.has(key)) throw new Error(`Duplicate table alias: "${alias}"`);
          seenAliases.add(key);
          const resolved = resolvePathSafe(rawPath);
          if (!fs.existsSync(resolved)) throw new Error(`Data file not found: ${resolved}`);
          const st = fs.statSync(resolved);
          if (!st.isFile()) throw new Error(`Data path is not a regular file: ${resolved}`);
          if (st.size > 512 * 1024 * 1024) throw new Error(`Data file exceeds 512MB limit: ${resolved}`);
          bindings.push({ alias, path: resolved });
        };

        if (filePath) addBinding("data", filePath);
        if (files && typeof files === "object") {
          for (const [alias, fp] of Object.entries(files)) {
            addBinding(alias, fp);
          }
        }

        const cfg = getConfig() || {};
        const pyRes = await runStructuredPython({
          script: loadPyScript("data_query.py"),
          payload: { sql, bindings, maxRows, format },
          runWarmPython,
          execFileAsync,
          pythonPath: cfg.pythonPath || "",
          cwd: DEFAULT_CWD,
          timeoutMs: 30_000,
          maxOutputChars: 512 * 1024
        });
        if (!pyRes.ok || !pyRes.data?.ok) {
          return { content: [{ type: "text", text: `[data_query error] ${redact(pyRes.data?.error || pyRes.error || "Query failed")}` }], isError: true };
        }
        const d = pyRes.data;
        if (format === "json") {
          let txt = redact(JSON.stringify({ ...d, warmHit: pyRes.warmHit }, null, 2));
          if (txt.length > 24000) txt = `${txt.slice(0, 24000)}\n...[truncated at 24000 chars]`;
          return { content: [{ type: "text", text: txt }] };
        }
        const meta = `Tables: ${d.tables?.length ? d.tables.join(", ") : "(none)"} | Rows: ${d.rowCount}${d.truncated ? ` (truncated at ${maxRows})` : ""} | ${pyRes.durationMs}ms`;
        let md = redact(`${meta}\n\n${d.markdown || "(0 rows)"}`);
        if (md.length > 24000) md = `${md.slice(0, 24000)}\n...[truncated at 24000 chars]`;
        return { content: [{ type: "text", text: md }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[data_query error] ${redact(String(err?.message || err))}` }], isError: true };
      }
    }
  );

  server.tool(
    "doc_search",
    "Fast incremental BM25 search across local .md/.txt/.rst documentation using Node 24 built-in SQLite FTS5 (heading-aware chunks, English + Chinese support, zero GPU/daemon).",
    DOC_SEARCH_SCHEMA,
    async ({ rootDir, query, limit, maxFiles }) => {
      audit("doc_search", { rootDir, query: query.slice(0, 80), limit });
      try {
        const res = searchLocalDocs({
          rootDir,
          query,
          dataDir: DATA_DIR || path.dirname(TRASH_DIR || process.cwd()),
          limit,
          maxFiles,
          resolvePathSafe,
          isSensitivePathSafe,
          redactText: redact
        });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[doc_search error] ${redact(String(err?.message || err))}` }], isError: true };
      }
    }
  );
}
