// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";

let activeEditBackupDir = path.join(os.tmpdir(), "arkbridge-edit-backups");

export function configureEditBackupDir(dirPath) {
  if (dirPath && typeof dirPath === "string") {
    activeEditBackupDir = path.resolve(dirPath);
    try { fs.mkdirSync(activeEditBackupDir, { recursive: true }); } catch {}
  }
  return activeEditBackupDir;
}

export function getEditBackupDir() {
  return activeEditBackupDir;
}

export function formatLocalDate(dateInput = new Date()) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function formatLocalTimestamp(dateInput = new Date()) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  return `${formatLocalDate(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function stripPowershellClixml(rawText) {
  if (typeof rawText !== "string" || !rawText) return "";
  if (!rawText.includes("#< CLIXML") && !rawText.includes("<Objs ")) return rawText;
  return rawText
    .replace(/#< CLIXML[\r\n]*/g, "")
    .replace(/<Objs[\s\S]*?<\/Objs>/g, "")
    .trim();
}

export function buildPowershellInvocation(scriptText, { usePwsh = false, tmpDir = "", prefix = "ark_ps" } = {}) {
  const exe = process.platform === "win32"
    ? (usePwsh ? "pwsh.exe" : "powershell.exe")
    : "pwsh";
  const prelude = [
    "$ProgressPreference = 'SilentlyContinue'",
    "if ($IsWindows -or $env:OS -eq 'Windows_NT') { try { $null = chcp.com 65001 } catch {} }",
    "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
    "$OutputEncoding = [Console]::OutputEncoding"
  ].join("; ");
  const fullScript = `${prelude};\n${String(scriptText || "")}`;
  const encoded = Buffer.from(fullScript, "utf16le").toString("base64");
  if (encoded.length > 7500) {
    const dir = tmpDir || os.tmpdir();
    fs.mkdirSync(dir, { recursive: true });
    const tmpFile = path.join(dir, `${prefix}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.ps1`);
    fs.writeFileSync(tmpFile, "\uFEFF" + fullScript, "utf8");
    return {
      command: exe,
      exe,
      args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-OutputFormat", "Text", "-File", tmpFile],
      tmpFile,
      mode: "ps-file",
      cleanup: () => { try { fs.rmSync(tmpFile, { force: true }); } catch {} }
    };
  }
  return {
    command: exe,
    exe,
    args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-OutputFormat", "Text", "-EncodedCommand", encoded],
    tmpFile: null,
    mode: "ps-encoded",
    cleanup: () => {}
  };
}

export function killProcessTreeBestEffort(pid, child = null) {
  const numericPid = Number(pid);
  if (Number.isInteger(numericPid) && numericPid > 0) {
    if (process.platform === "win32") {
      try {
        const killer = spawn("taskkill.exe", ["/PID", String(numericPid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore"
        });
        killer.unref?.();
      } catch {}
    } else {
      try { process.kill(-numericPid, "SIGKILL"); } catch {}
      try { process.kill(numericPid, "SIGKILL"); } catch {}
    }
  }
  try { child?.kill?.("SIGKILL"); } catch {}
}

function decodeProcessBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return "";
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    if (process.platform === "win32") {
      try {
        return new TextDecoder("gb18030", { fatal: false }).decode(buf);
      } catch {}
    }
    return buf.toString("utf8");
  }
}

export function execFileAsync(file, args = [], options = {}) {
  const {
    timeout = 30000,
    maxBuffer = 16 * 1024 * 1024,
    cwd,
    env,
    windowsHide = true,
    shell = false
  } = options;

  return new Promise((resolve, reject) => {
    let timedOut = false;
    let timer = null;
    const child = execFile(
      file,
      args,
      {
        cwd,
        env,
        windowsHide,
        shell,
        encoding: "buffer",
        maxBuffer
      },
      (err, stdoutBuf, stderrBuf) => {
        if (timer) clearTimeout(timer);
        const stdout = decodeProcessBuffer(stdoutBuf);
        const stderr = stripPowershellClixml(decodeProcessBuffer(stderrBuf));
        if (timedOut) {
          const timeoutErr = new Error(`Process timed out after ${timeout}ms: ${file}`);
          timeoutErr.code = "ETIMEDOUT";
          timeoutErr.killed = true;
          timeoutErr.stdout = stdout;
          timeoutErr.stderr = stderr;
          reject(timeoutErr);
          return;
        }
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
          return;
        }
        resolve({ stdout, stderr, exitCode: 0 });
      }
    );

    if (timeout && timeout > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killProcessTreeBestEffort(child?.pid, child);
      }, timeout);
      timer.unref?.();
    }
  });
}

export async function execPowershellAsync(scriptText, options = {}) {
  const inv = buildPowershellInvocation(scriptText);
  const res = await execFileAsync(inv.command, inv.args, options);
  return {
    stdout: stripPowershellClixml(res.stdout),
    stderr: stripPowershellClixml(res.stderr),
    exitCode: res.exitCode ?? 0
  };
}

export function preserveFileMode(targetPath, mode) {
  if (mode === null || mode === undefined || process.platform === "win32") return;
  try { fs.chmodSync(targetPath, mode & 0o777); } catch {}
}

export function atomicWriteFilePreserveMode(targetPath, contentBufferOrStr, explicitMode = null) {
  const resolved = path.resolve(targetPath);
  const parentDir = path.dirname(resolved);
  fs.mkdirSync(parentDir, { recursive: true });

  let mode = explicitMode;
  let wasReadOnlyWin = false;
  if (fs.existsSync(resolved)) {
    try {
      const st = fs.statSync(resolved);
      if (mode === null || mode === undefined) mode = st.mode & 0o777;
      if ((st.mode & 0o200) === 0) {
        wasReadOnlyWin = true;
        try { fs.chmodSync(resolved, 0o666); } catch {}
      }
    } catch {}
  }

  const buf = Buffer.isBuffer(contentBufferOrStr)
    ? contentBufferOrStr
    : Buffer.from(String(contentBufferOrStr ?? ""), "utf8");
  const tmpPath = path.join(parentDir, `.${path.basename(resolved)}.arktmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`);

  try {
    fs.writeFileSync(tmpPath, buf);
    if (mode !== null && mode !== undefined && process.platform !== "win32") {
      try { fs.chmodSync(tmpPath, mode & 0o777); } catch {}
    }
    fs.renameSync(tmpPath, resolved);
    if (wasReadOnlyWin && mode !== null && (mode & 0o200) === 0) {
      try { fs.chmodSync(resolved, mode & 0o777); } catch {}
    }
  } catch (err) {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

export function saveEditBackup(originalFilePath, contentBuffer) {
  const resolvedOrig = path.resolve(originalFilePath);
  const buf = Buffer.isBuffer(contentBuffer) ? contentBuffer : Buffer.from(String(contentBuffer ?? ""), "utf8");
  fs.mkdirSync(activeEditBackupDir, { recursive: true });

  let origMode = null;
  try {
    if (fs.existsSync(resolvedOrig)) origMode = fs.statSync(resolvedOrig).mode & 0o777;
  } catch {}

  const id = `${Date.now()}_${crypto.randomBytes(3).toString("hex")}_${path.basename(resolvedOrig)}.bak`;
  const backupPath = path.join(activeEditBackupDir, id);
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");

  fs.writeFileSync(backupPath, buf);
  fs.writeFileSync(`${backupPath}.meta.json`, JSON.stringify({
    originalPath: resolvedOrig,
    originalMode: origMode,
    sha256,
    bytes: buf.length,
    createdAt: new Date().toISOString()
  }), "utf8");

  return backupPath;
}

export function readAndVerifyEditBackup(backupPath) {
  const resolved = path.resolve(backupPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Backup file does not exist: ${resolved}`);
  }
  const buf = fs.readFileSync(resolved);
  const metaPath = fs.existsSync(`${resolved}.meta.json`)
    ? `${resolved}.meta.json`
    : (fs.existsSync(`${resolved}.json`) ? `${resolved}.json` : "");
  let originalPath = "";
  let originalMode = null;
  if (metaPath) {
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    originalPath = meta.originalPath || "";
    originalMode = meta.originalMode ?? null;
    if (meta.sha256) {
      const actualSha = crypto.createHash("sha256").update(buf).digest("hex");
      if (actualSha !== meta.sha256) {
        throw new Error(`Backup integrity check failed (SHA-256 mismatch) for ${resolved}`);
      }
    }
  }
  return { buf, originalPath, originalMode };
}

export function allocateFairQuotas(requestedSizes = [], totalBudget = 16000) {
  const n = requestedSizes.length;
  if (n === 0) return [];
  const budget = Math.max(0, Number(totalBudget) || 0);
  const reqs = requestedSizes.map((x) => Math.max(0, Number(x) || 0));
  const grants = new Array(n).fill(0);
  const remainingIndices = new Set(reqs.map((_, i) => i));
  let left = budget;

  while (remainingIndices.size > 0 && left > 0) {
    const share = Math.max(1, Math.floor(left / remainingIndices.size));
    let satisfiedAny = false;
    for (const idx of [...remainingIndices]) {
      const need = reqs[idx] - grants[idx];
      if (need <= share) {
        grants[idx] += need;
        left -= need;
        remainingIndices.delete(idx);
        satisfiedAny = true;
      }
    }
    if (!satisfiedAny) {
      for (const idx of remainingIndices) {
        if (left <= 0) break;
        const add = Math.min(share, left, reqs[idx] - grants[idx]);
        grants[idx] += add;
        left -= add;
      }
      break;
    }
  }
  return grants;
}
