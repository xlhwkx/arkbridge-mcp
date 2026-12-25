import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { findLocalBinary } from "./winget-bins.mjs";

const requireFromHere = createRequire(import.meta.url);
const VALID_CONTAINER_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const VALID_SINCE_RE = /^[0-9a-zA-Z.:T+-]{1,40}$/;
const VALID_JOB_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

function hasOptionalModule(specifier) {
  try {
    requireFromHere.resolve(specifier);
    return true;
  } catch {
    return false;
  }
}

function checkSqliteAuditIntegrity(dataDir) {
  if (!dataDir) return { checked: false, status: "no_data_dir" };
  const dbPath = path.join(dataDir, "hub-audit.sqlite");
  if (!fs.existsSync(dbPath)) return { checked: false, status: "not_initialized_yet" };
  try {
    const { DatabaseSync } = requireFromHere("node:sqlite");
    const db = new DatabaseSync(dbPath, { open: true, readOnly: true });
    try {
      const row = db.prepare("PRAGMA quick_check;").get();
      const verdict = String(row?.quick_check || Object.values(row || {})[0] || "unknown");
      return { checked: true, ok: verdict.toLowerCase() === "ok", status: verdict };
    } finally {
      try { db.close(); } catch {}
    }
  } catch (err) {
    return { checked: true, ok: false, status: String(err?.message || err).slice(0, 160) };
  }
}

export async function runHubDoctor(ctx = {}) {
  const isWin = process.platform === "win32";
  const rootDir = ctx.ROOT_DIR || path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..");
  const dataDir = ctx.DATA_DIR || rootDir;
  const cfg = typeof ctx.getConfig === "function" ? (ctx.getConfig() || {}) : {};

  let nodeSqliteAvailable = false;
  try {
    const mod = requireFromHere("node:sqlite");
    nodeSqliteAvailable = typeof mod?.DatabaseSync === "function";
  } catch {}

  const rgPath = (typeof ctx.resolveRipgrepPath === "function" && ctx.resolveRipgrepPath())
    || findLocalBinary(isWin ? ["rg.exe", "rg"] : ["rg"]);
  const toolchains = {
    ripgrep: Boolean(rgPath),
    git: Boolean(findLocalBinary(isWin ? ["git.exe", "git"] : ["git"])),
    typst: Boolean(findLocalBinary(isWin ? ["typst.exe", "typst"] : ["typst"])),
    everythingCli: isWin ? Boolean(findLocalBinary(["es.exe"])) : null,
    ffmpeg: Boolean(findLocalBinary(isWin ? ["ffmpeg.exe", "ffmpeg"] : ["ffmpeg"])),
    python: Boolean(findLocalBinary(isWin ? ["python.exe", "python3.exe", "py.exe"] : ["python3", "python"])),
    dotnet: Boolean(findLocalBinary(isWin ? ["dotnet.exe", "dotnet"] : ["dotnet"])),
    docker: Boolean(findLocalBinary(isWin ? ["docker.exe", "podman.exe"] : ["docker", "podman"])),
    ghCli: Boolean(findLocalBinary(isWin ? ["gh.exe", "gh"] : ["gh"])),
    win32FastWorker: isWin ? fs.existsSync(path.join(rootDir, "bin", "win32-fast-worker.exe")) : null,
    hubPanel: isWin ? fs.existsSync(path.join(rootDir, "bin", "hub-panel.exe")) : null,
    nodeSqlite: nodeSqliteAvailable,
    sqliteVec: hasOptionalModule("sqlite-vec"),
    quickjsWasm: hasOptionalModule("@jitl/quickjs-wasmfile-release-asyncify") || hasOptionalModule("@sebastianwessel/quickjs")
  };

  const security = {
    secretShield: cfg.secretShield !== false,
    sensitivePathGuard: cfg.sensitivePathGuard !== false,
    securityProfile: cfg.securityProfile || "power",
    pauseWrites: Boolean(cfg.pauseWrites),
    readOnlyMode: Boolean(cfg.readOnlyMode),
    exposureMode: String(cfg.exposureMode || "cqrs").toLowerCase(),
    vaultInitialized: fs.existsSync(path.join(dataDir, "secret-vault.enc.json"))
  };

  const sqliteIntegrity = checkSqliteAuditIntegrity(dataDir);
  const runtimeDiag = typeof ctx.getHubRuntimeDiagnostics === "function" ? ctx.getHubRuntimeDiagnostics() : null;

  const remediations = [];
  let score = 100;
  if (!toolchains.ripgrep) {
    score -= 8;
    remediations.push(isWin ? "Install ripgrep for fast code search: winget install BurntSushi.ripgrep.MSVC" : "Install ripgrep: brew install ripgrep / apt install ripgrep");
  }
  if (!toolchains.typst) {
    score -= 3;
    remediations.push(isWin ? "Install Typst for instant PDF compilation: winget install --id Typst.Typst -e" : "Install Typst: cargo install --locked typst-cli");
  }
  if (isWin && !toolchains.everythingCli) {
    score -= 2;
    remediations.push("Install Everything CLI for instant NTFS search: winget install --id voidtools.Everything.Cli -e");
  }
  if (isWin && (!toolchains.win32FastWorker || !toolchains.hubPanel)) {
    score -= 6;
    remediations.push("Build .NET 10 native desktop binaries: npm --prefix hub run build:native");
  }
  if (!security.secretShield || !security.sensitivePathGuard) {
    score -= 15;
    remediations.push("Enable secretShield and sensitivePathGuard in config.json before exposing Hub over a public tunnel.");
  }
  if (sqliteIntegrity.checked && !sqliteIntegrity.ok) {
    score -= 10;
    remediations.push(`Repair or rotate hub-audit.sqlite (PRAGMA quick_check: ${sqliteIntegrity.status}).`);
  }

  return {
    ok: true,
    healthScore: Math.max(0, score),
    status: score >= 90 ? "healthy" : (score >= 70 ? "degraded" : "attention_required"),
    host: {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      cpus: os.cpus().length,
      freeMemMb: Math.round(os.freemem() / (1024 * 1024)),
      totalMemMb: Math.round(os.totalmem() / (1024 * 1024))
    },
    toolchains,
    security,
    sqliteIntegrity,
    runtime: runtimeDiag,
    remediations
  };
}

function resolveContainerBinary(preferred = "auto") {
  const isWin = process.platform === "win32";
  const pref = String(preferred || "auto").toLowerCase();
  if (pref === "podman") return findLocalBinary(isWin ? ["podman.exe", "podman"] : ["podman"]);
  if (pref === "docker") return findLocalBinary(isWin ? ["docker.exe", "docker"] : ["docker"]);
  return findLocalBinary(isWin ? ["docker.exe", "podman.exe"] : ["docker", "podman"]);
}

export async function inspectContainers({ engine = "auto", all = true, execFileAsync } = {}) {
  const bin = resolveContainerBinary(engine);
  if (!bin) {
    return { ok: true, available: false, reason: "neither_docker_nor_podman_found", containers: [] };
  }
  if (typeof execFileAsync !== "function") {
    throw new Error("execFileAsync unavailable");
  }
  const args = ["ps", "--no-trunc", "--format", "{{json .}}"];
  if (all !== false) args.splice(1, 0, "-a");
  try {
    const { stdout } = await execFileAsync(bin, args, { timeout: 12000 });
    const lines = String(stdout || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const containers = [];
    for (const line of lines) {
      try {
        const parsed = JSON.parse(line);
        containers.push({
          id: parsed.ID || parsed.Id || "",
          name: parsed.Names || parsed.Name || "",
          image: parsed.Image || "",
          state: parsed.State || "",
          status: parsed.Status || "",
          ports: parsed.Ports || ""
        });
      } catch {}
    }
    const runningCount = containers.filter((c) => String(c.state).toLowerCase() === "running").length;
    return {
      ok: true,
      available: true,
      engine: path.basename(bin).replace(/\.exe$/i, ""),
      runningCount,
      totalCount: containers.length,
      containers
    };
  } catch (err) {
    return {
      ok: true,
      available: false,
      engine: path.basename(bin).replace(/\.exe$/i, ""),
      reason: String(err?.stderr || err?.message || err).trim().slice(0, 260),
      containers: []
    };
  }
}

export async function readContainerLogs({
  container,
  tail = 120,
  since = "",
  engine = "auto",
  execFileAsync,
  redactText = null
} = {}) {
  const name = String(container || "").trim();
  if (!VALID_CONTAINER_RE.test(name)) {
    throw new Error(`Invalid container name or ID "${container}".`);
  }
  const bin = resolveContainerBinary(engine);
  if (!bin) throw new Error("Docker/Podman CLI is not installed on this host.");
  if (typeof execFileAsync !== "function") throw new Error("execFileAsync unavailable");

  const safeTail = Math.min(Math.max(Number(tail) || 120, 1), 1000);
  const args = ["logs", "--tail", String(safeTail)];
  if (since) {
    const cleanSince = String(since).trim();
    if (!VALID_SINCE_RE.test(cleanSince)) throw new Error(`Invalid --since value "${since}".`);
    args.push("--since", cleanSince);
  }
  args.push(name);

  const { stdout, stderr } = await execFileAsync(bin, args, { timeout: 15000 });
  const combined = [stdout, stderr].filter(Boolean).join("\n");
  const safeLogs = typeof redactText === "function" ? redactText(combined) : combined;
  return {
    ok: true,
    container: name,
    tail: safeTail,
    logs: safeLogs.length > 32000 ? safeLogs.slice(-32000) : safeLogs
  };
}

export async function inspectWslStatus({ execFileAsync } = {}) {
  if (process.platform !== "win32") {
    return { ok: true, available: false, reason: "windows_only", distributions: [] };
  }
  const wslBin = findLocalBinary(["wsl.exe"]);
  if (!wslBin || typeof execFileAsync !== "function") {
    return { ok: true, available: false, reason: "wsl_not_found", distributions: [] };
  }
  try {
    const { stdout } = await execFileAsync(wslBin, ["--list", "--verbose"], { timeout: 10000 });
    const clean = String(stdout || "").replace(/\u0000/g, "");
    const lines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const distributions = [];
    for (const line of lines.slice(1)) {
      const isDefault = line.startsWith("*");
      const norm = line.replace(/^\*\s*/, "").trim();
      const parts = norm.split(/\s{2,}/);
      if (parts.length >= 2) {
        distributions.push({
          name: parts[0],
          state: parts[1],
          version: parts[2] || "",
          default: isDefault
        });
      }
    }
    return { ok: true, available: true, distributions };
  } catch (err) {
    return {
      ok: true,
      available: false,
      reason: String(err?.stderr || err?.message || err).replace(/\u0000/g, "").trim().slice(0, 240),
      distributions: []
    };
  }
}

export function createLocalScheduleStore({
  dataDir,
  runCommand,
  resolvePathSafe = null,
  audit = null,
  redactText = null,
  tickMs = 15000,
  autoStart = false
} = {}) {
  if (!dataDir) throw new Error("createLocalScheduleStore requires dataDir");
  const schedulesPath = path.join(dataDir, "local-schedules.json");
  let timer = null;
  const runningIds = new Set();

  function readStore() {
    if (!fs.existsSync(schedulesPath)) return { version: 1, jobs: {} };
    try {
      const parsed = JSON.parse(fs.readFileSync(schedulesPath, "utf8"));
      if (parsed && typeof parsed.jobs === "object" && !Array.isArray(parsed.jobs)) return parsed;
    } catch {}
    return { version: 1, jobs: {} };
  }

  function writeStore(store) {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${schedulesPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, schedulesPath);
  }

  function computeWatchSignature(targetPath) {
    if (!targetPath || !fs.existsSync(targetPath)) return "missing";
    try {
      const st = fs.statSync(targetPath);
      if (!st.isDirectory()) return `file:${st.size}:${Math.trunc(st.mtimeMs)}`;
      const entries = fs.readdirSync(targetPath).sort();
      const sigParts = [`dir:${Math.trunc(st.mtimeMs)}:${entries.length}`];
      for (const name of entries.slice(0, 60)) {
        try {
          const cst = fs.statSync(path.join(targetPath, name));
          sigParts.push(`${name}:${cst.size}:${Math.trunc(cst.mtimeMs)}`);
        } catch {}
      }
      return sigParts.join("|");
    } catch {
      return "err";
    }
  }

  function listJobs() {
    const store = readStore();
    return Object.values(store.jobs);
  }

  function upsertJob({
    id,
    trigger = "interval",
    intervalSec = 300,
    watchPath = "",
    command,
    cwd = "",
    enabled = true,
    timeoutSec = 30,
    description = ""
  } = {}) {
    const cleanId = String(id || "").trim();
    if (!VALID_JOB_ID_RE.test(cleanId)) {
      throw new Error(`Invalid schedule id "${id}". Use 1-64 alphanumeric/._- chars.`);
    }
    const cleanCmd = String(command || "").trim();
    if (!cleanCmd) throw new Error("command is required.");
    const trig = String(trigger || "interval").toLowerCase();
    if (!["interval", "file_watch"].includes(trig)) {
      throw new Error(`Unsupported trigger "${trigger}". Expected "interval" or "file_watch".`);
    }
    let resolvedWatch = "";
    if (trig === "file_watch") {
      if (!watchPath) throw new Error('watchPath is required when trigger="file_watch".');
      resolvedWatch = typeof resolvePathSafe === "function" ? resolvePathSafe(watchPath) : path.resolve(watchPath);
    }
    const resolvedCwd = cwd
      ? (typeof resolvePathSafe === "function" ? resolvePathSafe(cwd) : path.resolve(cwd))
      : "";

    const store = readStore();
    const prev = store.jobs[cleanId];
    const now = new Date().toISOString();
    const job = {
      id: cleanId,
      trigger: trig,
      intervalSec: Math.min(Math.max(Number(intervalSec) || 300, 15), 86400 * 7),
      watchPath: resolvedWatch,
      lastWatchSignature: trig === "file_watch" ? computeWatchSignature(resolvedWatch) : "",
      command: cleanCmd,
      cwd: resolvedCwd,
      timeoutSec: Math.min(Math.max(Number(timeoutSec) || 30, 5), 120),
      enabled: enabled !== false,
      description: String(description || "").trim().slice(0, 240),
      createdAt: prev?.createdAt || now,
      updatedAt: now,
      runCount: Number(prev?.runCount) || 0,
      lastRunAt: prev?.lastRunAt || null,
      lastStatus: prev?.lastStatus || null,
      lastExitCode: prev?.lastExitCode ?? null,
      lastDurationMs: prev?.lastDurationMs ?? null,
      lastOutputPreview: prev?.lastOutputPreview || "",
      lastReceiptSha256: prev?.lastReceiptSha256 || null
    };
    store.jobs[cleanId] = job;
    writeStore(store);
    if (autoStart) ensureTimer();
    return { ok: true, job };
  }

  function toggleJob(id, enabled) {
    const cleanId = String(id || "").trim();
    const store = readStore();
    const job = store.jobs[cleanId];
    if (!job) throw new Error(`Scheduled job "${cleanId}" not found.`);
    job.enabled = Boolean(enabled);
    job.updatedAt = new Date().toISOString();
    writeStore(store);
    return { ok: true, job };
  }

  function removeJob(id) {
    const cleanId = String(id || "").trim();
    const store = readStore();
    if (!Object.prototype.hasOwnProperty.call(store.jobs, cleanId)) {
      return { ok: false, removed: false, id: cleanId };
    }
    delete store.jobs[cleanId];
    writeStore(store);
    return { ok: true, removed: true, id: cleanId };
  }

  async function runJobNow(id, { reason = "manual" } = {}) {
    const cleanId = String(id || "").trim();
    const store = readStore();
    const job = store.jobs[cleanId];
    if (!job) throw new Error(`Scheduled job "${cleanId}" not found.`);
    if (runningIds.has(cleanId)) {
      return { ok: false, skipped: true, reason: "already_running", id: cleanId };
    }
    if (typeof runCommand !== "function") {
      throw new Error("Schedule command runner is not configured.");
    }

    runningIds.add(cleanId);
    const t0 = Date.now();
    let exitCode = 0;
    let outputText = "";
    let status = "ok";
    try {
      const res = await runCommand({
        command: job.command,
        cwd: job.cwd || undefined,
        timeoutMs: (job.timeoutSec || 30) * 1000
      });
      exitCode = Number(res?.exitCode ?? 0);
      outputText = [res?.stdout, res?.stderr].filter(Boolean).join("\n").trim();
      if (exitCode !== 0) status = "error";
    } catch (err) {
      exitCode = Number(err?.code) || 1;
      outputText = String(err?.stderr || err?.message || err).trim();
      status = "error";
    } finally {
      runningIds.delete(cleanId);
    }

    const durationMs = Date.now() - t0;
    const safeOut = (typeof redactText === "function" ? redactText(outputText) : outputText).slice(0, 1500);
    const nowIso = new Date().toISOString();
    const receiptSha256 = crypto
      .createHash("sha256")
      .update(`${cleanId}|${reason}|${nowIso}|${exitCode}|${safeOut}`, "utf8")
      .digest("hex");

    const latestStore = readStore();
    if (latestStore.jobs[cleanId]) {
      const target = latestStore.jobs[cleanId];
      target.runCount = (Number(target.runCount) || 0) + 1;
      target.lastRunAt = nowIso;
      target.lastStatus = status;
      target.lastExitCode = exitCode;
      target.lastDurationMs = durationMs;
      target.lastOutputPreview = safeOut;
      target.lastReceiptSha256 = receiptSha256;
      if (target.trigger === "file_watch" && target.watchPath) {
        target.lastWatchSignature = computeWatchSignature(target.watchPath);
      }
      writeStore(latestStore);
    }

    try {
      audit?.("local_schedule_run", { id: cleanId, reason, status, exitCode, durationMs, receiptSha256 });
    } catch {}

    return {
      ok: status === "ok",
      id: cleanId,
      reason,
      status,
      exitCode,
      durationMs,
      outputPreview: safeOut,
      receiptSha256
    };
  }

  async function tickDueJobs() {
    const store = readStore();
    const nowMs = Date.now();
    for (const job of Object.values(store.jobs)) {
      if (!job.enabled || runningIds.has(job.id)) continue;
      if (job.trigger === "file_watch" && job.watchPath) {
        const curSig = computeWatchSignature(job.watchPath);
        if (job.lastWatchSignature && curSig !== job.lastWatchSignature) {
          await runJobNow(job.id, { reason: "file_watch_changed" }).catch(() => {});
        } else if (!job.lastWatchSignature) {
          job.lastWatchSignature = curSig;
          writeStore(store);
        }
      } else {
        const lastMs = job.lastRunAt ? Date.parse(job.lastRunAt) : 0;
        const dueMs = (Number(job.intervalSec) || 300) * 1000;
        if (!lastMs || (nowMs - lastMs) >= dueMs) {
          await runJobNow(job.id, { reason: "interval_due" }).catch(() => {});
        }
      }
    }
  }

  function ensureTimer() {
    if (timer) return;
    timer = setInterval(() => {
      tickDueJobs().catch(() => {});
    }, Math.max(Number(tickMs) || 15000, 1000));
    if (typeof timer.unref === "function") timer.unref();
  }

  function stopTimer() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  if (autoStart) ensureTimer();

  return {
    schedulesPath,
    listJobs,
    upsertJob,
    toggleJob,
    removeJob,
    runJobNow,
    tickDueJobs,
    stopTimer
  };
}
