import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";

const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });
let GB18030_DECODER = null;
function decodeProcessOutput(buf, encoding) {
  if (encoding === "buffer") return buf;
  if (encoding && encoding !== "utf8" && encoding !== "utf-8") {
    return buf.toString(encoding);
  }
  if (!buf || buf.length === 0) return "";
  try {
    return UTF8_FATAL_DECODER.decode(buf);
  } catch {
    if (process.platform === "win32") {
      try {
        if (!GB18030_DECODER) GB18030_DECODER = new TextDecoder("gb18030");
        return GB18030_DECODER.decode(buf);
      } catch {}
    }
    return buf.toString("utf8");
  }
}

function runSpawnManaged(exe, args, opts = {}) {
  const maxBuffer = Number(opts?.maxBuffer) > 0 ? Number(opts.maxBuffer) : 16 * 1024 * 1024;
  const timeoutMs = Number(opts?.timeout) > 0 ? Number(opts.timeout) : 0;
  const encoding = opts?.encoding;
  const signal = opts?.signal;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const abortErr = new Error("The operation was aborted");
      abortErr.name = "AbortError";
      abortErr.code = "ABORT_ERR";
      abortErr.stdout = encoding === "buffer" ? Buffer.alloc(0) : "";
      abortErr.stderr = encoding === "buffer" ? Buffer.alloc(0) : "";
      reject(abortErr);
      return;
    }

    const spawnOpts = {
      windowsHide: true,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"]
    };
    if (opts?.cwd !== undefined) spawnOpts.cwd = opts.cwd;
    if (opts?.env !== undefined) spawnOpts.env = opts.env;

    let child;
    try {
      child = spawn(exe, args || [], spawnOpts);
    } catch (spawnErr) {
      spawnErr.stdout = encoding === "buffer" ? Buffer.alloc(0) : "";
      spawnErr.stderr = encoding === "buffer" ? Buffer.alloc(0) : "";
      reject(spawnErr);
      return;
    }

    const outChunks = [];
    const errChunks = [];
    let outBytes = 0;
    let errBytes = 0;
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let bufferExceeded = null;
    let timer = null;

    const destroyPipes = () => {
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
    };

    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (signal && onAbort) {
        try { signal.removeEventListener("abort", onAbort); } catch {}
      }
    };

    const finalize = (err, exitCode, exitSignal) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = decodeProcessOutput(Buffer.concat(outChunks, outBytes), encoding);
      const stderr = decodeProcessOutput(Buffer.concat(errChunks, errBytes), encoding);
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      if (aborted) {
        const abortErr = new Error(`Command aborted: ${exe}`);
        abortErr.name = "AbortError";
        abortErr.code = "ABORT_ERR";
        abortErr.killed = true;
        abortErr.stdout = stdout;
        abortErr.stderr = stderr;
        reject(abortErr);
        return;
      }
      if (timedOut) {
        const toErr = new Error(`Command timed out after ${timeoutMs}ms: ${exe}`);
        toErr.code = "ETIMEDOUT";
        toErr.killed = true;
        toErr.signal = "SIGTERM";
        toErr.stdout = stdout;
        toErr.stderr = stderr;
        reject(toErr);
        return;
      }
      if (bufferExceeded) {
        const bufErr = new Error(`${bufferExceeded} maxBuffer length exceeded`);
        bufErr.code = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        bufErr.killed = true;
        bufErr.stdout = stdout;
        bufErr.stderr = stderr;
        reject(bufErr);
        return;
      }
      if (exitCode !== 0 || exitSignal) {
        const failErr = new Error(`Command failed${exitSignal ? ` (signal ${exitSignal})` : ` (exit code ${exitCode})`}: ${exe}`);
        failErr.code = exitCode;
        failErr.signal = exitSignal || null;
        failErr.stdout = stdout;
        failErr.stderr = stderr;
        reject(failErr);
        return;
      }
      resolve({ stdout, stderr });
    };

    const onAbort = () => {
      if (settled) return;
      aborted = true;
      killProcessTreeBestEffort(child.pid, child);
      destroyPipes();
      finalize(null, null, "SIGKILL");
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        killProcessTreeBestEffort(child.pid, child);
        destroyPipes();
        finalize(null, null, "SIGTERM");
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
    }

    child.stdout?.on("data", (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (outBytes + buf.length > maxBuffer) {
        bufferExceeded = "stdout";
        killProcessTreeBestEffort(child.pid, child);
        destroyPipes();
        finalize(null, null, "SIGKILL");
        return;
      }
      outChunks.push(buf);
      outBytes += buf.length;
    });

    child.stderr?.on("data", (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (errBytes + buf.length > maxBuffer) {
        bufferExceeded = "stderr";
        killProcessTreeBestEffort(child.pid, child);
        destroyPipes();
        finalize(null, null, "SIGKILL");
        return;
      }
      errChunks.push(buf);
      errBytes += buf.length;
    });

    child.on("error", (err) => finalize(err, null, null));
    child.on("close", (code, sig) => finalize(null, code, sig));
  });
}

export function execFileAsync(exe, args, opts = {}) {
  return runSpawnManaged(exe, args, opts);
}

export function execPowershellAsync(args, opts = {}) {
  return runSpawnManaged("powershell.exe", args, opts);
}

export function formatLocalDate(d = new Date()) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function formatLocalTimestamp(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

export function stripPowershellClixml(text) {
  const raw = String(text || "");
  if (!raw || !/CLIXML|<Objs\b/i.test(raw)) return raw;
  return raw
    .replace(/(?:^|\r?\n)#<\s*CLIXML\s*(?:\r?\n)?/gi, "\n")
    .replace(/<Objs\b[^>]*>[\s\S]*?<\/Objs>\s*/gi, "")
    .replace(/^\r?\n+/, "");
}

export function buildPowershellInvocation(command, { tmpDir, prefix = "hub_ps" } = {}) {
  const utf8Prefix = "try { $null = & chcp.com 65001 2>$null } catch {}\r\n[Console]::InputEncoding = [Console]::OutputEncoding = $OutputEncoding = [System.Text.UTF8Encoding]::new($false)\r\n$ProgressPreference = 'SilentlyContinue'\r\n";
  const wrapped = utf8Prefix + String(command || "");
  const encoded = Buffer.from(wrapped, "utf16le").toString("base64");
  if (encoded.length <= 28000) {
    return {
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-OutputFormat", "Text", "-EncodedCommand", encoded],
      tmpFile: null,
      mode: "encoded",
      cleanup: () => {}
    };
  }
  const dir = tmpDir || os.tmpdir();
  fs.mkdirSync(dir, { recursive: true });
  const tmpFile = path.join(dir, `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}.ps1`);
  // Write UTF-8 with BOM so Windows PowerShell 5.1 decodes non-ASCII script characters reliably
  const bomBuf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(wrapped, "utf8")]);
  fs.writeFileSync(tmpFile, bomBuf, { mode: 0o600 });
  return {
    args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-OutputFormat", "Text", "-File", tmpFile],
    tmpFile,
    mode: "file",
    cleanup: () => {
      try { fs.rmSync(tmpFile, { force: true }); } catch {}
    }
  };
}

let EDIT_BACKUP_DIR = path.join(os.tmpdir(), "gemini-hub-edit-backups");
export function configureEditBackupDir(dir) {
  if (dir && typeof dir === "string") EDIT_BACKUP_DIR = dir;
}
export function getEditBackupDir() {
  return EDIT_BACKUP_DIR;
}
export function preserveFileMode(destPath, mode) {
  if (process.platform === "win32") return;
  if (typeof mode !== "number" || !Number.isFinite(mode)) return;
  try {
    fs.chmodSync(destPath, mode & 0o777);
  } catch {}
}

export function atomicWriteFilePreserveMode(targetPath, dataBuf, mode = null) {
  let effectiveTarget = targetPath;
  try {
    if (fs.lstatSync(targetPath).isSymbolicLink()) {
      effectiveTarget = fs.realpathSync(targetPath);
    }
  } catch {}
  fs.mkdirSync(path.dirname(effectiveTarget), { recursive: true });
  const tmp = `${effectiveTarget}.t${crypto.randomBytes(3).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, dataBuf);
    preserveFileMode(tmp, mode);
    try {
      fs.renameSync(tmp, effectiveTarget);
    } catch (renErr) {
      if (process.platform === "win32" && (renErr?.code === "EPERM" || renErr?.code === "EACCES" || renErr?.code === "EBUSY") && fs.existsSync(effectiveTarget)) {
        let wasReadOnly = false;
        try { wasReadOnly = (fs.statSync(effectiveTarget).mode & 0o222) === 0; } catch {}
        try { fs.chmodSync(effectiveTarget, 0o666); } catch {}
        try {
          fs.renameSync(tmp, effectiveTarget);
        } catch (retryErr) {
          if (wasReadOnly) {
            try { fs.chmodSync(effectiveTarget, 0o444); } catch {}
          }
          throw retryErr;
        }
        if ((typeof mode === "number" && (mode & 0o222) === 0) || wasReadOnly) {
          try { fs.chmodSync(effectiveTarget, 0o444); } catch {}
        }
      } else {
        throw renErr;
      }
    }
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch {}
    throw err;
  }
}

export function saveEditBackup(filePath, origBuf) {
  let p = null;
  let metaTmp = null;
  try {
    fs.mkdirSync(EDIT_BACKUP_DIR, { recursive: true });
    const safeBase = path.basename(filePath).replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 48);
    p = path.join(EDIT_BACKUP_DIR, `${Date.now()}_${crypto.randomBytes(3).toString("hex")}_${safeBase}.bak`);
    let originalMode = null;
    try {
      originalMode = fs.statSync(filePath).mode & 0o777;
    } catch {}
    const sha256 = crypto.createHash("sha256").update(origBuf).digest("hex");
    fs.writeFileSync(p, origBuf, { mode: 0o600 });
    const metaPath = `${p}.json`;
    metaTmp = `${metaPath}.tmp-${process.pid}-${crypto.randomBytes(2).toString("hex")}`;
    fs.writeFileSync(metaTmp, JSON.stringify({
      originalPath: filePath,
      ...(originalMode !== null ? { originalMode } : {}),
      savedAt: new Date().toISOString(),
      bytes: origBuf.length,
      sha256
    }), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(metaTmp, metaPath);
    metaTmp = null;
    return p;
  } catch (err) {
    if (metaTmp) {
      try { fs.rmSync(metaTmp, { force: true }); } catch {}
    }
    if (p) {
      try { fs.rmSync(p, { force: true }); } catch {}
      try { fs.rmSync(`${p}.json`, { force: true }); } catch {}
    }
    throw new Error(`Failed to create edit backup for ${filePath}: ${err?.message || err}`);
  }
}

export function readAndVerifyEditBackup(backupPath, { expectedSha256 = null, requireHash = true } = {}) {
  if (!backupPath || !fs.existsSync(backupPath)) {
    throw new Error(`Backup not found: ${backupPath}`);
  }
  const buf = fs.readFileSync(backupPath);
  const actualSha256 = crypto.createHash("sha256").update(buf).digest("hex");
  let meta = null;
  const metaPath = `${backupPath}.json`;
  if (fs.existsSync(metaPath)) {
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
    } catch (err) {
      throw new Error(`Corrupted backup metadata (${metaPath}): ${err?.message || err}`);
    }
  }
  const hasMetaSha = Boolean(meta && typeof meta.sha256 === "string" && meta.sha256);
  if (requireHash && !expectedSha256 && !hasMetaSha) {
    throw new Error(`Backup integrity check failed for ${backupPath}: missing sha256 metadata (cannot verify backup integrity)`);
  }
  if (meta && typeof meta.bytes === "number" && buf.length !== meta.bytes) {
    throw new Error(`Backup integrity check failed for ${backupPath}: byte length mismatch (expected ${meta.bytes}, got ${buf.length})`);
  }
  if (hasMetaSha && actualSha256 !== meta.sha256) {
    throw new Error(`Backup integrity check failed for ${backupPath}: sha256 mismatch (expected ${meta.sha256.slice(0, 12)}, got ${actualSha256.slice(0, 12)})`);
  }
  if (expectedSha256 && actualSha256 !== expectedSha256) {
    throw new Error(`Backup integrity check failed for ${backupPath}: sha256 does not match pre-edit hash (expected ${expectedSha256.slice(0, 12)}, got ${actualSha256.slice(0, 12)})`);
  }
  return {
    buf,
    sha256: actualSha256,
    meta,
    originalPath: meta?.originalPath || "",
    originalMode: typeof meta?.originalMode === "number" ? meta.originalMode : null
  };
}

export function killProcessTreeBestEffort(pid, child = null) {
  const numPid = Number(pid);
  if (Number.isFinite(numPid) && numPid > 0) {
    if (process.platform === "win32") {
      execFile("taskkill.exe", ["/PID", String(numPid), "/T", "/F"], { windowsHide: true, timeout: 5000 }, () => {});
    } else {
      try { process.kill(-numPid, "SIGKILL"); } catch {}
      try { process.kill(numPid, "SIGKILL"); } catch {}
    }
  }
  if (child && typeof child.kill === "function") {
    try { child.kill("SIGKILL"); } catch {}
  }
}

export function allocateFairQuotas(needs, totalBudget) {
  const n = needs.length;
  const grants = new Array(n).fill(0);
  if (n === 0 || totalBudget <= 0) return grants;
  const remaining = new Set(Array.from({ length: n }, (_, i) => i));
  let budgetLeft = Math.floor(totalBudget);
  while (remaining.size > 0 && budgetLeft > 0) {
    const share = Math.max(1, Math.floor(budgetLeft / remaining.size));
    let progressed = false;
    for (const idx of [...remaining]) {
      const want = Math.max(0, (needs[idx] || 0) - grants[idx]);
      if (want <= share) {
        grants[idx] += want;
        budgetLeft -= want;
        remaining.delete(idx);
        progressed = true;
      } else {
        grants[idx] += share;
        budgetLeft -= share;
        progressed = true;
      }
      if (budgetLeft <= 0) break;
    }
    if (!progressed) break;
  }
  return grants;
}
