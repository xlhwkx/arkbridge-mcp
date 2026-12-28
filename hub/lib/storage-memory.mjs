// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { atomicWriteFilePreserveMode, readAndVerifyEditBackup } from "./exec-utils.mjs";
import {
  rememberSemanticMemory,
  recallSemanticMemory,
  forgetSemanticMemory,
  statsSemanticMemory,
  commitSessionMemories
} from "./semantic-memory.mjs";

export function notifyDesktop(title, message) {
  if (process.env.GEMINI_HUB_NO_NOTIFY === "1" || process.env.NODE_ENV === "test") return;
  if (process.platform !== "win32") return;
  const safeTitle = String(title || "ArkBridge MCP").slice(0, 80);
  const safeMsg = String(message || "").slice(0, 200);
  try {
    const ps = [
      "Add-Type -AssemblyName System.Windows.Forms",
      "$n = New-Object System.Windows.Forms.NotifyIcon",
      "$n.Icon = [System.Drawing.SystemIcons]::Information",
      "$n.Visible = $true",
      "$n.ShowBalloonTip(3500, $env:ARK_TOAST_TITLE, $env:ARK_TOAST_MSG, [System.Windows.Forms.ToolTipIcon]::Info)",
      "Start-Sleep -Milliseconds 3800",
      "$n.Dispose()"
    ].join("; ");
    const child = spawn("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", ps], {
      windowsHide: true,
      stdio: "ignore",
      env: { ...process.env, ARK_TOAST_TITLE: safeTitle, ARK_TOAST_MSG: safeMsg }
    });
    child.unref?.();
  } catch {}
}

function readCachedText(filePath, cache) {
  if (!filePath || !fs.existsSync(filePath)) return "";
  try {
    const st = fs.statSync(filePath);
    const sig = `${st.size}:${Math.trunc(st.mtimeMs)}`;
    const prev = cache.get(filePath);
    if (prev && prev.sig === sig) return prev.text;
    const text = fs.readFileSync(filePath, "utf8");
    cache.set(filePath, { sig, text });
    return text;
  } catch {
    return "";
  }
}

const fileTextCache = new Map();

export function localMemorySafe({
  action = "read",
  memoryPath = "",
  sidecarPath = "",
  handoffPath = "",
  dataDir = "",
  entry = "",
  content = "",
  query = "",
  scope = "",
  category = "",
  topic = "general",
  tags = [],
  id = "",
  entityKey = "",
  supersedesId = "",
  relations = [],
  includeHistory = false,
  asOf = "",
  softInvalidate = false,
  limit = 12,
  items = []
} = {}) {
  const act = String(action || "read").toLowerCase();
  const resolvedDataDir = dataDir || (memoryPath ? path.dirname(memoryPath) : os.tmpdir());

  if (act === "session_commit") {
    return commitSessionMemories({
      dataDir: resolvedDataDir,
      scope: scope || "global",
      items
    });
  }

  if (act === "recall" || act === "remember" || act === "forget" || act === "stats") {
    if (act === "remember") {
      return rememberSemanticMemory({
        dataDir: resolvedDataDir,
        content: content || entry,
        scope: scope || "global",
        category: category || topic || "fact",
        tags,
        id,
        entityKey,
        supersedesId,
        relations
      });
    }
    if (act === "forget") {
      return forgetSemanticMemory({ dataDir: resolvedDataDir, id, softInvalidate });
    }
    if (act === "stats") {
      return statsSemanticMemory({ dataDir: resolvedDataDir });
    }
    return recallSemanticMemory({
      dataDir: resolvedDataDir,
      query,
      scope: scope || "",
      category: category || (topic === "general" ? "" : topic),
      entityKey,
      includeHistory,
      asOf,
      limit
    });
  }

  if (act === "append") {
    if (!memoryPath) throw new Error("memoryPath is required for append");
    fs.mkdirSync(path.dirname(memoryPath), { recursive: true });
    const stamp = new Date().toISOString().slice(0, 19).replace("T", " ");
    const line = `\n- [${stamp}] ${String(entry || content || "").trim()}\n`;
    fs.appendFileSync(memoryPath, line, "utf8");
    fileTextCache.delete(memoryPath);
    return { ok: true, action: "append", memoryPath, appendedChars: line.length };
  }

  if (act === "write") {
    if (!memoryPath) throw new Error("memoryPath is required for write");
    atomicWriteFilePreserveMode(memoryPath, String(content || entry || ""));
    fileTextCache.delete(memoryPath);
    return { ok: true, action: "write", memoryPath };
  }

  const mainText = readCachedText(memoryPath, fileTextCache);
  const sideText = readCachedText(sidecarPath, fileTextCache);
  const handoffText = readCachedText(handoffPath, fileTextCache);

  if (act === "stats") {
    let semanticStats = null;
    try { semanticStats = getSemanticMemoryStore(resolvedDataDir).stats(); } catch {}
    return {
      ok: true,
      memoryChars: mainText.length,
      sidecarChars: sideText.length,
      handoffChars: handoffText.length,
      semantic: semanticStats
    };
  }

  if (act === "search") {
    const needle = String(query || "").trim().toLowerCase();
    const matches = [];
    for (const [label, txt] of [["memory", mainText], ["sidecar", sideText], ["handoff", handoffText]]) {
      if (!txt) continue;
      const lines = txt.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        if (!needle || lines[i].toLowerCase().includes(needle)) {
          const trimmed = lines[i].trim();
          if (trimmed) matches.push(`[${label}:${i + 1}] ${trimmed}`);
          if (matches.length >= (Number(limit) || 25)) break;
        }
      }
    }
    return { ok: true, query, count: matches.length, matches };
  }

  return {
    ok: true,
    memoryPath,
    content: mainText,
    sidecar: sideText,
    handoff: handoffText
  };
}

export function createSharedMemorySync({ dataDir, getMemoryPaths, sanitize = (s) => s } = {}) {
  const clientCursors = new Map();
  const handoffRing = [];
  const tempRootLower = os.tmpdir().toLowerCase();

  function currentSignature() {
    const paths = typeof getMemoryPaths === "function" ? getMemoryPaths() : {};
    const parts = [];
    for (const p of [paths.memoryPath, paths.sidecarPath, paths.handoffPath]) {
      if (p && fs.existsSync(p)) {
        try {
          const st = fs.statSync(p);
          parts.push(`${p}:${st.size}:${Math.trunc(st.mtimeMs)}`);
        } catch {}
      }
    }
    return parts.join("|");
  }

  function recordHandoff({ clientId, toolName, summary } = {}) {
    const text = String(summary || "").trim();
    if (!text) return;
    const lower = text.toLowerCase();
    if (lower.includes("tmp_captures") || lower.includes(tempRootLower)) return;
    handoffRing.push({
      ts: new Date().toISOString(),
      clientId: String(clientId || "local"),
      toolName: String(toolName || ""),
      summary: sanitize(text).slice(0, 220)
    });
    if (handoffRing.length > 24) handoffRing.shift();
  }

  function markClientSynced(clientId) {
    const id = String(clientId || "default");
    clientCursors.set(id, { sig: currentSignature(), idx: handoffRing.length });
  }

  function consumeDeltaForClient(clientId) {
    const id = String(clientId || "default");
    const sig = currentSignature();
    const prev = clientCursors.get(id);
    const unseen = handoffRing
      .slice(prev ? prev.idx : 0)
      .filter((h) => h.clientId !== id);
    clientCursors.set(id, { sig, idx: handoffRing.length });

    if (prev && prev.sig === sig && unseen.length === 0) return null;
    if (!prev && !sig && unseen.length === 0) return null;

    const notes = [];
    if ((!prev && sig) || (prev && prev.sig !== sig)) {
      notes.push("Shared MEMORY.md updated on disk.");
    }
    for (const item of unseen.slice(-4)) {
      notes.push(`[${item.clientId}/${item.toolName}] ${item.summary}`);
    }
    return notes.length ? sanitize(notes.join(" | ")) : null;
  }

  return { dataDir, recordHandoff, markClientSynced, consumeDeltaForClient };
}

export function createCheckpointStore({ dataDir, checkpointsDir } = {}) {
  const dir = checkpointsDir || path.join(dataDir || os.tmpdir(), "checkpoints");

  function createCheckpoint({ label, tool, files = [] } = {}) {
    fs.mkdirSync(dir, { recursive: true });
    const checkpointId = `cp_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const record = {
      id: checkpointId,
      checkpointId,
      label: String(label || tool || "edit").slice(0, 120),
      createdAt: new Date().toISOString(),
      files: files.map((f) => ({
        filePath: path.resolve(f.filePath),
        existedBefore: f.existedBefore !== false,
        backupPath: f.backupPath || null,
        sha256Before: f.sha256Before || null,
        sha256After: f.sha256After || null
      }))
    };
    fs.writeFileSync(path.join(dir, `${checkpointId}.json`), JSON.stringify(record, null, 2), "utf8");
    return record;
  }

  function listCheckpoints({ limit = 30 } = {}) {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .sort()
      .reverse()
      .slice(0, Math.max(1, Number(limit) || 30))
      .map((f) => {
        try { return JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")); } catch { return null; }
      })
      .filter(Boolean);
  }

  function restoreCheckpoint(checkpointId, { resolvePathSafe = (p) => path.resolve(p), force = false } = {}) {
    const cleanId = String(checkpointId || "").trim();
    if (!/^cp_[a-zA-Z0-9_]+$/.test(cleanId)) throw new Error(`Invalid checkpointId "${checkpointId}"`);
    const file = path.join(dir, `${cleanId}.json`);
    if (!fs.existsSync(file)) throw new Error(`Checkpoint not found: ${cleanId}`);
    const cp = JSON.parse(fs.readFileSync(file, "utf8"));
    const restored = [];

    for (const entry of cp.files || []) {
      const target = resolvePathSafe(entry.filePath);
      if (!force && entry.sha256After && fs.existsSync(target)) {
        const curSha = crypto.createHash("sha256").update(fs.readFileSync(target)).digest("hex");
        if (curSha !== entry.sha256After) {
          throw new Error(`Conflict on ${target}: file was modified after checkpoint ${cleanId} (pass force=true to override).`);
        }
      }
    }

    for (const entry of cp.files || []) {
      const target = resolvePathSafe(entry.filePath);
      if (!entry.existedBefore) {
        if (fs.existsSync(target)) fs.unlinkSync(target);
        restored.push({ filePath: target, action: "deleted_created_file" });
      } else if (entry.backupPath) {
        const verified = readAndVerifyEditBackup(entry.backupPath);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        atomicWriteFilePreserveMode(target, verified.buf, verified.originalMode);
        restored.push({ filePath: target, action: "restored_from_backup" });
      }
    }
    return { ok: true, checkpointId: cleanId, restored };
  }

  return {
    createCheckpoint,
    recordCheckpoint: createCheckpoint,
    listCheckpoints,
    restoreCheckpoint,
    record: createCheckpoint,
    list: listCheckpoints,
    restore: restoreCheckpoint
  };
}

export function pruneHubStorage({
  dataDir,
  tasksDir,
  trashDir,
  spillDir,
  tmpCapturesDir,
  editBackupsDir,
  checkpointsDir,
  maxAgeMs = 7 * 86400 * 1000,
  editBackupMaxAgeMs = 3 * 86400 * 1000,
  editBackupMaxCount = 300,
  checkpointMaxCount = 150
} = {}) {
  const now = Date.now();
  let removed = 0;
  const details = { tmpCaptures: 0, spill: 0, trash: 0, tasks: 0, checkpoints: 0, editBackups: 0 };

  const resolvedTasksDir = tasksDir || (dataDir ? path.join(dataDir, "tasks") : undefined);
  const resolvedTrashDir = trashDir || (dataDir ? path.join(dataDir, "trash") : undefined);
  const resolvedSpillDir = spillDir || (dataDir ? path.join(dataDir, "tmp_spill") : undefined);
  const resolvedTmpCapturesDir = tmpCapturesDir || (dataDir ? path.join(dataDir, "tmp_captures") : undefined);
  const resolvedEditBackupsDir = editBackupsDir || (dataDir ? path.join(dataDir, "edit_backups") : undefined);
  const resolvedCheckpointsDir = checkpointsDir || (dataDir ? path.join(dataDir, "checkpoints") : undefined);

  const pruneFlatFiles = (targetDir, ageLimitMs, skipDirs = true) => {
    if (!targetDir || !fs.existsSync(targetDir)) return 0;
    let count = 0;
    for (const ent of fs.readdirSync(targetDir, { withFileTypes: true })) {
      if (skipDirs && ent.isDirectory()) continue;
      const full = path.join(targetDir, ent.name);
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs > ageLimitMs) {
          fs.rmSync(full, { recursive: true, force: true });
          removed += 1;
          count += 1;
        }
      } catch {}
    }
    return count;
  };

  const protectedBackups = new Set();
  if (resolvedCheckpointsDir && fs.existsSync(resolvedCheckpointsDir)) {
    const cpFiles = [];
    for (const ent of fs.readdirSync(resolvedCheckpointsDir, { withFileTypes: true })) {
      if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
      const full = path.join(resolvedCheckpointsDir, ent.name);
      try {
        const st = fs.statSync(full);
        cpFiles.push({ full, mtimeMs: st.mtimeMs });
      } catch {}
    }
    cpFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const cpCap = Math.max(10, Number(checkpointMaxCount) || 150);
    cpFiles.forEach((item, idx) => {
      if (idx >= cpCap || now - item.mtimeMs > maxAgeMs) {
        try {
          fs.rmSync(item.full, { force: true });
          removed += 1;
          details.checkpoints += 1;
        } catch {}
        return;
      }
      try {
        const parsed = JSON.parse(fs.readFileSync(item.full, "utf8"));
        for (const f of parsed?.files || []) {
          if (f?.backupPath) protectedBackups.add(path.resolve(f.backupPath));
        }
      } catch {}
    });
  }

  if (resolvedEditBackupsDir && fs.existsSync(resolvedEditBackupsDir)) {
    const bakFiles = [];
    for (const ent of fs.readdirSync(resolvedEditBackupsDir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      const full = path.resolve(resolvedEditBackupsDir, ent.name);
      try {
        const st = fs.statSync(full);
        bakFiles.push({ full, mtimeMs: st.mtimeMs });
      } catch {}
    }
    bakFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const bakCap = Math.max(20, Number(editBackupMaxCount) || 300);
    bakFiles.forEach((item, idx) => {
      if (protectedBackups.has(item.full)) return;
      if (idx >= bakCap || now - item.mtimeMs > editBackupMaxAgeMs) {
        try {
          fs.rmSync(item.full, { force: true });
          removed += 1;
          details.editBackups += 1;
        } catch {}
      }
    });
  }

  details.tmpCaptures = pruneFlatFiles(resolvedTmpCapturesDir, 24 * 3600 * 1000, true);
  details.spill = pruneFlatFiles(resolvedSpillDir, 24 * 3600 * 1000, false);
  details.trash = pruneFlatFiles(resolvedTrashDir, maxAgeMs, false);
  details.tasks = pruneFlatFiles(resolvedTasksDir, maxAgeMs, false);
  return { ok: true, removed, details };
}
