import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Clean-room local-only Mission Control & Admin Console
// (loopback-isolated separate port, proxy-header rejection, CSRF token + HttpOnly cookie, SSE live feed)

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(__dirname, "ui");

const PROXY_HEADERS = [
  "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto",
  "cf-connecting-ip", "x-real-ip", "forwarded", "via"
];
const MAX_SSE_CLIENTS = 16;
const SSE_HEARTBEAT_MS = 15000;

const POLICY_ALLOWED_KEYS = [
  "readOnlyMode", "disableShell", "secretShield", "sensitivePathGuard",
  "authMode", "allowAllPaths", "strictBuiltInPaths", "allowBuiltInMcpScan",
  "allowedRoots", "tunnelMode", "securityProfile",
  "pauseWrites", "externalMcpServers", "enabledToolGroups", "visionProxyUrl",
  "allowedOrigins", "autoOpenStudio", "studioWindowMode"
];
const POLICY_BOOL_KEYS = new Set([
  "readOnlyMode", "disableShell", "secretShield", "sensitivePathGuard",
  "allowAllPaths", "strictBuiltInPaths", "allowBuiltInMcpScan", "pauseWrites"
]);
const POLICY_ENUMS = {
  authMode: ["legacy", "oauth2", "dual"],
  securityProfile: ["power", "standard", "readonly"],
  autoOpenStudio: ["on-client", "on-start", "off"],
  studioWindowMode: ["app", "browser"]
};

let cachedUiBundle = null;

function loadUiBundle() {
  if (cachedUiBundle) return cachedUiBundle;
  cachedUiBundle = {
    html: fs.readFileSync(path.join(UI_DIR, "index.html"), "utf8"),
    css: fs.readFileSync(path.join(UI_DIR, "styles.css"), "utf8"),
    js: fs.readFileSync(path.join(UI_DIR, "app.js"), "utf8")
  };
  return cachedUiBundle;
}

function renderConsoleHtml(csrfToken, cspNonce = "") {
  const { html, css, js } = loadUiBundle();
  const safeStyle = `<style nonce="${cspNonce}">\n${css}\n</style>`;
  const safeScript = `<script nonce="${cspNonce}">\nconst CSRF = ${JSON.stringify(csrfToken)};\n${js}\n</script>`;
  return html
    .replace("<!--__STYLES__-->", () => safeStyle)
    .replace("<!--__SCRIPT__-->", () => safeScript);
}

function pickEnum(val, allowed, fallback) {
  const norm = String(val || "").trim().toLowerCase();
  return allowed.includes(norm) ? norm : fallback;
}

function isLoopbackAddress(addr) {
  const s = String(addr || "");
  return s === "127.0.0.1" || s === "::1" || s === "::ffff:127.0.0.1";
}

function isLoopbackHost(hostHeader, port) {
  const h = String(hostHeader || "").trim().toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}` || h === `[::1]:${port}`;
}

function safeEq(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length !== bb.length) {
    crypto.timingSafeEqual(ba, ba);
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

async function readJsonBody(req, maxBytes = 128 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > maxBytes) throw new Error("Body too large");
    chunks.push(c);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}

function writeJson(res, status, obj) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer"
  });
  res.end(JSON.stringify(obj));
}

function parseCookies(cookieHeader) {
  const out = Object.create(null);
  for (const part of String(cookieHeader || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    if (k) out[k] = part.slice(idx + 1).trim();
  }
  return out;
}

function findChromiumAppBinary() {
  if (process.platform !== "win32") return null;
  const pf = process.env.ProgramFiles || "C:\\Program Files";
  const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const localApp = process.env.LOCALAPPDATA || "";
  const candidates = [
    path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
    path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
    localApp ? path.join(localApp, "Google", "Chrome", "Application", "chrome.exe") : "",
    localApp ? path.join(localApp, "Microsoft", "Edge", "Application", "msedge.exe") : ""
  ].filter(Boolean);
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  return null;
}

function openStudioWindow(portNum, mode = "app") {
  try {
    const safePort = Number.parseInt(String(portNum), 10);
    if (!Number.isInteger(safePort) || safePort < 1 || safePort > 65535) {
      return { ok: false, error: "Invalid local port" };
    }
    if (process.platform !== "win32") {
      return { ok: false, error: "Studio window popout is only supported on Windows" };
    }
    const url = `http://127.0.0.1:${safePort}`;
    const wantApp = String(mode || "app").toLowerCase() !== "browser";
    if (wantApp) {
      const bin = findChromiumAppBinary();
      if (bin) {
        const child = spawn(bin, [`--app=${url}`, "--window-size=1280,840"], {
          detached: true,
          stdio: "ignore",
          windowsHide: false
        });
        child.on("error", () => {});
        child.unref();
        return { ok: true, method: "app-window", binary: path.basename(bin) };
      }
    }
    const child = spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], {
      detached: true,
      stdio: "ignore",
      windowsHide: true
    });
    child.on("error", () => {});
    child.unref();
    return { ok: true, method: "browser" };
  } catch {
    return { ok: false, error: "Failed to open local studio window" };
  }
}

let pickerInFlight = false;

function pickNativeFolder() {
  if (process.platform !== "win32") {
    return Promise.resolve({ cancelled: true, error: "Folder picker is only supported on Windows." });
  }
  if (pickerInFlight) {
    return Promise.resolve({ cancelled: true, error: "Folder picker is already open." });
  }
  pickerInFlight = true;
  return new Promise((resolve) => {
    const done = (val) => { pickerInFlight = false; resolve(val); };
    const ps = [
      "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);",
      "Add-Type -AssemblyName System.Windows.Forms;",
      "$owner = New-Object System.Windows.Forms.Form; $owner.TopMost = $true; $owner.StartPosition = 'CenterScreen';",
      "$d = New-Object System.Windows.Forms.FolderBrowserDialog;",
      "$d.Description = 'Select workspace folder for Local Master Hub';",
      "$d.ShowNewFolderButton = $true;",
      "try { if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.SelectedPath) } } finally { $owner.Dispose(); $d.Dispose() }"
    ].join(" ");
    execFile("powershell.exe", ["-NoProfile", "-STA", "-Command", ps], { timeout: 120000, windowsHide: true }, (err, stdout) => {
      if (err) return done({ cancelled: true, error: "Folder picker unavailable" });
      const picked = String(stdout || "").trim();
      done(picked ? { cancelled: false, path: picked } : { cancelled: true });
    });
  });
}

export function startAdminConsole({
  port,
  mcpPort,
  version,
  dataDir = os.tmpdir(),
  getConfig,
  updateConfig,
  rotateSecretPath,
  getOAuthStatus,
  rotatePin,
  revokeAllTokens,
  revokeToken,
  getAgents,
  setAgentEnabled,
  readAuditRecent,
  getMetrics = () => ({ totalEvents: 0, tools: [] }),
  validatePolicyPatch = () => ({ ok: true, errors: [], restartRequired: [] }),
  getCheckpoints = () => [],
  restoreCheckpoint = () => ({ ok: false }),
  getMcpHubStatus = () => [],
  scanMcpHub = () => [],
  reconnectMcpHub = async () => ({ ok: false }),
  toolGroupsCatalog = {},
  getClientsState = () => ({ clients: [], activeLocks: {} }),
  releaseLock = () => ({ released: 0 }),
  getClientPermissions = () => ({ clients: [], toolGroups: {}, allToolsCount: 0, globalDefaults: {} }),
  saveClientPermission = () => ({ ok: false, error: "Not configured" }),
  createClientPath = () => ({ ok: false, error: "Not configured" }),
  deleteClientPath = () => ({ ok: false, error: "Not configured" }),
  getLiveSnapshot = () => ({ ts: new Date().toISOString(), uptimeSec: 0, inFlight: [], recentActivity: [], clients: [], activeLocks: {}, tasks: [], runningTasksCount: 0 }),
  getHealthMatrix = () => ({ summary: {}, subsystems: [], groups: [] }),
  getTasksList = () => [],
  cancelTask = async () => ({ ok: false }),
  getUpdateStatus = () => ({ current: version, latest: null, updateAvailable: false, shouldPrompt: false }),
  checkUpdateNow = async () => getUpdateStatus(),
  snoozeUpdate = () => getUpdateStatus(),
  skipUpdate = () => getUpdateStatus(),
  subscribeLive = null,
  tunnelModeOverride = "",
  maskSecretPath
}) {
  // Warm and validate separated UI assets at startup
  loadUiBundle();

  const csrfToken = crypto.randomBytes(24).toString("hex");
  const urlFile = path.join(dataDir, "current-public-url.txt");
  const autoOpenStampFile = path.join(dataDir, ".studio-auto-open.json");
  const sseClients = new Set();
  let sseHeartbeatTimer = null;
  let lastUiHeartbeatMs = 0;
  let hasAutoOpenedOnce = false;
  let isListening = false;
  let unsubscribeLive = null;

  function wasRecentlyAutoOpenedAcrossRestarts(windowMs = 90000) {
    try {
      if (!fs.existsSync(autoOpenStampFile)) return false;
      const d = JSON.parse(fs.readFileSync(autoOpenStampFile, "utf8"));
      return Number.isFinite(d?.atMs) && (Date.now() - d.atMs) < windowMs;
    } catch { return false; }
  }

  function markAutoOpenedStamp() {
    try { fs.writeFileSync(autoOpenStampFile, JSON.stringify({ atMs: Date.now() }), "utf8"); } catch {}
  }

  function isUiOpen() {
    return sseClients.size > 0 || (Date.now() - lastUiHeartbeatMs) < 15000;
  }

  function stopSseHeartbeatIfIdle() {
    if (sseClients.size === 0 && sseHeartbeatTimer) {
      clearInterval(sseHeartbeatTimer);
      sseHeartbeatTimer = null;
    }
  }

  function dropSseClient(res) {
    sseClients.delete(res);
    stopSseHeartbeatIfIdle();
  }

  function pruneDeadSseClients() {
    for (const res of [...sseClients]) {
      if (res.writableEnded || res.destroyed) sseClients.delete(res);
    }
    stopSseHeartbeatIfIdle();
  }

  function ensureSseHeartbeat() {
    if (sseHeartbeatTimer) return;
    sseHeartbeatTimer = setInterval(() => {
      if (sseClients.size === 0) return stopSseHeartbeatIfIdle();
      let alive = 0;
      for (const res of [...sseClients]) {
        if (res.writableEnded || res.destroyed) { sseClients.delete(res); continue; }
        try { res.write(": ping\n\n"); alive++; } catch { sseClients.delete(res); }
      }
      if (alive > 0) lastUiHeartbeatMs = Date.now();
      stopSseHeartbeatIfIdle();
    }, SSE_HEARTBEAT_MS);
    if (typeof sseHeartbeatTimer.unref === "function") sseHeartbeatTimer.unref();
  }

  function broadcastSse(evt) {
    if (!sseClients.size) return;
    const payload = `data: ${JSON.stringify(evt)}\n\n`;
    for (const res of [...sseClients]) {
      if (res.writableEnded || res.destroyed) { dropSseClient(res); continue; }
      try { res.write(payload); } catch { dropSseClient(res); }
    }
  }

  if (typeof subscribeLive === "function") {
    unsubscribeLive = subscribeLive((evt) => broadcastSse(evt));
  }

  function maybeAutoOpen(trigger) {
    if (!isListening || hasAutoOpenedOnce) return;
    if (process.env.GEMINI_HUB_NO_AUTO_OPEN === "1" || process.env.NODE_ENV === "test") return;
    const cfg = getConfig() || {};
    const mode = String(cfg.autoOpenStudio || "on-client").trim().toLowerCase();
    if (mode === "off") return;
    if (trigger === "start" && mode !== "on-start") return;
    if (trigger === "client" && mode !== "on-client") return;
    if (isUiOpen() || wasRecentlyAutoOpenedAcrossRestarts(90000)) {
      hasAutoOpenedOnce = true;
      return;
    }
    hasAutoOpenedOnce = true;
    markAutoOpenedStamp();
    const effectivePort = server.address()?.port || port;
    const winMode = String(cfg.studioWindowMode || "app").trim().toLowerCase();
    const out = openStudioWindow(effectivePort, winMode);
    if (out.ok) console.log(`[admin-console] Auto-opened Mission Control (${out.method})`);
  }

  function resolveEffectiveTunnelMode(cfg) {
    const ov = String(tunnelModeOverride || process.env.GEMINI_HUB_TUNNEL_MODE_OVERRIDE || "").trim().toLowerCase();
    if (ov) return ov;
    return String(cfg.tunnelMode || "").trim().toLowerCase() ||
      (fs.existsSync(path.join(dataDir, "tunnel-config.yml")) ? "cloudflare-named" : "cloudflare-quick");
  }

  function computeEndpoints(cfg) {
    let baseOrigin = `http://127.0.0.1:${mcpPort}`;
    const effectiveTunnelMode = resolveEffectiveTunnelMode(cfg);
    if (effectiveTunnelMode !== "none") {
      const domain = String(cfg.publicDomain || "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
      const validDomain = domain && domain.toLowerCase() !== "mcp.example.com" ? domain : "";
      let urlOrigin = "";
      if (fs.existsSync(urlFile)) {
        try {
          const raw = fs.readFileSync(urlFile, "utf8").trim();
          if (raw) urlOrigin = new URL(raw).origin;
        } catch {}
      }
      if (effectiveTunnelMode === "cloudflare-named" && validDomain) baseOrigin = `https://${validDomain}`;
      else if (urlOrigin) baseOrigin = urlOrigin;
      else if (validDomain && effectiveTunnelMode !== "cloudflare-quick") baseOrigin = `https://${validDomain}`;
    }
    return {
      oauthUrl: `${baseOrigin}/mcp`,
      legacyMasked: `${baseOrigin}${maskSecretPath(cfg.secretPath)}`,
      legacyFull: `${baseOrigin}${cfg.secretPath || ""}`
    };
  }

  function buildStatePayload(effectivePort) {
    const cfg = getConfig();
    return {
      version,
      platform: process.platform,
      arch: process.arch,
      mcpPort,
      adminPort: effectivePort,
      dataDir,
      tunnelMode: resolveEffectiveTunnelMode(cfg),
      endpoints: computeEndpoints(cfg),
      oauth: getOAuthStatus(),
      policy: {
        readOnlyMode: Boolean(cfg.readOnlyMode),
        disableShell: Boolean(cfg.disableShell),
        securityProfile: pickEnum(cfg.securityProfile, POLICY_ENUMS.securityProfile, "power"),
        pauseWrites: Boolean(cfg.pauseWrites),
        secretShield: cfg.secretShield !== false,
        sensitivePathGuard: cfg.sensitivePathGuard !== false,
        authMode: pickEnum(cfg.authMode, POLICY_ENUMS.authMode, "legacy"),
        allowAllPaths: Boolean(cfg.allowAllPaths),
        strictBuiltInPaths: Boolean(cfg.strictBuiltInPaths),
        allowBuiltInMcpScan: Boolean(cfg.allowBuiltInMcpScan),
        allowedRoots: Array.isArray(cfg.allowedRoots) ? cfg.allowedRoots : [],
        enabledToolGroups: Array.isArray(cfg.enabledToolGroups) ? cfg.enabledToolGroups : [],
        externalMcpServers: (cfg.externalMcpServers && typeof cfg.externalMcpServers === "object") ? cfg.externalMcpServers : {},
        autoOpenStudio: pickEnum(cfg.autoOpenStudio, POLICY_ENUMS.autoOpenStudio, "on-client"),
        studioWindowMode: pickEnum(cfg.studioWindowMode, POLICY_ENUMS.studioWindowMode, "app")
      },
      toolGroupsCatalog,
      clientsState: getClientsState(),
      agents: getAgents()
    };
  }

  function handlePolicyUpdate(body, res) {
    const patch = {};
    for (const k of POLICY_ALLOWED_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(body, k)) continue;
      if (POLICY_ENUMS[k]) {
        const v = String(body[k] ?? "").trim().toLowerCase();
        if (!POLICY_ENUMS[k].includes(v)) {
          return writeJson(res, 400, { ok: false, error: `Invalid ${k} "${v}". Allowed: ${POLICY_ENUMS[k].join(", ")}.` });
        }
        patch[k] = v;
      } else if (POLICY_BOOL_KEYS.has(k)) {
        if (typeof body[k] !== "boolean") return writeJson(res, 400, { ok: false, error: `${k} must be a boolean.` });
        patch[k] = body[k];
      } else {
        patch[k] = body[k];
      }
    }
    const validation = validatePolicyPatch(patch, getConfig());
    if (!validation.ok) {
      return writeJson(res, 400, { ok: false, error: validation.errors.join("; "), errors: validation.errors });
    }
    const updated = updateConfig(patch);
    return writeJson(res, 200, {
      ok: true,
      policy: patch,
      version,
      updatedKeys: Object.keys(patch),
      restartRequired: validation.restartRequired || [],
      allowedRoots: updated.allowedRoots
    });
  }

  const server = http.createServer(async (req, res) => {
    if (!isLoopbackAddress(req.socket?.remoteAddress)) {
      return writeJson(res, 403, { error: "Admin console accepts loopback connections only." });
    }
    for (const h of PROXY_HEADERS) {
      if (req.headers[h]) return writeJson(res, 403, { error: `Proxy header "${h}" rejected on local Admin Console.` });
    }
    const effectivePort = server.address()?.port || port;
    if (!isLoopbackHost(req.headers.host, effectivePort)) {
      return writeJson(res, 403, { error: "Invalid Host header for local Admin Console." });
    }

    let url;
    try {
      url = new URL(req.url || "/", `http://127.0.0.1:${port}`);
    } catch {
      return writeJson(res, 400, { error: "Invalid request URL." });
    }

    if (url.pathname === "/favicon.ico" && req.method === "GET") {
      res.writeHead(204, { "Cache-Control": "public, max-age=86400" });
      return res.end();
    }

    if (url.pathname === "/" && req.method === "GET") {
      lastUiHeartbeatMs = Date.now();
      const cspNonce = crypto.randomBytes(16).toString("base64");
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Set-Cookie": `hub_admin_csrf=${csrfToken}; HttpOnly; SameSite=Strict; Path=/api/events`,
        "Content-Security-Policy": `default-src 'self'; style-src 'nonce-${cspNonce}'; style-src-attr 'unsafe-inline'; script-src 'nonce-${cspNonce}'; frame-ancestors 'none'`
      });
      return res.end(renderConsoleHtml(csrfToken, cspNonce));
    }

    const reqOrigin = req.headers.origin;
    if (reqOrigin) {
      let originOk = false;
      try {
        const ou = new URL(String(reqOrigin));
        originOk = (ou.protocol === "http:" || ou.protocol === "https:") && isLoopbackHost(ou.host, effectivePort);
      } catch {}
      if (!originOk) return writeJson(res, 403, { error: "Cross-origin request blocked." });
    }

    const secFetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
    if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
      return writeJson(res, 403, { error: "Cross-site request blocked." });
    }

    // SSE live feed: authenticated strictly via HttpOnly SameSite=Strict cookie (no URL query CSRF)
    if (url.pathname === "/api/events" && req.method === "GET") {
      const cookies = parseCookies(req.headers.cookie);
      if (!safeEq(cookies.hub_admin_csrf, csrfToken)) {
        return writeJson(res, 403, { error: "Invalid CSRF token." });
      }
      pruneDeadSseClients();
      if (sseClients.size >= MAX_SSE_CLIENTS) {
        return writeJson(res, 429, { error: `Too many active SSE clients (max ${MAX_SSE_CLIENTS}).` });
      }
      lastUiHeartbeatMs = Date.now();
      hasAutoOpenedOnce = true;
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Connection": "keep-alive"
      });
      res.on("error", () => dropSseClient(res));
      req.on("close", () => dropSseClient(res));
      res.on("close", () => dropSseClient(res));
      res.write(`data: ${JSON.stringify({ type: "hello", ts: new Date().toISOString() })}\n\n`);
      sseClients.add(res);
      ensureSseHeartbeat();
      return;
    }

    if (!safeEq(req.headers["x-csrf-token"], csrfToken)) {
      return writeJson(res, 403, { error: "Invalid CSRF token." });
    }

    try {
      const key = `${req.method} ${url.pathname}`;
      switch (key) {
        case "GET /api/live":
          lastUiHeartbeatMs = Date.now();
          return writeJson(res, 200, getLiveSnapshot());
        case "GET /api/health-matrix":
          return writeJson(res, 200, getHealthMatrix());
        case "GET /api/tasks": {
          const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 25));
          return writeJson(res, 200, { tasks: getTasksList(limit) });
        }
        case "POST /api/tasks/cancel": {
          const body = await readJsonBody(req);
          if (!body?.id) return writeJson(res, 400, { ok: false, error: "Missing task id" });
          const out = await cancelTask(String(body.id));
          return writeJson(res, out?.ok ? 200 : 400, out);
        }
        case "GET /api/update":
          return writeJson(res, 200, getUpdateStatus());
        case "POST /api/update/check":
          return writeJson(res, 200, await checkUpdateNow());
        case "POST /api/update/snooze": {
          const body = await readJsonBody(req);
          return writeJson(res, 200, snoozeUpdate(body?.hours ?? 24));
        }
        case "POST /api/update/skip": {
          const body = await readJsonBody(req);
          return writeJson(res, 200, skipUpdate(body?.version || ""));
        }
        case "POST /api/update/simulate":
          return writeJson(res, 410, { ok: false, error: "Remote self-update simulation disabled in private self-hosted build" });
        case "POST /api/update/apply":
          return writeJson(res, 410, { ok: false, error: "Remote self-update disabled in private self-hosted build" });
        case "POST /api/studio/popout": {
          const body = await readJsonBody(req);
          const mode = String(body?.mode || getConfig()?.studioWindowMode || "app").toLowerCase();
          const out = openStudioWindow(effectivePort, mode);
          return writeJson(res, out.ok ? 200 : 500, out);
        }
        case "GET /api/state":
          lastUiHeartbeatMs = Date.now();
          return writeJson(res, 200, buildStatePayload(effectivePort));
        case "GET /api/audit": {
          const limit = Number(url.searchParams.get("limit")) || 80;
          const tool = url.searchParams.get("tool") || "";
          const onlyErrors = url.searchParams.get("onlyErrors") === "1";
          return writeJson(res, 200, { entries: readAuditRecent({ limit, tool, onlyErrors }) });
        }
        case "GET /api/metrics":
          return writeJson(res, 200, getMetrics());
        case "POST /api/policy":
          return handlePolicyUpdate(await readJsonBody(req), res);
        case "POST /api/agent-toggle": {
          const body = await readJsonBody(req);
          if (!body?.id) return writeJson(res, 400, { error: "Missing agent id" });
          setAgentEnabled(String(body.id), Boolean(body.enabled));
          return writeJson(res, 200, { ok: true, id: body.id, enabled: Boolean(body.enabled) });
        }
        case "POST /api/secret-path/rotate":
          if (typeof rotateSecretPath !== "function") return writeJson(res, 501, { error: "rotateSecretPath not configured" });
          return writeJson(res, 200, { ok: true, masked: rotateSecretPath().masked });
        case "POST /api/oauth/rotate-pin":
          return writeJson(res, 200, { ok: true, pin: rotatePin() });
        case "POST /api/oauth/revoke-all":
          return writeJson(res, 200, { ok: true, ...revokeAllTokens() });
        case "POST /api/oauth/revoke": {
          const body = await readJsonBody(req);
          const id = String(body?.id || "").trim();
          if (!id) return writeJson(res, 400, { ok: false, error: "Token id is required." });
          return writeJson(res, 200, { ok: revokeToken(id) });
        }
        case "POST /api/pick-folder":
          return writeJson(res, 200, await pickNativeFolder());
        case "GET /api/checkpoints":
          return writeJson(res, 200, { checkpoints: getCheckpoints(Number(url.searchParams.get("limit") || 20)) });
        case "POST /api/checkpoints/restore": {
          const body = await readJsonBody(req);
          if (!body?.id) return writeJson(res, 400, { error: "Missing checkpoint id" });
          try {
            return writeJson(res, 200, restoreCheckpoint(String(body.id)));
          } catch (cpErr) {
            console.error("[admin-console] Checkpoint restore failed:", cpErr?.message || cpErr);
            return writeJson(res, 400, { ok: false, error: "Checkpoint restore failed (invalid id or missing backup)" });
          }
        }
        case "GET /api/mcp-hub":
          return writeJson(res, 200, { servers: getMcpHubStatus() });
        case "POST /api/mcp-hub/scan":
          return writeJson(res, 200, { discovered: scanMcpHub() });
        case "POST /api/mcp-hub/reconnect": {
          const body = await readJsonBody(req);
          try {
            const out = await reconnectMcpHub(body?.server ? String(body.server) : undefined);
            return writeJson(res, 200, { ok: true, ...out });
          } catch (err) {
            console.error("[admin-console] MCP Hub reconnect failed:", err?.message || err);
            return writeJson(res, 400, { ok: false, error: "MCP Hub reconnect failed" });
          }
        }
        case "POST /api/locks/release": {
          const body = await readJsonBody(req);
          return writeJson(res, 200, { ok: true, ...releaseLock(body?.slot ? String(body.slot) : "") });
        }
        case "GET /api/clients/permissions":
          return writeJson(res, 200, getClientPermissions());
        case "POST /api/clients/permissions": {
          const body = await readJsonBody(req);
          const clientId = String(body?.clientId || "").trim();
          if (!clientId) return writeJson(res, 400, { ok: false, error: "Missing clientId" });
          const out = saveClientPermission(clientId, body?.patch || body);
          return writeJson(res, out?.ok ? 200 : 400, out);
        }
        case "POST /api/clients/create": {
          const body = await readJsonBody(req);
          const clientId = String(body?.clientId || "").trim();
          if (!clientId) return writeJson(res, 400, { ok: false, error: "Missing clientId" });
          const out = createClientPath(clientId, body);
          return writeJson(res, out?.ok ? 200 : 400, out);
        }
        case "POST /api/clients/delete": {
          const body = await readJsonBody(req);
          const clientId = String(body?.clientId || "").trim();
          if (!clientId) return writeJson(res, 400, { ok: false, error: "Missing clientId" });
          const out = deleteClientPath(clientId);
          return writeJson(res, out?.ok ? 200 : 400, out);
        }
        default:
          return writeJson(res, 404, { error: "Not Found" });
      }
    } catch (err) {
      if (err?.message === "Body too large") return writeJson(res, 413, { error: "Body too large" });
      if (err instanceof SyntaxError) return writeJson(res, 400, { error: "Invalid JSON body" });
      console.error("[admin-console] Request handler error:", err?.message || err);
      return writeJson(res, 500, { error: "Internal server error" });
    }
  });

  server.on("error", (err) => {
    console.error(`[admin-console] Failed to listen on http://127.0.0.1:${port}: ${err?.message || err}`);
  });

  server.listen(port, "127.0.0.1", () => {
    isListening = true;
    const effectivePort = server.address()?.port || port;
    console.log(`[admin-console] Local-only Mission Control ready at http://127.0.0.1:${effectivePort} (never exposed to tunnel)`);
    setTimeout(() => maybeAutoOpen("start"), 800).unref();
  });

  return {
    server,
    get port() { return server.address()?.port || port; },
    csrfToken,
    notifyClientActivity: (_clientId, event) => {
      if (event === "connect" || event === "tool_start") maybeAutoOpen("client");
    },
    notifyUpdateAvailable: () => {},
    openWindow: (mode) => {
      const effectivePort = server.address()?.port || port;
      return openStudioWindow(effectivePort, mode || getConfig()?.studioWindowMode || "app");
    },
    close: () => {
      try { if (typeof unsubscribeLive === "function") unsubscribeLive(); } catch {}
      if (sseHeartbeatTimer) { clearInterval(sseHeartbeatTimer); sseHeartbeatTimer = null; }
      for (const r of [...sseClients]) {
        sseClients.delete(r);
        try { r.end(); } catch {}
      }
      try { server.close(); } catch {}
    }
  };
}
