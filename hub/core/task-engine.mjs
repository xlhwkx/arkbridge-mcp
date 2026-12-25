import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { sanitizeChildEnv, redactSecrets } from "../security-core.mjs";
import { stripPowershellClixml } from "../lib/exec-utils.mjs";
import { atomicWriteJsonWithRetry, resolveEffectiveAuthMode } from "./config-store.mjs";
import { ALL_TOOL_GROUP_NAMES, TOOL_GROUPS, normalizeToolGroups } from "../tools/tool-groups.mjs";
import { collectLocalSkills as collectLocalSkillsCore } from "../lib/local-skills.mjs";

const IS_WIN = process.platform === "win32";
const MAX_CACHED_TASKS = 200;
const EXEC_RESOLVE_CACHE_MAX = 256;
const DEFAULT_MAX_CONCURRENT_TASKS = 12;
const DEFAULT_TASK_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const LIVE_THROTTLE_MS = 250;

function extractTailLines(rawText, maxLines = 2, maxChars = 160, shieldEnabled = true) {
  const s = String(rawText || "");
  if (!s) return "";
  const lines = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return "";
  const picked = lines.slice(-maxLines).join("\n");
  const safe = redactSecrets(picked, { enabled: shieldEnabled }).text;
  return safe.length > maxChars ? safe.slice(0, maxChars - 1) + "…" : safe;
}

export function inferTaskTarget(prefix, label, exe) {
  const lbl = String(label || "");
  if (prefix === "agy" || lbl.startsWith("Antigravity")) return "agy";
  if (prefix === "gemini" || lbl.startsWith("Gemini CLI")) return "gemini";
  if (prefix === "agent") {
    const m = lbl.match(/^(?:Agent\s+)?([a-z0-9_-]+)/i);
    if (m) return m[1].toLowerCase();
  }
  if (prefix === "sh") return "shell";
  if (prefix === "script") return "script";
  if (prefix) return String(prefix).toLowerCase();
  return path.basename(String(exe || "process"));
}

export function isValidTaskId(taskId) {
  return typeof taskId === "string" && /^[a-zA-Z0-9_-]{3,80}$/.test(taskId);
}

export function isPidAlive(pid) {
  if (!pid || typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function supportsWindowsSandbox() {
  if (!IS_WIN) return true;
  const parts = os.release().split(".").map((n) => parseInt(n, 10) || 0);
  // Antigravity --mode auto sandboxing requires Windows 11 24H2 (build 26100+)
  return (parts[0] || 0) > 10 || (parts[2] || 0) >= 26100;
}

export function resolveWindowsSpawn(exe, args = []) {
  if (IS_WIN && /\.(cmd|bat)$/i.test(String(exe || ""))) {
    const psScript = "$a = @(); if ($env:HUB_SPAWN_ARGS_JSON) { $a = @(ConvertFrom-Json $env:HUB_SPAWN_ARGS_JSON) }; & $env:HUB_SPAWN_BIN @a; exit $LASTEXITCODE";
    return {
      exe: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(psScript, "utf16le").toString("base64")],
      extraEnv: {
        HUB_SPAWN_BIN: String(exe),
        HUB_SPAWN_ARGS_JSON: JSON.stringify(args || [])
      }
    };
  }
  return { exe, args, extraEnv: null };
}

export function resolveAgyEffort(model, requestedEffort) {
  const m = String(model || "").trim().match(/-(low|medium|high|xhigh|max)$/i);
  if (m) {
    const baked = m[1].toLowerCase();
    const req = requestedEffort ? String(requestedEffort).toLowerCase() : null;
    return {
      passEffort: false,
      effectiveEffort: baked,
      note: req && req !== baked
        ? `Omitted --effort=${req} because model "${model}" already embeds effort "${baked}".`
        : null
    };
  }
  return {
    passEffort: true,
    effectiveEffort: requestedEffort || "medium",
    note: null
  };
}

export function sliceIncremental(tail, totalChars, offset) {
  const str = tail || "";
  const total = typeof totalChars === "number" ? totalChars : str.length;
  const tailStart = Math.max(0, total - str.length);
  const reqOffset = Math.max(0, Number(offset) || 0);
  return {
    text: str.slice(Math.max(0, reqOffset - tailStart)),
    nextOffset: total,
    firstOffset: tailStart,
    droppedBeforeTail: reqOffset < tailStart
  };
}

export function resolveCmdShimTarget(resolvedBin, knownRelJsPaths = []) {
  if (!resolvedBin) return null;
  if (IS_WIN && /\.(cmd|bat)$/i.test(resolvedBin)) {
    const binDir = path.dirname(resolvedBin);
    for (const rel of knownRelJsPaths) {
      const candidate = path.resolve(binDir, rel);
      if (fs.existsSync(candidate)) {
        return { exe: process.execPath, argsPrefix: [candidate], unwrapped: "node-known" };
      }
    }
    try {
      const st = fs.statSync(resolvedBin);
      if (st.size <= 4096) {
        const text = fs.readFileSync(resolvedBin, "utf8");
        const exeMatch = text.match(/^\s*["']?%dp0%[\\/]([^"'\r\n]+?\.(?:exe|com))["']?\s+%\*\s*$/im);
        if (exeMatch) {
          const exePath = path.resolve(binDir, exeMatch[1]);
          if (fs.existsSync(exePath)) {
            return { exe: exePath, argsPrefix: [], unwrapped: "exe-shim" };
          }
        }
        const jsMatch = text.match(/["']?%_prog%["']?\s+["']?%dp0%[\\/]([^"'\r\n]+?)["']?\s+%\*\s*$/im);
        if (jsMatch) {
          const jsPath = path.resolve(binDir, jsMatch[1]);
          if (fs.existsSync(jsPath) && fs.statSync(jsPath).isFile()) {
            return { exe: process.execPath, argsPrefix: [jsPath], unwrapped: "node-shim" };
          }
        }
        // DeepSeek Harness (dsh) launcher: Electron-as-node + bundled cli.js
        if (/DeepSeek Harness\.exe/i.test(text) && /dsh-desktop-host/i.test(text)) {
          const hostExe = path.resolve(binDir, "..", "..", "..", "..", "DeepSeek Harness.exe");
          const rel = ["dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js"];
          const entryCandidates = [
            path.resolve(binDir, "..", "..", "..", "app.asar", ...rel),
            path.resolve(binDir, "..", "..", "..", "app.asar.unpacked", ...rel),
            path.resolve(binDir, "..", "..", "..", "app", ...rel)
          ];
          const entry = entryCandidates.find((p) => fs.existsSync(p)) || entryCandidates[0];
          if (fs.existsSync(hostExe)) {
            return { exe: hostExe, argsPrefix: ["--expose-internals", entry], env: { ELECTRON_RUN_AS_NODE: "1" }, unwrapped: "dsh-electron" };
          }
        }
      }
    } catch {}
  }
  return { exe: resolvedBin, argsPrefix: [], unwrapped: "direct" };
}

export function expandAgentArgs(templateArgs, { prompt, cwd, model, modelFlag, extraArgs = [] }) {
  let usedPrompt = false;
  let usedModel = false;
  const out = [];
  for (const rawItem of templateArgs) {
    const template = String(rawItem);
    const hasPrompt = template.includes("{{prompt}}");
    const hasModel = template.includes("{{model}}");
    if (hasPrompt) usedPrompt = true;
    if (hasModel) {
      usedModel = true;
      if (!model) continue;
    }
    const expanded = template.replace(/\{\{(prompt|cwd|model)\}\}/g, (_m, key) => {
      if (key === "prompt") return prompt;
      if (key === "cwd") return cwd;
      if (key === "model") return model;
      return _m;
    });
    out.push(expanded);
  }
  if (model && modelFlag && !usedModel) {
    out.push(modelFlag, model);
  }
  if (Array.isArray(extraArgs) && extraArgs.length > 0) {
    out.push(...extraArgs.map(String));
  }
  if (!usedPrompt) {
    out.push(prompt);
  }
  return out;
}

function resolveGlobCandidate(patterns) {
  for (const pattern of patterns) {
    const parts = pattern.split(/[\\/]/);
    const starIdx = parts.indexOf("*");
    if (starIdx < 0) {
      if (fs.existsSync(pattern)) return pattern;
      continue;
    }
    const base = parts.slice(0, starIdx).join(path.sep);
    const rest = parts.slice(starIdx + 1).join(path.sep);
    try {
      const hits = fs.readdirSync(base, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => path.join(base, d.name, rest))
        .filter((p) => fs.existsSync(p))
        .map((p) => ({ p, m: fs.statSync(p).mtimeMs }))
        .sort((a, b) => b.m - a.m);
      if (hits.length) return hits[0].p;
    } catch {}
  }
  return null;
}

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

export function estimateTextTokens(text) {
  if (!text) return 0;
  const s = typeof text === "string" ? text : String(text);
  if (!s.length) return 0;
  let nonAscii = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 127) nonAscii += 1;
  }
  const ascii = s.length - nonAscii;
  return Math.max(1, Math.ceil(ascii / 4 + nonAscii * 0.72));
}

export function estimateMcpCallTokens(toolName, toolArgs, result) {
  let argsJson = "";
  try { argsJson = JSON.stringify(toolArgs || {}); } catch {}
  const inTokens = estimateTextTokens(argsJson) + estimateTextTokens(String(toolName || "")) + 10;
  let outTokens = 0;
  let savedTokens = 0;
  let imageCount = 0;
  if (Array.isArray(result?.content)) {
    for (const block of result.content) {
      if (block?.type === "text" && typeof block.text === "string") {
        outTokens += estimateTextTokens(block.text);
        const rtkMatch = block.text.match(/\[RTK compact:\s*(\d+)\s*->\s*(\d+)\s*chars/);
        if (rtkMatch) {
          const before = Number(rtkMatch[1]) || 0;
          const after = Number(rtkMatch[2]) || 0;
          if (before > after) savedTokens += Math.max(0, Math.round((before - after) / 4));
        }
      } else if (block?.type === "image") {
        imageCount += 1;
        outTokens += 258;
      } else if (block) {
        try { outTokens += estimateTextTokens(JSON.stringify(block)); } catch {}
      }
    }
  }
  return { inTokens, outTokens, totalTokens: inTokens + outTokens, savedTokens, imageCount };
}

export function createLiveTelemetry({
  dataDir,
  getConfig,
  resourceLocker,
  listLiveTasks,
  buildAgentRegistry,
  getDevtoolsStatus,
  canUseWin32DesktopFallback,
  idempotentWin32Count = 9,
  resolveRipgrepPath,
  mcpHub,
  getTunnelStatus = () => ({ mode: "local", status: "local", readyConnections: 0, protocol: "", publicDomain: "", lastCheckedAt: null }),
  onClientActivity = null
}) {
  const inFlightCalls = new Map();
  const recentActivity = [];
  const speedRing = [];
  const toolStats = new Map();
  const liveEventListeners = new Set();
  const MAX_RECENT_ACTIVITY = 60;
  const MAX_SPEED_RING = 120;
  const MAX_TOOL_STATS = 64;
  let totalCalls = 0;
  let errCount = 0;
  let totalInTokens = 0;
  let totalOutTokens = 0;
  let totalSavedTokens = 0;
  let totalImages = 0;
  let schemaTokens = 0;
  let schemaToolCount = 0;
  let activePulse = null;
  let lastSyncFlashMs = 0;
  const PULSE_SCENES = new Set(["code", "vision", "search", "sync", "think", "ok", "err"]);
  const PULSE_PHASES = new Set(["start", "update", "end", "flash"]);

  function getActivePulse(now = Date.now()) {
    if (!activePulse) return null;
    if (now >= activePulse.expiresAt) { activePulse = null; return null; }
    return { ...activePulse, elapsedMs: Math.max(0, now - activePulse.startedMs) };
  }

  function recordPulse(raw = {}) {
    const obj = (raw && typeof raw === "object") ? raw : {};
    const now = Date.now();
    const rawPhase = String(obj.phase || "flash").trim().toLowerCase();
    const phase = PULSE_PHASES.has(rawPhase) ? rawPhase : "flash";
    const rawScene = String(obj.scene || "think").trim().toLowerCase();
    const scene = PULSE_SCENES.has(rawScene) ? rawScene : "think";
    const source = sanitizeSummary(obj.source || "local", 24) || "local";
    const label = sanitizeSummary(obj.label || "", 40);
    const detail = sanitizeSummary(obj.detail || "", 80);
    const inTokens = Math.max(0, Math.round(Number(obj.inTokens) || 0));
    const outTokens = Math.max(0, Math.round(Number(obj.outTokens) || 0));
    const durationMs = Math.max(0, Math.round(Number(obj.durationMs) || 0));
    const ok = obj.ok !== false;

    if (phase === "flash" && scene === "sync") {
      if (now - lastSyncFlashMs < 350) return null;
      lastSyncFlashMs = now;
    }

    if (phase === "end") {
      const prev = activePulse;
      activePulse = null;
      const evt = {
        phase: "end",
        id: String(obj.id || prev?.id || ""),
        source: obj.source ? source : (prev?.source || source),
        scene: obj.scene ? scene : (prev?.scene || scene),
        label: label || prev?.label || "完成",
        detail,
        ok,
        inTokens,
        outTokens,
        durationMs: durationMs || (prev ? Math.max(0, now - prev.startedMs) : 0)
      };
      emitLiveEvent("pulse", evt);
      return evt;
    }

    if (phase === "start" || phase === "update") {
      const ttlMs = Math.max(500, Math.min(30000, Math.round(Number(obj.ttlMs) || 12000)));
      const startedMs = (phase === "update" && activePulse && (!obj.id || obj.id === activePulse.id))
        ? activePulse.startedMs
        : now;
      activePulse = {
        id: String(obj.id || activePulse?.id || `p_${now}`),
        source,
        scene,
        label: label || (scene === "think" ? "思考中" : "执行中"),
        detail,
        inTokens,
        outTokens,
        startedMs,
        ttlMs,
        expiresAt: now + ttlMs
      };
      const evt = { phase, ...activePulse, elapsedMs: Math.max(0, now - startedMs) };
      emitLiveEvent("pulse", evt);
      return evt;
    }

    const ttlMs = Math.max(400, Math.min(4000, Math.round(Number(obj.ttlMs) || 1100)));
    const evt = { phase: "flash", source, scene, label: label || "脉冲", detail, ok, inTokens, outTokens, durationMs, ttlMs };
    emitLiveEvent("pulse", evt);
    return evt;
  }

  function recordSchemaSnapshot({ toolCount = 0, schemaTokens: nextTokens = 0 } = {}) {
    const tc = Math.max(0, Math.round(Number(toolCount) || 0));
    const st = Math.max(0, Math.round(Number(nextTokens) || 0));
    if (tc === schemaToolCount && st === schemaTokens) return;
    schemaToolCount = tc;
    schemaTokens = st;
    emitLiveEvent("schema_update", { schemaToolCount, schemaTokens });
  }

  function getTokenStats() {
    const topTools = [...toolStats.entries()]
      .map(([tool, st]) => ({
        tool,
        count: st.count,
        inTokens: st.inTokens || 0,
        outTokens: st.outTokens || 0,
        totalTokens: st.totalTokens || 0,
        avgTokens: st.count > 0 ? Math.round((st.totalTokens || 0) / st.count) : 0,
        avgMs: st.count > 0 ? Math.round(st.totalMs / st.count) : 0,
        errCount: st.errCount
      }))
      .sort((a, b) => (b.totalTokens - a.totalTokens) || (b.count - a.count))
      .slice(0, 6);
    return {
      totalTokens: totalInTokens + totalOutTokens,
      inTokens: totalInTokens,
      outTokens: totalOutTokens,
      savedTokens: totalSavedTokens,
      schemaTokens,
      schemaToolCount,
      imageCount: totalImages,
      recent: speedRing.slice(-36).map((x) => ({
        ts: x.ts,
        tool: x.tool,
        inTok: x.inTok || 0,
        outTok: x.outTok || 0,
        savedTok: x.savedTok || 0,
        ok: x.ok
      })),
      topTools
    };
  }

  function emitLiveEvent(type, payload = {}) {
    if (!liveEventListeners.size) return;
    const evt = { type, ts: new Date().toISOString(), ...payload };
    for (const fn of liveEventListeners) {
      try { fn(evt); } catch {}
    }
  }

  function sanitizeSummary(raw, maxLen = 200) {
    if (!raw) return "";
    const cleaned = String(raw).replace(/\r\n/g, "\n").trim();
    if (!cleaned) return "";
    const safe = redactSecrets(cleaned, { enabled: getConfig()?.secretShield !== false }).text;
    return safe.length > maxLen ? safe.slice(0, maxLen - 1) + "…" : safe;
  }

  function getSpeedStats() {
    const n = speedRing.length;
    const buckets = [
      { label: "<50ms", count: 0 },
      { label: "50-200ms", count: 0 },
      { label: "0.2-1s", count: 0 },
      { label: ">1s", count: 0 }
    ];
    for (const x of speedRing) {
      if (x.ms < 50) buckets[0].count += 1;
      else if (x.ms < 200) buckets[1].count += 1;
      else if (x.ms < 1000) buckets[2].count += 1;
      else buckets[3].count += 1;
    }
    const toolBreakdown = [...toolStats.entries()]
      .map(([tool, st]) => ({
        tool,
        count: st.count,
        errCount: st.errCount,
        avgMs: st.count > 0 ? Math.round(st.totalMs / st.count) : 0,
        maxMs: st.maxMs,
        lastMs: st.lastMs
      }))
      .sort((a, b) => (b.count - a.count) || (b.avgMs - a.avgMs))
      .slice(0, 8);
    if (n === 0) {
      return { totalCalls, errCount, lastMs: 0, p50Ms: 0, p95Ms: 0, recentMs: [], toolBreakdown, buckets };
    }
    const sorted = speedRing.map((x) => x.ms).sort((a, b) => a - b);
    const p50Ms = sorted[Math.floor((n - 1) * 0.5)];
    const p95Ms = sorted[Math.min(n - 1, Math.floor(n * 0.95))];
    const lastMs = speedRing[n - 1].ms;
    return {
      totalCalls,
      errCount,
      lastMs,
      p50Ms,
      p95Ms,
      recentMs: speedRing.slice(-48),
      toolBreakdown,
      buckets
    };
  }

  function getCompactExternalMcp() {
    try {
      const list = mcpHub?.listServers?.() || [];
      return list.map((s) => ({
        id: s.id,
        enabled: Boolean(s.enabled),
        mode: s.mode || "catalog",
        connected: Boolean(s.connected),
        toolCount: Number(s.toolCount) || 0,
        toolsSource: s.toolsSource || "none",
        circuitOpen: Boolean(s.circuitOpen)
      }));
    } catch {
      return [];
    }
  }

  function summarizeLiveArgs(toolName, toolArgs) {
    if (!toolArgs || typeof toolArgs !== "object") return "";
    const pick = (v, max = 90) => {
      if (v === undefined || v === null) return "";
      const s = String(v).replace(/\s+/g, " ").trim();
      return s.length > max ? s.slice(0, max - 1) + "…" : s;
    };
    let raw = "";
    if (toolName === "dispatch_agent") {
      raw = [pick(toolArgs.action || "list", 20), toolArgs.agent ? `→ ${pick(toolArgs.agent, 24)}` : "", toolArgs.prompt ? `"${pick(toolArgs.prompt, 80)}"` : ""].filter(Boolean).join(" ");
    } else if (toolName === "dispatch_antigravity" || toolName === "dispatch_gemini_cli") {
      raw = pick(toolArgs.prompt, 95);
    } else if (toolName === "run_shell") {
      raw = pick(toolArgs.command, 95);
    } else if (toolName === "run_script") {
      raw = `${pick(toolArgs.runtime, 12)} ${pick(toolArgs.code, 75)}`.trim();
    } else if (toolName === "code_mode") {
      raw = `JS (${String(toolArgs.code || "").length}B, max ${toolArgs.maxCalls || 25} calls)`;
    } else if (toolName === "ast_grep") {
      raw = `${pick(toolArgs.action || "search", 12)} · ${pick(toolArgs.language, 12)} · ${pick(toolArgs.pattern, 55)}`;
    } else if (toolName === "data_query") {
      raw = pick(toolArgs.sql, 95);
    } else if (toolName === "code_graph") {
      raw = `${pick(toolArgs.action || "overview", 12)}${toolArgs.symbol ? ` · ${pick(toolArgs.symbol, 45)}` : ""}`;
    } else if (toolName === "web_fetch") {
      raw = `${String(toolArgs.method || "GET").toUpperCase()} ${pick(toolArgs.url, 80)}`;
    } else if (toolName === "doc_search") {
      raw = `"${pick(toolArgs.query, 45)}" in ${pick(toolArgs.rootDir, 40)}`;
    } else if (toolName === "local_skills") {
      raw = `${pick(toolArgs.action || "search", 10)}${toolArgs.name || toolArgs.query ? ` · ${pick(toolArgs.name || toolArgs.query, 55)}` : ""}`;
    } else if (toolArgs.filePath || toolArgs.dirPath || toolArgs.rootDir || toolArgs.repoDir || toolArgs.workspaceDir) {
      raw = pick(toolArgs.filePath || toolArgs.dirPath || toolArgs.rootDir || toolArgs.repoDir || toolArgs.workspaceDir, 95);
    } else if (toolArgs.url) {
      raw = pick(toolArgs.url, 95);
    } else if (toolArgs.action) {
      const target = pick(toolArgs.server || toolArgs.tool || toolArgs.query || toolArgs.id || toolArgs.taskId || "", 60);
      raw = target ? `${toolArgs.action}: ${target}` : String(toolArgs.action);
    } else {
      raw = Object.keys(toolArgs).slice(0, 4).join(", ");
    }
    return raw ? redactSecrets(raw, { enabled: getConfig()?.secretShield !== false }).text : "";
  }

  function recordClientPresence(clientId, _principal, event, toolName = null) {
    const id = String(clientId || "legacy").trim() || "legacy";
    if ((event === "connect" || event === "tool_start") && typeof onClientActivity === "function") {
      try { onClientActivity(id, event, toolName); } catch {}
    }
  }

  function recordCallStart({ callId, clientId, principal, toolName, argsSummary, startedMs }) {
    inFlightCalls.set(callId, {
      callId,
      toolName,
      argsSummary,
      startedMs,
      progressTail: ""
    });
    recordClientPresence(clientId, principal, "tool_start", toolName);
    emitLiveEvent("call_start", { callId, toolName, argsSummary, startedMs, elapsedMs: 0, progressTail: "" });
  }

  function recordCallProgress(callId, progressTail) {
    const entry = inFlightCalls.get(callId);
    if (!entry) return;
    const safeTail = sanitizeSummary(progressTail, 160);
    if (!safeTail || entry.progressTail === safeTail) return;
    entry.progressTail = safeTail;
    emitLiveEvent("call_progress", {
      callId,
      toolName: entry.toolName,
      progressTail: safeTail,
      elapsedMs: Math.max(0, Date.now() - entry.startedMs)
    });
  }

  function recordCallEnd({
    callId,
    clientId,
    principal,
    toolName,
    argsSummary,
    ok,
    durationMs,
    redactedCount = 0,
    errorSummary = "",
    resultSummary = "",
    inTokens = 0,
    outTokens = 0,
    savedTokens = 0,
    imageCount = 0
  }) {
    inFlightCalls.delete(callId);
    const ts = new Date().toISOString();
    const isOk = Boolean(ok);
    const ms = Math.max(0, Math.round(Number(durationMs) || 0));
    const inTok = Math.max(0, Math.round(Number(inTokens) || 0));
    const outTok = Math.max(0, Math.round(Number(outTokens) || 0));
    const savedTok = Math.max(0, Math.round(Number(savedTokens) || 0));
    const imgs = Math.max(0, Math.round(Number(imageCount) || 0));
    if (!isOk) recordClientPresence(clientId, principal, "tool_error", toolName);

    totalCalls += 1;
    if (!isOk) errCount += 1;
    totalInTokens += inTok;
    totalOutTokens += outTok;
    totalSavedTokens += savedTok;
    totalImages += imgs;
    speedRing.push({ ts, tool: toolName, ms, ok: isOk, inTok, outTok, savedTok });
    if (speedRing.length > MAX_SPEED_RING) speedRing.shift();

    if (toolName) {
      let tsEntry = toolStats.get(toolName);
      if (!tsEntry) {
        if (toolStats.size >= MAX_TOOL_STATS) {
          let evictKey = null;
          let minCount = Infinity;
          for (const [k, v] of toolStats.entries()) {
            if (v.count < minCount) { minCount = v.count; evictKey = k; }
          }
          if (evictKey !== null) toolStats.delete(evictKey);
        }
        tsEntry = { count: 0, errCount: 0, totalMs: 0, maxMs: 0, lastMs: 0, inTokens: 0, outTokens: 0, totalTokens: 0 };
        toolStats.set(toolName, tsEntry);
      }
      tsEntry.count += 1;
      if (!isOk) tsEntry.errCount += 1;
      tsEntry.totalMs += ms;
      if (ms > tsEntry.maxMs) tsEntry.maxMs = ms;
      tsEntry.lastMs = ms;
      tsEntry.inTokens += inTok;
      tsEntry.outTokens += outTok;
      tsEntry.totalTokens += inTok + outTok;
    }

    const safeErr = sanitizeSummary(errorSummary, 200);
    const safeRes = sanitizeSummary(resultSummary, 200);
    const item = {
      callId,
      ts,
      toolName,
      argsSummary,
      ok: isOk,
      durationMs: ms,
      errorSummary: safeErr,
      resultSummary: safeRes,
      inTokens: inTok,
      outTokens: outTok,
      savedTokens: savedTok
    };
    recentActivity.unshift(item);
    if (recentActivity.length > MAX_RECENT_ACTIVITY) recentActivity.length = MAX_RECENT_ACTIVITY;

    emitLiveEvent("call_end", {
      ...item,
      redactedCount,
      speedStats: getSpeedStats(),
      tokenStats: getTokenStats()
    });
  }

  function getLiveSnapshot() {
    const cfg = getConfig();
    const now = Date.now();
    const inFlight = [...inFlightCalls.values()].map((c) => ({
      callId: c.callId,
      toolName: c.toolName,
      argsSummary: c.argsSummary,
      startedMs: c.startedMs,
      elapsedMs: Math.max(0, now - c.startedMs),
      progressTail: c.progressTail || ""
    }));
    const allTasks = listLiveTasks(25);
    return {
      ts: new Date(now).toISOString(),
      uptimeSec: Math.floor(process.uptime()),
      inFlight,
      recentActivity: recentActivity.slice(0, 50),
      tasks: allTasks,
      runningTasksCount: allTasks.filter((t) => t.status === "running").length,
      activeLocks: resourceLocker.getLocks(),
      pauseWrites: Boolean(cfg.pauseWrites),
      securityProfile: cfg.securityProfile || "power",
      tunnel: getTunnelStatus(),
      externalMcp: getCompactExternalMcp(),
      speedStats: getSpeedStats(),
      tokenStats: getTokenStats(),
      activePulse: getActivePulse(now)
    };
  }

  function buildHealthMatrix() {
    const cfg = getConfig();
    const effectiveGroups = normalizeToolGroups(cfg.enabledToolGroups) || ALL_TOOL_GROUP_NAMES;
    const secProfile = String(cfg.securityProfile || "power").toLowerCase();
    const readOnly = Boolean(cfg.readOnlyMode || secProfile === "readonly");
    const noShell = Boolean(cfg.disableShell || secProfile === "standard" || secProfile === "readonly");
    const paused = Boolean(cfg.pauseWrites);
    const devtoolsStatus = getDevtoolsStatus();
    const pyOk = Boolean(cfg.pythonPath && fs.existsSync(cfg.pythonPath));
    const rgPath = resolveRipgrepPath(cfg.rgPath || "");
    const agentsList = Object.values(buildAgentRegistry().entries);
    const enabledAgents = agentsList.filter((a) => a.enabled);
    const readyAgents = enabledAgents.filter((a) => a.installed);
    const missingEnabledAgents = enabledAgents.filter((a) => !a.installed);
    const extServers = mcpHub.listServers();
    const extEnabled = extServers.filter((s) => s.enabled !== false);
    const extConnected = extEnabled.filter((s) => s.connected);
    const tunnel = getTunnelStatus();

    const subsystems = [
      { id: "mcp_server", name: "MCP 主服务 / HTTP", status: "ok", detail: `127.0.0.1:${cfg.port || 28790} · ${resolveEffectiveAuthMode(cfg)}${cfg.publicDomain ? ` · ${cfg.publicDomain}` : ""}`, reason: "正在监听并接受客户端连接" },
      { id: "tunnel", name: "公网隧道穿透", status: tunnel.status === "online" ? "ok" : (tunnel.status === "local" ? "off" : "warn"), detail: tunnel.publicDomain ? `https://${tunnel.publicDomain} (${tunnel.status})` : tunnel.mode, reason: tunnel.status === "local" ? "当前仅本机回环模式（未启用公网穿透）" : `连接数: ${tunnel.readyConnections || 0}` },
      { id: "agents", name: "本机多智能体 (dispatch_agent)", status: missingEnabledAgents.length ? "warn" : (readyAgents.length ? "ok" : "off"), detail: `${readyAgents.length} 就绪 / ${enabledAgents.length} 已开启 / 共 ${agentsList.length}`, reason: missingEnabledAgents.length ? `已开启但未找到可执行文件: ${missingEnabledAgents.map((a) => a.id).join(", ")}` : (readyAgents.length ? `可派活: ${readyAgents.map((a) => a.id).join(", ")}` : "尚未开启任何 CLI 智能体") },
      { id: "win32", name: "Win32 常驻桌面自动化", status: canUseWin32DesktopFallback() ? "ok" : "warn", detail: canUseWin32DesktopFallback() ? `Win32 常驻 Worker (${idempotentWin32Count} 幂等动作)` : "不可用", reason: canUseWin32DesktopFallback() ? "已启用 win32-desktop.ps1 常驻 Worker（窗口/截图/点击/键鼠/剪贴板/OCR/模板匹配就绪）" : "缺少 win32-desktop.ps1 或非 Windows" },
      { id: "devtools", name: "浏览器 DevTools 桥", status: devtoolsStatus?.connected || devtoolsStatus?.chromeExists ? "ok" : "off", detail: devtoolsStatus?.connected ? `已连接 (${devtoolsStatus.attachMode || "CDP"}${devtoolsStatus.attachedUrl ? ` · ${devtoolsStatus.attachedUrl}` : ""})` : (devtoolsStatus?.configuredAutoConnect ? "按需连接 (优先日常 Chrome)" : "按需连接 (待机)"), reason: devtoolsStatus?.lastError ? `上次连接异常: ${devtoolsStatus.lastError}` : "首次调用 browser_devtools 时自动探测本机 Chrome/Edge 调试端口" },
      { id: "python", name: "Python 脚本与视觉运行环境", status: pyOk ? "ok" : "warn", detail: pyOk ? cfg.pythonPath : "未配置 .venv", reason: pyOk ? "run_script(python) 可正常执行" : "pythonPath 不存在，Python 脚本可能回退系统 python 或失败" },
      { id: "ripgrep", name: "高速全文检索 (ripgrep)", status: rgPath ? "ok" : "warn", detail: rgPath ? "原生 rg 已就绪" : "纯 Node.js 回退模式", reason: rgPath || "未找到 rg 可执行文件，grep_search 自动降级为纯 Node 实现" },
      { id: "vision", name: "视觉识别兜底代理", status: cfg.visionFallbackUrl ? "ok" : "off", detail: cfg.visionFallbackUrl || "未配置", reason: cfg.visionFallbackUrl ? `模型: ${(cfg.visionFallbackModels || []).join(", ") || "default"}` : "未配置 visionFallbackUrl，vision_inspect 仅依赖默认链路" },
      { id: "mcp_hub", name: "外部 MCP 聚合 (mcp_hub)", status: extEnabled.length === 0 ? "off" : (extConnected.length === extEnabled.length ? "ok" : "warn"), detail: extEnabled.length ? `${extConnected.length}/${extEnabled.length} 已连接` : "未配置外部 MCP", reason: extEnabled.length && extConnected.length < extEnabled.length ? `未连接: ${extEnabled.filter((s) => !s.connected).map((s) => s.id).join(", ")}` : (extEnabled.length ? "全部外部 MCP 正常" : "可在面板配置外部 MCP") }
    ];

    const groupMeta = {
      core: { label: "核心文件与代码检索", desc: "读写改码、目录、搜索、大纲、批量操作" },
      git: { label: "Git 与项目引导", desc: "git_inspect / git_action / project_bootstrap" },
      exec: { label: "命令与终端执行", desc: "run_shell / run_script / run_checks / terminal_session" },
      agents: { label: "多智能体派活", desc: "dispatch_agent / agy / gemini / 任务队列管理" },
      memory: { label: "跨端共享记忆", desc: "local_memory / Antigravity 会话读取" },
      desktop: { label: "桌面操控与视觉 OCR", desc: "窗口控制、点击输入、OCR、识图" },
      browser: { label: "浏览器自动化", desc: "browser_devtools / browser_ask_user" },
      mcp_hub: { label: "外部 MCP 聚合", desc: "mcp_hub 桥接其它本地/HTTP MCP" }
    };

    let totalTools = 0;
    let loadedTools = 0;
    const groups = ALL_TOOL_GROUP_NAMES.map((g) => {
      const tools = TOOL_GROUPS[g] || [];
      totalTools += tools.length;
      const groupEnabled = effectiveGroups.includes(g);
      let status = groupEnabled ? "ok" : "off";
      let reason = groupEnabled ? "已加载" : "已在工具组裁剪中关闭（未向客户端暴露）";
      if (groupEnabled) {
        loadedTools += tools.length;
        if (paused && ["exec", "agents", "desktop", "browser", "mcp_hub"].includes(g)) {
          status = "warn";
          reason = "已加载，但当前处于「紧急暂停写入 (423)」熔断状态";
        } else if (g === "exec" && noShell) {
          status = "warn";
          reason = `已加载，但当前策略 (${secProfile}${cfg.disableShell ? "/disableShell" : ""}) 已拦截命令执行`;
        } else if (g === "desktop" && !canUseWin32DesktopFallback()) {
          status = "warn";
          reason = "已加载，但缺少 win32-desktop.ps1（桌面操作不可用）";
        } else if (readOnly && ["desktop", "browser"].includes(g)) {
          status = "warn";
          reason = "已加载，但只读模式会拦截写入/点击操作";
        }
      }
      return { id: g, label: groupMeta[g]?.label || g, desc: groupMeta[g]?.desc || "", enabled: groupEnabled, status, reason, toolCount: tools.length, tools };
    });

    return {
      summary: {
        totalTools,
        loadedTools,
        unloadedTools: totalTools - loadedTools,
        okSubsystems: subsystems.filter((s) => s.status === "ok").length,
        warnSubsystems: subsystems.filter((s) => s.status === "warn").length,
        totalSubsystems: subsystems.length
      },
      subsystems,
      groups
    };
  }

  return {
    emitLiveEvent,
    summarizeLiveArgs,
    recordClientPresence,
    recordCallStart,
    recordCallProgress,
    recordCallEnd,
    recordSchemaSnapshot,
    recordPulse,
    getSpeedStats,
    getTokenStats,
    getLiveSnapshot,
    buildHealthMatrix,
    subscribeLive: (fn) => {
      liveEventListeners.add(fn);
      return () => liveEventListeners.delete(fn);
    }
  };
}
