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

function stripWindowsLinkPrefix(rawTarget) {
  if (process.platform !== "win32") return String(rawTarget || "");
  return String(rawTarget || "")
    .replace(/^\\\\\?\\UNC\\/i, "\\\\")
    .replace(/^\\\?\?\\UNC\\/i, "\\\\")
    .replace(/^(?:\\\\\?\\|\\\?\?\\)/, "");
}

function killTreeSyncOrAsync(pid, child) {
  if (pid && process.platform === "win32") {
    return new Promise((resolve) => {
      execFile("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 8000 }, () => {
        try { child?.kill("SIGKILL"); } catch {}
        resolve();
      });
    });
  }
  if (pid && process.platform !== "win32") {
    try { process.kill(-pid, "SIGKILL"); } catch {}
  }
  try { child?.kill("SIGKILL"); } catch {}
  return Promise.resolve();
}

function execManagedProcess(exe, args, { cwd, env, timeoutMs = 45000, maxOutputBytes = 4 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    let timer = null;

    const child = spawn(exe, args, {
      cwd,
      env: env || process.env,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"]
    });

    const done = (err, code) => {
      if (settled) return;
      settled = true;
      if (timer) { clearTimeout(timer); timer = null; }
      if (timedOut) {
        const e = new Error(`Command timed out after ${Math.round(timeoutMs / 1000)}s`);
        e.code = 124;
        e.timedOut = true;
        e.stdout = stdout;
        e.stderr = `${stderr}\n[Timed out after ${Math.round(timeoutMs / 1000)}s; process tree terminated]`.trim();
        reject(e);
        return;
      }
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      if (code !== 0) {
        const e = new Error(`Process exited with code ${code}`);
        e.code = code;
        e.stdout = stdout;
        e.stderr = stderr;
        reject(e);
        return;
      }
      resolve({ stdout, stderr });
    };

    if (timeoutMs > 0) {
      timer = setTimeout(async () => {
        if (settled) return;
        timedOut = true;
        await killTreeSyncOrAsync(child.pid, child);
        try { child.stdout?.destroy(); child.stderr?.destroy(); } catch {}
        done(null, 124);
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
    }

    child.stdout.setEncoding("utf8").on("data", (c) => {
      stdout += c;
      if (stdout.length > maxOutputBytes) stdout = stdout.slice(-maxOutputBytes);
    });
    child.stderr.setEncoding("utf8").on("data", (c) => {
      stderr += c;
      if (stderr.length > maxOutputBytes) stderr = stderr.slice(-maxOutputBytes);
    });
    child.on("error", (err) => done(err, 1));
    child.on("close", (code, signal) => {
      if (signal) {
        done(new Error(`Process terminated by signal ${signal}`), 128);
      } else {
        done(null, code === null || code === undefined ? 1 : code);
      }
    });
  });
}

// Batch read multiple files / line ranges in a single MCP round-trip (fair water-filling budget)
export function batchReadSafe(items, resolvePathSafe, { maxTotalChars = 16000 } = {}) {
  const prepared = [];

  for (const item of items.slice(0, 10)) {
    try {
      const startLine = item.startLine !== undefined && item.startLine !== null ? Number(item.startLine) : 1;
      const endLine = item.endLine !== undefined && item.endLine !== null ? Number(item.endLine) : (startLine + 120);
      if (!Number.isInteger(startLine) || startLine < 1) {
        throw new Error(`Invalid line range: startLine (${item.startLine}) must be an integer >= 1.`);
      }
      if (!Number.isInteger(endLine) || endLine < 1) {
        throw new Error(`Invalid line range: endLine (${item.endLine}) must be an integer >= 1.`);
      }
      if (endLine < startLine) {
        throw new Error(`Invalid line range: endLine (${endLine}) is less than startLine (${startLine}).`);
      }
      const resolved = resolvePathSafe(item.filePath);
      const st = fs.statSync(resolved);
      if (!st.isFile()) throw new Error(`Not a regular file: ${resolved}`);
      if (st.size > 10 * 1024 * 1024) {
        throw new Error(`File too large for batch_read (${(st.size / (1024 * 1024)).toFixed(1)} MB > 10 MB limit); use read_file with line ranges.`);
      }
      const rawBuf = fs.readFileSync(resolved);
      const probeLen = Math.min(rawBuf.length, 4096);
      for (let b = 0; b < probeLen; b++) {
        if (rawBuf[b] === 0) throw new Error("Binary file skipped in batch_read; use system_inspect(file_stat) or vision_inspect.");
      }
      const lines = rawBuf.length === 0 ? [] : rawBuf.toString("utf8").replace(/^\uFEFF/, "").split(/\r?\n/);
      if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
      if (lines.length === 0) {
        if (startLine > 1) {
          throw new Error(`Line range out of bounds: startLine (${startLine}) exceeds file length (0 lines).`);
        }
      } else if (startLine > lines.length) {
        throw new Error(`Line range out of bounds: startLine (${startLine}) exceeds file length (${lines.length} lines).`);
      }
      const slice = lines.slice(startLine - 1, endLine);
      const body = slice.map((l, idx) => `${startLine + idx}: ${l}`).join("\n");
      prepared.push({
        ok: true,
        filePath: resolved,
        startLine,
        endLine: lines.length === 0 ? 0 : Math.min(endLine, lines.length),
        totalLines: lines.length,
        body
      });
    } catch (err) {
      prepared.push({
        ok: false,
        filePath: item.filePath,
        error: err.message
      });
    }
  }

  // Max-min fairness (water-filling) via shared allocateFairQuotas
  const okEntries = prepared.filter((p) => p.ok);
  const grants = allocateFairQuotas(
    okEntries.map((p) => p.body.length),
    maxTotalChars
  );
  const allocations = new Map();
  okEntries.forEach((entry, idx) => allocations.set(entry, grants[idx]));

  let totalReturnedChars = 0;
  const results = prepared.map((entry) => {
    if (!entry.ok) {
      return { ok: false, filePath: entry.filePath, error: entry.error };
    }
    const quota = allocations.get(entry) ?? 0;
    let content = entry.body;
    let truncated = false;
    if (entry.body.length > quota) {
      truncated = true;
      const maxSuffix = `\n... [fair-quota truncated: kept ${quota}/${entry.body.length} chars]`;
      if (quota <= maxSuffix.length) {
        content = entry.body.slice(0, Math.max(0, quota));
      } else {
        const sliceLimit = quota - maxSuffix.length;
        let cut = entry.body.slice(0, sliceLimit);
        const lastNl = cut.lastIndexOf("\n");
        if (lastNl > Math.floor(sliceLimit * 0.75)) {
          cut = cut.slice(0, lastNl);
        }
        content = `${cut}\n... [fair-quota truncated: kept ${cut.length}/${entry.body.length} chars]`;
        if (content.length > quota) {
          content = content.slice(0, quota);
        }
      }
    }
    totalReturnedChars += content.length;
    return {
      ok: true,
      filePath: entry.filePath,
      startLine: entry.startLine,
      endLine: entry.endLine,
      totalLines: entry.totalLines,
      truncated,
      content
    };
  });

  return { count: results.length, maxTotalChars, totalReturnedChars, results };
}

// Zero-API-cost smart log compaction (preserves head + error/warning lines + tail)
export function compactLogSafe(rawText, { maxChars = 6000, headLines = 30, tailLines = 45 } = {}) {
  if (!rawText || typeof rawText !== "string") {
    return { compacted: false, originalChars: 0, text: "" };
  }
  if (rawText.length <= maxChars) {
    return { compacted: false, originalChars: rawText.length, text: rawText };
  }

  const lines = rawText.split(/\r?\n/);
  const total = lines.length;
  const keepIdx = new Set();

  for (let i = 0; i < Math.min(headLines, total); i++) keepIdx.add(i);
  for (let i = Math.max(0, total - tailLines); i < total; i++) keepIdx.add(i);

  const errRe = /\b(error|err!|exception|fatal|failed|failure|traceback|syntaxerror|typeerror|referenceerror|enoent|econnrefused|unhandled|exit code [1-9])\b|^--- FAIL:|^error\[E\d+\]:|error TS\d+:|^not ok \d+|^\s*FAILED\b|报错|失败|异常/i;
  let framework = "generic";
  if (/=== test session starts ===|^\d+\s+(?:passed|failed)\b.*\bin\s+[0-9.]+s\b/m.test(rawText)) framework = "pytest";
  else if (/^TAP version \d+|^# tests \d+|^not ok \d+/m.test(rawText)) framework = "node-test";
  else if (/error TS\d+:/m.test(rawText)) framework = "tsc";
  else if (/^--- FAIL:|^(?:ok|\?|FAIL)\s+\S+/m.test(rawText)) framework = "go-test";
  else if (/^error\[E\d+\]:/m.test(rawText)) framework = "cargo";
  else if (/^\s*(?:FAIL|PASS)\s+\S+/m.test(rawText)) framework = "vitest-jest";
  let errHits = 0;
  for (let i = headLines; i < Math.max(headLines, total - tailLines); i++) {
    if (errRe.test(lines[i])) {
      errHits++;
      if (i > 0) keepIdx.add(i - 1);
      keepIdx.add(i);
      if (i + 1 < total) keepIdx.add(i + 1);
      if (errHits >= 40) break;
    }
  }

  const sorted = [...keepIdx].sort((a, b) => a - b);
  const out = [];
  let prev = -1;
  for (const idx of sorted) {
    if (prev !== -1 && idx > prev + 1) {
      out.push(`... [omitted ${idx - prev - 1} lines] ...`);
    }
    out.push(`${idx + 1}: ${lines[idx]}`);
    prev = idx;
  }

  let text = out.join("\n");
  if (text.length > maxChars) {
    const half = Math.floor(maxChars / 2) - 40;
    if (half <= 0) {
      text = text.slice(0, Math.max(0, maxChars));
    } else {
      text = text.slice(0, half) + `\n... [trimmed ${text.length - maxChars} chars; set raw=true to inspect full log] ...\n` + text.slice(-half);
    }
  }

  return {
    compacted: true,
    framework,
    originalChars: rawText.length,
    originalLines: total,
    errorLinesMatched: errHits,
    text
  };
}

export function fsManageSafe({
  action,
  sourcePath,
  destPath,
  overwrite = false,
  backupOnDelete = true,
  trashDir,
  resolvePathSafe,
  assertNotSensitiveParent = null
}) {
  if (action === "restore_backup") {
    const backupDir = getEditBackupDir();
    const isCaseInsensitive = process.platform === "win32" || process.platform === "darwin";
    const normCmp = (p) => (isCaseInsensitive ? p.toLowerCase() : p);
    let realBackupDir = path.resolve(backupDir);
    try { realBackupDir = fs.realpathSync(realBackupDir); } catch {}
    const backupRoot = normCmp(realBackupDir) + path.sep;
    const bk = path.resolve(String(sourcePath || ""));
    let realBk = bk;
    if (fs.existsSync(bk)) {
      try { realBk = fs.realpathSync(bk); } catch {}
    }
    if (!normCmp(realBk).startsWith(backupRoot) || !bk.toLowerCase().endsWith(".bak")) {
      throw new Error(`restore_backup only accepts .bak files inside the hub edit backup directory (${backupDir}).`);
    }
    if (!fs.existsSync(bk)) throw new Error(`Backup not found: ${bk}`);
    const verified = readAndVerifyEditBackup(bk);
    const originalPath = verified.originalPath;
    let originalMode = verified.originalMode;
    const target = resolvePathSafe(destPath || originalPath);
    if (!target) throw new Error("Unable to determine restore target; pass destPath.");
    if (originalMode === null && fs.existsSync(target)) {
      try { originalMode = fs.statSync(target).mode & 0o777; } catch {}
    }
    const preRestore = fs.existsSync(target) ? saveEditBackup(target, fs.readFileSync(target)) : null;
    atomicWriteFilePreserveMode(target, verified.buf, originalMode);
    return { ok: true, action, restoredFrom: bk, restoredTo: target, ...(preRestore ? { preRestoreBackup: preRestore } : {}) };
  }

  const src = resolvePathSafe(sourcePath);

  if (action === "mkdir") {
    fs.mkdirSync(src, { recursive: true });
    return { ok: true, action, path: src };
  }

  let srcLstat = null;
  try {
    srcLstat = fs.lstatSync(src);
  } catch {
    throw new Error(`Source not found: ${src}`);
  }

  const checkSensitiveParent = (dir) => (
    typeof assertNotSensitiveParent === "function"
      ? assertNotSensitiveParent(dir)
      : checkContainsSensitivePath(dir)
  );

  if (action === "delete" || action === "copy" || action === "move") {
    const parentHit = checkSensitiveParent(src);
    if (parentHit && parentHit.blocked) {
      throw new Error(`Access denied (SensitivePathGuard): ${parentHit.reason}`);
    }
  }

  const verifyDirectoryTreeSafe = (rootSrc, rootDst, opName) => {
    const isCaseInsens = process.platform === "win32" || process.platform === "darwin";
    const normKey = (p) => (isCaseInsens ? path.resolve(p).toLowerCase() : path.resolve(p));
    const isSameOrAncestorKey = (ancestorKey, descendantKey) => {
      if (descendantKey === ancestorKey) return true;
      const pref = ancestorKey.endsWith(path.sep) ? ancestorKey : ancestorKey + path.sep;
      return descendantKey.startsWith(pref);
    };
    const canonReal = (p) => {
      return (process.platform === "win32" && typeof fs.realpathSync?.native === "function")
        ? fs.realpathSync.native(p)
        : fs.realpathSync(p);
    };
    let cycleFound = null;
    const verifySymlinkPostDestination = (srcLinkPath, dstLinkPath) => {
      if (!dstLinkPath) return;
      let rawTarget;
      try {
        rawTarget = fs.readlinkSync(srcLinkPath);
      } catch {
        throw new Error(`Access denied: unreadable symbolic link "${srcLinkPath}" during ${opName}.`);
      }
      // Strip Windows NTFS Junction (\??\, \??\UNC\) and extended path (\\?\, \\?\UNC\) prefixes
      const cleanedTarget = stripWindowsLinkPrefix(rawTarget);
      if (!path.isAbsolute(cleanedTarget)) {
        const postDestTarget = path.resolve(path.dirname(dstLinkPath), cleanedTarget);
        resolvePathSafe(postDestTarget);
        const postParentHit = checkSensitiveParent(postDestTarget);
        if (postParentHit && postParentHit.blocked) {
          throw new Error(`Access denied (SensitivePathGuard): ${postParentHit.reason}`);
        }
      } else {
        resolvePathSafe(cleanedTarget);
        const absParentHit = checkSensitiveParent(cleanedTarget);
        if (absParentHit && absParentHit.blocked) {
          throw new Error(`Access denied (SensitivePathGuard): ${absParentHit.reason}`);
        }
      }
    };
    let rootLstat;
    try { rootLstat = fs.lstatSync(rootSrc); } catch { return; }
    let walkRoot = rootSrc;
    let rootIsSymlink = false;
    if (rootLstat.isSymbolicLink()) {
      rootIsSymlink = true;
      verifySymlinkPostDestination(rootSrc, rootDst);
      let realTarget;
      try {
        realTarget = canonReal(rootSrc);
      } catch {
        return;
      }
      resolvePathSafe(realTarget);
      const targetParentHit = checkSensitiveParent(realTarget);
      if (targetParentHit && targetParentHit.blocked) {
        throw new Error(`Access denied (SensitivePathGuard): ${targetParentHit.reason}`);
      }
      let targetStat;
      try { targetStat = fs.statSync(realTarget); } catch { return; }
      if (!targetStat.isDirectory()) return;
      walkRoot = realTarget;
    } else if (!rootLstat.isDirectory()) {
      return;
    }
    const MAX_VERIFY_ENTRIES = 50000;
    const visitedDirs = new Set();
    let rootRealKey;
    try { rootRealKey = normKey(canonReal(walkRoot)); } catch { rootRealKey = normKey(walkRoot); }
    visitedDirs.add(rootRealKey);
    const stack = [[walkRoot, rootDst, rootIsSymlink, rootRealKey]];
    let visited = 0;
    while (stack.length > 0) {
      const [curSrc, curDst, insideSymlink, curRealKey] = stack.pop();
      const entries = fs.readdirSync(curSrc, { withFileTypes: true });
      for (const e of entries) {
        visited++;
        if (visited > MAX_VERIFY_ENTRIES) {
          throw new Error(`Refusing recursive ${opName}: directory exceeds ${MAX_VERIFY_ENTRIES}-entry security verification limit.`);
        }
        const childSrc = path.join(curSrc, e.name);
        resolvePathSafe(childSrc);
        if (e.isSymbolicLink() || e.isDirectory()) {
          const childParentHit = checkSensitiveParent(childSrc);
          if (childParentHit && childParentHit.blocked) {
            throw new Error(`Access denied (SensitivePathGuard): ${childParentHit.reason}`);
          }
        }
        let childDst = null;
        if (curDst) {
          childDst = path.join(curDst, e.name);
          resolvePathSafe(childDst);
        }
        if (e.isSymbolicLink()) {
          if (!insideSymlink) {
            verifySymlinkPostDestination(childSrc, childDst);
          }
          try {
            const realChild = canonReal(childSrc);
            if (fs.statSync(realChild).isDirectory()) {
              const k = normKey(realChild);
              if (isSameOrAncestorKey(k, curRealKey) || isSameOrAncestorKey(k, rootRealKey)) {
                if (!cycleFound) cycleFound = { link: childSrc, target: realChild };
              }
              if (!visitedDirs.has(k)) {
                visitedDirs.add(k);
                stack.push([realChild, childDst, true, k]);
              }
            }
          } catch {}
        } else if (e.isDirectory()) {
          let k;
          try { k = normKey(canonReal(childSrc)); } catch { k = normKey(childSrc); }
          if (!visitedDirs.has(k)) {
            visitedDirs.add(k);
            stack.push([childSrc, childDst, insideSymlink, k]);
          }
        }
      }
    }
    return { cycleFound };
  };

  if (action === "delete") {
    const deleteTreeInfo = verifyDirectoryTreeSafe(src, null, "delete");
    if (backupOnDelete && trashDir) {
      const isCaseInsensitive = process.platform === "win32" || process.platform === "darwin";
      const normCmp = (p) => (isCaseInsensitive ? p.toLowerCase() : p);
      let realSrc = path.resolve(src);
      let realTrash = path.resolve(trashDir);
      try { if (!srcLstat.isSymbolicLink()) realSrc = fs.realpathSync(src); } catch {}
      try { if (fs.existsSync(trashDir)) realTrash = fs.realpathSync(trashDir); } catch {}
      const normSrc = normCmp(realSrc);
      const normTrash = normCmp(realTrash);
      const normSrcWithSep = normSrc.endsWith(path.sep) ? normSrc : normSrc + path.sep;
      if (normTrash === normSrc || normTrash.startsWith(normSrcWithSep)) {
        throw new Error(`Refusing to backup-delete a directory containing trashDir (${trashDir}).`);
      }
      fs.mkdirSync(trashDir, { recursive: true });
      const baseName = path.basename(src);
      const trashTarget = path.join(trashDir, `${Date.now()}_${crypto.randomBytes(3).toString("hex")}_${baseName}`);
      try {
        fs.renameSync(src, trashTarget);
      } catch (err) {
        if (err?.code === "EXDEV") {
          if (deleteTreeInfo?.cycleFound) {
            throw new Error(`Refusing cross-device backup-delete of directory containing cyclic symlink/junction "${deleteTreeInfo.cycleFound.link}" -> "${deleteTreeInfo.cycleFound.target}".`);
          }
          try {
            fs.cpSync(src, trashTarget, { recursive: true });
            fs.rmSync(src, { recursive: true, force: true });
          } catch (cpErr) {
            try { fs.rmSync(trashTarget, { recursive: true, force: true }); } catch {}
            throw cpErr;
          }
        } else {
          throw err;
        }
      }
      try {
        const now = new Date();
        fs.utimesSync(trashTarget, now, now);
      } catch {}
      return { ok: true, action, deleted: src, trashBackup: trashTarget };
    }
    fs.rmSync(src, { recursive: true, force: true });
    return { ok: true, action, deleted: src, permanent: true };
  }

  if (!destPath) {
    throw new Error(`destPath is required for action='${action}'`);
  }
  const dst = resolvePathSafe(destPath);
  const dstParentHit = checkSensitiveParent(dst);
  if (dstParentHit && dstParentHit.blocked) {
    throw new Error(`Access denied (SensitivePathGuard): ${dstParentHit.reason}`);
  }
  const srcTreeInfo = verifyDirectoryTreeSafe(src, dst, action);
  const isCaseInsensitive = process.platform === "win32" || process.platform === "darwin";
  const samePathExact = src === dst;
  let samePathFolded = isCaseInsensitive ? src.toLowerCase() === dst.toLowerCase() : samePathExact;
  let dstExists = false;
  try { fs.lstatSync(dst); dstExists = true; } catch {}
  if (!samePathFolded && dstExists) {
    try {
      const sStat = fs.statSync(src);
      const dStat = fs.statSync(dst);
      if (sStat.ino && dStat.ino && sStat.dev === dStat.dev && sStat.ino === dStat.ino) {
        samePathFolded = true;
      }
    } catch {}
  }

  if (samePathExact) {
    return { ok: true, action, source: src, destination: dst, noop: true };
  }
  let realSrcForNest = path.resolve(src);
  let realDstForNest = path.resolve(dst);
  try { if (!srcLstat.isSymbolicLink()) realSrcForNest = fs.realpathSync(src); } catch {}
  try {
    if (dstExists) realDstForNest = fs.realpathSync(dst);
    else if (fs.existsSync(path.dirname(dst))) realDstForNest = path.join(fs.realpathSync(path.dirname(dst)), path.basename(dst));
  } catch {}
  const normSrcForNest = isCaseInsensitive ? realSrcForNest.toLowerCase() : realSrcForNest;
  const normDstForNest = isCaseInsensitive ? realDstForNest.toLowerCase() : realDstForNest;
  const normSrcPrefix = normSrcForNest.endsWith(path.sep) ? normSrcForNest : normSrcForNest + path.sep;
  if (normDstForNest.startsWith(normSrcPrefix)) {
    throw new Error(`Cannot ${action} a directory into its own subdirectory: ${src} -> ${dst}`);
  }
  if (!samePathFolded && dstExists && !overwrite) {
    throw new Error(`Destination already exists (set overwrite=true to replace): ${dst}`);
  }
  fs.mkdirSync(path.dirname(dst), { recursive: true });

  if (action === "copy") {
    if (samePathFolded) {
      throw new Error(`Cannot copy a file onto itself: ${src}`);
    }
    if (srcTreeInfo?.cycleFound) {
      throw new Error(`Refusing recursive copy: directory contains cyclic symlink/junction "${srcTreeInfo.cycleFound.link}" -> "${srcTreeInfo.cycleFound.target}".`);
    }
    fs.cpSync(src, dst, { recursive: true, force: overwrite });
    return { ok: true, action, source: src, destination: dst };
  }

  if (action === "move") {
    let backupDst = null;
    let stageDst = null;
    try {
      if (!samePathFolded && dstExists && overwrite) {
        verifyDirectoryTreeSafe(dst, null, "delete");
        backupDst = `${dst}.hub_move_bak_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
        fs.renameSync(dst, backupDst);
      }
      try {
        fs.renameSync(src, dst);
      } catch (err) {
        if (err?.code === "EXDEV") {
          if (srcTreeInfo?.cycleFound) {
            throw new Error(`Refusing cross-device move: directory contains cyclic symlink/junction "${srcTreeInfo.cycleFound.link}" -> "${srcTreeInfo.cycleFound.target}".`);
          }
          stageDst = `${dst}.hub_move_stage_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
          fs.cpSync(src, stageDst, { recursive: true, force: true });
          fs.renameSync(stageDst, dst);
          stageDst = null;
          fs.rmSync(src, { recursive: true, force: true });
        } else {
          throw err;
        }
      }
      if (backupDst) {
        try { fs.rmSync(backupDst, { recursive: true, force: true }); } catch {}
      }
    } catch (moveErr) {
      if (stageDst) {
        try { fs.rmSync(stageDst, { recursive: true, force: true }); } catch {}
      }
      if (backupDst && fs.existsSync(backupDst)) {
        try {
          if (fs.existsSync(dst)) fs.rmSync(dst, { recursive: true, force: true });
          fs.renameSync(backupDst, dst);
        } catch {}
      }
      throw moveErr;
    }
    return { ok: true, action, source: src, destination: dst };
  }

  throw new Error(`Unsupported fs_manage action: ${action}`);
}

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
