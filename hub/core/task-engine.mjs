import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { sanitizeChildEnv, redactSecrets } from "../security-core.mjs";
import { stripPowershellClixml } from "../lib/exec-utils.mjs";
import { buildEnrichedChildEnv } from "../lib/toolchain-env.mjs";
import { atomicWriteJsonWithRetry } from "./config-store.mjs";
import { collectLocalSkills as collectLocalSkillsCore } from "../lib/local-skills.mjs";
import { tryDistillOversizedJsonPayload } from "../lib/aci-enhancer.mjs";
import { extractTailLines, inferTaskTarget, isValidTaskId, isPidAlive, supportsWindowsSandbox, resolveWindowsSpawn, resolveAgyEffort, sliceIncremental, resolveCmdShimTarget, expandAgentArgs, resolveGlobCandidate } from "./task-utils.mjs";
export { inferTaskTarget, isValidTaskId, isPidAlive, supportsWindowsSandbox, resolveWindowsSpawn, resolveAgyEffort, sliceIncremental, resolveCmdShimTarget, expandAgentArgs, resolveGlobCandidate } from "./task-utils.mjs";
export { estimateTextTokens, estimateMcpCallTokens, createLiveTelemetry } from "./live-telemetry.mjs";

import { createAgentLaunchers } from "./agent-launchers.mjs";
import { promoteLiveChildToBackground } from "./task-promote.mjs";
const IS_WIN = process.platform === "win32";
const MAX_CACHED_TASKS = 200;
const EXEC_RESOLVE_CACHE_MAX = 256;
const DEFAULT_MAX_CONCURRENT_TASKS = 12;
const DEFAULT_TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LIVE_THROTTLE_MS = 250;

export function createTaskEngine({
  tasksDir,
  spillDir,
  userHome,
  localAppData,
  getConfig,
  readFreshConfigSafe,
  getEffectiveDefaultWorkspace,
  resolvePathSafe,
  isSensitivePathSafe,
  getCallStore,
  emitLiveEvent,
  onCallProgress = null,
  detectProxyUrl,
  execFileAsync
}) {
  // Unified task metadata cache (replaces former duplicate tasks + taskDiskMetaCache maps)
  const tasks = new Map();
  const taskDiskMeta = new Map(); // taskId -> { mtimeMs, size }
  const taskProcesses = new Map();
  const activeTaskCancels = new Map();

  // Async background PATH refresh (eliminates synchronous 6s main-thread spawnSync PowerShell freeze)
  let FRESH_PATH_CACHE = { at: 0, dirs: [], refreshing: null };

  async function refreshFreshPathDirsAsync() {
    if (!IS_WIN) return [];
    if (FRESH_PATH_CACHE.refreshing) return FRESH_PATH_CACHE.refreshing;
    const ps = "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; [Environment]::GetEnvironmentVariable('Path','User'); [Environment]::GetEnvironmentVariable('Path','Machine')";
    const p = execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
      encoding: "utf8",
      timeout: 6000
    }).then(({ stdout }) => {
      const dirs = [];
      for (const line of String(stdout || "").split(/\r?\n/)) {
        for (const raw of line.split(";")) {
          const expanded = raw.trim().replace(/%([^%]+)%/g, (_, v) => process.env[v] ?? `%${v}%`);
          if (expanded && !expanded.includes("%")) dirs.push(expanded);
        }
      }
      FRESH_PATH_CACHE = { at: Date.now(), dirs: [...new Set(dirs)], refreshing: null };
      return FRESH_PATH_CACHE.dirs;
    }).catch(() => {
      FRESH_PATH_CACHE = { at: Date.now(), dirs: FRESH_PATH_CACHE.dirs, refreshing: null };
      return FRESH_PATH_CACHE.dirs;
    });
    FRESH_PATH_CACHE.refreshing = p;
    return p;
  }

  function getFreshPathDirs() {
    if (!IS_WIN) return [];
    if (Date.now() - FRESH_PATH_CACHE.at >= 60_000 && !FRESH_PATH_CACHE.refreshing) {
      refreshFreshPathDirsAsync().catch(() => {});
    }
    return FRESH_PATH_CACHE.dirs;
  }

  // Kick off non-blocking PATH warmup at init so first agent lookup hits warm cache
  if (IS_WIN) {
    refreshFreshPathDirsAsync().catch(() => {});
  }

  function mergeFreshPath(envPath = "") {
    const cur = String(envPath || "").split(path.delimiter).filter(Boolean);
    const curLower = new Set(cur.map((d) => d.toLowerCase()));
    const extra = getFreshPathDirs().filter((d) => !curLower.has(d.toLowerCase()));
    return extra.length ? [...cur, ...extra].join(path.delimiter) : envPath;
  }

  // Bounded 256-entry LRU cache for executable path resolution
  const EXEC_RESOLVE_CACHE = new Map();

  function setExecResolveCache(key, value) {
    if (EXEC_RESOLVE_CACHE.has(key)) EXEC_RESOLVE_CACHE.delete(key);
    while (EXEC_RESOLVE_CACHE.size >= EXEC_RESOLVE_CACHE_MAX) {
      const oldest = EXEC_RESOLVE_CACHE.keys().next().value;
      if (oldest === undefined) break;
      EXEC_RESOLVE_CACHE.delete(oldest);
    }
    EXEC_RESOLVE_CACHE.set(key, { at: Date.now(), value });
  }

  let PATH_DIR_INDEX_CACHE = { key: "", at: 0, entries: null };
  const PATH_DIR_INDEX_TTL_MS = 60_000;

  function getPathDirIndex() {
    const pathEnv = process.env.PATH || process.env.Path || "";
    const key = `${pathEnv}|${FRESH_PATH_CACHE.at}`;
    if (PATH_DIR_INDEX_CACHE.entries && PATH_DIR_INDEX_CACHE.key === key && (Date.now() - PATH_DIR_INDEX_CACHE.at) < PATH_DIR_INDEX_TTL_MS) {
      return PATH_DIR_INDEX_CACHE.entries;
    }
    const seenDirs = new Set();
    const entries = [];
    const extraDirs = IS_WIN && localAppData
      ? [path.join(localAppData, "Microsoft", "WindowsApps")]
      : [];
    for (const d of [...pathEnv.split(path.delimiter), ...getFreshPathDirs(), ...extraDirs]) {
      const cleaned = String(d || "").trim().replace(/^"|"$/g, "");
      if (!cleaned) continue;
      const low = cleaned.toLowerCase();
      if (seenDirs.has(low)) continue;
      seenDirs.add(low);
      try {
        const names = fs.readdirSync(cleaned);
        const fileSet = new Set();
        for (let i = 0; i < names.length; i++) {
          fileSet.add(IS_WIN ? names[i].toLowerCase() : names[i]);
        }
        entries.push({ dir: cleaned, files: fileSet });
      } catch {}
    }
    PATH_DIR_INDEX_CACHE = { key, at: Date.now(), entries };
    return entries;
  }

  function resolveExecutablePathUncached(cmdOrPath) {
    const raw = String(cmdOrPath || "").trim();
    if (!raw) return null;
    if (/[\\/]/.test(raw)) {
      const abs = path.resolve(raw);
      try {
        return fs.existsSync(abs) && !fs.statSync(abs).isDirectory() ? abs : null;
      } catch {
        return fs.existsSync(abs) ? abs : null;
      }
    }
    // Pure-JS indexed PATH + PATHEXT + cached registry PATH scan (zero child processes / zero where.exe spawns)
    let exts;
    if (!IS_WIN) {
      exts = [""];
    } else if (/\.[a-z0-9]+$/i.test(raw)) {
      exts = [""];
    } else {
      const rawPathExt = (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM")
        .split(";")
        .map((e) => e.trim().toLowerCase())
        .filter((e) => e.startsWith("."));
      exts = [];
      for (const preferred of [".exe", ".cmd", ".bat", ".com"]) {
        if (rawPathExt.includes(preferred)) exts.push(preferred);
      }
      for (const ext of rawPathExt) {
        if (!exts.includes(ext)) exts.push(ext);
      }
      if (!exts.length) exts = [".exe", ".cmd", ".bat", ".com"];
    }
    const baseName = IS_WIN ? raw.toLowerCase() : raw;
    const dirEntries = getPathDirIndex();
    for (const { dir, files } of dirEntries) {
      for (const ext of exts) {
        const target = baseName + ext;
        if (!files.has(target)) continue;
        const candidate = path.join(dir, raw + ext);
        if (fs.existsSync(candidate)) {
          try {
            if (fs.statSync(candidate).isDirectory()) continue;
          } catch {}
          return candidate;
        }
      }
    }
    return null;
  }

  function resolveExecutablePath(cmdOrPath) {
    const key = String(cmdOrPath || "").trim().toLowerCase();
    const hit = EXEC_RESOLVE_CACHE.get(key);
    if (hit && Date.now() - hit.at < 60_000 && (hit.value === null || fs.existsSync(hit.value))) {
      // Refresh LRU position
      EXEC_RESOLVE_CACHE.delete(key);
      EXEC_RESOLVE_CACHE.set(key, hit);
      return hit.value;
    }
    const value = resolveExecutablePathUncached(cmdOrPath);
    setExecResolveCache(key, value);
    return value;
  }

  async function killProcessTree(pid, child = null) {
    let killed = false;
    if (pid && IS_WIN) {
      try {
        await execFileAsync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], { timeout: 10000 });
        killed = true;
      } catch {}
    }
    if (!killed && child) {
      try {
        killed = child.kill("SIGKILL");
      } catch {}
    }
    return killed;
  }

  function pruneTaskCache() {
    if (tasks.size <= MAX_CACHED_TASKS) return;
    for (const [id, t] of tasks) {
      if (tasks.size <= MAX_CACHED_TASKS) break;
      if (!taskProcesses.has(id) && !activeTaskCancels.has(id) && t?.status !== "running") {
        tasks.delete(id);
        taskDiskMeta.delete(id);
      }
    }
  }

  function pruneOldTaskFiles({ maxAgeMs = DEFAULT_TASK_TTL_MS, maxFiles = MAX_CACHED_TASKS } = {}) {
    let removed = 0;
    try {
      if (!fs.existsSync(tasksDir)) return 0;
      const now = Date.now();
      const entries = [];
      for (const f of fs.readdirSync(tasksDir)) {
        if (!f.endsWith(".json")) continue;
        const id = f.slice(0, -5);
        if (taskProcesses.has(id) || activeTaskCancels.has(id)) continue;
        const full = path.join(tasksDir, f);
        try {
          const st = fs.statSync(full);
          entries.push({ id, f, full, mtimeMs: st.mtimeMs });
        } catch {}
      }
      entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (let i = 0; i < entries.length; i++) {
        const item = entries[i];
        if (i >= maxFiles || (now - item.mtimeMs > maxAgeMs)) {
          try {
            fs.rmSync(item.full, { force: true });
            tasks.delete(item.id);
            taskDiskMeta.delete(item.id);
            removed++;
          } catch {}
        }
      }
    } catch {}
    return removed;
  }

  const pendingTaskWrites = new Map();
  let taskWriteScheduled = false;
  function flushAsyncTaskWrites() {
    taskWriteScheduled = false;
    for (const [id, snapshot] of pendingTaskWrites.entries()) {
      pendingTaskWrites.delete(id);
      const file = path.join(tasksDir, `${id}.json`), tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      fs.promises.writeFile(tmp, snapshot, { encoding: "utf8", mode: 0o600 }).then(() => fs.promises.rename(tmp, file)).then(() => fs.promises.stat(file)).then((st) => taskDiskMeta.set(id, { mtimeMs: st.mtimeMs, size: st.size })).catch(() => { try { fs.unlinkSync(tmp); } catch {} });
    }
  }
  function saveTask(task, { sync = false } = {}) {
    tasks.set(task.id, task); pruneTaskCache();
    if (sync) { const file = path.join(tasksDir, `${task.id}.json`); atomicWriteJsonWithRetry(file, task, 0o600); try { const st = fs.statSync(file); taskDiskMeta.set(task.id, { mtimeMs: st.mtimeMs, size: st.size }); } catch {} return; }
    pendingTaskWrites.set(task.id, JSON.stringify(task, null, 2));
    if (!taskWriteScheduled) { taskWriteScheduled = true; queueMicrotask(flushAsyncTaskWrites); }
  }

  function reconcileTaskIfDead(task) {
    if (!task || task.status !== "running") return task;
    if (taskProcesses.has(task.id) || activeTaskCancels.has(task.id)) return task;
    const file = path.join(tasksDir, `${task.id}.json`);
    try {
      if (fs.existsSync(file)) {
        const disk = JSON.parse(fs.readFileSync(file, "utf8"));
        if (disk && disk.status !== "running") {
          tasks.set(task.id, disk);
          return disk;
        }
        if (disk) task = disk;
      }
    } catch {}
    if (task.pid && isPidAlive(task.pid)) return task;
    task.status = "orphaned";
    task.finishedAt = task.finishedAt || new Date().toISOString();
    try {
      saveTask(task);
    } catch {}
    return task;
  }

  function loadTask(taskId) {
    if (!isValidTaskId(taskId)) return null;
    if (tasks.has(taskId) && (taskProcesses.has(taskId) || activeTaskCancels.has(taskId))) {
      return reconcileTaskIfDead(tasks.get(taskId));
    }
    const file = path.join(tasksDir, `${taskId}.json`);
    if (fs.existsSync(file)) {
      try {
        const st = fs.statSync(file);
        const meta = taskDiskMeta.get(taskId);
        if (meta && meta.mtimeMs === st.mtimeMs && meta.size === st.size && tasks.has(taskId)) {
          return reconcileTaskIfDead(tasks.get(taskId));
        }
        const t = JSON.parse(fs.readFileSync(file, "utf8"));
        tasks.set(taskId, t);
        taskDiskMeta.set(taskId, { mtimeMs: st.mtimeMs, size: st.size });
        pruneTaskCache();
        return reconcileTaskIfDead(t);
      } catch {
        return null;
      }
    }
    if (tasks.has(taskId)) return reconcileTaskIfDead(tasks.get(taskId));
    return null;
  }

  function reconcileOrphanedTasks() {
    let fixed = 0;
    try {
      for (const f of fs.readdirSync(tasksDir)) {
        if (!f.endsWith(".json")) continue;
        const full = path.join(tasksDir, f);
        try {
          const t = JSON.parse(fs.readFileSync(full, "utf8"));
          if (t && t.status === "running" && !taskProcesses.has(t.id) && !activeTaskCancels.has(t.id) && !isPidAlive(t.pid)) {
            t.status = "orphaned";
            t.finishedAt = t.finishedAt || new Date().toISOString();
            saveTask(t);
            fixed++;
          }
        } catch {}
      }
    } catch {}
    return fixed;
  }

  function listLiveTasks(limit = 30) {
    const byId = new Map();
    for (const [id, t] of tasks.entries()) {
      if (t) byId.set(id, reconcileTaskIfDead(t));
    }
    try {
      if (fs.existsSync(tasksDir)) {
        const files = fs.readdirSync(tasksDir)
          .filter((f) => f.endsWith(".json"))
          .map((f) => {
            const full = path.join(tasksDir, f);
            let mtimeMs = 0;
            let size = 0;
            try {
              const st = fs.statSync(full);
              mtimeMs = st.mtimeMs;
              size = st.size;
            } catch {}
            return { f, id: f.slice(0, -5), full, mtimeMs, size };
          })
          .sort((a, b) => b.mtimeMs - a.mtimeMs)
          .slice(0, Math.max(limit * 2, 40));

        for (const item of files) {
          if (byId.has(item.id)) continue;
          try {
            const meta = taskDiskMeta.get(item.id);
            let parsed;
            if (meta && meta.mtimeMs === item.mtimeMs && meta.size === item.size && tasks.has(item.id)) {
              parsed = tasks.get(item.id);
            } else {
              parsed = JSON.parse(fs.readFileSync(item.full, "utf8"));
              if (parsed && parsed.id) {
                tasks.set(item.id, parsed);
                taskDiskMeta.set(item.id, { mtimeMs: item.mtimeMs, size: item.size });
                pruneTaskCache();
              }
            }
            if (parsed && parsed.id) byId.set(parsed.id, reconcileTaskIfDead(parsed));
          } catch {}
        }
      }
    } catch {}
    const now = Date.now();
    return [...byId.values()]
      .sort((a, b) => String(b.startedAt || "").localeCompare(String(a.startedAt || "")))
      .slice(0, limit)
      .map((t) => {
        const startMs = t.startedAt ? Date.parse(t.startedAt) : now;
        const endMs = t.finishedAt ? Date.parse(t.finishedAt) : now;
        const prefix = String(t.id || "").split("_")[0] || "";
        return {
          id: t.id,
          status: t.status || "unknown",
          requestedBy: t.requestedBy || "local",
          requestedTool: t.requestedTool || prefix || "task",
          target: t.target || inferTaskTarget(prefix, t.label, ""),
          label: t.label || t.id,
          cwd: t.cwd || "",
          pid: t.pid || null,
          startedAt: t.startedAt || null,
          finishedAt: t.finishedAt || null,
          elapsedMs: Math.max(0, (Number.isFinite(endMs) ? endMs : now) - (Number.isFinite(startMs) ? startMs : now)),
          exitCode: t.exitCode ?? null,
          stdoutTail: String(t.stdoutTail || "").slice(-600),
          stderrTail: String(t.stderrTail || "").slice(-400)
        };
      });
  }

  async function cancelLiveTask(taskId) {
    if (!isValidTaskId(taskId)) return { ok: false, error: "Invalid taskId" };
    let t = loadTask(taskId);
    if (!t) return { ok: false, error: "Task not found" };
    if (t.status !== "running") {
      return { ok: false, error: `Task is not running (status: ${t.status})` };
    }
    const cancelFn = activeTaskCancels.get(taskId);
    const child = taskProcesses.get(taskId);
    try {
      let killed = false;
      if (typeof cancelFn === "function") {
        const res = await cancelFn();
        killed = Boolean(res?.killed || res?.requested);
        if (res?.requested) {
          const deadline = Date.now() + 3500;
          while (t.status === "running" && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 50));
            const refreshed = loadTask(taskId);
            if (refreshed) t = refreshed;
          }
        }
      } else if (child && child.pid && child.exitCode === null && child.signalCode === null) {
        killed = await killProcessTree(child.pid, child);
        try { child.stdin?.destroy(); child.stdout?.destroy(); child.stderr?.destroy(); } catch {}
        const deadline = Date.now() + 2000;
        while (t.status === "running" && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 50));
          const refreshed = loadTask(taskId);
          if (refreshed) t = refreshed;
        }
      } else {
        return { ok: false, error: "This Hub instance does not own the running process; cancellation skipped to avoid PID reuse hazards." };
      }
      const confirmed = t.status === "cancelled";
      return { ok: confirmed, id: taskId, pid: child?.pid || t.pid || null, status: t.status, killed: confirmed && killed };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  function appendTaskOutput(task, stream, chunkStr) {
    const cfg = getConfig();
    const maxChars = Number(cfg?.maxOutputChars) > 0 ? Number(cfg.maxOutputChars) : 32000;
    if (stream === "stdout") {
      task.stdoutTotalChars = (task.stdoutTotalChars || 0) + chunkStr.length;
      const next = (task.stdoutTail || "") + chunkStr;
      task.stdoutTail = next.length > maxChars ? next.slice(-maxChars) : next;
    } else {
      task.stderrTotalChars = (task.stderrTotalChars || 0) + chunkStr.length;
      const next = (task.stderrTail || "") + chunkStr;
      task.stderrTail = next.length > maxChars ? next.slice(-maxChars) : next;
    }
  }

  function spawnAsyncJob({
    prefix,
    exe,
    args,
    cwd,
    label,
    shell = false,
    env,
    replaceEnv = false,
    timeoutMs = 0,
    allowStdin,
    onFinish
  }) {
    const cfg = getConfig();
    const maxConcurrent = Number(cfg?.maxConcurrentTasks) > 0
      ? Math.min(64, Math.floor(Number(cfg.maxConcurrentTasks)))
      : DEFAULT_MAX_CONCURRENT_TASKS;
    if (taskProcesses.size >= maxConcurrent) {
      throw new Error(`Max concurrent async tasks limit reached (${maxConcurrent}). Wait for or cancel an active task via list_tasks/manage_task first.`);
    }

    const taskId = `${prefix}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const callStore = typeof getCallStore === "function" ? getCallStore() : null;
    const taskStartedMs = Date.now();
    const task = {
      id: taskId,
      status: "running",
      pid: null,
      cwd,
      label,
      requestedBy: callStore?.clientId || "local",
      requestedPrincipal: callStore?.principal || "local",
      requestedTool: callStore?.toolName || prefix,
      target: inferTaskTarget(prefix, label, exe),
      startedAt: new Date(taskStartedMs).toISOString(),
      finishedAt: null,
      exitCode: null,
      stdoutTail: "",
      stderrTail: "",
      stdoutTotalChars: 0,
      stderrTotalChars: 0
    };
    saveTask(task);
    emitLiveEvent?.("task_update", {
      id: taskId,
      taskId,
      status: "running",
      requestedBy: task.requestedBy,
      target: task.target,
      label,
      pid: null,
      elapsedMs: 0,
      exitCode: null,
      stdoutTail: "",
      stderrTail: ""
    });

    const effectiveAllowStdin = typeof allowStdin === "boolean" ? allowStdin : prefix === "sh";
    const resolvedSpawn = shell ? { exe, args, extraEnv: null } : resolveWindowsSpawn(exe, args);
    const baseEnv = replaceEnv ? (env || { ...process.env }) : buildEnrichedChildEnv({ cwd, baseEnv: process.env, extraEnv: env || {} });
    const spawnEnv = resolvedSpawn.extraEnv ? { ...baseEnv, ...resolvedSpawn.extraEnv } : baseEnv;

    const child = spawn(resolvedSpawn.exe, resolvedSpawn.args, {
      cwd,
      shell,
      env: spawnEnv,
      windowsHide: true,
      stdio: [effectiveAllowStdin ? "pipe" : "ignore", "pipe", "pipe"]
    });
    if (child.stdin) {
      child.stdin.on("error", () => {});
    }

    task.pid = child.pid || null;
    taskProcesses.set(taskId, child);
    saveTask(task);

    let timeoutTimer = null;
    let exitGraceTimer = null;
    let tailEmitTimer = null;
    let lastTailEmitMs = 0;
    let finishNotified = false;
    const emitTaskTailNow = () => {
      lastTailEmitMs = Date.now();
      const shieldOn = getConfig()?.secretShield !== false;
      emitLiveEvent?.("task_tail", {
        id: taskId,
        status: task.status,
        stdoutTail: extractTailLines(task.stdoutTail, 2, 240, shieldOn),
        stderrTail: extractTailLines(task.stderrTail, 2, 200, shieldOn),
        elapsedMs: Math.max(0, Date.now() - taskStartedMs)
      });
    };
    const scheduleTaskTailEmit = () => {
      if (finishNotified || typeof emitLiveEvent !== "function") return;
      const now = Date.now();
      const elapsed = now - lastTailEmitMs;
      if (elapsed >= LIVE_THROTTLE_MS) {
        if (tailEmitTimer) { clearTimeout(tailEmitTimer); tailEmitTimer = null; }
        emitTaskTailNow();
      } else if (!tailEmitTimer) {
        tailEmitTimer = setTimeout(() => {
          tailEmitTimer = null;
          if (!finishNotified) emitTaskTailNow();
        }, LIVE_THROTTLE_MS - elapsed);
        if (typeof tailEmitTimer.unref === "function") tailEmitTimer.unref();
      }
    };
    const destroyPipes = () => {
      try { child.stdin?.destroy(); } catch {}
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
    };
    const notifyFinish = ({ keepTracking = false } = {}) => {
      if (finishNotified) return;
      finishNotified = true;
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = null; }
      if (exitGraceTimer) { clearTimeout(exitGraceTimer); exitGraceTimer = null; }
      if (tailEmitTimer) { clearTimeout(tailEmitTimer); tailEmitTimer = null; }
      if (!keepTracking) {
        taskProcesses.delete(taskId);
        activeTaskCancels.delete(taskId);
      }
      const shieldOn = getConfig()?.secretShield !== false;
      emitLiveEvent?.("task_update", {
        id: taskId,
        taskId,
        status: task.status,
        target: task.target,
        label: task.label,
        pid: task.pid,
        elapsedMs: Math.max(0, Date.now() - taskStartedMs),
        exitCode: task.exitCode,
        stdoutTail: extractTailLines(task.stdoutTail, 2, 240, shieldOn),
        stderrTail: extractTailLines(task.stderrTail, 2, 200, shieldOn)
      });
      if (typeof onFinish === "function") {
        try { onFinish(task); } catch {}
      }
    };

    let cancelRequested = false;
    activeTaskCancels.set(taskId, async () => {
      if (cancelRequested) return { requested: true, killed: false };
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return { requested: false, killed: false };
      cancelRequested = true;
      const sent = await killProcessTree(child.pid, child);
      if (!sent) {
        cancelRequested = false;
        task.cancelFailed = true;
        saveTask(task);
        return { requested: false, killed: false };
      }
      destroyPipes();
      return { requested: true, killed: true };
    });

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timeoutTimer = null;
        if (task.status !== "running") return;
        task.status = "timeout";
        task.timedOut = true;
        task.finishedAt = new Date().toISOString();
        appendTaskOutput(task, "stderr", `\n[Timed out after ${Math.round(timeoutMs / 1000)}s; terminating process tree]`);
        saveTask(task);
        killProcessTree(child.pid, child).then((confirmed) => {
          destroyPipes();
          const stillAlive = !confirmed && Boolean(child.pid && isPidAlive(child.pid));
          if (stillAlive) {
            task.cancelFailed = true;
            saveTask(task);
          }
          notifyFinish({ keepTracking: stillAlive });
        }).catch(() => {
          destroyPipes();
          const stillAlive = Boolean(child.pid && isPidAlive(child.pid));
          notifyFinish({ keepTracking: stillAlive });
        });
      }, timeoutMs);
      if (typeof timeoutTimer.unref === "function") timeoutTimer.unref();
    }

    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      appendTaskOutput(task, "stdout", chunk);
      scheduleTaskTailEmit();
    });
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      appendTaskOutput(task, "stderr", chunk);
      scheduleTaskTailEmit();
    });
    child.on("error", (err) => {
      if (task.status === "running") {
        task.status = "failed";
        task.finishedAt = new Date().toISOString();
      }
      appendTaskOutput(task, "stderr", `\nSpawn error: ${err.message}`);
      saveTask(task);
      notifyFinish();
    });
    child.once("exit", (code) => {
      if (task.exitCode === null) task.exitCode = code;
      exitGraceTimer = setTimeout(() => {
        exitGraceTimer = null;
        if (finishNotified) return;
        destroyPipes();
        if (task.status === "running") {
          task.status = cancelRequested ? "cancelled" : code === 0 ? "done" : "failed";
          task.finishedAt = new Date().toISOString();
          saveTask(task);
        }
        notifyFinish();
      }, 500);
      if (typeof exitGraceTimer.unref === "function") exitGraceTimer.unref();
    });
    child.on("close", (code) => {
      if (task.exitCode === null) task.exitCode = code;
      if (task.status === "running") {
        task.status = cancelRequested ? "cancelled" : code === 0 ? "done" : "failed";
        task.finishedAt = new Date().toISOString();
      }
      saveTask(task);
      notifyFinish();
    });

    return task;
  }

  async function runManagedSyncProcess({ exe, args, cwd, env, timeoutMs, maxOutputChars, maxStderrChars = 8000, signal = null, onProgress = null, promoteOnTimeout = false, backgroundLabel = "", backgroundTtlMs = 300_000, onBackgroundFinish = null }) {
    if (signal?.aborted) {
      return {
        exitCode: 130,
        timedOut: false,
        aborted: true,
        isError: true,
        stdout: "",
        stderr: "[Aborted: client disconnected before process launch]"
      };
    }
    const callId = typeof getCallStore === "function" ? getCallStore()?.callId : null;
    const progressSink = typeof onProgress === "function"
      ? onProgress
      : (callId && typeof onCallProgress === "function" ? (tail) => onCallProgress(callId, tail) : null);
    const resolved = resolveWindowsSpawn(exe, args);
    return await new Promise((resolve) => {
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let stdout = "";
      let stdoutHead = "";
      let stdoutTotal = 0;
      let spillStream = null;
      let spillPath = null;
      let spillBytes = 0;
      let spillTruncated = false;
      let spillWriteError = null;
      const MAX_SPILL_BYTES = 50 * 1024 * 1024;
      const headBudget = Math.max(1000, Math.floor(maxOutputChars * 0.4));
      const tailBudget = Math.max(1000, maxOutputChars - headBudget);
      let stderr = "";
      let timer = null;
      let cleanupConfirmed = false;
      let onAbort = null;
      let progressBuf = "";
      let progressTimer = null;
      let lastProgressEmitMs = 0;

      const emitProgressNow = () => {
        if (!progressSink || settled) return;
        lastProgressEmitMs = Date.now();
        const tail = extractTailLines(progressBuf, 2, 160, getConfig()?.secretShield !== false);
        if (tail) {
          try { progressSink(tail); } catch {}
        }
      };
      const noteProgressChunk = (chunk) => {
        if (!progressSink || settled || !chunk) return;
        progressBuf = (progressBuf + chunk).slice(-1024);
        const now = Date.now();
        const elapsed = now - lastProgressEmitMs;
        if (elapsed >= LIVE_THROTTLE_MS) {
          if (progressTimer) { clearTimeout(progressTimer); progressTimer = null; }
          emitProgressNow();
        } else if (!progressTimer) {
          progressTimer = setTimeout(() => {
            progressTimer = null;
            emitProgressNow();
          }, LIVE_THROTTLE_MS - elapsed);
          if (typeof progressTimer.unref === "function") progressTimer.unref();
        }
      };

      const closeSpillStream = () => {
        if (!spillStream) return Promise.resolve();
        const s = spillStream;
        return new Promise((res) => {
          let done = false;
          const fin = () => { if (!done) { done = true; res(); } };
          const t = setTimeout(fin, 1500);
          if (typeof t.unref === "function") t.unref();
          s.once("finish", fin);
          s.once("error", fin);
          try { s.end(); } catch { fin(); }
        });
      };

      const finish = async (exitCode, spawnErr = null) => {
        if (settled) return;
        settled = true;
        if (timer) { clearTimeout(timer); timer = null; }
        if (progressTimer) { clearTimeout(progressTimer); progressTimer = null; }
        if (signal && onAbort) {
          try { signal.removeEventListener("abort", onAbort); } catch {}
          onAbort = null;
        }
        if (spawnErr) {
          stderr = (stderr + `\nSpawn error: ${spawnErr.message}`).slice(-maxStderrChars);
        }
        if (timedOut) {
          stderr = (stderr + `\n[Timed out after ${Math.round(timeoutMs / 1000)}s; process tree terminated]`).slice(-maxStderrChars);
        }
        if (aborted) {
          stderr = (stderr + "\n[Aborted: client disconnected; process tree terminated]").slice(-maxStderrChars);
        }
        await closeSpillStream();
        let finalStdout = stdoutHead + stdout;
        if (stdoutTotal > maxOutputChars) {
          const omitted = stdoutTotal - stdoutHead.length - stdout.length;
          let spillNote = "";
          if (spillPath) {
            if (spillWriteError) {
              spillNote = `; spill write failed (${spillWriteError}) at ${spillPath}`;
            } else if (spillTruncated) {
              spillNote = `; partial spill (50MB cap) saved to ${spillPath}`;
            } else {
              spillNote = `; full output saved to ${spillPath}`;
            }
          }
          const headLead = stdoutHead.trimStart()[0];
          let jsonDistilled = null;
          if (spillPath && !spillWriteError && !spillTruncated && stdoutTotal <= 4 * 1024 * 1024 && (headLead === "{" || headLead === "[")) {
            try {
              jsonDistilled = tryDistillOversizedJsonPayload(fs.readFileSync(spillPath, "utf8"), { spillPath });
            } catch {}
          }
          finalStdout = jsonDistilled || `${stdoutHead}\n... [${Math.max(0, omitted)} chars omitted from middle (total ${stdoutTotal})${spillNote}] ...\n${stdout}`;
        }
        const finalStderr = IS_WIN ? stripPowershellClixml(stderr) : stderr;
        resolve({
          exitCode: aborted ? 130 : (timedOut ? 124 : (exitCode ?? (spawnErr ? 1 : 0))),
          timedOut,
          ...(aborted ? { aborted: true } : {}),
          ...((timedOut || aborted) ? { cleanupConfirmed: Boolean(cleanupConfirmed) } : {}),
          isError: aborted || timedOut || Boolean(spawnErr) || (exitCode !== 0),
          stdout: finalStdout,
          stderr: finalStderr,
          ...(spillPath ? { spillPath, spillComplete: !spillTruncated && !spillWriteError } : {})
        });
      };

      const enrichedSyncBase = buildEnrichedChildEnv({ cwd, baseEnv: env || process.env });
      const syncEnv = resolved.extraEnv ? { ...enrichedSyncBase, ...resolved.extraEnv } : enrichedSyncBase;
      const child = spawn(resolved.exe, resolved.args, {
        cwd,
        env: syncEnv,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });

      if (signal) {
        onAbort = async () => {
          if (settled) return;
          aborted = true;
          cleanupConfirmed = Boolean(await killProcessTree(child.pid, child));
          try { child.stdout?.destroy(); child.stderr?.destroy(); } catch {}
          finish(130);
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }

      if (timeoutMs > 0) {
        timer = setTimeout(async () => {
          if (settled) return;
          const maxC = Number(getConfig?.()?.maxConcurrentTasks) > 0 ? Math.min(64, Math.floor(Number(getConfig().maxConcurrentTasks))) : DEFAULT_MAX_CONCURRENT_TASKS;
          if (promoteOnTimeout && child.exitCode === null && !child.killed && taskProcesses.size < maxC) {
            settled = true;
            if (progressTimer) { clearTimeout(progressTimer); progressTimer = null; }
            if (signal && onAbort) { try { signal.removeEventListener("abort", onAbort); } catch {} onAbort = null; }
            await closeSpillStream();
            resolve(promoteLiveChildToBackground({ child, exe, args, cwd, timeoutMs, backgroundLabel, backgroundTtlMs, initialStdout: (stdoutHead + stdout).slice(-24000), initialStderr: (IS_WIN ? stripPowershellClixml(stderr) : stderr).slice(-8000), stdoutTotal, stderrLength: stderr.length, getCallStore, saveTask, emitLiveEvent, taskProcesses, killProcessTree, onBackgroundFinish }));
            return;
          }
          timedOut = true;
          cleanupConfirmed = Boolean(await killProcessTree(child.pid, child));
          try { child.stdout?.destroy(); child.stderr?.destroy(); } catch {}
          finish(124);
        }, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
      }

      child.stdout.setEncoding("utf8").on("data", (s) => {
        stdoutTotal += s.length;
        noteProgressChunk(s);
        if (spillStream && !spillWriteError) {
          if (spillBytes < MAX_SPILL_BYTES) {
            spillStream.write(s);
            spillBytes += s.length;
          } else {
            spillTruncated = true;
          }
        }
        if (stdoutHead.length < headBudget) {
          const take = s.slice(0, headBudget - stdoutHead.length);
          stdoutHead += take;
          const rest = s.slice(take.length);
          if (rest) stdout += rest;
        } else {
          stdout += s;
        }
        if (stdoutHead.length + stdout.length > maxOutputChars) {
          if (!spillStream && !spillWriteError) {
            try {
              fs.mkdirSync(spillDir, { recursive: true });
              spillPath = path.join(spillDir, `spill_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.log`);
              spillStream = fs.createWriteStream(spillPath, { encoding: "utf8" });
              spillStream.on("error", (err) => {
                spillWriteError = err?.message || "write error";
              });
              spillStream.write(stdoutHead + stdout);
              spillBytes = stdoutHead.length + stdout.length;
            } catch (err) {
              spillWriteError = err?.message || "open error";
              spillStream = null;
              spillPath = null;
            }
          }
          stdout = stdout.slice(-tailBudget);
        }
      });
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        stderr += chunk;
        if (stderr.length > maxStderrChars) stderr = stderr.slice(-maxStderrChars);
        noteProgressChunk(chunk);
      });
      child.on("error", (err) => finish(1, err));
      child.on("close", (code, sig) => {
        if (timedOut || aborted) return;
        if (sig) {
          finish(128, new Error(`Process terminated by signal ${sig}`));
        } else {
          finish(code === null || code === undefined ? 1 : code);
        }
      });
    });
  }

  const {
    detectGeminiCliAuth,
    getDefaultAgyBin,
    getDefaultGeminiCliBin,
    buildAgentRegistry,
    collectLocalSkills,
    launchAntigravityTask,
    launchGeminiCliTask
  } = createAgentLaunchers({
    userHome,
    localAppData,
    getConfig,
    readFreshConfigSafe,
    getEffectiveDefaultWorkspace,
    resolvePathSafe,
    isSensitivePathSafe,
    detectProxyUrl,
    execFileAsync,
    mergeFreshPath,
    resolveExecutablePath,
    spawnAsyncJob,
    getFreshPathAt: () => FRESH_PATH_CACHE.at
  });

  return {
    tasks,
    taskProcesses,
    activeTaskCancels,
    isValidTaskId,
    isPidAlive,
    killProcessTree,
    supportsWindowsSandbox,
    sliceIncremental,
    resolveCmdShimTarget,
    expandAgentArgs,
    getFreshPathDirs,
    refreshFreshPathDirsAsync,
    mergeFreshPath,
    resolveExecutablePath,
    saveTask,
    loadTask,
    reconcileTaskIfDead,
    reconcileOrphanedTasks,
    pruneOldTaskFiles,
    listLiveTasks,
    cancelLiveTask,
    spawnAsyncJob,
    runManagedSyncProcess,
    buildAgentRegistry,
    collectLocalSkills,
    launchAntigravityTask,
    launchGeminiCliTask
  };
}
