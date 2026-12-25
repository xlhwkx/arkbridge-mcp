import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runStructuredPython } from "../../lib/python-bridge.mjs";
import {
  AST_GREP_SCHEMA,
  CODE_GRAPH_SCHEMA,
  collectAstCandidateFiles,
  collectCodeGraphFiles,
  loadPyScript
} from "./helpers.mjs";

export function registerAstAndGraphTools(server, {
  DATA_DIR,
  TRASH_DIR,
  DEFAULT_CWD,
  backupDir,
  getConfig,
  audit,
  resolvePathSafe,
  isSensitivePathSafe,
  redact,
  runWarmPython,
  recordCallProgress,
  execFileAsync,
  checkpointStore
}) {
  server.tool(
    "ast_grep",
    "Structural AST code search & syntax-aware rewrite via ast-grep (13 languages, metavariables $VAR/$$$ARGS, ignores comments/strings; rewrite defaults dryRun=true with atomic checkpoint backup).",
    AST_GREP_SCHEMA,
    async ({ action, rootDir, language, pattern, replacement, dryRun, maxResults, maxFiles }) => {
      audit("ast_grep", { action, rootDir, language, dryRun, pattern: pattern.slice(0, 80) });
      try {
        if (action === "rewrite" && (replacement === undefined || replacement === null)) {
          return { content: [{ type: "text", text: "[ast_grep] 'replacement' is required for action='rewrite'." }], isError: true };
        }
        const files = collectAstCandidateFiles(rootDir, language, maxFiles, { resolvePathSafe, isSensitivePathSafe });
        if (files.length === 0) {
          return { content: [{ type: "text", text: JSON.stringify({ ok: true, action, language, filesScanned: 0, matches: [], message: "No matching source files found." }, null, 2) }] };
        }

        const cfg = getConfig() || {};
        const pyRes = await runStructuredPython({
          script: loadPyScript("ast_grep.py"),
          payload: { action, language, pattern, replacement: replacement ?? "", dryRun, maxResults, files },
          runWarmPython,
          execFileAsync,
          pythonPath: cfg.pythonPath || "",
          cwd: DEFAULT_CWD,
          timeoutMs: 30_000,
          maxOutputChars: 8 * 1024 * 1024
        });
        if (!pyRes.ok || !pyRes.data?.ok) {
          return { content: [{ type: "text", text: `[ast_grep error] ${redact(pyRes.data?.error || pyRes.error || "Unknown AST error")}` }], isError: true };
        }

        const data = pyRes.data;
        if (action === "rewrite" && !dryRun && Array.isArray(data.rewrites) && data.rewrites.length > 0) {
          fs.mkdirSync(backupDir, { recursive: true });
          const cpFiles = [];
          const written = [];
          const stamp = `${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
          for (let i = 0; i < data.rewrites.length; i++) {
            const rw = data.rewrites[i];
            if (typeof rw.newContent !== "string") continue;
            const safePath = resolvePathSafe(rw.file);
            const origBuf = fs.readFileSync(safePath);
            let origMode = null;
            try { origMode = fs.statSync(safePath).mode & 0o777; } catch {}
            const sha256 = crypto.createHash("sha256").update(origBuf).digest("hex");
            const bakName = `${path.basename(safePath)}.ast_${stamp}_${i}.bak`;
            const bakPath = path.join(backupDir, bakName);
            fs.writeFileSync(bakPath, origBuf, { mode: 0o600 });
            fs.writeFileSync(`${bakPath}.json`, JSON.stringify({
              originalPath: safePath,
              ...(origMode !== null ? { originalMode: origMode } : {}),
              savedAt: new Date().toISOString(),
              bytes: origBuf.length,
              sha256
            }), { encoding: "utf8", mode: 0o600 });
            const tmpPath = `${safePath}.ast_tmp_${stamp}_${i}`;
            fs.writeFileSync(tmpPath, rw.newContent, "utf8");
            fs.renameSync(tmpPath, safePath);
            cpFiles.push({ filePath: safePath, backupPath: bakPath, sha256Before: sha256 });
            written.push({ file: safePath, replacementsCount: rw.replacementsCount, previews: rw.previews });
          }
          let checkpointId = null;
          if (cpFiles.length > 0 && checkpointStore?.recordCheckpoint) {
            const cp = checkpointStore.recordCheckpoint({ tool: "ast_grep", files: cpFiles });
            checkpointId = cp?.id || null;
          }
          const summary = {
            ok: true,
            action: "rewrite",
            dryRun: false,
            language,
            filesScanned: data.filesScanned,
            filesChanged: written.length,
            totalReplacements: data.totalReplacements,
            checkpointId,
            warmHit: pyRes.warmHit,
            rewrites: written
          };
          return { content: [{ type: "text", text: redact(JSON.stringify(summary, null, 2)) }] };
        }

        const out = { ...data, warmHit: pyRes.warmHit };
        let text = redact(JSON.stringify(out, null, 2));
        if (text.length > 28000) text = `${text.slice(0, 28000)}\n...[truncated at 28000 chars]`;
        return { content: [{ type: "text", text }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[ast_grep error] ${redact(String(err?.message || err))}` }], isError: true };
      }
    }
  );

  server.tool(
    "code_graph",
    "Build/query an incremental AST call graph (overview, callers, callees, impact) across JS/TS/Python/Go/Rust/C#/Java to map upstream callers and affected files in 1 call.",
    CODE_GRAPH_SCHEMA,
    async ({ action, rootDir, symbol, depth, maxFiles }) => {
      audit("code_graph", { action, rootDir, symbol: symbol || null, depth });
      try {
        const { resolvedRoot, files } = collectCodeGraphFiles(rootDir, maxFiles, { resolvePathSafe, isSensitivePathSafe });
        if (files.length === 0) {
          return { content: [{ type: "text", text: JSON.stringify({ ok: true, action, filesIndexed: 0, message: "No supported source files found." }, null, 2) }] };
        }
        recordCallProgress?.(`code_graph(${action}): 扫描 ${files.length} 个源码文件...`);
        const hash = crypto.createHash("sha1").update(resolvedRoot.toLowerCase()).digest("hex").slice(0, 12);
        const cachePath = path.join(DATA_DIR || path.dirname(TRASH_DIR || process.cwd()), `code-graph-${hash}.json`);
        const cfg = getConfig() || {};
        const pyRes = await runStructuredPython({
          script: loadPyScript("code_graph.py"),
          payload: { cachePath, action, symbol: symbol || "", depth, files },
          runWarmPython,
          execFileAsync,
          pythonPath: cfg.pythonPath || "",
          cwd: DEFAULT_CWD,
          timeoutMs: 30_000,
          maxOutputChars: 2 * 1024 * 1024
        });
        if (!pyRes.ok || !pyRes.data?.ok) {
          return { content: [{ type: "text", text: `[code_graph error] ${redact(pyRes.data?.error || pyRes.error || "Graph query failed")}` }], isError: true };
        }
        let text = redact(JSON.stringify({ ...pyRes.data, warmHit: pyRes.warmHit, elapsedMs: pyRes.durationMs }, null, 2));
        if (text.length > 26000) text = `${text.slice(0, 26000)}\n...[truncated at 26000 chars]`;
        return { content: [{ type: "text", text }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[code_graph error] ${redact(String(err?.message || err))}` }], isError: true };
      }
    }
  );
}
