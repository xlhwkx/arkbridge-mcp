import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import * as localTools from "../../local-tools.mjs";
import { atomicWriteFilePreserveMode, readAndVerifyEditBackup } from "../../lib/exec-utils.mjs";
import { compactCommandOutput } from "../../lib/output-compactor.mjs";
import { applyHashlineEditsSafe } from "../../lib/hashline.mjs";

import { normalizeProxyUrl, parseWindowsSystemProxyOutput, resolveGitNetworkProxyEnv, readTailLinesSafe, readFileLineRangeSafe, buildFallbackCompactDiff, truncateTextCap } from "./fs-git-helpers.mjs";
import { LIST_DIR_SCHEMA, READ_FILE_SCHEMA, WRITE_FILE_SCHEMA, RUN_SHELL_SCHEMA, RUN_SCRIPT_SCHEMA, EDIT_FILE_SCHEMA, FIND_FILES_SCHEMA, GREP_SEARCH_SCHEMA, GIT_INSPECT_SCHEMA, CODE_OUTLINE_SCHEMA, BATCH_READ_SCHEMA, BATCH_EDIT_SCHEMA, GIT_ACTION_SCHEMA, PROJECT_DIAGNOSTICS_SCHEMA, BATCH_OUTLINE_SCHEMA, BATCH_SEARCH_SCHEMA, RUN_CHECKS_SCHEMA, PROJECT_BOOTSTRAP_SCHEMA } from "./schemas.mjs";

export function registerCoreGitAndBatchTools(server, ctx) {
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
    runWarmShell,
    runWarmPython,
    recordCallProgress,
    fileReceipts,
    checkpointStore,
    resolveRipgrepPath,
    formatReadFileRangeOutput
  } = ctx;

  const config = new Proxy({}, { get: (_, prop) => getConfig()?.[prop] });

  // 13. Structured Git write operations
  server.tool(
    "git_action",
    "Run structured Git mutations (add, commit, push, pull, stash, checkout, branch) safely via execFile.",
    GIT_ACTION_SCHEMA,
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
        const isStageAllFlag = Array.isArray(paths) && paths.length === 1 && (paths[0] === "-A" || paths[0] === "--all");
        if (paths && paths.length && !isStageAllFlag) {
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
      const isNetworkOp = action === "push" || action === "pull";
      let gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
      let proxySource = null;
      if (isNetworkOp) {
        const proxyInfo = await resolveGitNetworkProxyEnv(gitEnv, resolved, execFileAsync);
        gitEnv = proxyInfo.env;
        proxySource = proxyInfo.proxySource;
      }
      try {
        const { stdout, stderr } = await execFileAsync("git", gitArgs, {
          cwd: resolved,
          timeout: isNetworkOp ? 60000 : 45000,
          signal: extra?.signal,
          env: gitEnv
        });
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              ok: true,
              action,
              ...(proxySource ? { proxySource } : {}),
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
              ...(proxySource ? { proxySource } : {}),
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

  // 14. Project diagnostics
  server.tool(
    "project_diagnostics",
    "Run static project diagnostics (auto-detects tsc --noEmit, eslint, or node --check).",
    PROJECT_DIAGNOSTICS_SCHEMA,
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

  // 15. Batch structural outline
  server.tool(
    "batch_outline",
    "Extract structural code outlines across up to 40 files in one call.",
    BATCH_OUTLINE_SCHEMA,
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

  // 16. Batch read-only search
  server.tool(
    "batch_search",
    "Run up to 10 read-only queries (grep, find, git) in a single call.",
    BATCH_SEARCH_SCHEMA,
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

  // 17. Parallel verification checks
  server.tool(
    "run_checks",
    "Run up to 6 verification commands concurrently and return pass/fail summary.",
    RUN_CHECKS_SCHEMA,
    async ({ checks, timeoutSec }) => {
      audit("run_checks", { count: checks.length });
      try {
        const res = await localTools.runChecksSafe(checks, resolvePathSafe, { timeoutSec, defaultCwd: getEffectiveDefaultCwd(), runWarmShell });
        if (res && Array.isArray(res.results)) {
          for (const r of res.results) {
            if (typeof r?.stdout === "string") r.stdout = compactCommandOutput(r.stdout, { mode: "auto" }).text;
            if (typeof r?.stderr === "string") r.stderr = compactCommandOutput(r.stderr, { mode: "auto" }).text;
          }
        }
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
    "One-shot project snapshot: files, git status/log, package scripts, README/AGENTS excerpts & memory.",
    PROJECT_BOOTSTRAP_SCHEMA,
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

  // Hashline anchored edit (token-saving line:hash anchor edits with drift relocation)
  server.tool(
    "edit_hashline",
    "Edit a file by line:hash anchors returned from read_file(hashline=true) without repeating old code blocks.",
    {
      filePath: z.string(),
      hashEdits: z.array(z.object({
        startRef: z.string(),
        endRef: z.string().optional(),
        mode: z.enum(["replace", "insert_after"]).optional(),
        replacement: z.string().optional()
      })).min(1),
      dryRun: z.boolean().optional().default(false)
    },
    async ({ filePath, hashEdits, dryRun }) => {
      const resolved = resolvePathSafe(filePath);
      assertPathNotSensitiveSafe(resolved);
      audit("edit_hashline", { resolved, count: hashEdits.length, dryRun });
      try {
        const res = applyHashlineEditsSafe({ filePath: resolved, hashEdits, dryRun });
        if (res.ok && !dryRun && res.backupPath) {
          const cp = checkpointStore.recordCheckpoint({ tool: "edit_hashline", files: [res] });
          res.checkpointId = cp.id;
        }
        return { content: [{ type: "text", text: JSON.stringify(res) }], isError: !res.ok };
      } catch (err) {
        return { content: [{ type: "text", text: `[edit_hashline error] ${err?.message || err}` }], isError: true };
      }
    }
  );
}
