import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import * as localTools from "../local-tools.mjs";
import { atomicWriteFilePreserveMode, readAndVerifyEditBackup } from "../lib/exec-utils.mjs";

export function readTailLinesSafe(filePath, tailLines, maxWindowBytes = 512 * 1024) {
  const st = fs.statSync(filePath);
  if (st.size === 0) return [];
  const readBytes = Math.min(st.size, maxWindowBytes);
  const startPos = st.size - readBytes;
  const buf = Buffer.alloc(readBytes);
  const fd = fs.openSync(filePath, "r");
  let bytesRead = 0;
  try {
    bytesRead = fs.readSync(fd, buf, 0, readBytes, startPos);
  } finally {
    fs.closeSync(fd);
  }
  let text = buf.subarray(0, bytesRead).toString("utf8");
  if (startPos > 0) {
    const firstNl = text.indexOf("\n");
    if (firstNl >= 0) text = text.slice(firstNl + 1);
  }
  return text.trim().split(/\r?\n/).filter(Boolean).slice(-tailLines);
}

export function readFileLineRangeSafe(filePath, startLine, endLine, maxFullReadBytes = 10 * 1024 * 1024) {
  const st = fs.statSync(filePath);
  if (!st.isFile()) {
    throw new Error(`Path is not a regular file: ${filePath}`);
  }
  const s = Number(startLine);
  const eRaw = endLine !== undefined && endLine !== null ? Number(endLine) : (s + 249);
  if (!Number.isInteger(s) || s < 1) {
    throw new Error(`Invalid line range: startLine (${startLine}) must be an integer >= 1.`);
  }
  if (!Number.isInteger(eRaw) || eRaw < 1) {
    throw new Error(`Invalid line range: endLine (${endLine}) must be an integer >= 1.`);
  }
  if (eRaw < s) {
    throw new Error(`Invalid line range: endLine (${eRaw}) is less than startLine (${s}).`);
  }
  if (st.size <= maxFullReadBytes) {
    if (st.size === 0) {
      if (s > 1) {
        throw new Error(`Line range out of bounds: startLine (${s}) exceeds file length (0 lines).`);
      }
      return { startLine: 1, endLine: 0, totalLines: 0, totalLinesExact: true, lines: [] };
    }
    const allLines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
    if (allLines.length > 1 && allLines[allLines.length - 1] === "") allLines.pop();
    if (s > allLines.length) {
      throw new Error(`Line range out of bounds: startLine (${s}) exceeds file length (${allLines.length} lines).`);
    }
    const e = Math.min(allLines.length, eRaw);
    return {
      startLine: s,
      endLine: e,
      totalLines: allLines.length,
      totalLinesExact: true,
      lines: allLines.slice(s - 1, e)
    };
  }
  const e = eRaw;
  const collected = [];
  const decoder = new StringDecoder("utf8");
  const CHUNK = 256 * 1024;
  const MAX_SCAN_BYTES = 16 * 1024 * 1024;
  const buf = Buffer.allocUnsafe(CHUNK);
  let pos = 0;
  let lineNo = 1;
  let leftover = "";
  let hitScanLimit = false;
  const fd = fs.openSync(filePath, "r");
  try {
    while (pos < st.size && lineNo <= e) {
      if (pos >= MAX_SCAN_BYTES) {
        hitScanLimit = true;
        break;
      }
      const n = fs.readSync(fd, buf, 0, Math.min(CHUNK, st.size - pos), pos);
      if (n <= 0) break;
      pos += n;
      const chunkStr = leftover + decoder.write(buf.subarray(0, n));
      const parts = chunkStr.split(/\r?\n/);
      leftover = parts.pop() || "";
      for (const ln of parts) {
        if (lineNo >= s && lineNo <= e) collected.push(ln);
        lineNo++;
        if (lineNo > e) break;
      }
    }
    if (pos >= st.size) leftover += decoder.end();
    if (!hitScanLimit && pos >= st.size && leftover.length > 0 && lineNo >= s && lineNo <= e) {
      collected.push(leftover);
      lineNo++;
    }
  } finally {
    fs.closeSync(fd);
  }
  if (!hitScanLimit && s > lineNo - 1) {
    throw new Error(`Line range out of bounds: startLine (${s}) exceeds file length (${lineNo - 1} lines).`);
  }
  if (hitScanLimit && collected.length === 0) {
    return {
      startLine: s,
      endLine: 0,
      totalLines: `>${lineNo - 1} (file ${(st.size / (1024 * 1024)).toFixed(1)}MB; startLine ${s} lies beyond 16MB scan cap — use grep_search or run_shell)`,
      totalLinesExact: false,
      lines: []
    };
  }
  return {
    startLine: s,
    endLine: Math.min(e, s + Math.max(0, collected.length - 1)),
    totalLines: hitScanLimit ? `>${lineNo - 1} (file ${(st.size / (1024 * 1024)).toFixed(1)}MB; scan capped at 16MB)` : lineNo - 1,
    totalLinesExact: false,
    lines: collected
  };
}

function buildFallbackCompactDiff(beforeText, afterText, filePath, maxChars = 6000) {
  if (typeof localTools.buildCompactUnifiedDiff === "function") {
    try {
      return localTools.buildCompactUnifiedDiff(beforeText, afterText, { filePath, maxChars });
    } catch {}
  }
  if (beforeText === afterText) return "";
  const a = String(beforeText || "").split(/\r?\n/);
  const b = String(afterText || "").split(/\r?\n/);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < (a.length - prefix) &&
    suffix < (b.length - prefix) &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }
  const ctx = 2;
  const startA = Math.max(0, prefix - ctx);
  const endA = Math.min(a.length, a.length - suffix + ctx);
  const startB = Math.max(0, prefix - ctx);
  const endB = Math.min(b.length, b.length - suffix + ctx);
  const lines = [
    `--- a/${path.basename(filePath || "file")}`,
    `+++ b/${path.basename(filePath || "file")}`,
    `@@ -${startA + 1},${Math.max(0, endA - startA)} +${startB + 1},${Math.max(0, endB - startB)} @@`
  ];
  for (let i = startA; i < prefix; i++) lines.push(` ${a[i]}`);
  for (let i = prefix; i < a.length - suffix; i++) lines.push(`-${a[i]}`);
  for (let i = prefix; i < b.length - suffix; i++) lines.push(`+${b[i]}`);
  for (let i = a.length - suffix; i < endA; i++) lines.push(` ${a[i]}`);
  const out = lines.join("\n");
  return out.length > maxChars ? `${out.slice(0, maxChars)}\n...[diff truncated at ${maxChars} chars]` : out;
}

function truncateTextCap(str, cap) {
  const s = String(str || "").trim();
  if (s.length <= cap) return s;
  return `${s.slice(0, cap)}\n...[truncated at ${cap} chars]`;
}

export function registerCoreFsGitTools(server, ctx) {
  const {
    IS_WIN,
    TMP_CAPTURES_DIR,
    requestPrincipal,
    getConfig,
    getMemoryPaths,
    audit,
    resolvePathSafe,
    isSensitivePathSafe,
    assertPathNotSensitiveSafe,
    checkSensitiveParentSafe,
    canClientAccessSharedMemory,
    getEffectiveDefaultCwd,
    execFileAsync,
    buildShellInvocation,
    prepareTempScriptFile,
    spawnAsyncJob,
    runManagedSyncProcess,
    fileReceipts,
    checkpointStore,
    resolveRipgrepPath,
    formatReadFileRangeOutput
  } = ctx;

  const config = new Proxy({}, { get: (_, prop) => getConfig()?.[prop] });

  // 1. Full filesystem: list
  server.tool(
    "list_dir",
    "List files and subdirectories in any local directory with exact file sizes (human + bytes) and last-modified timestamps.",
    {
      dirPath: z.string().describe("Absolute directory path"),
      maxEntries: z.number().int().min(1).max(300).optional().default(100)
    },
    async ({ dirPath, maxEntries }) => {
      const resolved = resolvePathSafe(dirPath);
      audit("list_dir", resolved);
      if (!fs.existsSync(resolved)) {
        return { content: [{ type: "text", text: `Directory not found: ${resolved}` }], isError: true };
      }
      if (!fs.statSync(resolved).isDirectory()) {
        return { content: [{ type: "text", text: `Path is not a directory: ${resolved}` }], isError: true };
      }
      const allEntries = fs.readdirSync(resolved, { withFileTypes: true });
      const totalCount = allEntries.length;
      const entries = allEntries.slice(0, maxEntries);
      const lines = entries.map((e) => {
        const full = path.join(resolved, e.name);
        const tag = e.isDirectory() ? "[DIR] " : (e.isSymbolicLink() ? "[LINK]" : "[FILE]");
        try {
          const st = fs.lstatSync(full);
          const mtime = localTools.formatLocalTimestamp(st.mtime);
          if (st.isDirectory()) return `${tag} ${e.name}  (${mtime})`;
          return `${tag} ${e.name}  (${localTools.formatBytesHuman(st.size)} / ${st.size} B | ${mtime})`;
        } catch {
          return `${tag} ${e.name}`;
        }
      });
      const shownNote = totalCount > lines.length ? `${lines.length} shown / ${totalCount} total` : `${lines.length} shown`;
      return { content: [{ type: "text", text: `Directory: ${resolved} (${shownNote})\n\n${lines.join("\n")}` }] };
    }
  );

  // 2. Full filesystem: read
  server.tool(
    "read_file",
    "Read any local text file with optional line range (safely streams oversized >10MB files without OOM; returns helpful vision/stat guidance for images or binary files).",
    {
      filePath: z.string().describe("Absolute file path"),
      startLine: z.number().int().min(1).optional().default(1),
      endLine: z.number().int().min(1).optional().describe("Inclusive end line (defaults to startLine + 249; must be >= startLine)")
    },
    async ({ filePath, startLine, endLine }) => {
      const resolved = resolvePathSafe(filePath);
      const effectiveEndLine = endLine !== undefined ? endLine : (startLine + 249);
      audit("read_file", { resolved, startLine, endLine: effectiveEndLine });
      if (!fs.existsSync(resolved)) {
        return { content: [{ type: "text", text: `File not found: ${resolved}` }], isError: true };
      }
      try {
        const st = fs.statSync(resolved);
        if (!st.isFile()) {
          return { content: [{ type: "text", text: `Path is not a regular file: ${resolved}` }], isError: true };
        }
        const ext = path.extname(resolved).toLowerCase();
        const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif", ".ico"]);
        const enc = localTools.detectFileEncoding(resolved, 4096);
        if (IMAGE_EXTS.has(ext) || enc === "binary") {
          const mtime = localTools.formatLocalTimestamp(st.mtime);
          const hint = IMAGE_EXTS.has(ext)
            ? `Use vision_inspect(imagePath=${JSON.stringify(resolved)}, prompt="...") to inspect its visual contents, or system_inspect(action="file_stat", filePath=${JSON.stringify(resolved)}, includeSha256=true) for metadata.`
            : `Use system_inspect(action="file_stat", filePath=${JSON.stringify(resolved)}, includeSha256=true) for metadata instead of read_file.`;
          return {
            content: [{
              type: "text",
              text: `[Binary${IMAGE_EXTS.has(ext) ? " image" : ""} file] ${resolved} (${localTools.formatBytesHuman(st.size)} / ${st.size} B | encoding=${enc} | mtime=${mtime})\n${hint}`
            }]
          };
        }
        const res = readFileLineRangeSafe(resolved, startLine, effectiveEndLine);
        const { rangeNote, out } = formatReadFileRangeOutput(res);
        return { content: [{ type: "text", text: `File: ${resolved} (${rangeNote})\n\n${out}` }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[read_file error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 3. Full filesystem: write (with idempotency receipt & duplicate-append protection)
  server.tool(
    "write_file",
    "Create or overwrite any local text file (creates parent directories automatically). Includes SHA-256 receipt logging and automatic 60s duplicate-append protection (or explicit idempotencyKey).",
    {
      filePath: z.string().describe("Absolute file path"),
      content: z.string().describe("Full UTF-8 content to write"),
      append: z.boolean().optional().default(false),
      idempotencyKey: z.string().optional().describe("Optional caller-supplied deduplication key to prevent accidental double-writes on network retry")
    },
    async ({ filePath, content, append, idempotencyKey }) => {
      const resolved = resolvePathSafe(filePath);
      audit("write_file", { resolved, len: content.length, append, ...(idempotencyKey ? { idempotencyKey } : {}) });
      const op = append ? "write_file:append" : "write_file:overwrite";
      const dupCheck = (append || idempotencyKey)
        ? fileReceipts.checkDuplicate({ op, filePath: resolved, payload: content, idempotencyKey })
        : { duplicate: false, key: "", payloadHash: "" };
      if (dupCheck.conflict) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              ok: false,
              conflict: true,
              error: `Idempotency key "${idempotencyKey}" was already used for "${resolved}" with different content (prior receipt: ${dupCheck.priorReceipt?.id}). Use a new idempotencyKey for modified content.`,
              priorReceipt: dupCheck.priorReceipt
            })
          }],
          isError: true
        };
      }
      if (dupCheck.duplicate) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              ok: true,
              changed: false,
              duplicateOf: dupCheck.priorReceipt.id,
              filePath: resolved,
              receipt: dupCheck.priorReceipt,
              note: "Skipped duplicate write retry because file still matches prior receipt."
            })
          }]
        };
      }
      const bytesBefore = fs.existsSync(resolved) ? fs.statSync(resolved).size : 0;
      const sha256Before = fileReceipts.computeFileSha256(resolved);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      if (append) {
        fs.appendFileSync(resolved, content, "utf8");
      } else {
        fs.writeFileSync(resolved, content, "utf8");
      }
      const bytesAfter = fs.statSync(resolved).size;
      const sha256After = fileReceipts.computeFileSha256(resolved);
      const receipt = fileReceipts.record({
        op,
        filePath: resolved,
        sha256Before,
        sha256After,
        bytesBefore,
        bytesAfter,
        changed: sha256Before !== sha256After,
        key: dupCheck.key,
        payloadHash: dupCheck.payloadHash
      });
      return {
        content: [{
          type: "text",
          text: `${append ? "Appended" : "Wrote"} ${content.length} chars to ${resolved} (receipt: ${receipt.id}, sha256: ${sha256After?.slice(0, 12)})`
        }]
      };
    }
  );

  // 4. Local shell execution (Windows PowerShell via UTF-16LE -EncodedCommand)
  server.tool(
    "run_shell",
    "Execute a PowerShell command on Windows (UTF-16LE -EncodedCommand). For Node.js or Python code, prefer run_script. Set asyncMode=true for long-running builds/scripts.",
    {
      command: z.string().describe("PowerShell command to execute"),
      cwd: z.string().optional().describe("Working directory"),
      asyncMode: z.boolean().optional().default(false),
      timeoutSec: z.number().int().min(5).max(60).optional().default(30).describe("Sync timeout in seconds (5-60, default 30)"),
      asyncTimeoutSec: z.number().int().min(0).max(3600).optional().default(0).describe("Optional max runtime for asyncMode=true (0 = no auto-timeout)")
    },
    async ({ command, cwd, asyncMode, timeoutSec, asyncTimeoutSec }, extra) => {
      const resolvedCwd = resolvePathSafe(cwd || getEffectiveDefaultCwd());
      audit("run_shell", { cwd: resolvedCwd, asyncMode, command: command.slice(0, 300) });
      const inv = buildShellInvocation(command, { tmpDir: TMP_CAPTURES_DIR, prefix: "hub_sh" });

      if (asyncMode) {
        const task = spawnAsyncJob({
          prefix: "sh",
          exe: inv.exe,
          args: inv.args,
          cwd: resolvedCwd,
          label: command.slice(0, 100),
          timeoutMs: asyncTimeoutSec > 0 ? asyncTimeoutSec * 1000 : 0,
          onFinish: () => inv.cleanup()
        });
        return { content: [{ type: "text", text: JSON.stringify({ taskId: task.id, status: "running", shellMode: inv.mode }) }] };
      }

      try {
        const res = await runManagedSyncProcess({
          exe: inv.exe,
          args: inv.args,
          cwd: resolvedCwd,
          timeoutMs: timeoutSec * 1000,
          maxOutputChars: Number(config.maxOutputChars) > 0 ? Number(config.maxOutputChars) : 32000,
          signal: extra?.signal
        });
        return {
          content: [{
            type: "text",
            text: `ExitCode: ${res.exitCode}\n--- STDOUT ---\n${res.stdout}\n--- STDERR ---\n${res.stderr}`
          }],
          isError: res.isError
        };
      } finally {
        inv.cleanup();
      }
    }
  );

  // 5. Native Node.js / Python script execution without any shell quoting layer
  server.tool(
    "run_script",
    "Execute Node.js or Python source code directly via a temporary UTF-8 script file with zero PowerShell/cmd quote stripping. Supports args, CJS (.cjs) or ESM (.mjs) for Node, UTF-8 I/O for Python, and sync or async execution.",
    {
      runtime: z.enum(["node", "python"]).describe("Target script runtime: 'node' or 'python'"),
      code: z.string().min(1).describe("Full UTF-8 script source code"),
      args: z.array(z.string()).optional().default([]).describe("Optional CLI arguments passed to the script"),
      cwd: z.string().optional().describe("Working directory"),
      esm: z.boolean().optional().default(false).describe("For runtime='node': run as ES module (.mjs) instead of CommonJS (.cjs)"),
      asyncMode: z.boolean().optional().default(false).describe("Run asynchronously and return taskId"),
      timeoutSec: z.number().int().min(5).max(120).optional().default(30).describe("Timeout in seconds (5-120, default 30)")
    },
    async ({ runtime, code, args, cwd, esm, asyncMode, timeoutSec }, extra) => {
      const resolvedCwd = resolvePathSafe(cwd || getEffectiveDefaultCwd());
      audit("run_script", { runtime, cwd: resolvedCwd, esm, asyncMode, argCount: args.length, codeLen: code.length });
      const tmp = prepareTempScriptFile({ runtime, code, esm, tmpDir: TMP_CAPTURES_DIR });

      const rawExe = runtime === "node" ? process.execPath : (config.pythonPath || (IS_WIN ? "python" : "python3"));
      const rawArgs = [tmp.filePath, ...args];
      const extraEnv = runtime === "node"
        ? {
            NODE_PATH: [
              path.join(resolvedCwd, "node_modules"),
              process.env.NODE_PATH || ""
            ].filter(Boolean).join(path.delimiter)
          }
        : {
            PYTHONIOENCODING: "utf-8",
            PYTHONUTF8: "1",
            PYTHONPATH: [
              resolvedCwd,
              process.env.PYTHONPATH || ""
            ].filter(Boolean).join(path.delimiter)
          };

      if (asyncMode) {
        const firstLine = code.trim().split(/\r?\n/)[0]?.slice(0, 80) || "";
        const task = spawnAsyncJob({
          prefix: "script",
          exe: rawExe,
          args: rawArgs,
          cwd: resolvedCwd,
          label: `[${runtime}${runtime === "node" && esm ? ":esm" : ""}] ${firstLine}`,
          env: extraEnv,
          timeoutMs: timeoutSec * 1000,
          onFinish: () => tmp.cleanup()
        });
        return {
          content: [{
            type: "text",
            text: JSON.stringify({ taskId: task.id, status: "running", runtime, cwd: resolvedCwd, timeoutSec })
          }]
        };
      }

      try {
        const res = await runManagedSyncProcess({
          exe: rawExe,
          args: rawArgs,
          cwd: resolvedCwd,
          env: { ...process.env, ...extraEnv },
          timeoutMs: timeoutSec * 1000,
          maxOutputChars: Number(config.maxOutputChars) > 0 ? Number(config.maxOutputChars) : 32000,
          signal: extra?.signal
        });
        return {
          content: [{
            type: "text",
            text: `Runtime: ${runtime}\nExitCode: ${res.exitCode}\n--- STDOUT ---\n${res.stdout}\n--- STDERR ---\n${res.stderr}`
          }],
          isError: res.isError
        };
      } finally {
        tmp.cleanup();
      }
    }
  );

  // 6. Surgical edit_file (preserves CRLF/LF and UTF-8 BOM, supports fuzzyMatch, dryRun, returnDiff & idempotency receipts)
  server.tool(
    "edit_file",
    "Perform substring replacement in a local text file while preserving CRLF/LF and UTF-8 BOM. Auto-backs up to .bak, supports unique indentation-tolerant fuzzyMatch fallback (default true), dryRun preview, returnDiff compact Unified Diff, replaceAll, and optional idempotencyKey.",
    {
      filePath: z.string().describe("Absolute file path"),
      target: z.string().describe("Text block to replace"),
      replacement: z.string().describe("Replacement text"),
      replaceAll: z.boolean().optional().default(false).describe("Replace all occurrences (default false; errors if target matches >1 time)"),
      dryRun: z.boolean().optional().default(false).describe("If true, validate match count and byte diff without modifying the file"),
      fuzzyMatch: z.boolean().optional().default(true).describe("If exact match fails and replaceAll=false, allow unique trimmed-whitespace block match while preserving real indentation (default true)"),
      returnDiff: z.boolean().optional().default(false).describe("If true, include compact Unified Diff of the change"),
      expectedSha256: z.string().optional().describe("Optional expected SHA-256 hex of the file before editing (aborts with conflict if file changed on disk)"),
      idempotencyKey: z.string().optional().describe("Optional deduplication key to avoid repeating edits on retry")
    },
    async ({ filePath, target, replacement, replaceAll, dryRun, fuzzyMatch, returnDiff, expectedSha256, idempotencyKey }) => {
      const resolved = resolvePathSafe(filePath);
      audit("edit_file", { resolved, replaceAll, dryRun, fuzzyMatch, returnDiff, targetLen: target.length, repLen: replacement.length });
      try {
        let dupCheck = { duplicate: false, key: "", payloadHash: "" };
        if (!dryRun && idempotencyKey) {
          dupCheck = fileReceipts.checkDuplicate({ op: "edit_file", filePath: resolved, payload: `${target}\0${replacement}`, idempotencyKey });
          if (dupCheck.duplicate) {
            return {
              content: [{
                type: "text",
                text: JSON.stringify({ ok: true, changed: false, duplicateOf: dupCheck.priorReceipt.id, filePath: resolved, receipt: dupCheck.priorReceipt })
              }]
            };
          }
          if (dupCheck.conflict) {
            return {
              content: [{
                type: "text",
                text: JSON.stringify({ ok: false, error: `Idempotency key conflict: key "${idempotencyKey}" was already used with a different edit payload.`, priorReceipt: dupCheck.priorReceipt })
              }],
              isError: true
            };
          }
        }
        const beforeText = (returnDiff && fs.existsSync(resolved)) ? fs.readFileSync(resolved, "utf8") : null;
        const sha256Before = !dryRun ? fileReceipts.computeFileSha256(resolved) : null;
        const res = localTools.editFileSafe({ filePath: resolved, target, replacement, replaceAll, dryRun, fuzzyMatch, expectedSha256, returnDiff });
        if (returnDiff && res.ok && !res.diff && beforeText !== null && !dryRun && fs.existsSync(resolved)) {
          const afterText = fs.readFileSync(resolved, "utf8");
          res.diff = buildFallbackCompactDiff(beforeText, afterText, resolved);
        }
        if (res.ok && !dryRun) {
          const sha256After = fileReceipts.computeFileSha256(resolved);
          const receipt = fileReceipts.record({
            op: "edit_file",
            filePath: resolved,
            sha256Before,
            sha256After,
            bytesBefore: res.bytesBefore,
            bytesAfter: res.bytesAfter,
            changed: sha256Before !== sha256After,
            key: dupCheck.key,
            payloadHash: dupCheck.payloadHash
          });
          res.receiptId = receipt.id;
          res.sha256After = sha256After || res.sha256After;
          if (res.backupPath) {
            const cp = checkpointStore.recordCheckpoint({ tool: "edit_file", files: [res] });
            res.checkpointId = cp.id;
          }
        }
        return {
          content: [{ type: "text", text: JSON.stringify(res) }],
          isError: !res.ok
        };
      } catch (err) {
        return { content: [{ type: "text", text: `[edit_file error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 7. Fast recursive find_files (prefers async rg --files smart scanner when available)
  server.tool(
    "find_files",
    "Recursively search for files by wildcard pattern (e.g. '*.ts', '*Main*'). Uses async ripgrep when available and automatically excludes library/, temp/, node_modules/, build/, dist/, _backup/, and .git/.",
    {
      rootDir: z.string().describe("Absolute root directory to search"),
      pattern: z.string().optional().default("*").describe("Wildcard pattern (* and ?), matched against filename or relative path"),
      maxResults: z.number().int().min(1).max(300).optional().default(100),
      excludeDirs: z.array(z.string()).optional().default([]).describe("Extra directory names to exclude")
    },
    async ({ rootDir, pattern, maxResults, excludeDirs }) => {
      const resolved = resolvePathSafe(rootDir);
      audit("find_files", { resolved, pattern, maxResults });
      try {
        const findFn = typeof localTools.findFilesSmartAsync === "function"
          ? localTools.findFilesSmartAsync
          : localTools.findFilesSafe;
        const res = await findFn({
          rootDir: resolved,
          pattern,
          maxResults,
          excludeDirs,
          rgPath: resolveRipgrepPath(config.rgPath || ""),
          isSensitivePath: isSensitivePathSafe
        });
        return { content: [{ type: "text", text: JSON.stringify(res) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[find_files error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 8. High-speed grep_search (ripgrep async streaming + pure Node fallback, supports contextLines & filesOnly)
  server.tool(
    "grep_search",
    "Search text or regex across project files (uses ripgrep when available, auto-falls back to pure Node.js). If isRegex is omitted and literal search finds 0 matches on a regex-like query (e.g. 'foo|bar'), automatically retries as regex.",
    {
      rootDir: z.string().describe("Absolute root directory to search"),
      query: z.string().describe("Text or regex pattern to find"),
      isRegex: z.boolean().optional().describe("Treat query as regular expression (explicit false forces literal; omitted auto-retries regex on 0 literal matches for regex-like patterns)"),
      caseSensitive: z.boolean().optional().default(false),
      fileGlob: z.string().optional().default("*").describe("Optional filename wildcard filter, e.g. '*.ts' or '*.mjs'"),
      maxResults: z.number().int().min(1).max(200).optional().default(80),
      excludeDirs: z.array(z.string()).optional().default([]),
      contextLines: z.number().int().min(0).max(5).optional().default(0).describe("Optional surrounding context lines (0-5)"),
      filesOnly: z.boolean().optional().default(false).describe("If true, return matching relative file paths only")
    },
    async ({ rootDir, query, isRegex, caseSensitive, fileGlob, maxResults, excludeDirs, contextLines, filesOnly }) => {
      const resolved = resolvePathSafe(rootDir);
      audit("grep_search", { resolved, query, isRegex: isRegex ?? "auto", fileGlob, maxResults, contextLines, filesOnly });
      try {
        const rgPath = resolveRipgrepPath(config.rgPath || "");
        const res = await localTools.grepSearchSmart({
          rgPath,
          rootDir: resolved,
          query,
          isRegex,
          caseSensitive,
          fileGlob,
          maxResults,
          excludeDirs,
          contextLines,
          filesOnly,
          isSensitivePath: isSensitivePathSafe
        });
        return { content: [{ type: "text", text: JSON.stringify(res) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[grep_search error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 9. Read-only git_inspect (status / diff_stat / diff / log, never commits or mutates)
  server.tool(
    "git_inspect",
    "Read-only git inspection (status, diff_stat, diff, log). Never modifies git state or commits.",
    {
      repoDir: z.string().describe("Absolute path to git repository"),
      mode: z.enum(["status", "diff_stat", "diff", "log"]).optional().default("status"),
      filePath: z.string().optional().describe("Optional relative file path for mode='diff'"),
      limit: z.number().int().min(1).max(50).optional().default(10).describe("Commit count for mode='log'")
    },
    async ({ repoDir, mode, filePath, limit }, extra) => {
      const resolved = resolvePathSafe(repoDir);
      const normGitCmp = (p) => (IS_WIN ? p.toLowerCase() : p);
      let realRepo = resolved;
      try { realRepo = fs.realpathSync(resolved); } catch {}
      const realRepoPrefix = normGitCmp(realRepo).endsWith(path.sep) ? normGitCmp(realRepo) : normGitCmp(realRepo) + path.sep;
      if (mode === "diff" && filePath) {
        if (filePath.startsWith("-")) {
          return { content: [{ type: "text", text: `[git_inspect error] Invalid filePath: ${filePath}` }], isError: true };
        }
        const cand = path.resolve(resolved, filePath);
        const safeCand = resolvePathSafe(cand);
        let realCand = safeCand;
        try { if (fs.existsSync(safeCand)) realCand = fs.realpathSync(safeCand); } catch {}
        const nc = normGitCmp(realCand);
        if (nc !== normGitCmp(realRepo) && !nc.startsWith(realRepoPrefix)) {
          return { content: [{ type: "text", text: `[git_inspect error] filePath escapes repoDir: ${filePath}` }], isError: true };
        }
      } else if (mode === "diff" && !filePath && checkSensitiveParentSafe(resolved).blocked) {
        try {
          const { stdout: dirtyList } = await execFileAsync("git", ["-c", "core.quotepath=false", "-C", resolved, "diff", "--name-only", "-z"], { timeout: 8000, signal: extra?.signal });
          for (const rel of (dirtyList || "").split("\0").filter(Boolean)) {
            const fullDirty = path.resolve(resolved, rel);
            if (isSensitivePathSafe(fullDirty)) {
              return { content: [{ type: "text", text: `[git_inspect error] Access denied (SensitivePathGuard): dirty diff includes sensitive file "${rel}". Pass a non-sensitive filePath explicitly.` }], isError: true };
            }
          }
        } catch (err) {
          return { content: [{ type: "text", text: `[git_inspect error] Failed to pre-check dirty files under sensitive parent dir: ${err?.stderr || err?.message || err}` }], isError: true };
        }
      }
      audit("git_inspect", { resolved, mode, filePath, limit });
      let args;
      if (mode === "status") args = ["-C", resolved, "status", "--short", "-b"];
      else if (mode === "diff_stat") args = ["-C", resolved, "diff", "--stat"];
      else if (mode === "diff") args = filePath ? ["-C", resolved, "diff", "--", filePath] : ["-C", resolved, "diff"];
      else args = ["-C", resolved, "log", "--oneline", "-n", String(limit)];

      try {
        const { stdout, stderr } = await execFileAsync("git", args, { timeout: 15000, signal: extra?.signal });
        const cap = Number(config.maxOutputChars) > 0 ? Number(config.maxOutputChars) : 32000;
        const text = (stdout || stderr || "(clean / empty)").slice(0, cap);
        return { content: [{ type: "text", text }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[git_inspect error] ${err?.stderr || err?.message || err}` }], isError: true };
      }
    }
  );

  // 10. Structural code outline
  server.tool(
    "code_outline",
    "Extract structural outline (classes, functions, methods, headings, JSON keys with line numbers) from a file without reading the whole file. Saves 80-90% context.",
    {
      filePath: z.string().describe("Absolute file path"),
      maxItems: z.number().int().min(10).max(500).optional().default(200)
    },
    async ({ filePath, maxItems }) => {
      const resolved = resolvePathSafe(filePath);
      audit("code_outline", { resolved, maxItems });
      try {
        const res = localTools.codeOutlineSafe(resolved, { maxItems, maxChars: 12000 });
        return { content: [{ type: "text", text: JSON.stringify(res) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[code_outline error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 11. Batch read multiple files
  server.tool(
    "batch_read",
    "Read multiple files or specific line ranges in a single MCP round-trip (up to 10 items, default 16000 chars total with max-min fair per-item quota so early large files never starve later entries).",
    {
      items: z.array(z.object({
        filePath: z.string().describe("Absolute file path"),
        startLine: z.number().int().min(1).optional().default(1),
        endLine: z.number().int().min(1).optional()
      })).min(1).max(10).describe("List of files/ranges to read"),
      maxTotalChars: z.number().int().min(1000).max(32000).optional().default(16000)
    },
    async ({ items, maxTotalChars }) => {
      audit("batch_read", { count: items.length, maxTotalChars });
      try {
        const res = localTools.batchReadSafe(items, resolvePathSafe, { maxTotalChars });
        return { content: [{ type: "text", text: JSON.stringify(res) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[batch_read error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 12. Atomic multi-file batch_edit with optional verify, auto-rollback & returnDiff
  server.tool(
    "batch_edit",
    "Apply multiple exact substring replacements across one or more files atomically (validates all edits in memory first; preserves CRLF/LF & UTF-8 BOM). Optional returnDiff and verify command with auto-rollback.",
    {
      edits: z.array(z.object({
        filePath: z.string().describe("Absolute file path"),
        target: z.string().describe("Exact text block to replace"),
        replacement: z.string().describe("Replacement text"),
        replaceAll: z.boolean().optional().default(false),
        fuzzyMatch: z.boolean().optional().default(true).describe("Allow unique trimmed line-block match when exact match fails (default true; set false for strict exact match)"),
        expectedSha256: z.string().optional().describe("Optional expected SHA-256 hex before editing")
      })).min(1).max(20).describe("Ordered list of edits to apply atomically"),
      dryRun: z.boolean().optional().default(false).describe("Preview validation without writing files"),
      returnDiff: z.boolean().optional().default(false).describe("If true, attach compact Unified Diff per modified file"),
      rollbackOnFail: z.boolean().optional().default(false).describe("If verify command exits non-zero, automatically restore all modified files from pre-edit backups"),
      verify: z.object({
        command: z.string().describe("PowerShell verification command to run after edits (e.g. 'npm test' or 'node --check server.mjs')"),
        cwd: z.string().optional().describe("Working directory for verify command"),
        timeoutSec: z.number().int().min(5).max(55).optional().default(30)
      }).optional().describe("Optional post-edit verification command (runs only when dryRun=false)")
    },
    async ({ edits, dryRun, returnDiff, rollbackOnFail, verify }) => {
      audit("batch_edit", { count: edits.length, dryRun, returnDiff, hasVerify: Boolean(verify), rollbackOnFail });
      try {
        const preValidatedVerifyCwd = (!dryRun && verify?.command && verify.cwd) ? resolvePathSafe(verify.cwd) : null;
        const preTexts = new Map();
        if (returnDiff && !dryRun) {
          for (const e of edits) {
            try {
              const rp = resolvePathSafe(e.filePath);
              if (!preTexts.has(rp) && fs.existsSync(rp)) preTexts.set(rp, fs.readFileSync(rp, "utf8"));
            } catch {}
          }
        }
        const res = localTools.batchEditSafe(edits, resolvePathSafe, { dryRun, returnDiff });
        if (returnDiff && !dryRun && Array.isArray(res.files)) {
          for (const f of res.files) {
            if (!f.diff && preTexts.has(f.filePath) && fs.existsSync(f.filePath)) {
              try {
                const afterText = fs.readFileSync(f.filePath, "utf8");
                f.diff = buildFallbackCompactDiff(preTexts.get(f.filePath), afterText, f.filePath, 4000);
              } catch {}
            }
          }
        }
        if (!dryRun && Array.isArray(res.files) && res.files.length) {
          for (const f of res.files) {
            try {
              fileReceipts.record({
                op: "batch_edit",
                filePath: f.filePath,
                sha256Before: f.sha256Before || null,
                sha256After: f.sha256After || null,
                bytesBefore: f.bytesBefore ?? 0,
                bytesAfter: f.bytesAfter ?? 0,
                backupPath: f.backupPath || null,
                principal: requestPrincipal
              });
            } catch {}
          }
        }
        if (!dryRun && verify?.command) {
          const vCwd = preValidatedVerifyCwd || path.dirname(resolvePathSafe(edits[0].filePath));
          const checkRes = await localTools.runChecksSafe(
            [{ name: "verify", command: verify.command, cwd: vCwd, timeoutSec: verify.timeoutSec || 30 }],
            resolvePathSafe,
            { timeoutSec: verify.timeoutSec || 30 }
          );
          res.verify = checkRes.results[0];
          const verifyPassed = Boolean(res.verify && (res.verify.ok ?? res.verify.passed));
          if (res.verify) res.verify.passed = verifyPassed;
          res.verifyPassed = verifyPassed;
          if (res.verify && !verifyPassed) {
            if (rollbackOnFail) {
              const restoredFiles = [];
              const rollbackErrors = [];
              const rollbackPlan = [];
              for (const f of res.files || []) {
                if (!f.backupPath || !fs.existsSync(f.backupPath)) {
                  rollbackErrors.push(`Backup missing for ${f.filePath}`);
                  continue;
                }
                try {
                  if (!fs.existsSync(f.filePath)) {
                    rollbackErrors.push(`Refused rollback for ${f.filePath}: file was deleted on disk after batch_edit. Backup kept at ${f.backupPath}.`);
                    continue;
                  }
                  if (f.sha256After) {
                    const currentSha = crypto.createHash("sha256").update(fs.readFileSync(f.filePath)).digest("hex");
                    if (currentSha !== f.sha256After) {
                      rollbackErrors.push(`Refused rollback for ${f.filePath}: file was modified on disk after batch_edit (expected sha256 ${f.sha256After.slice(0, 12)}, found ${currentSha.slice(0, 12)}). Backup kept at ${f.backupPath}.`);
                      continue;
                    }
                  }
                  const verified = readAndVerifyEditBackup(f.backupPath, { expectedSha256: f.sha256Before || null });
                  let origMode = verified.originalMode;
                  if (origMode === null) {
                    try { origMode = fs.statSync(f.filePath).mode & 0o777; } catch {}
                  }
                  rollbackPlan.push({ f, verified, origMode });
                } catch (rbErr) {
                  rollbackErrors.push(`${f.filePath}: ${rbErr?.message || rbErr}`);
                }
              }
              if (rollbackErrors.length === 0) {
                for (const item of rollbackPlan) {
                  try {
                    atomicWriteFilePreserveMode(item.f.filePath, item.verified.buf, item.origMode);
                    restoredFiles.push(item.f.filePath);
                  } catch (rbErr) {
                    rollbackErrors.push(`${item.f.filePath}: ${rbErr?.message || rbErr}`);
                  }
                }
              }
              const restoredSet = new Set(restoredFiles);
              const unrestoredFiles = (res.files || []).map((f) => f.filePath).filter((p) => !restoredSet.has(p));
              res.ok = false;
              res.editsApplied = true;
              res.rolledBack = rollbackErrors.length === 0 && unrestoredFiles.length === 0;
              res.partialRollback = restoredFiles.length > 0 && unrestoredFiles.length > 0;
              res.restoredFiles = restoredFiles;
              res.unrestoredFiles = unrestoredFiles;
              if (rollbackErrors.length) res.rollbackErrors = rollbackErrors;
              return { content: [{ type: "text", text: JSON.stringify(res) }], isError: true };
            }
            if (res.files?.length) {
              const cp = checkpointStore.recordCheckpoint({ tool: "batch_edit", files: res.files });
              res.checkpointId = cp.id;
            }
            res.ok = false;
            res.editsApplied = true;
            res.rolledBack = false;
            return { content: [{ type: "text", text: JSON.stringify(res) }], isError: true };
          }
        }
        if (!dryRun && res.ok && res.files?.length) {
          const cp = checkpointStore.recordCheckpoint({ tool: "batch_edit", files: res.files });
          res.checkpointId = cp.id;
        }
        return { content: [{ type: "text", text: JSON.stringify(res) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[batch_edit error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 13. Structured Git write operations (with maxOutputChars truncation)
  server.tool(
    "git_action",
    "Run structured Git write operations (add, commit, push, pull, stash, checkout, branch) safely via execFile without PowerShell quoting or encoding issues.",
    {
      repoDir: z.string().describe("Absolute path to git repository"),
      action: z.enum(["add", "commit", "push", "pull", "stash", "checkout", "branch"]),
      paths: z.array(z.string()).optional().describe("File paths for action='add' (defaults to ['-A'])"),
      message: z.string().optional().describe("Commit or stash message"),
      remote: z.string().optional().default("origin"),
      branchName: z.string().optional().describe("Target branch name for push/pull/checkout/branch"),
      extraArgs: z.array(z.string()).optional().default([])
    },
    async ({ repoDir, action, paths, message, remote, branchName, extraArgs }, extra) => {
      const resolved = resolvePathSafe(repoDir);
      audit("git_action", { resolved, action, branchName });
      const ACTION_SAFE_FLAGS = {
        add: new Set(["-u", "-A"]),
        commit: new Set(["--no-verify", "--amend", "--allow-empty", "-a"]),
        push: new Set(["-u", "--set-upstream", "--force-with-lease", "--tags", "--no-verify"]),
        pull: new Set(["--rebase", "--autostash", "--tags"]),
        stash: new Set(["-u", "pop", "list", "apply", "drop"]),
        checkout: new Set(["-b"]),
        branch: new Set(["-a", "-d", "-D"])
      };
      const allowedForAction = ACTION_SAFE_FLAGS[action] || new Set();
      for (const flag of extraArgs || []) {
        if (!allowedForAction.has(flag)) {
          return { content: [{ type: "text", text: `Disallowed git extraArg for action='${action}': ${flag}` }], isError: true };
        }
      }
      if (remote && remote.startsWith("-")) {
        return { content: [{ type: "text", text: `Invalid remote name: ${remote}` }], isError: true };
      }
      if (branchName && branchName.startsWith("-")) {
        return { content: [{ type: "text", text: `Invalid branchName: ${branchName}` }], isError: true };
      }
      const normGitPath = (p) => (IS_WIN ? p.toLowerCase() : p);
      let realRepoRoot = resolved;
      try { realRepoRoot = fs.realpathSync(resolved); } catch {}
      const normRepo = normGitPath(resolved);
      const normRepoPrefix = normRepo.endsWith(path.sep) ? normRepo : normRepo + path.sep;
      const normRealRepo = normGitPath(realRepoRoot);
      const normRealRepoPrefix = normRealRepo.endsWith(path.sep) ? normRealRepo : normRealRepo + path.sep;
      const validateRepoPaths = (list) => {
        for (const p of list) {
          if (p.startsWith("-")) return `Invalid path: ${p}`;
          const rawAbs = path.resolve(resolved, p);
          const absP = normGitPath(rawAbs);
          if (absP !== normRepo && !absP.startsWith(normRepoPrefix)) return `Path escapes repoDir: ${p}`;
          try {
            const safeP = resolvePathSafe(rawAbs);
            let realP = safeP;
            if (fs.existsSync(safeP)) {
              try { realP = fs.realpathSync(safeP); } catch {}
            }
            const normRealP = normGitPath(realP);
            if (normRealP !== normRealRepo && !normRealP.startsWith(normRealRepoPrefix)) {
              return `Path resolves via symlink outside repoDir: ${p}`;
            }
          } catch (err) {
            return err?.message || `Blocked path: ${p}`;
          }
        }
        return null;
      };
      const collectPorcelainPaths = async (untrackedFlag) => {
        const { stdout: stOut } = await execFileAsync("git", ["-c", "core.quotepath=false", "-C", resolved, "status", "--porcelain", "-z", untrackedFlag], { timeout: 10000, signal: extra?.signal });
        const entries = (stOut || "").split("\0");
        const candidateRels = [];
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          if (entry.length < 4) continue;
          const xy = entry.slice(0, 2);
          const rel = entry.slice(3);
          if (rel) candidateRels.push(rel);
          if ((xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") && i + 1 < entries.length) {
            const origRel = entries[++i];
            if (origRel) candidateRels.push(origRel);
          }
        }
        return candidateRels;
      };
      const gitArgs = ["-C", resolved];
      if (action === "add") {
        if (paths && paths.length) {
          const pathErr = validateRepoPaths(paths);
          if (pathErr) return { content: [{ type: "text", text: `git add error: ${pathErr}` }], isError: true };
          gitArgs.push("add", ...extraArgs, "--", ...paths);
        } else {
          const extraPathArgs = (extraArgs || []).filter((a) => typeof a === "string" && a.length > 0 && !a.startsWith("-"));
          if (extraPathArgs.length) {
            const extraPathErr = validateRepoPaths(extraPathArgs);
            if (extraPathErr) return { content: [{ type: "text", text: `git add error: ${extraPathErr}` }], isError: true };
          }
          if (checkSensitiveParentSafe(resolved).blocked) {
            try {
              const candidateRels = await collectPorcelainPaths("-uall");
              const bulkErr = validateRepoPaths(candidateRels);
              if (bulkErr) return { content: [{ type: "text", text: `git add blocked: ${bulkErr}` }], isError: true };
            } catch (err) {
              return { content: [{ type: "text", text: `git add blocked: failed to pre-check sensitive paths (${err?.stderr || err?.message || err})` }], isError: true };
            }
          }
          if (extraArgs && extraArgs.length) gitArgs.push("add", ...extraArgs);
          else gitArgs.push("add", "-A");
        }
      } else if (action === "commit") {
        if (!message) return { content: [{ type: "text", text: "message is required for git_action commit" }], isError: true };
        if ((extraArgs || []).includes("-a") && checkSensitiveParentSafe(resolved).blocked) {
          try {
            const candidateRels = await collectPorcelainPaths("-uno");
            const bulkErr = validateRepoPaths(candidateRels);
            if (bulkErr) return { content: [{ type: "text", text: `git commit -a blocked: ${bulkErr}` }], isError: true };
          } catch (err) {
            return { content: [{ type: "text", text: `git commit -a blocked: failed to pre-check sensitive paths (${err?.stderr || err?.message || err})` }], isError: true };
          }
        }
        gitArgs.push("commit", "-m", message, ...extraArgs);
      } else if (action === "push") {
        gitArgs.push("push", ...extraArgs, "--", remote, ...(branchName ? [branchName] : []));
      } else if (action === "pull") {
        gitArgs.push("pull", ...extraArgs, "--", remote, ...(branchName ? [branchName] : []));
      } else if (action === "stash") {
        const subCmds = (extraArgs || []).filter((f) => ["pop", "list", "apply", "drop"].includes(f));
        if (subCmds.length > 1) {
          return { content: [{ type: "text", text: `Conflicting stash subcommands: ${subCmds.join(", ")}` }], isError: true };
        }
        if (subCmds.length === 1) {
          if (message) {
            return { content: [{ type: "text", text: `Cannot combine message with git stash '${subCmds[0]}'. Omit message or use stash push.` }], isError: true };
          }
          gitArgs.push("stash", subCmds[0]);
        } else {
          if ((!paths || !paths.length) && checkSensitiveParentSafe(resolved).blocked) {
            try {
              const includeUntracked = (extraArgs || []).includes("-u");
              const candidateRels = await collectPorcelainPaths(includeUntracked ? "-uall" : "-uno");
              const bulkErr = validateRepoPaths(candidateRels);
              if (bulkErr) return { content: [{ type: "text", text: `git stash blocked: ${bulkErr}` }], isError: true };
            } catch (err) {
              return { content: [{ type: "text", text: `git stash blocked: failed to pre-check sensitive paths (${err?.stderr || err?.message || err})` }], isError: true };
            }
          }
          gitArgs.push("stash", "push", ...(extraArgs || []), ...(message ? ["-m", message] : []));
          if (paths && paths.length) {
            const pathErr = validateRepoPaths(paths);
            if (pathErr) return { content: [{ type: "text", text: `git stash error: ${pathErr}` }], isError: true };
            gitArgs.push("--", ...paths);
          }
        }
      } else if (action === "checkout") {
        if (!branchName) return { content: [{ type: "text", text: "branchName is required for git_action checkout" }], isError: true };
        gitArgs.push("checkout", ...extraArgs, branchName);
      } else if (action === "branch") {
        gitArgs.push("branch", ...extraArgs, ...(branchName ? [branchName] : []));
      }
      const cap = Number(config.maxOutputChars) > 0 ? Number(config.maxOutputChars) : 32000;
      const halfCap = Math.max(2000, Math.floor(cap / 2));
      try {
        const { stdout, stderr } = await execFileAsync("git", gitArgs, {
          cwd: resolved,
          timeout: 45000,
          signal: extra?.signal,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
        });
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              ok: true,
              action,
              stdout: truncateTextCap(stdout, cap),
              stderr: truncateTextCap(stderr, halfCap)
            })
          }]
        };
      } catch (err) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              ok: false,
              action,
              error: err?.message,
              stdout: truncateTextCap(err.stdout, halfCap),
              stderr: truncateTextCap(err.stderr, halfCap)
            })
          }],
          isError: true
        };
      }
    }
  );

  // 14. Project diagnostics (tsc --noEmit / eslint / node --check)
  server.tool(
    "project_diagnostics",
    "Run static diagnostics on a project directory (auto-detects tsconfig.json -> tsc --noEmit, eslint, or node --check on JS/MJS files) and return structured error lines.",
    {
      projectDir: z.string().describe("Absolute path to project root"),
      kind: z.enum(["auto", "tsc", "eslint", "node_syntax"]).optional().default("auto"),
      timeoutSec: z.number().int().min(5).max(55).optional().default(45)
    },
    async ({ projectDir, kind, timeoutSec }) => {
      const resolved = resolvePathSafe(projectDir);
      audit("project_diagnostics", { resolved, kind });
      try {
        const res = await localTools.runProjectDiagnostics({ projectDir: resolved, kind, timeoutMs: timeoutSec * 1000, isSensitivePath: isSensitivePathSafe });
        return { content: [{ type: "text", text: JSON.stringify(res) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[project_diagnostics error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 15. Batch structural outline across up to 40 files
  server.tool(
    "batch_outline",
    "Extract structural code outlines across up to 40 files in one MCP round-trip (capped at maxTotalChars to keep context lean).",
    {
      filePaths: z.array(z.string()).min(1).max(40).describe("List of absolute file paths"),
      maxItemsPerFile: z.number().int().min(5).max(200).optional().default(60),
      maxTotalChars: z.number().int().min(1000).max(24000).optional().default(16000)
    },
    async ({ filePaths, maxItemsPerFile, maxTotalChars }) => {
      audit("batch_outline", { count: filePaths.length, maxTotalChars });
      try {
        const res = localTools.batchOutlineSafe(filePaths, resolvePathSafe, { maxItemsPerFile, maxTotalChars });
        return { content: [{ type: "text", text: JSON.stringify(res) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[batch_outline error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 16. Batch read-only search (pack up to 10 grep / find / git queries)
  server.tool(
    "batch_search",
    "Run up to 10 read-only queries (grep, find, git status/diff_stat/log) in a single MCP round-trip, capped at maxTotalChars.",
    {
      queries: z.array(z.object({
        kind: z.enum(["grep", "find", "git"]),
        rootDir: z.string().describe("Absolute root directory"),
        query: z.string().optional().describe("Pattern for kind='grep'"),
        pattern: z.string().optional().describe("Wildcard for kind='find'"),
        fileGlob: z.string().optional(),
        isRegex: z.boolean().optional(),
        caseSensitive: z.boolean().optional(),
        contextLines: z.number().int().min(0).max(5).optional(),
        filesOnly: z.boolean().optional(),
        mode: z.enum(["status", "diff_stat", "log"]).optional().describe("Mode for kind='git'"),
        maxResults: z.number().int().min(1).max(100).optional()
      })).min(1).max(10),
      maxTotalChars: z.number().int().min(1000).max(24000).optional().default(16000)
    },
    async ({ queries, maxTotalChars }) => {
      audit("batch_search", { count: queries.length, maxTotalChars });
      try {
        const res = await localTools.batchSearchSafe(queries, resolvePathSafe, {
          maxTotalChars,
          rgPath: resolveRipgrepPath(config.rgPath || ""),
          isSensitivePath: isSensitivePathSafe
        });
        return { content: [{ type: "text", text: JSON.stringify(res) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[batch_search error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 17. Parallel verification checks (up to 6 commands concurrently)
  server.tool(
    "run_checks",
    "Run up to 6 verification commands concurrently (UTF-8 PowerShell) and return a compact pass/fail summary.",
    {
      checks: z.array(z.object({
        name: z.string().optional(),
        command: z.string().describe("PowerShell command to execute"),
        cwd: z.string().optional(),
        timeoutSec: z.number().int().min(5).max(55).optional()
      })).min(1).max(6),
      timeoutSec: z.number().int().min(5).max(55).optional().default(45)
    },
    async ({ checks, timeoutSec }) => {
      audit("run_checks", { count: checks.length });
      try {
        const res = await localTools.runChecksSafe(checks, resolvePathSafe, { timeoutSec, defaultCwd: getEffectiveDefaultCwd() });
        return {
          content: [{ type: "text", text: JSON.stringify(res) }],
          ...(res && res.allPassed === false ? { isError: true } : {})
        };
      } catch (err) {
        return { content: [{ type: "text", text: `[run_checks error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 18. One-shot project context bootstrap
  server.tool(
    "project_bootstrap",
    "One-shot project context snapshot: top-level files, git status/recent commits, package.json scripts, AGENTS.md/README.md excerpts, and matching MEMORY.md notes.",
    {
      projectDir: z.string().describe("Absolute path to project directory"),
      maxChars: z.number().int().min(2000).max(24000).optional().default(14000)
    },
    async ({ projectDir, maxChars }) => {
      const resolved = resolvePathSafe(projectDir);
      audit("project_bootstrap", { resolved });
      try {
        const allowMem = canClientAccessSharedMemory();
        const { memoryPath, sidecarPath } = allowMem ? getMemoryPaths() : { memoryPath: "", sidecarPath: "" };
        const isSensitiveDeep = (p) => {
          if (isSensitivePathSafe(p)) return true;
          try {
            assertPathNotSensitiveSafe(p);
            return false;
          } catch {
            return true;
          }
        };
        const res = await localTools.projectBootstrapSafe(resolved, {
          memoryPath,
          sidecarPath,
          maxChars,
          resolvePathSafe,
          isSensitivePath: isSensitiveDeep
        });
        return { content: [{ type: "text", text: JSON.stringify(res) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[project_bootstrap error] ${err?.message || err}` }], isError: true };
      }
    }
  );
}
