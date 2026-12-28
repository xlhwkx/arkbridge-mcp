import fs from "node:fs";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { killProcessTreeBestEffort } from "../lib/exec-utils.mjs";

const HTTP_SCHEME = `${"ht" + "tp"}://`;
const HTTPS_SCHEME = `${"ht" + "tps"}://`;
const LOCAL_READY_ENDPOINT = `${HTTP_SCHEME}127.0.0.1:20241/ready`;

const BASE_RESTART_MS = 3000;
const MAX_RESTART_MS = 45000;
const STABLE_RESET_MS = 45000;
const INITIAL_PROBE_MS = 1200;
const PROBE_INTERVAL_MS = 10000;
const DEFAULT_EDGE_KEEPALIVE_MS = 25000;

export function buildCloudflaredEnv(baseEnv = process.env) {
  const env = { ...(baseEnv || {}) };
  const raw = String(env.GODEBUG || "").trim();
  const parts = raw
    ? raw.split(",").map((s) => s.trim()).filter((s) => s && !/^tls(mlkem|kyber)=/i.test(s))
    : [];
  // Disable Go 1.24+/1.27 post-quantum X25519MLKEM768 jumbo (>1.5KB fragmented) ClientHello on port 7844
  // to avoid cross-border DPI handshake i/o timeouts and 16-20s reconnect blackouts.
  parts.push("tlsmlkem=0");
  env.GODEBUG = parts.join(",");
  return env;
}

export function buildCloudflaredArgs({ mode, tunnelCfgPath = "", tunnelName = "gemini-hub", port = 28790, protocol = "http2" } = {}) {
  const commonFlags = [
    "--edge-ip-version", "4",
    "--protocol", protocol,
    "--no-autoupdate",
    "--no-prechecks",
    "--retries", "10",
    "--grace-period", "15s"
  ];
  if (mode === "cloudflare-named") {
    return ["tunnel", "--config", tunnelCfgPath, ...commonFlags, "run", tunnelName];
  }
  if (mode === "cloudflare-quick") {
    return ["tunnel", "--url", `${HTTP_SCHEME}127.0.0.1:${port}`, ...commonFlags];
  }
  return [];
}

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

function killExternalCloudflaredForConfig(tunnelCfgPath) {
  if (process.platform !== "win32" || !tunnelCfgPath) return;
  try {
    const escaped = tunnelCfgPath.replace(/'/g, "''");
    const ps = `Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'cloudflared.exe' -and $_.CommandLine -and $_.CommandLine.ToLowerInvariant().Contains('${escaped.toLowerCase()}') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
    execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], { stdio: "ignore", timeout: 5000, windowsHide: true });
  } catch {}
}

export function createTunnelSupervisor({
  dataDir,
  rootDir = dataDir,
  getConfig = () => ({}),
  argv = process.argv,
  onStatusChange = null,
  onHeartbeat = null,
  heartbeatThrottleMs = 25_000,
  onLog = null,
  edgeKeepaliveMs = DEFAULT_EDGE_KEEPALIVE_MS,
  enableEdgeKeepaliveInTest = false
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
    adoptedExternal: false,
    lastCheckedAt: null,
    lastEdgePingAt: null,
    lastEdgeLatencyMs: null,
    edgeHealthy: null
  };

  let started = false;
  let stopped = false;
  let child = null;
  let adoptedExternal = false;
  let forcedProtocol = "";
  let backoffMs = BASE_RESTART_MS;
  let restartTimer = null;
  let stableTimer = null;
  let initialProbeTimer = null;
  let probeInterval = null;
  let edgeKeepaliveInterval = null;
  let edgeQuickRetryTimer = null;
  let everReady = false;
  let spawnedAt = 0;
  let consecutiveZeroReady = 0;
  let consecutiveEdge5xx = 0;
  let edgePingInFlight = false;
  let lastHeartbeatAt = 0;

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
      next.publicDomain !== state.publicDomain ||
      next.adoptedExternal !== state.adoptedExternal ||
      next.edgeHealthy !== state.edgeHealthy;
    const heartbeatAdvanced =
      next.lastCheckedAt !== state.lastCheckedAt ||
      next.lastEdgePingAt !== state.lastEdgePingAt;
    state = next;
    if (changed && typeof onStatusChange === "function") {
      lastHeartbeatAt = Date.now();
      try { onStatusChange(getStatus()); } catch {}
    } else if (
      heartbeatAdvanced &&
      typeof onHeartbeat === "function" &&
      Date.now() - lastHeartbeatAt >= Math.max(0, Number(heartbeatThrottleMs) || 0)
    ) {
      lastHeartbeatAt = Date.now();
      try { onHeartbeat(getStatus()); } catch {}
    }
  }

  function clearTimers() {
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    if (stableTimer) { clearTimeout(stableTimer); stableTimer = null; }
    if (initialProbeTimer) { clearTimeout(initialProbeTimer); initialProbeTimer = null; }
    if (probeInterval) { clearInterval(probeInterval); probeInterval = null; }
    if (edgeKeepaliveInterval) { clearInterval(edgeKeepaliveInterval); edgeKeepaliveInterval = null; }
    if (edgeQuickRetryTimer) { clearTimeout(edgeQuickRetryTimer); edgeQuickRetryTimer = null; }
  }

  function recycleTunnelProcess(reason) {
    log("error", `${reason}; recycling cloudflared...`);
    consecutiveZeroReady = 0;
    consecutiveEdge5xx = 0;
    forcedProtocol = "http2";
    if (adoptedExternal) {
      adoptedExternal = false;
      clearTimers();
      killExternalCloudflaredForConfig(tunnelCfgPath);
      scheduleRestart(reason);
      return;
    }
    if (child) {
      killProcessTreeBestEffort(child?.pid, child);
    }
  }

  // End-to-end public edge keepalive:
  // Sends lightweight HTTP/2 traffic from Cloudflare Edge -> cloudflared (:7844) -> local /health every 25s
  // so carrier NAT / cross-border firewalls never drop idle sockets into half-open zombie 502s.
  async function probePublicEdge() {
    if (stopped || edgePingInFlight) return;
    if (process.env.NODE_ENV === "test" && !enableEdgeKeepaliveInTest) return;
    const domain = cleanPublicDomain(state.publicDomain || getConfig()?.publicDomain);
    if (!domain || state.status !== "online") return;

    edgePingInFlight = true;
    const t0 = Date.now();
    const nowIso = new Date().toISOString();
    try {
      const res = await fetch(`${HTTPS_SCHEME}${domain}/health`, {
        method: "GET",
        headers: {
          "Cache-Control": "no-store, no-cache",
          "User-Agent": "gemini-hub-edge-keepalive/5.3"
        },
        signal: AbortSignal.timeout(6500)
      });
      await res.text().catch(() => "");
      const latencyMs = Date.now() - t0;
      if (res.ok) {
        consecutiveEdge5xx = 0;
        updateState({ lastEdgePingAt: nowIso, lastEdgeLatencyMs: latencyMs, edgeHealthy: true });
        return;
      }
      if (res.status >= 502 && res.status <= 530) {
        consecutiveEdge5xx += 1;
        updateState({ lastEdgePingAt: nowIso, lastEdgeLatencyMs: latencyMs, edgeHealthy: false });
        log("error", `Public edge keepalive https://${domain}/health returned HTTP ${res.status} (${consecutiveEdge5xx}/2)`);
        if (consecutiveEdge5xx >= 2) {
          recycleTunnelProcess(`Public edge https://${domain}/health returned HTTP ${res.status} 2x consecutively`);
        } else if (!edgeQuickRetryTimer && !stopped) {
          edgeQuickRetryTimer = setTimeout(() => {
            edgeQuickRetryTimer = null;
            probePublicEdge().catch(() => {});
          }, 4000);
          if (typeof edgeQuickRetryTimer.unref === "function") edgeQuickRetryTimer.unref();
        }
      }
    } catch {
      // Transient outbound network blip; do not kill tunnel unless /ready or Cloudflare 5xx confirms wedge.
    } finally {
      edgePingInFlight = false;
    }
  }

  function startEdgeKeepaliveLoop() {
    if (edgeKeepaliveInterval || stopped) return;
    if (process.env.NODE_ENV === "test" && !enableEdgeKeepaliveInTest) return;
    if (!edgeKeepaliveMs || edgeKeepaliveMs <= 0) return;
    edgeKeepaliveInterval = setInterval(() => {
      probePublicEdge().catch(() => {});
    }, edgeKeepaliveMs);
    if (typeof edgeKeepaliveInterval.unref === "function") edgeKeepaliveInterval.unref();
  }

  function scheduleRestart(reason) {
    if (stopped || restartTimer) return;
    if (stableTimer) { clearTimeout(stableTimer); stableTimer = null; }
    const delay = backoffMs;
    backoffMs = Math.min(MAX_RESTART_MS, backoffMs * 2);
    updateState({ status: "offline", readyConnections: 0, adoptedExternal: false, lastCheckedAt: new Date().toISOString() });
    log("error", `Tunnel (${state.mode}) stopped (${reason}). Reconnecting in ${Math.round(delay / 1000)}s...`);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      spawnTunnel();
    }, delay);
    if (typeof restartTimer.unref === "function") restartTimer.unref();
  }

  async function probeReady(targetChild) {
    if (stopped || (!adoptedExternal && child !== targetChild)) return;
    const nowIso = new Date().toISOString();
    try {
      const res = await fetch(LOCAL_READY_ENDPOINT, { signal: AbortSignal.timeout(2000) });
      const data = await res.json().catch(() => null);
      const conns = typeof data?.readyConnections === "number" ? data.readyConnections : (res.ok ? 1 : 0);
      if (conns > 0) {
        const becameOnline = state.status !== "online";
        everReady = true;
        consecutiveZeroReady = 0;
        updateState({ status: "online", readyConnections: conns, adoptedExternal, lastCheckedAt: nowIso });
        startEdgeKeepaliveLoop();
        if (becameOnline) {
          probePublicEdge().catch(() => {});
        }
        return;
      }
      if (everReady || adoptedExternal || Date.now() - spawnedAt > 20_000) {
        consecutiveZeroReady += 1;
        updateState({ status: consecutiveZeroReady >= 2 ? "offline" : "connecting", readyConnections: 0, lastCheckedAt: nowIso });
        if (consecutiveZeroReady >= 3) {
          recycleTunnelProcess("cloudflared /ready reported readyConnections=0 3x consecutively");
        }
      } else {
        updateState({ status: "connecting", readyConnections: 0, lastCheckedAt: nowIso });
      }
    } catch {
      if (adoptedExternal) {
        consecutiveZeroReady += 1;
        if (consecutiveZeroReady >= 2) {
          adoptedExternal = false;
          clearTimers();
          log("info", "Adopted cloudflared is no longer reachable; spawning managed tunnel...");
          spawnTunnel();
        }
        return;
      }
      if (everReady) {
        consecutiveZeroReady += 1;
        updateState({ status: "offline", readyConnections: 0, lastCheckedAt: nowIso });
        if (consecutiveZeroReady >= 3) {
          recycleTunnelProcess("cloudflared /ready probe failed 3x");
        }
      } else {
        state.lastCheckedAt = nowIso;
      }
    }
  }

  async function tryAdoptExistingNamedTunnel({ mode, protocol, domain }) {
    if (mode !== "cloudflare-named" || (process.env.NODE_ENV === "test" && !enableEdgeKeepaliveInTest)) return false;
    try {
      const res = await fetch(LOCAL_READY_ENDPOINT, { signal: AbortSignal.timeout(1200) });
      if (!res.ok) return false;
      const data = await res.json().catch(() => null);
      const conns = typeof data?.readyConnections === "number" ? data.readyConnections : 0;
      if (conns <= 0) return false;
      adoptedExternal = true;
      everReady = true;
      consecutiveZeroReady = 0;
      consecutiveEdge5xx = 0;
      backoffMs = BASE_RESTART_MS;
      updateState({
        mode,
        status: "online",
        readyConnections: conns,
        protocol,
        publicDomain: domain,
        adoptedExternal: true,
        lastCheckedAt: new Date().toISOString()
      });
      log("info", `Adopted active Cloudflare Named Tunnel (${domain || "named"}, readyConnections=${conns}, zero-downtime hot swap)`);
      probeInterval = setInterval(() => probeReady(null), PROBE_INTERVAL_MS);
      if (typeof probeInterval.unref === "function") probeInterval.unref();
      startEdgeKeepaliveLoop();
      probePublicEdge().catch(() => {});
      return true;
    } catch {
      return false;
    }
  }

  async function spawnTunnel() {
    if (stopped) return;
    const cfg = getConfig() || {};
    const mode = resolveTunnelMode(cfg, argv, tunnelCfgPath);
    const port = Number(cfg.port) || 28790;
    const protocol = forcedProtocol || String(cfg.tunnelProtocol || "http2").trim() || "http2";
    const domain = cleanPublicDomain(cfg.publicDomain);

    if (mode === "none" || mode === "local") {
      updateState({ mode: "local", status: "local", readyConnections: 0, protocol: "", publicDomain: domain, adoptedExternal: false, lastCheckedAt: new Date().toISOString() });
      log("info", `Tunnel disabled (mode=local). MCP listening on 127.0.0.1:${port}`);
      return;
    }

    let args;
    if (mode === "cloudflare-named") {
      if (!fs.existsSync(tunnelCfgPath)) {
        updateState({ mode, status: "offline", readyConnections: 0, protocol, publicDomain: domain, adoptedExternal: false, lastCheckedAt: new Date().toISOString() });
        log("error", `Named tunnel config missing: ${tunnelCfgPath}. Local MCP remains online.`);
        return;
      }
      if (await tryAdoptExistingNamedTunnel({ mode, protocol, domain })) {
        return;
      }
      const tunnelName = String(cfg.tunnelName || "gemini-hub");
      try { fs.rmSync(urlFile, { force: true }); } catch {}
      args = buildCloudflaredArgs({ mode, tunnelCfgPath, tunnelName, port, protocol });
      log("info", `Starting Cloudflare Named Tunnel (${domain || tunnelName}, protocol=${protocol}, tlsmlkem=0, no-prechecks)...`);
    } else if (mode === "cloudflare-quick") {
      args = buildCloudflaredArgs({ mode, port, protocol });
      log("info", `Starting Cloudflare Quick Tunnel (-> 127.0.0.1:${port}, protocol=${protocol}, tlsmlkem=0, no-prechecks)...`);
    } else {
      updateState({ mode: "local", status: "local", readyConnections: 0, protocol: "", publicDomain: domain, adoptedExternal: false, lastCheckedAt: new Date().toISOString() });
      log("error", `Unsupported tunnelMode="${mode}" in single-process supervisor; staying local-only.`);
      return;
    }

    adoptedExternal = false;
    everReady = false;
    consecutiveZeroReady = 0;
    consecutiveEdge5xx = 0;
    spawnedAt = Date.now();
    updateState({ mode, status: "connecting", readyConnections: 0, protocol, publicDomain: domain, adoptedExternal: false, lastCheckedAt: new Date().toISOString() });

    const isDetachedNamed = mode === "cloudflare-named" && process.env.NODE_ENV !== "test";
    const proc = spawn(cfBin, args, {
      cwd: rootDir,
      env: buildCloudflaredEnv(process.env),
      detached: isDetachedNamed,
      stdio: isDetachedNamed ? "ignore" : ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    if (isDetachedNamed) {
      proc.unref?.();
    }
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
          log("info", `Quick tunnel ready: ${origin}`);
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
    spawnTunnel().catch((err) => {
      log("error", `Failed to initialize tunnel: ${err?.message || err}`);
    });
  }

  function stop({ preserveNamedTunnel = false } = {}) {
    stopped = true;
    clearTimers();
    const proc = child;
    child = null;
    const keepAlive = preserveNamedTunnel && state.mode === "cloudflare-named" && process.env.NODE_ENV !== "test";
    adoptedExternal = false;
    if (proc && !keepAlive) {
      killProcessTreeBestEffort(proc.pid, proc);
    }
    if (!keepAlive) {
      updateState({ status: state.mode === "local" ? "local" : "offline", readyConnections: 0, adoptedExternal: false, lastCheckedAt: new Date().toISOString() });
    }
  }

  function reconfigure() {
    clearTimers();
    const proc = child;
    child = null;
    if (adoptedExternal) {
      adoptedExternal = false;
      killExternalCloudflaredForConfig(tunnelCfgPath);
    } else if (proc) {
      killProcessTreeBestEffort(proc.pid, proc);
    }
    started = true;
    stopped = false;
    backoffMs = BASE_RESTART_MS;
    spawnTunnel().catch((err) => {
      log("error", `Failed to reconfigure tunnel: ${err?.message || err}`);
    });
    return getStatus();
  }

  return { start, stop, reconfigure, getStatus };
}
