import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import {
  execFileAsync,
  stripPowershellClixml,
  buildPowershellInvocation,
  getEditBackupDir,
  saveEditBackup,
  readAndVerifyEditBackup,
  atomicWriteFilePreserveMode,
  allocateFairQuotas
} from "./exec-utils.mjs";
import { localMemorySafe } from "./storage-memory.mjs";
import { checkSensitivePath, checkContainsSensitivePath } from "../security-core.mjs";
import { DEFAULT_EXCLUDES, findFilesSmartAsync } from "./file-search.mjs";

import { execManagedProcess, compactLogSafe } from "./fs-ops.mjs";

function resolveLocalNodeToolEntry(projectDir, toolName) {
  const pkgMap = {
    tsc: { pkg: "typescript", fallbacks: ["bin/tsc"] },
    eslint: { pkg: "eslint", fallbacks: ["bin/eslint.js"] }
  };
  const spec = pkgMap[toolName];
  if (!spec) return null;

  // Walk up parent directories (supports monorepo/workspaces hoisted node_modules)
  let cur = path.resolve(projectDir);
  for (let depth = 0; depth < 6; depth++) {
    const pkgDir = path.join(cur, "node_modules", spec.pkg);
    const pkgJsonPath = path.join(pkgDir, "package.json");
    if (fs.existsSync(pkgJsonPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8").replace(/^\uFEFF/, ""));
        const binRel = typeof pkg.bin === "string"
          ? pkg.bin
          : (pkg.bin && typeof pkg.bin === "object" ? pkg.bin[toolName] : null);
        if (binRel) {
          const full = path.resolve(pkgDir, binRel);
          if (fs.existsSync(full)) return full;
        }
      } catch {}
    }
    for (const rel of spec.fallbacks) {
      const candidate = path.join(pkgDir, rel);
      if (fs.existsSync(candidate)) return candidate;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export async function runProjectDiagnostics({ projectDir, kind = "auto", timeoutMs = 45000, isSensitivePath = null }) {
  if (!fs.existsSync(projectDir)) {
    throw new Error(`Project directory not found: ${projectDir}`);
  }

  const hasTsConfig = fs.existsSync(path.join(projectDir, "tsconfig.json"));
  const hasPkgJson = fs.existsSync(path.join(projectDir, "package.json"));
  let resolvedKind = kind;
  if (kind === "auto") {
    if (hasTsConfig) resolvedKind = "tsc";
    else if (hasPkgJson) resolvedKind = "node_syntax";
    else resolvedKind = "node_syntax";
  }

  const isWin = process.platform === "win32";
  const runNpxTool = async (toolName, toolArgs) => {
    // Fast direct path: invoke local node_modules JS entrypoint via process.execPath (zero PowerShell/cmd wrapper overhead)
    const directEntry = resolveLocalNodeToolEntry(projectDir, toolName);
    if (directEntry) {
      return await execManagedProcess(process.execPath, [directEntry, ...toolArgs], {
        cwd: projectDir,
        timeoutMs
      });
    }

    const localBin = path.join(projectDir, "node_modules", ".bin", isWin ? `${toolName}.cmd` : toolName);
    if (isWin) {
      const binToRun = fs.existsSync(localBin) ? localBin : "npx";
      const argsToRun = fs.existsSync(localBin) ? toolArgs : ["--no-install", toolName, ...toolArgs];
      const psScript = [
        "[Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
        "$ProgressPreference = 'SilentlyContinue'",
        "$a = @(); if ($env:HUB_DIAG_ARGS_JSON) { $a = @(ConvertFrom-Json $env:HUB_DIAG_ARGS_JSON) }",
        "& $env:HUB_DIAG_BIN @a",
        "if ($null -ne $LASTEXITCODE) { exit $LASTEXITCODE }"
      ].join("\r\n");
      const enc = Buffer.from(psScript, "utf16le").toString("base64");
      try {
        const r = await execManagedProcess(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", enc],
          {
            cwd: projectDir,
            timeoutMs,
            env: { ...process.env, HUB_DIAG_BIN: binToRun, HUB_DIAG_ARGS_JSON: JSON.stringify(argsToRun) }
          }
        );
        return { stdout: r.stdout, stderr: stripPowershellClixml(r.stderr) };
      } catch (err) {
        err.stderr = stripPowershellClixml(err.stderr || "");
        throw err;
      }
    }
    if (fs.existsSync(localBin)) {
      return await execManagedProcess(localBin, toolArgs, { cwd: projectDir, timeoutMs });
    }
    return await execManagedProcess("npx", ["--no-install", toolName, ...toolArgs], { cwd: projectDir, timeoutMs });
  };

  if (resolvedKind === "tsc") {
    try {
      const { stdout, stderr } = await runNpxTool("tsc", ["--noEmit", "--pretty", "false"]);
      return { ok: true, kind: "tsc", projectDir, errorCount: 0, output: (stdout || stderr || "0 errors").trim().slice(0, 6000) };
    } catch (err) {
      const combined = `${err.stdout || ""}\n${err.stderr || ""}`.trim();
      const errLines = combined.split(/\r?\n/).filter((l) => /error TS\d+:/i.test(l));
      return {
        ok: false,
        kind: "tsc",
        projectDir,
        errorCount: errLines.length || 1,
        diagnostics: errLines.slice(0, 60),
        rawTail: combined.slice(-4000)
      };
    }
  }

  if (resolvedKind === "eslint") {
    try {
      const { stdout, stderr } = await runNpxTool("eslint", [".", "--format", "compact"]);
      return { ok: true, kind: "eslint", projectDir, errorCount: 0, output: (stdout || stderr || "0 issues").trim().slice(0, 6000) };
    } catch (err) {
      const combined = `${err.stdout || ""}\n${err.stderr || ""}`.trim();
      const lines = combined.split(/\r?\n/).filter(Boolean);
      return {
        ok: false,
        kind: "eslint",
        projectDir,
        errorCount: lines.filter((l) => /Error -/i.test(l)).length || 1,
        diagnostics: lines.slice(0, 60)
      };
    }
  }

  if (resolvedKind === "node_syntax") {
    const found = await findFilesSmartAsync({ rootDir: projectDir, pattern: "*.*js", maxResults: 120, isSensitivePath });
    const jsFiles = found.files.filter((f) => /\.(m?js|cjs)$/i.test(f)).slice(0, 80);
    const errors = [];
    const deadline = Date.now() + Math.max(5000, timeoutMs);
    let cursor = 0;
    let timedOutAll = false;
    const workerCount = Math.min(6, Math.max(1, jsFiles.length));
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (!timedOutAll) {
        const idx = cursor++;
        if (idx >= jsFiles.length) break;
        const rel = jsFiles[idx];
        const remaining = deadline - Date.now();
        if (remaining <= 500) {
          timedOutAll = true;
          errors.push({ file: rel, error: `Diagnostics timeout exceeded (${timeoutMs}ms)` });
          break;
        }
        const abs = path.join(projectDir, rel);
        try {
          await execFileAsync(process.execPath, ["--check", abs], { cwd: projectDir, timeout: Math.min(10000, remaining) });
        } catch (err) {
          errors.push({ file: rel, error: (err.stderr || err.message || "").trim().slice(0, 400) });
        }
      }
    }));
    return {
      ok: errors.length === 0,
      kind: "node_syntax",
      projectDir,
      filesChecked: jsFiles.length,
      errorCount: errors.length,
      diagnostics: errors.slice(0, 40)
    };
  }

  throw new Error(`Unsupported diagnostics kind: ${kind}`);
}

export function buildShellInvocation(command, { tmpDir, prefix = "hub_sh" } = {}) {
  if (process.platform === "win32") {
    const ps = buildPowershellInvocation(command, { tmpDir, prefix });
    return { exe: "powershell.exe", ...ps };
  }
  const shellExe = fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
  const cmdStr = String(command || "");
  if (cmdStr.length <= 24000) {
    return {
      exe: shellExe,
      args: ["-c", cmdStr],
      tmpFile: null,
      mode: "posix-inline",
      cleanup: () => {}
    };
  }
  const dir = tmpDir || os.tmpdir();
  fs.mkdirSync(dir, { recursive: true });
  const tmpFile = path.join(dir, `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}.sh`);
  fs.writeFileSync(tmpFile, cmdStr, { encoding: "utf8", mode: 0o600 });
  return {
    exe: shellExe,
    args: [tmpFile],
    tmpFile,
    mode: "posix-file",
    cleanup: () => {
      try { fs.rmSync(tmpFile, { force: true }); } catch {}
    }
  };
}

export function prepareTempScriptFile({ runtime, code, esm = false, tmpDir }) {
  const dir = tmpDir || os.tmpdir();
  fs.mkdirSync(dir, { recursive: true });
  const ext = runtime === "python" ? ".py" : (esm ? ".mjs" : ".cjs");
  const filePath = path.join(dir, `hub_script_${Date.now()}_${crypto.randomBytes(4).toString("hex")}${ext}`);
  fs.writeFileSync(filePath, String(code || ""), { encoding: "utf8", mode: 0o600 });
  return {
    filePath,
    cleanup: () => {
      try { fs.rmSync(filePath, { force: true }); } catch {}
    }
  };
}

export async function runChecksSafe(checks, resolvePathSafe, { timeoutSec = 45, defaultCwd, runWarmShell = null } = {}) {
  const resolvedChecks = checks.map((chk, idx) => ({
    chk,
    idx,
    name: chk.name || `check_${idx + 1}`,
    cwd: resolvePathSafe(chk.cwd || defaultCwd || process.cwd())
  }));
  const settled = await Promise.all(
    resolvedChecks.map(async ({ chk, idx, name, cwd }) => {
      const t0 = Date.now();
      const timeoutMs = (chk.timeoutSec || timeoutSec) * 1000;
      if (process.platform === "win32" && typeof runWarmShell === "function") {
        try {
          const warm = await runWarmShell({
            command: chk.command,
            cwd,
            timeoutMs,
            maxOutputChars: 2 * 1024 * 1024
          });
          if (warm) {
            const combined = `${warm.stdout || ""}\n${warm.stderr || ""}`.trim();
            if (!warm.isError && warm.exitCode === 0) {
              const compact = compactLogSafe(combined, { maxChars: 2000, headLines: 12, tailLines: 20 });
              return { name, ok: true, exitCode: 0, durationMs: Date.now() - t0, output: compact.text };
            }
            const compact = compactLogSafe(combined, { maxChars: 2500, headLines: 12, tailLines: 25 });
            return { name, ok: false, exitCode: warm.exitCode ?? 1, timedOut: Boolean(warm.timedOut), durationMs: Date.now() - t0, output: compact.text };
          }
        } catch {}
      }
      const inv = buildShellInvocation(chk.command, { prefix: `hub_chk_${idx}` });
      try {
        const { stdout, stderr } = await execManagedProcess(
          inv.exe,
          inv.args,
          { cwd, timeoutMs, maxOutputBytes: 2 * 1024 * 1024 }
        );
        const combined = `${stdout || ""}\n${stderr || ""}`.trim();
        const compact = compactLogSafe(combined, { maxChars: 2000, headLines: 12, tailLines: 20 });
        return { name, ok: true, exitCode: 0, durationMs: Date.now() - t0, output: compact.text };
      } catch (err) {
        const combined = `${err.stdout || ""}\n${err.stderr || ""}\n${err.message || ""}`.trim();
        const compact = compactLogSafe(combined, { maxChars: 2500, headLines: 12, tailLines: 25 });
        return { name, ok: false, exitCode: err.code ?? 1, timedOut: Boolean(err.timedOut), durationMs: Date.now() - t0, output: compact.text };
      } finally {
        inv.cleanup();
      }
    })
  );
  const passedCount = settled.filter((r) => r.ok).length;
  return {
    allPassed: passedCount === settled.length,
    passedCount,
    failedCount: settled.length - passedCount,
    results: settled
  };
}

export async function projectBootstrapSafe(projectDir, { memoryPath, sidecarPath, maxChars = 14000, resolvePathSafe = null, isSensitivePath = null } = {}) {
  if (!fs.existsSync(projectDir)) {
    throw new Error(`Project directory not found: ${projectDir}`);
  }
  const isSens = (p) => (typeof isSensitivePath === "function" ? isSensitivePath(p) : checkSensitivePath(p).blocked);
  const projectName = path.basename(projectDir);
  const entries = fs.readdirSync(projectDir, { withFileTypes: true })
    .filter((e) => !isSens(path.join(projectDir, e.name)))
    .slice(0, 50)
    .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));

  let git = null;
  if (fs.existsSync(path.join(projectDir, ".git"))) {
    try {
      const [st, lg] = await Promise.all([
        execFileAsync("git", ["-C", projectDir, "status", "--short", "-b"], { timeout: 5000 }),
        execFileAsync("git", ["-C", projectDir, "log", "-n5", "--oneline"], { timeout: 5000 })
      ]);
      git = {
        status: (st.stdout || "").trim().split(/\r?\n/).slice(0, 25),
        recentCommits: (lg.stdout || "").trim().split(/\r?\n/).filter(Boolean)
      };
    } catch {}
  }

  let pkg = null;
  const subPackageJsons = [];
  const safeReadBounded = (filePath, maxBytes = 512 * 1024) => {
    try {
      const lst = fs.lstatSync(filePath);
      if (!lst.isFile() || lst.isSymbolicLink() || lst.size > maxBytes) return null;
      if (typeof resolvePathSafe === "function") resolvePathSafe(filePath);
      if (isSens(filePath)) return null;
      return fs.readFileSync(filePath, "utf8");
    } catch {
      return null;
    }
  };
  const pkgPath = path.join(projectDir, "package.json");
  const pkgRaw = safeReadBounded(pkgPath);
  if (pkgRaw !== null) {
    try {
      const j = JSON.parse(pkgRaw.replace(/^\uFEFF/, ""));
      pkg = { name: j.name, version: j.version, type: j.type, scripts: j.scripts || {} };
    } catch {}
  } else {
    try {
      for (const e of fs.readdirSync(projectDir, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name.startsWith(".") || DEFAULT_EXCLUDES.has(e.name.toLowerCase())) continue;
        const subPkg = path.join(projectDir, e.name, "package.json");
        const subRaw = safeReadBounded(subPkg);
        if (subRaw === null) continue;
        try {
          const j = JSON.parse(subRaw.replace(/^\uFEFF/, ""));
          subPackageJsons.push({ dir: e.name, name: j.name, version: j.version, type: j.type, scripts: j.scripts || {} });
          if (subPackageJsons.length >= 6) break;
        } catch {}
      }
    } catch {}
  }

  const readExcerpt = (filename, maxLines = 50) => {
    const raw = safeReadBounded(path.join(projectDir, filename));
    if (raw === null) return null;
    try {
      const lines = raw.split(/\r?\n/);
      return lines.slice(0, maxLines).join("\n").slice(0, 2500);
    } catch {
      return null;
    }
  };

  const docs = {};
  for (const docName of ["AGENTS.md", "README.md", "CLAUDE.md"]) {
    const ex = readExcerpt(docName, 45);
    if (ex) docs[docName] = ex;
  }

  let memoryHits = [];
  if (memoryPath || sidecarPath) {
    try {
      const isSensResolved = (p) => {
        if (!p) return false;
        if (isSens(p)) return true;
        try {
          const real = (process.platform === "win32" && typeof fs.realpathSync?.native === "function")
            ? fs.realpathSync.native(p)
            : fs.realpathSync(p);
          if (real && isSens(real)) return true;
        } catch {
          try {
            const rawLink = fs.readlinkSync(p);
            const cleanedLink = stripWindowsLinkPrefix(rawLink);
            const resolvedLink = path.resolve(path.dirname(p), cleanedLink);
            if (isSens(resolvedLink)) return true;
          } catch {}
        }
        return false;
      };
      const safeMemPath = memoryPath && !isSensResolved(memoryPath) ? memoryPath : "";
      const safeSidecarPath = sidecarPath && !isSensResolved(sidecarPath) ? sidecarPath : "";
      const candidateHandoff = memoryPath ? path.join(path.dirname(memoryPath), "MEMORY.handoff.md") : "";
      const safeHandoffPath = candidateHandoff && !isSensResolved(candidateHandoff) ? candidateHandoff : null;
      if (safeMemPath || safeSidecarPath || safeHandoffPath) {
        const mem = localMemorySafe({
          action: "search",
          query: projectName,
          memoryPath: safeMemPath,
          sidecarPath: safeSidecarPath,
          handoffPath: safeHandoffPath
        });
        memoryHits = (mem.matches || []).slice(0, 15);
      }
    } catch {}
  }

  const out = {
    projectDir,
    projectName,
    topLevel: entries,
    git,
    packageJson: pkg,
    ...(subPackageJsons.length ? { subPackageJsons } : {}),
    docs,
    memoryHits
  };
  const raw = JSON.stringify(out);
  if (raw.length > maxChars) {
    out.docs = Object.fromEntries(Object.entries(docs).map(([k, v]) => [k, v.slice(0, 800)]));
  }
  return out;
}
