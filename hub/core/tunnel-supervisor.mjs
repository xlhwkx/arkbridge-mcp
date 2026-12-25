import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { killProcessTreeBestEffort } from "../lib/exec-utils.mjs";

const BASE_RESTART_MS = 5000;
const MAX_RESTART_MS = 60000;
const STABLE_RESET_MS = 60000;
const INITIAL_PROBE_MS = 1500;
const PROBE_INTERVAL_MS = 10000;

export function normalizeTunnelMode(raw) {
  const v = String(raw || "").trim().toLowerCase();
  if (!v) return "";
  if (v === "quick" || v === "cloudflare-quick") return "cloudflare-quick";
  if (v === "named" || v === "cloudflare-named") return "cloudflare-named";
  if (v === "none" || v === "local" || v === "off" || v === "disabled") return "none";
  return v;
}

export function resolveTunnelMode(cfg = {}, argv = process.argv, tunnelCfgPath = "") {
  const args = Array.isArray(argv) ? argv : [];
  if (args.includes("--local") || args.includes("--no-tunnel")) return "none";
  if (args.includes("--quick")) return "cloudflare-quick";
  if (args.includes("--named")) return "cloudflare-named";
  const flag = args.find((a) => typeof a === "string" && a.startsWith("--tunnel="));
  if (flag) return normalizeTunnelMode(flag.slice("--tunnel=".length)) || "none";
  const envOv = String(process.env.GEMINI_HUB_TUNNEL_MODE_OVERRIDE || "").trim();
  if (envOv) return normalizeTunnelMode(envOv) || "none";
  if (cfg.tunnelMode) return normalizeTunnelMode(cfg.tunnelMode) || "none";
  return tunnelCfgPath && fs.existsSync(tunnelCfgPath) ? "cloudflare-named" : "cloudflare-quick";
}

function cleanPublicDomain(raw) {
  const d = String(raw || "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  return d && d.toLowerCase() !== "mcp.example.com" ? d : "";
}

export function createTunnelSupervisor({
  dataDir,
  rootDir = dataDir,
  getConfig = () => ({}),
  argv = process.argv,
  onStatusChange = null,
  onLog = null
} = {}) {
  const tunnelCfgPath = path.join(dataDir, "tunnel-config.yml");
  const urlFile = path.join(dataDir, "current-public-url.txt");
  const cfCandidates = [path.join(dataDir, "bin", "cloudflared.exe"), path.join(rootDir, "bin", "cloudflared.exe")];
  const cfBin = cfCandidates.find((p) => fs.existsSync(p)) || "cloudflared";

  const cfg0 = getConfig() || {};
  const initDomain = cleanPublicDomain(cfg0.publicDomain);
  let state = {
    mode: "local",
    status: "local",
    readyConnections: 0,
    protocol: String(cfg0.tunnelProtocol || "http2"),
    publicDomain: initDomain,
    lastCheckedAt: null
  };

  let started = false;
  let stopped = false;
  let child = null;
  let forcedProtocol = "";
  let backoffMs = BASE_RESTART_MS;
  let restartTimer = null;
  let stableTimer = null;
  let initialProbeTimer = null;
  let probeInterval = null;
  let everReady = false;
  let spawnedAt = 0;
  let consecutiveZeroReady = 0;

  const log = (level, msg) => {
    const line = `[tunnel] ${msg}`;
    if (typeof onLog === "function") onLog(level, line);
    else if (level === "error") console.error(line);
    else console.log(line);
  };

  function getStatus() {
    return { ...state };
  }

  function updateState(patch) {
    const next = { ...state, ...patch };
    const changed =
      next.mode !== state.mode ||
      next.status !== state.status ||
      next.readyConnections !== state.readyConnections ||
      next.protocol !== state.protocol ||
      next.publicDomain !== state.publicDomain;
    state = next;
    if (changed && typeof onStatusChange === "function") {
      try { onStatusChange(getStatus()); } catch {}
    }
  }

  function clearTimers() {
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    if (stableTimer) { clearTimeout(stableTimer); stableTimer = null; }
    if (initialProbeTimer) { clearTimeout(initialProbeTimer); initialProbeTimer = null; }
    if (probeInterval) { clearInterval(probeInterval); probeInterval = null; }
  }

  function scheduleRestart(reason) {
    if (stopped || restartTimer) return;
    if (stableTimer) { clearTimeout(stableTimer); stableTimer = null; }
    const delay = backoffMs;
    backoffMs = Math.min(MAX_RESTART_MS, backoffMs * 2);
    updateState({ status: "offline", readyConnections: 0, lastCheckedAt: new Date().toISOString() });
    log("error", `Tunnel (${state.mode}) stopped (${reason}). Reconnecting in ${Math.round(delay / 1000)}s...`);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      spawnTunnel();
    }, delay);
    if (typeof restartTimer.unref === "function") restartTimer.unref();
  }

  async function probeReady(targetChild) {
    if (stopped || child !== targetChild) return;
    const nowIso = new Date().toISOString();
    try {
      const res = await fetch("http://127.0.0.1:20241/ready", { signal: AbortSignal.timeout(2000) });
      const data = await res.json().catch(() => null);
      const conns = typeof data?.readyConnections === "number" ? data.readyConnections : (res.ok ? 1 : 0);
      if (conns > 0) {
        everReady = true;
        consecutiveZeroReady = 0;
        updateState({ status: "online", readyConnections: conns, lastCheckedAt: nowIso });
        return;
      }
      if (everReady || Date.now() - spawnedAt > 25_000) {
        consecutiveZeroReady += 1;
        updateState({ status: consecutiveZeroReady >= 2 ? "offline" : "connecting", readyConnections: 0, lastCheckedAt: nowIso });
        if (consecutiveZeroReady >= 3) {
          consecutiveZeroReady = 0;
          forcedProtocol = "http2";
          log("error", "cloudflared /ready reported readyConnections=0 3x consecutively; restarting with --protocol http2");
          killProcessTreeBestEffort(targetChild?.pid, targetChild);
        }
      } else {
        updateState({ status: "connecting", readyConnections: 0, lastCheckedAt: nowIso });
      }
    } catch {
      if (everReady) {
        consecutiveZeroReady += 1;
        updateState({ status: "offline", readyConnections: 0, lastCheckedAt: nowIso });
        if (consecutiveZeroReady >= 3) {
          consecutiveZeroReady = 0;
          forcedProtocol = "http2";
          log("error", "cloudflared /ready probe failed 3x; restarting with --protocol http2");
          killProcessTreeBestEffort(targetChild?.pid, targetChild);
        }
      } else {
        state.lastCheckedAt = nowIso;
      }
    }
  }

  function spawnTunnel() {
    if (stopped) return;
    const cfg = getConfig() || {};
    const mode = resolveTunnelMode(cfg, argv, tunnelCfgPath);
    const port = Number(cfg.port) || 28790;
    const protocol = forcedProtocol || String(cfg.tunnelProtocol || "http2").trim() || "http2";
    const domain = cleanPublicDomain(cfg.publicDomain);

    if (mode === "none" || mode === "local") {
      updateState({ mode: "local", status: "local", readyConnections: 0, protocol: "", publicDomain: domain, lastCheckedAt: new Date().toISOString() });
      log("info", `Tunnel disabled (mode=local). MCP listening on http://127.0.0.1:${port}`);
      return;
    }

    let args;
    if (mode === "cloudflare-named") {
      if (!fs.existsSync(tunnelCfgPath)) {
        updateState({ mode, status: "offline", readyConnections: 0, protocol, publicDomain: domain, lastCheckedAt: new Date().toISOString() });
        log("error", `Named tunnel config missing: ${tunnelCfgPath}. Local MCP remains online.`);
        return;
      }
      const tunnelName = String(cfg.tunnelName || "gemini-hub");
      try { fs.rmSync(urlFile, { force: true }); } catch {}
      args = ["tunnel", "--config", tunnelCfgPath, "--edge-ip-version", "4", "--protocol", protocol, "--no-autoupdate", "run", tunnelName];
      log("info", `Starting Cloudflare Named Tunnel (${domain || tunnelName}, protocol=${protocol})...`);
    } else if (mode === "cloudflare-quick") {
      args = ["tunnel", "--url", `http://127.0.0.1:${port}`, "--edge-ip-version", "4", "--protocol", protocol, "--no-autoupdate"];
      log("info", `Starting Cloudflare Quick Tunnel (-> 127.0.0.1:${port}, protocol=${protocol})...`);
    } else {
      updateState({ mode: "local", status: "local", readyConnections: 0, protocol: "", publicDomain: domain, lastCheckedAt: new Date().toISOString() });
      log("error", `Unsupported tunnelMode="${mode}" in single-process supervisor; staying local-only.`);
      return;
    }

    everReady = false;
    consecutiveZeroReady = 0;
    spawnedAt = Date.now();
    updateState({ mode, status: "connecting", readyConnections: 0, protocol, publicDomain: domain, lastCheckedAt: new Date().toISOString() });

    const proc = spawn(cfBin, args, { cwd: rootDir, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    child = proc;

    let quickBuf = "";
    let lastQuickHost = "";
    const handleOutput = (buf, isErr) => {
      const text = buf.toString("utf8");
      if (typeof onLog === "function") onLog(isErr ? "raw-err" : "raw-out", text);
      if (mode === "cloudflare-quick") {
        quickBuf = (quickBuf + text).slice(-4096);
        const matches = [...quickBuf.matchAll(/https:\/\/(?!api\.)([a-z0-9-]+\.trycloudflare\.com)/gi)];
        const latest = matches.length ? matches[matches.length - 1] : null;
        if (latest && latest[1] && latest[1] !== lastQuickHost) {
          lastQuickHost = latest[1];
          const origin = latest[0];
          const live = getConfig() || {};
          const ep = String(live.authMode || "").toLowerCase() === "oauth2" ? `${origin}/mcp` : `${origin}${live.secretPath || ""}`;
          try { fs.writeFileSync(urlFile, ep, "utf8"); } catch {}
          updateState({ publicDomain: lastQuickHost });
          log("info", `Quick tunnel ready: https://${lastQuickHost}`);
        }
      }
    };
    proc.stdout?.on("data", (b) => handleOutput(b, false));
    proc.stderr?.on("data", (b) => handleOutput(b, true));

    stableTimer = setTimeout(() => {
      stableTimer = null;
      backoffMs = BASE_RESTART_MS;
    }, STABLE_RESET_MS);
    if (typeof stableTimer.unref === "function") stableTimer.unref();

    initialProbeTimer = setTimeout(() => {
      initialProbeTimer = null;
      probeReady(proc);
      if (!stopped && child === proc) {
        probeInterval = setInterval(() => probeReady(proc), PROBE_INTERVAL_MS);
        if (typeof probeInterval.unref === "function") probeInterval.unref();
      }
    }, INITIAL_PROBE_MS);
    if (typeof initialProbeTimer.unref === "function") initialProbeTimer.unref();

    proc.on("error", (err) => {
      clearTimers();
      if (child === proc) child = null;
      if (err?.code === "ENOENT") {
        updateState({ status: "offline", readyConnections: 0, lastCheckedAt: new Date().toISOString() });
        log("error", "cloudflared binary not found. Install via: winget install Cloudflare.cloudflared");
        return;
      }
      scheduleRestart(`error=${err.message}`);
    });

    proc.on("exit", (code, sig) => {
      clearTimers();
      if (child === proc) child = null;
      scheduleRestart(`code=${code}, signal=${sig}`);
    });
  }

  function start() {
    if (started) return;
    started = true;
    stopped = false;
    spawnTunnel();
  }

  function stop() {
    stopped = true;
    clearTimers();
    const proc = child;
    child = null;
    if (proc) killProcessTreeBestEffort(proc.pid, proc);
    updateState({ status: state.mode === "local" ? "local" : "offline", readyConnections: 0, lastCheckedAt: new Date().toISOString() });
  }

  return { start, stop, getStatus };
}
