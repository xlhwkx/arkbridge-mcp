import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import * as localTools from "../local-tools.mjs";
import { atomicWriteFilePreserveMode, readAndVerifyEditBackup } from "../lib/exec-utils.mjs";
import { compactCommandOutput } from "../lib/output-compactor.mjs";
import { evaluateSessionReadDelta } from "../lib/read-delta-cache.mjs";
import { tryResolveSafeReadOnlyDiagnosticPath } from "../lib/aci-enhancer.mjs";
import { getOrBuildDirectorySidecar, buildLargeFileOutlineHint } from "../lib/dir-sidecar.mjs";
import { formatLinesWithHashline } from "../lib/hashline.mjs";

import { normalizeProxyUrl, parseWindowsSystemProxyOutput, resolveGitNetworkProxyEnv, readTailLinesSafe, readFileLineRangeSafe, buildFallbackCompactDiff, truncateTextCap, HEAVY_BUILD_SHELL_RE, resolveSyncExecBudget, formatManagedExecReply } from "./core/fs-git-helpers.mjs";
import { LIST_DIR_SCHEMA, READ_FILE_SCHEMA, WRITE_FILE_SCHEMA, RUN_SHELL_SCHEMA, RUN_SCRIPT_SCHEMA, EDIT_FILE_SCHEMA, FIND_FILES_SCHEMA, GREP_SEARCH_SCHEMA, GIT_INSPECT_SCHEMA, CODE_OUTLINE_SCHEMA, BATCH_READ_SCHEMA, BATCH_EDIT_SCHEMA, GIT_ACTION_SCHEMA, PROJECT_DIAGNOSTICS_SCHEMA, BATCH_OUTLINE_SCHEMA, BATCH_SEARCH_SCHEMA, RUN_CHECKS_SCHEMA, PROJECT_BOOTSTRAP_SCHEMA } from "./core/schemas.mjs";
import { registerCoreGitAndBatchTools } from "./core/git-exec-tools.mjs";
export { parseWindowsSystemProxyOutput, readTailLinesSafe, readFileLineRangeSafe };

export function registerCoreFsGitTools(server, ctx) {
  const {
    IS_WIN,
    DATA_DIR,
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
    runWarmShell,
    runWarmPython,
    recordCallProgress,
    fileReceipts,
    checkpointStore,
    resolveRipgrepPath,
    formatReadFileRangeOutput
  } = ctx;

  const config = new Proxy({}, { get: (_, prop) => getConfig()?.[prop] });

  // 1. Full filesystem: list
  server.tool(
    "list_dir",
    "List files and subdirectories with sizes and modified timestamps.",
    LIST_DIR_SCHEMA,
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
      const sidecar = getOrBuildDirectorySidecar({ dataDir: DATA_DIR, dirPath: resolved, level: "L0" });
      const digestBlock = sidecar?.l0 ? `\n\n[L0 Directory Digest${sidecar.cached ? " (cached)" : ""}]: ${sidecar.l0}` : "";
      return { content: [{ type: "text", text: `Directory: ${resolved} (${shownNote})\n\n${lines.join("\n")}${digestBlock}` }] };
    }
  );

  // 2. Full filesystem: read
  server.tool(
    "read_file",
    "Read a text file with optional line range or symbol jump (streams >10MB files safely).",
    READ_FILE_SCHEMA,
    async ({ filePath, startLine, endLine, symbol, force, delta, hashline }, extra) => {
      const resolved = tryResolveSafeReadOnlyDiagnosticPath(filePath, {
        dataDir: DATA_DIR,
        tmpCapturesDir: TMP_CAPTURES_DIR
      }) || resolvePathSafe(filePath);
      const trimmedSymbol = typeof symbol === "string" ? symbol.trim() : "";
      const effectiveEndLine = endLine !== undefined ? endLine : (startLine + 249);
      audit("read_file", { resolved, startLine, endLine: effectiveEndLine, ...(trimmedSymbol ? { symbol: trimmedSymbol } : {}) });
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
        if (trimmedSymbol) {
          const sym = localTools.findSymbolRangeSafe(resolved, trimmedSymbol);
          if (!sym.found) {
            const sugText = Array.isArray(sym.suggestions) && sym.suggestions.length > 0
              ? `\nAvailable symbols: ${sym.suggestions.join(", ")}`
              : "\nNo symbols detected in file (try code_outline or read_file with line ranges).";
            return {
              content: [{ type: "text", text: `Symbol "${sym.symbol || trimmedSymbol}" not found in ${resolved}.${sugText}` }],
              isError: true
            };
          }
          const res = readFileLineRangeSafe(resolved, sym.startLine, sym.endLine);
          const { rangeNote, out } = formatReadFileRangeOutput(res);
          const symHeader = `Symbol: ${sym.symbol} (${sym.kind}, lines ${sym.startLine}-${sym.endLine}${sym.truncatedBlock ? ", truncated" : ""})`;
          const otherNote = Array.isArray(sym.otherMatches) && sym.otherMatches.length > 0
            ? `\nOther matches: ${sym.otherMatches.map((m) => `${m.symbol} (${m.kind} L${m.line})`).join(", ")}`
            : "";
          return {
            content: [{
              type: "text",
              text: `File: ${resolved} (${rangeNote})\n${symHeader}${otherNote}\n\n${out}`
            }]
          };
        }
        const res = readFileLineRangeSafe(resolved, startLine, effectiveEndLine);
        const formatted = formatReadFileRangeOutput(res);
        const rangeNote = formatted.rangeNote;
        const out = hashline ? formatLinesWithHashline(res.lines || [], res.startLine) : formatted.out;
        const explicitDelta = delta === true;
        const autoDeltaEnabled = delta !== false && config.readDeltaCache !== false;
        const principalStr = typeof requestPrincipal === "function" ? requestPrincipal() : (requestPrincipal || "");
        const sessionKey = explicitDelta
          ? String(extra?.sessionId || principalStr || "session")
          : (autoDeltaEnabled ? String(extra?.sessionId || principalStr || "") : "");
        if (sessionKey) {
          const deltaRes = evaluateSessionReadDelta({
            sessionKey,
            filePath: resolved,
            rangeKey: `${res.startLine}:${res.endLine}`,
            rangeNote,
            formattedBody: out,
            force: Boolean(force),
            enabled: true,
            minChars: explicitDelta ? 180 : 800,
            ttlMs: explicitDelta ? 20 * 60_000 : 10 * 60_000
          });
          if (deltaRes.mode === "unchanged" || deltaRes.mode === "diff") {
            return { content: [{ type: "text", text: deltaRes.text }] };
          }
        }
        const outlineHint = (startLine === 1 && res.endLine < res.totalLines)
          ? buildLargeFileOutlineHint(resolved, res.totalLines)
          : "";
        return { content: [{ type: "text", text: `File: ${resolved} (${rangeNote})\n\n${out}${outlineHint}` }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[read_file error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 3. Full filesystem: write
  server.tool(
    "write_file",
    "Create, overwrite, or append a UTF-8 file with SHA-256 receipt & retry deduplication.",
    WRITE_FILE_SCHEMA,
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
      const diag = localTools.runInstantSyntaxDiagnostics(resolved, append ? null : content);
      const diagNote = !diag.ok && diag.issues?.length
        ? `\n[Syntax Diagnostics (${diag.checker}): ${diag.issues.map((x) => `L${x.line}:${x.column} ${x.message}`).join("; ")}]`
        : "";
      return {
        content: [{
          type: "text",
          text: `${append ? "Appended" : "Wrote"} ${content.length} chars to ${resolved} (receipt: ${receipt.id}, sha256: ${sha256After?.slice(0, 12)})${diagNote}`
        }]
      };
    }
  );

  // 4. Local shell execution
  server.tool(
    "run_shell",
    "Run a PowerShell command (UTF-16LE -EncodedCommand). Prefer run_script for Node/Python; use asyncMode=true for long jobs.",
    RUN_SHELL_SCHEMA,
    async ({ command, cwd, asyncMode, timeoutSec, asyncTimeoutSec, compact }, extra) => {
      const resolvedCwd = resolvePathSafe(cwd || getEffectiveDefaultCwd());
      audit("run_shell", { cwd: resolvedCwd, asyncMode, command: command.slice(0, 300) });
      const maxOutputChars = Number(config.maxOutputChars) > 0 ? Number(config.maxOutputChars) : 32000;
      const compactMode = compact === undefined ? "auto" : compact;
      const budget = resolveSyncExecBudget({ requestPrincipal, timeoutSec, isHeavyCommand: HEAVY_BUILD_SHELL_RE.test(command) });

      if (IS_WIN && !asyncMode && !budget.bypassWarmWorker && typeof runWarmShell === "function") {
        const warmRes = await runWarmShell({
          command,
          cwd: resolvedCwd,
          timeoutMs: budget.syncTimeoutMs,
          maxOutputChars,
          signal: extra?.signal,
          onProgressTail: typeof recordCallProgress === "function" ? recordCallProgress : null
        });
        if (warmRes) {
          const isErr = warmRes.exitCode !== 0;
          const outText = compactCommandOutput(warmRes.stdout, { mode: compactMode, command, isError: isErr }).text;
          const errText = compactCommandOutput(warmRes.stderr, { mode: compactMode, command, isError: isErr }).text;
          return {
            content: [{
              type: "text",
              text: `ExitCode: ${warmRes.exitCode}\n--- STDOUT ---\n${outText}\n--- STDERR ---\n${errText}`
            }],
            isError: warmRes.isError
          };
        }
      }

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

      let promoted = false;
      try {
        const res = await runManagedSyncProcess({
          exe: inv.exe,
          args: inv.args,
          cwd: resolvedCwd,
          timeoutMs: budget.syncTimeoutMs,
          maxOutputChars,
          signal: extra?.signal,
          promoteOnTimeout: budget.promoteOnTimeout,
          backgroundTtlMs: budget.backgroundTtlMs,
          backgroundLabel: command.slice(0, 100),
          onBackgroundFinish: () => inv.cleanup()
        });
        promoted = Boolean(res?.promotedToBackground);
        const isErr = res.exitCode !== 0;
        const outText = compactCommandOutput(res.stdout, { mode: compactMode, command, isError: isErr }).text;
        const errText = compactCommandOutput(res.stderr, { mode: compactMode, command, isError: isErr }).text;
        return formatManagedExecReply({ res, outText, errText });
      } finally {
        if (!promoted) inv.cleanup();
      }
    }
  );

  // 5. Native Node.js / Python script execution
  server.tool(
    "run_script",
    "Run Node.js or Python code directly via temp UTF-8 file (zero shell quoting issues; uses warm Python worker when available).",
    RUN_SCRIPT_SCHEMA,
    async ({ runtime, code, args, cwd, esm, asyncMode, timeoutSec, compact }, extra) => {
      const resolvedCwd = resolvePathSafe(cwd || getEffectiveDefaultCwd());
      audit("run_script", { runtime, cwd: resolvedCwd, esm, asyncMode, argCount: args.length, codeLen: code.length });
      const maxOutputChars = Number(config.maxOutputChars) > 0 ? Number(config.maxOutputChars) : 32000;
      const compactMode = compact === undefined ? "auto" : compact;
      const budget = resolveSyncExecBudget({ requestPrincipal, timeoutSec, isHeavyCommand: false });

      if (runtime === "python" && !asyncMode && !budget.bypassWarmWorker && typeof runWarmPython === "function") {
        const warmRes = await runWarmPython({
          code,
          args,
          cwd: resolvedCwd,
          timeoutMs: budget.syncTimeoutMs,
          maxOutputChars,
          signal: extra?.signal,
          onProgressTail: typeof recordCallProgress === "function" ? recordCallProgress : null
        });
        if (warmRes) {
          const isErr = warmRes.exitCode !== 0;
          const outText = compactCommandOutput(warmRes.stdout, { mode: compactMode, isError: isErr }).text;
          const errText = compactCommandOutput(warmRes.stderr, { mode: compactMode, isError: isErr }).text;
          return {
            content: [{
              type: "text",
              text: `Runtime: python\nExitCode: ${warmRes.exitCode}\n--- STDOUT ---\n${outText}\n--- STDERR ---\n${errText}`
            }],
            isError: warmRes.isError
          };
        }
      }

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

      let promoted = false;
      try {
        const firstLine = code.trim().split(/\r?\n/)[0]?.slice(0, 80) || "";
        const res = await runManagedSyncProcess({
          exe: rawExe,
          args: rawArgs,
          cwd: resolvedCwd,
          env: { ...process.env, ...extraEnv },
          timeoutMs: budget.syncTimeoutMs,
          maxOutputChars,
          signal: extra?.signal,
          promoteOnTimeout: budget.promoteOnTimeout,
          backgroundTtlMs: budget.backgroundTtlMs,
          backgroundLabel: `[${runtime}${runtime === "node" && esm ? ":esm" : ""}] ${firstLine}`,
          onBackgroundFinish: () => tmp.cleanup()
        });
        promoted = Boolean(res?.promotedToBackground);
        const outText = compactCommandOutput(res.stdout, { mode: compactMode }).text;
        const errText = compactCommandOutput(res.stderr, { mode: compactMode }).text;
        return formatManagedExecReply({ runtime, res, outText, errText });
      } finally {
        if (!promoted) tmp.cleanup();
      }
    }
  );

  // 6. Surgical edit_file
  server.tool(
    "edit_file",
    "Replace a substring in a file preserving CRLF/LF & BOM, with backup, fuzzyMatch, dryRun, diff & optional post-edit verify/rollback.",
    EDIT_FILE_SCHEMA,
    async ({ filePath, target, replacement, replaceAll, dryRun, fuzzyMatch, returnDiff, expectedSha256, idempotencyKey, verifyCommand, verifyCwd, verifyTimeoutSec, rollbackOnFail }, extra) => {
      const resolved = resolvePathSafe(filePath);
      const trimmedVerifyCmd = typeof verifyCommand === "string" ? verifyCommand.trim() : "";
      audit("edit_file", {
        resolved,
        replaceAll,
        dryRun,
        fuzzyMatch,
        returnDiff,
        hasVerify: Boolean(trimmedVerifyCmd),
        rollbackOnFail,
        targetLen: target.length,
        repLen: replacement.length
      });
      try {
        const verifyDir = (!dryRun && trimmedVerifyCmd)
          ? resolvePathSafe(verifyCwd || path.dirname(resolved))
          : null;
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

          if (trimmedVerifyCmd) {
            const maxOutputChars = Number(config.maxOutputChars) > 0 ? Number(config.maxOutputChars) : 32000;
            const timeoutMs = (verifyTimeoutSec || 25) * 1000;
            let vRes = null;
            if (IS_WIN && typeof runWarmShell === "function") {
              vRes = await runWarmShell({
                command: trimmedVerifyCmd,
                cwd: verifyDir,
                timeoutMs,
                maxOutputChars,
                signal: extra?.signal,
                onProgressTail: typeof recordCallProgress === "function" ? recordCallProgress : null
              });
            }
            if (!vRes) {
              const inv = buildShellInvocation(trimmedVerifyCmd, { tmpDir: TMP_CAPTURES_DIR, prefix: "hub_edv" });
              try {
                vRes = await runManagedSyncProcess({
                  exe: inv.exe,
                  args: inv.args,
                  cwd: verifyDir,
                  timeoutMs,
                  maxOutputChars,
                  signal: extra?.signal
                });
              } finally {
                inv.cleanup();
              }
            }
            res.verify = {
              ok: !vRes.isError && vRes.exitCode === 0,
              exitCode: vRes.exitCode,
              stdout: String(vRes.stdout || "").slice(0, 6000),
              stderr: String(vRes.stderr || "").slice(0, 4000),
              warmHit: Boolean(vRes.warmHit)
            };

            if (!res.verify.ok) {
              if (rollbackOnFail) {
                if (res.backupPath && fs.existsSync(res.backupPath)) {
                  try {
                    if (!fs.existsSync(resolved)) {
                      res.ok = false;
                      res.rolledBack = false;
                      res.rollbackError = `Refused rollback for ${resolved}: file was deleted on disk after edit_file. Backup kept at ${res.backupPath}.`;
                    } else {
                      const currentSha = crypto.createHash("sha256").update(fs.readFileSync(resolved)).digest("hex");
                      if (res.sha256After && currentSha !== res.sha256After) {
                        res.ok = false;
                        res.rolledBack = false;
                        res.rollbackError = `Refused rollback for ${resolved}: file was modified on disk after edit_file (expected sha256 ${res.sha256After.slice(0, 12)}, found ${currentSha.slice(0, 12)}). Backup kept at ${res.backupPath}.`;
                      } else {
                        const verifiedBackup = readAndVerifyEditBackup(res.backupPath, { expectedSha256: res.sha256Before || sha256Before || null });
                        let origMode = verifiedBackup.originalMode;
                        if (origMode === null) {
                          try { origMode = fs.statSync(resolved).mode & 0o777; } catch {}
                        }
                        atomicWriteFilePreserveMode(resolved, verifiedBackup.buf, origMode);
                        res.ok = false;
                        res.rolledBack = true;
                      }
                    }
                  } catch (rbErr) {
                    res.ok = false;
                    res.rolledBack = false;
                    res.rollbackError = rbErr?.message || String(rbErr);
                  }
                } else {
                  res.ok = false;
                  res.rolledBack = false;
                  res.rollbackError = `Backup missing for ${resolved}; cannot roll back.`;
                }
                return {
                  content: [{ type: "text", text: JSON.stringify(res) }],
                  isError: true
                };
              }
              if (res.backupPath) {
                const cp = checkpointStore.recordCheckpoint({ tool: "edit_file", files: [res] });
                res.checkpointId = cp.id;
              }
              res.ok = false;
              res.rolledBack = false;
              return {
                content: [{ type: "text", text: JSON.stringify(res) }],
                isError: true
              };
            }
          }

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

  // 7. Fast recursive find_files
  server.tool(
    "find_files",
    "Recursively find files by wildcard pattern (uses ripgrep when available; skips node_modules/.git/dist).",
    FIND_FILES_SCHEMA,
    async ({ rootDir, pattern, maxResults, excludeDirs, includeIgnored }) => {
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
          includeIgnored: Boolean(includeIgnored),
          rgPath: resolveRipgrepPath(config.rgPath || ""),
          isSensitivePath: isSensitivePathSafe
        });
        return { content: [{ type: "text", text: JSON.stringify(res) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[find_files error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 8. High-speed grep_search
  server.tool(
    "grep_search",
    "Search text or regex across files (ripgrep + Node fallback; auto-retries regex if literal finds 0 matches).",
    GREP_SEARCH_SCHEMA,
    async ({ rootDir, query, isRegex, caseSensitive, fileGlob, maxResults, excludeDirs, contextLines, filesOnly, includeIgnored }) => {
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
          includeIgnored: Boolean(includeIgnored),
          isSensitivePath: isSensitivePathSafe
        });
        return { content: [{ type: "text", text: JSON.stringify(res) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[grep_search error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 9. Read-only git_inspect
  server.tool(
    "git_inspect",
    "Read-only git inspection (status, diff_stat, diff, log).",
    GIT_INSPECT_SCHEMA,
    async ({ repoDir, mode, filePath, limit }, extra) => {
      if (mode === "bootstrap") {
        return await ctx.invokeInternalTool("project_bootstrap", { projectDir: repoDir }, extra);
      }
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
        const rawText = stdout || stderr || "(clean / empty)";
        const text = compactCommandOutput(rawText, { mode: "auto" }).text.slice(0, cap);
        return { content: [{ type: "text", text }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[git_inspect error] ${err?.stderr || err?.message || err}` }], isError: true };
      }
    }
  );

  // 10. Structural code outline
  server.tool(
    "code_outline",
    "Extract structural outline (classes, functions, headings, JSON keys) with line numbers.",
    CODE_OUTLINE_SCHEMA,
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
    "Read up to 10 files/line ranges in one call with fair per-item char budgeting.",
    BATCH_READ_SCHEMA,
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

  // 12. Atomic multi-file batch_edit
  server.tool(
    "batch_edit",
    "Apply atomic multi-file replacements with optional returnDiff, post-edit verify & auto-rollback.",
    BATCH_EDIT_SCHEMA,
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
            { timeoutSec: verify.timeoutSec || 30, runWarmShell }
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

  registerCoreGitAndBatchTools(server, ctx);
}
