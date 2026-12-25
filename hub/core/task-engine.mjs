import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { sanitizeChildEnv, redactSecrets } from "../security-core.mjs";
import { stripPowershellClixml } from "../lib/exec-utils.mjs";
import { atomicWriteJsonWithRetry } from "./config-store.mjs";
import { collectLocalSkills as collectLocalSkillsCore } from "../lib/local-skills.mjs";
import {
  extractTailLines,
  inferTaskTarget,
  isValidTaskId,
  isPidAlive,
  supportsWindowsSandbox,
  resolveWindowsSpawn,
  resolveAgyEffort,
  sliceIncremental,
  resolveCmdShimTarget,
  expandAgentArgs,
  resolveGlobCandidate
} from "./task-utils.mjs";

export {
  inferTaskTarget,
  isValidTaskId,
  isPidAlive,
  supportsWindowsSandbox,
  resolveWindowsSpawn,
  resolveAgyEffort,
  sliceIncremental,
  resolveCmdShimTarget,
  expandAgentArgs
} from "./task-utils.mjs";
export { estimateTextTokens, estimateMcpCallTokens, createLiveTelemetry } from "./live-telemetry.mjs";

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

  function saveTask(task) {
    tasks.set(task.id, task);
    pruneTaskCache();
    const file = path.join(tasksDir, `${task.id}.json`);
    atomicWriteJsonWithRetry(file, task, 0o600);
    try {
      const st = fs.statSync(file);
      taskDiskMeta.set(task.id, { mtimeMs: st.mtimeMs, size: st.size });
    } catch {}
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
            fs.writeFileSync(full, JSON.stringify(t, null, 2), "utf8");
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
    const baseEnv = replaceEnv ? (env || { ...process.env }) : (env ? { ...process.env, ...env } : process.env);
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

  async function runManagedSyncProcess({ exe, args, cwd, env, timeoutMs, maxOutputChars, maxStderrChars = 8000, signal = null, onProgress = null }) {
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
          finalStdout = `${stdoutHead}\n... [${Math.max(0, omitted)} chars omitted from middle (total ${stdoutTotal})${spillNote}] ...\n${stdout}`;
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

      const syncEnv = resolved.extraEnv ? { ...(env || process.env), ...resolved.extraEnv } : (env || process.env);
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

  function detectGeminiCliAuth(cfg = getConfig()) {
    const rawMode = String(cfg.geminiCliAuthMode || process.env.GEMINI_CLI_AUTH_MODE || "auto").trim().toLowerCase();
    const mode = ["auto", "oauth", "api_key"].includes(rawMode) ? rawMode : "auto";
    const oauthCredsPath = userHome ? path.join(userHome, ".gemini", "oauth_creds.json") : "";
    const settingsPath = userHome ? path.join(userHome, ".gemini", "settings.json") : "";
    const hasOauthCreds = Boolean(oauthCredsPath) && fs.existsSync(oauthCredsPath);
    let selectedType = "";
    try {
      if (settingsPath && fs.existsSync(settingsPath)) {
        const s = JSON.parse(fs.readFileSync(settingsPath, "utf8").replace(/^\uFEFF/, ""));
        selectedType = String(s?.security?.auth?.selectedType || "").trim().toLowerCase();
      }
    } catch {}
    const explicitCliKey = String(cfg.geminiCliApiKey || process.env.GEMINI_CLI_API_KEY || "").trim();
    const fallbackKey = String(cfg.geminiApiKey || process.env.GEMINI_API_KEY || "").trim();
    const apiKey = explicitCliKey || fallbackKey;

    if (mode === "oauth") {
      return { ok: true, authMode: "oauth", apiKey: "", hasOauthCreds, selectedType };
    }
    if (mode === "api_key") {
      if (!apiKey) {
        return {
          ok: false,
          authMode: "api_key",
          error: "geminiCliAuthMode is 'api_key' but GEMINI_CLI_API_KEY / GEMINI_API_KEY is not configured in config.json or environment variables."
        };
      }
      return { ok: true, authMode: "api_key", apiKey, hasOauthCreds, selectedType };
    }
    if (selectedType === "oauth-personal" || (hasOauthCreds && !explicitCliKey && selectedType !== "gemini-api-key")) {
      return { ok: true, authMode: "oauth", apiKey: "", hasOauthCreds, selectedType };
    }
    if (apiKey) {
      return { ok: true, authMode: "api_key", apiKey, hasOauthCreds, selectedType };
    }
    if (hasOauthCreds) {
      return { ok: true, authMode: "oauth", apiKey: "", hasOauthCreds, selectedType };
    }
    return {
      ok: false,
      authMode: "none",
      error: "Gemini CLI has neither Google OAuth credentials (~/.gemini/oauth_creds.json) nor GEMINI_CLI_API_KEY / GEMINI_API_KEY configured. Either run 'gemini' once in a terminal to sign in with Google OAuth (free high quota), or configure geminiCliApiKey / GEMINI_API_KEY."
    };
  }

  const BUILTIN_AGENT_PRESETS = {
    agy: {
      label: "Antigravity CLI",
      description: "Google Antigravity local CLI agent (agy.exe) for complex coding, GUI & multi-step workflows.",
      commandCandidates: [path.join(localAppData, "agy", "bin", "agy.exe"), "agy.exe", "agy"],
      builtinRunner: "agy",
      defaultEnabledLegacy: true,
      timeoutSec: 600
    },
    gemini: {
      label: "Gemini CLI",
      description: "Official @google/gemini-cli for repo inspection, docs, scripts & coding (supports Google OAuth or API key).",
      commandCandidates: ["gemini.cmd", "gemini"],
      builtinRunner: "gemini",
      defaultEnabledLegacy: true,
      timeoutSec: 180
    },
    claude: {
      label: "Claude Code CLI",
      description: "Anthropic Claude Code CLI (claude -p) for autonomous multi-file coding, debugging & refactoring.",
      commandCandidates: ["claude.cmd", "claude.exe", "claude"],
      args: ["-p", "{{prompt}}", "--output-format", "text", "--dangerously-skip-permissions", "--no-session-persistence"],
      modelFlag: "--model",
      timeoutSec: 300
    },
    codex: {
      label: "OpenAI Codex CLI",
      description: "OpenAI Codex CLI (codex exec) for autonomous coding and repository tasks.",
      commandCandidates: ["codex.cmd", "codex.exe", "codex"],
      globCandidates: [path.join(localAppData, "OpenAI", "Codex", "bin", "*", "codex.exe")],
      args: ["exec", "--skip-git-repo-check", "{{prompt}}"],
      modelFlag: "--model",
      timeoutSec: 300
    },
    cline: {
      label: "Cline CLI",
      description: "Cline terminal coding agent (cline -y) for automated code edits and checks.",
      commandCandidates: ["cline-cli.exe", "cline.cmd", "cline"],
      args: ["-y", "{{prompt}}"],
      modelFlag: "--model",
      timeoutSec: 300
    },
    opencode: {
      label: "OpenCode CLI",
      description: "OpenCode CLI (opencode run) for multi-provider autonomous coding.",
      commandCandidates: ["opencode.cmd", "opencode.exe", "opencode"],
      args: ["run", "{{prompt}}"],
      modelFlag: "--model",
      timeoutSec: 300
    },
    aider: {
      label: "Aider CLI",
      description: "Aider git-aware coding CLI (aider --yes-always --message) for targeted code changes.",
      commandCandidates: ["aider.exe", "aider"],
      args: ["--yes-always", "--no-auto-commits", "--message", "{{prompt}}"],
      modelFlag: "--model",
      timeoutSec: 300
    },
    dsh: {
      label: "DSH Headless CLI",
      description: "DeepSeek Harness headless CLI (dsh headless) for local autonomous tasks.",
      commandCandidates: ["dsh.cmd", "dsh.exe", "dsh"],
      args: ["headless", "{{prompt}}"],
      modelFlag: "",
      timeoutSec: 300
    }
  };

  function getDefaultAgyBin() {
    return getConfig()?.agyPath || path.join(localAppData, "agy", "bin", "agy.exe");
  }

  function getDefaultGeminiCliBin() {
    return getConfig()?.geminiCliPath || "gemini.cmd";
  }

  let AGENT_REGISTRY_CACHE = { key: "", at: 0, entries: null };
  const AGENT_REGISTRY_TTL_MS = 60_000;

  function buildAgentRegistry() {
    const liveCfg = readFreshConfigSafe();
    const hasExplicitAgentsBlock = Object.prototype.hasOwnProperty.call(liveCfg || {}, "agents");
    const cacheKey = `${hasExplicitAgentsBlock ? "1" : "0"}|${JSON.stringify(liveCfg.agents || {})}|${liveCfg.agyPath || ""}|${liveCfg.agyStandardModel || ""}|${liveCfg.geminiCliPath || ""}|${liveCfg.geminiCliDefaultModel || ""}|${process.env.PATH || process.env.Path || ""}|${FRESH_PATH_CACHE.at}`;
    if (AGENT_REGISTRY_CACHE.entries && AGENT_REGISTRY_CACHE.key === cacheKey && (Date.now() - AGENT_REGISTRY_CACHE.at) < AGENT_REGISTRY_TTL_MS) {
      return { liveCfg, entries: AGENT_REGISTRY_CACHE.entries };
    }
    const userAgents = (liveCfg.agents && typeof liveCfg.agents === "object" && !Array.isArray(liveCfg.agents))
      ? liveCfg.agents
      : {};
    const entries = {};

    for (const [id, preset] of Object.entries(BUILTIN_AGENT_PRESETS)) {
      const ov = (userAgents[id] && typeof userAgents[id] === "object") ? userAgents[id] : {};
      const legacyPath = id === "agy"
        ? (liveCfg.agyPath || getDefaultAgyBin())
        : (id === "gemini" ? (liveCfg.geminiCliPath || getDefaultGeminiCliBin()) : "");
      const configuredCmd = String(ov.command || legacyPath || "").trim();
      const candidates = configuredCmd
        ? [configuredCmd, ...preset.commandCandidates.filter((c) => c !== configuredCmd)]
        : preset.commandCandidates;
      let resolvedCommand = null;
      for (const c of candidates) {
        const hit = resolveExecutablePath(c);
        if (hit) {
          resolvedCommand = hit;
          break;
        }
      }
      if (!resolvedCommand && Array.isArray(preset.globCandidates)) {
        resolvedCommand = resolveGlobCandidate(preset.globCandidates);
      }
      const enabled = typeof ov.enabled === "boolean"
        ? ov.enabled
        : (!hasExplicitAgentsBlock && Boolean(preset.defaultEnabledLegacy));
      const defaultModel = String(
        ov.defaultModel ??
        (id === "agy" ? (liveCfg.agyStandardModel || "") : id === "gemini" ? (liveCfg.geminiCliDefaultModel || "") : "")
      ).trim();
      entries[id] = {
        id,
        custom: false,
        enabled,
        installed: Boolean(resolvedCommand),
        label: String(ov.label || preset.label),
        description: String(ov.description || preset.description),
        command: configuredCmd || preset.commandCandidates[0],
        resolvedCommand,
        builtinRunner: Array.isArray(ov.args) ? null : (preset.builtinRunner || null),
        args: Array.isArray(ov.args) ? ov.args.map(String) : (preset.args ? [...preset.args] : []),
        modelFlag: typeof ov.modelFlag === "string" ? ov.modelFlag : (preset.modelFlag || ""),
        defaultModel,
        extraArgs: Array.isArray(ov.extraArgs) ? ov.extraArgs.map(String) : [],
        allowExtraArgs: Boolean(ov.allowExtraArgs),
        env: (ov.env && typeof ov.env === "object") ? ov.env : {},
        stripEnv: Array.isArray(ov.stripEnv) ? ov.stripEnv.map(String) : [],
        injectProxy: ov.injectProxy !== false,
        timeoutSec: Number(ov.timeoutSec) > 0 ? Number(ov.timeoutSec) : (preset.timeoutSec || 300)
      };
    }

    for (const [id, rawOv] of Object.entries(userAgents)) {
      if (entries[id] || !rawOv || typeof rawOv !== "object") continue;
      const safeId = String(id).trim();
      if (!/^[a-zA-Z0-9._-]{1,40}$/.test(safeId)) continue;
      const configuredCmd = String(rawOv.command || "").trim();
      const resolvedCommand = configuredCmd ? resolveExecutablePath(configuredCmd) : null;
      entries[safeId] = {
        id: safeId,
        custom: true,
        enabled: rawOv.enabled !== false,
        installed: Boolean(resolvedCommand),
        label: String(rawOv.label || safeId),
        description: String(rawOv.description || "User-configured custom CLI agent."),
        command: configuredCmd,
        resolvedCommand,
        builtinRunner: null,
        args: Array.isArray(rawOv.args) ? rawOv.args.map(String) : ["{{prompt}}"],
        modelFlag: typeof rawOv.modelFlag === "string" ? rawOv.modelFlag : "",
        defaultModel: String(rawOv.defaultModel || "").trim(),
        extraArgs: Array.isArray(rawOv.extraArgs) ? rawOv.extraArgs.map(String) : [],
        allowExtraArgs: Boolean(rawOv.allowExtraArgs),
        env: (rawOv.env && typeof rawOv.env === "object") ? rawOv.env : {},
        stripEnv: Array.isArray(rawOv.stripEnv) ? rawOv.stripEnv.map(String) : [],
        injectProxy: rawOv.injectProxy !== false,
        timeoutSec: Number(rawOv.timeoutSec) > 0 ? Number(rawOv.timeoutSec) : 300
      };
    }

    AGENT_REGISTRY_CACHE = { key: cacheKey, at: Date.now(), entries };
    return { liveCfg, entries };
  }

  function collectLocalSkills(liveCfg = getConfig()) {
    return collectLocalSkillsCore({ liveCfg, userHome, isSensitivePathSafe });
  }

  async function launchAntigravityTask({ prompt, workspaceDir, tier = "standard", model, mode, effort, fullPermissions = true, conversationId, timeoutSec = 600, liveCfg = readFreshConfigSafe(), agyBinOverride = "", envOverride = null }) {
    const resolvedDir = resolvePathSafe(workspaceDir || getEffectiveDefaultWorkspace());
    const tierModel = tier === "heavy" ? (liveCfg.agyHeavyModel || "") : (liveCfg.agyStandardModel || "");
    const resolvedModel = (model && model.trim()) || (tierModel && tierModel.trim()) || "";
    const sandboxOk = supportsWindowsSandbox();
    const reqMode = mode || (sandboxOk ? "auto" : "accept-edits");
    const effectiveMode = reqMode === "auto" && !sandboxOk ? "accept-edits" : reqMode;
    const modeNote = reqMode === "auto" && !sandboxOk
      ? "Auto-switched --mode auto to accept-edits because current Windows build (<26100) does not support Antigravity sandboxing."
      : null;
    const effortDecision = resolveAgyEffort(resolvedModel, effort);

    const agyBin = resolveExecutablePath(agyBinOverride || liveCfg.agyPath || getDefaultAgyBin());
    if (!agyBin) {
      return { content: [{ type: "text", text: `agy.exe not found at ${agyBinOverride || liveCfg.agyPath || getDefaultAgyBin()}` }], isError: true };
    }

    const args = ["-p", prompt];
    if (resolvedModel) args.push("--model", resolvedModel);
    args.push("--mode", effectiveMode);
    if (effortDecision.passEffort && effortDecision.effectiveEffort) {
      args.push("--effort", effortDecision.effectiveEffort);
    }
    args.push("--output-format", "text", "--add-dir", resolvedDir);
    if (fullPermissions) args.push("--dangerously-skip-permissions");
    if (conversationId) args.push("--resume", conversationId);

    const proxy = await detectProxyUrl();
    const agyEnvOverride = envOverride || liveCfg.agents?.agy?.env || {};
    const childEnv = sanitizeChildEnv({
      ...(proxy && !process.env.HTTPS_PROXY ? { HTTPS_PROXY: proxy } : {}),
      ...(proxy && !process.env.HTTP_PROXY ? { HTTP_PROXY: proxy } : {}),
      ...Object.fromEntries(Object.entries(agyEnvOverride).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]))
    });

    const task = spawnAsyncJob({
      prefix: "agy",
      exe: agyBin,
      args,
      cwd: resolvedDir,
      label: `[${resolvedModel || "default"}] ${prompt.slice(0, 90)}`,
      env: childEnv,
      replaceEnv: true,
      timeoutMs: timeoutSec * 1000
    });
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          taskId: task.id,
          agent: "agy",
          status: "running",
          tier,
          model: resolvedModel || "(agy default)",
          mode: effectiveMode,
          effort: effortDecision.effectiveEffort,
          effortPassedAsFlag: effortDecision.passEffort,
          ...(modeNote ? { modeNote } : {}),
          ...(effortDecision.note ? { effortNote: effortDecision.note } : {}),
          timeoutSec,
          workspaceDir: resolvedDir,
          tip: "Call wait_task(taskId) or get_task_status(taskId) to inspect progress/output."
        })
      }]
    };
  }

  async function launchGeminiCliTask({ prompt, workspaceDir, model, timeoutSec = 180, liveCfg = readFreshConfigSafe(), binOverride = "", envOverride = null }) {
    const resolvedDir = resolvePathSafe(workspaceDir || getEffectiveDefaultWorkspace());
    const resolvedModel = (model && model.trim()) || (liveCfg.geminiCliDefaultModel && String(liveCfg.geminiCliDefaultModel).trim()) || "";
    const auth = detectGeminiCliAuth(liveCfg);
    if (!auth.ok) {
      return { content: [{ type: "text", text: auth.error }], isError: true };
    }

    const configuredBin = binOverride || liveCfg.geminiCliPath || getDefaultGeminiCliBin();
    const resolvedBin = resolveExecutablePath(configuredBin);
    if (!resolvedBin) {
      return {
        content: [{ type: "text", text: `Gemini CLI binary not found (${configuredBin}). Install with 'npm i -g @google/gemini-cli' or set geminiCliPath in config.json.` }],
        isError: true
      };
    }

    const target = resolveCmdShimTarget(resolvedBin, [
      path.join("..", "@google", "gemini-cli", "bundle", "gemini.js"),
      path.join("node_modules", "@google", "gemini-cli", "bundle", "gemini.js")
    ]);
    const cliArgs = ["--skip-trust", "-y"];
    if (resolvedModel) cliArgs.push("-m", resolvedModel);
    cliArgs.push("-p", prompt);

    const proxy = await detectProxyUrl();
    const childEnv = sanitizeChildEnv({
      ...(proxy && !process.env.HTTPS_PROXY ? { HTTPS_PROXY: proxy } : {}),
      ...(proxy && !process.env.HTTP_PROXY ? { HTTP_PROXY: proxy } : {}),
      ...Object.fromEntries(Object.entries(envOverride || liveCfg.agents?.gemini?.env || {}).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]))
    });
    const pk = Object.keys(childEnv).find((k) => k.toLowerCase() === "path") || "PATH";
    childEnv[pk] = mergeFreshPath(childEnv[pk] || "");
    if (auth.authMode === "oauth") {
      delete childEnv.GEMINI_API_KEY;
      delete childEnv.GEMINI_CLI_API_KEY;
    } else if (auth.apiKey) {
      childEnv.GEMINI_API_KEY = auth.apiKey;
    }

    const task = spawnAsyncJob({
      prefix: "gcli",
      exe: target.exe,
      args: [...target.argsPrefix, ...cliArgs],
      cwd: resolvedDir,
      label: `[gcli:${resolvedModel || "default"}] ${prompt.slice(0, 90)}`,
      shell: false,
      env: childEnv,
      replaceEnv: true,
      timeoutMs: timeoutSec * 1000
    });
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          taskId: task.id,
          agent: "gemini",
          status: "running",
          authMode: auth.authMode,
          model: resolvedModel || "(cli default)",
          ...(resolvedModel || auth.authMode === "oauth" ? {} : { modelTip: "Set geminiCliDefaultModel in config.json (e.g. 'gemini-3.5-flash-lite') if older gemini-cli defaults fail with 404." }),
          timeoutSec,
          unwrappedMode: target.unwrapped,
          useBundle: target.unwrapped.startsWith("node"),
          workspaceDir: resolvedDir
        })
      }]
    };
  }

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
