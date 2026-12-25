import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validatePolicyPatch } from "./core/policy-utils.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(__dirname, "ui");
const PROXY_HEADERS = ["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "cf-connecting-ip", "x-real-ip", "forwarded", "via"];
const MAX_SSE_CLIENTS = 16;
const SSE_HEARTBEAT_MS = 15000;
const POLICY_KEYS = [
  "readOnlyMode", "disableShell", "secretShield", "sensitivePathGuard", "authMode", "allowAllPaths",
  "strictBuiltInPaths", "allowBuiltInMcpScan", "allowedRoots", "tunnelMode", "securityProfile",
  "pauseWrites", "externalMcpServers", "enabledToolGroups", "visionProxyUrl", "allowedOrigins", "autoOpenStudio", "studioWindowMode"
];
const BOOL_KEYS = new Set(["readOnlyMode", "disableShell", "secretShield", "sensitivePathGuard", "allowAllPaths", "strictBuiltInPaths", "allowBuiltInMcpScan", "pauseWrites"]);
const ENUMS = {
  authMode: ["legacy", "oauth2", "dual"],
  securityProfile: ["power", "standard", "readonly"],
  autoOpenStudio: ["on-activity", "on-client", "on-start", "off"],
  studioWindowMode: ["app", "browser"]
};

let uiBundle = null;
const loadUiBundle = () => uiBundle || (uiBundle = {
  html: fs.readFileSync(path.join(UI_DIR, "index.html"), "utf8"),
  css: fs.readFileSync(path.join(UI_DIR, "styles.css"), "utf8"),
  icons: fs.readFileSync(path.join(UI_DIR, "icons.js"), "utf8"),
  charts: fs.readFileSync(path.join(UI_DIR, "charts.js"), "utf8"),
  js: fs.readFileSync(path.join(UI_DIR, "app.js"), "utf8"),
  islandHtml: fs.readFileSync(path.join(UI_DIR, "island.html"), "utf8"),
  islandCss: fs.readFileSync(path.join(UI_DIR, "island.css"), "utf8"),
  islandJs: fs.readFileSync(path.join(UI_DIR, "island.js"), "utf8"),
  favicon: fs.existsSync(path.join(UI_DIR, "app.ico")) ? fs.readFileSync(path.join(UI_DIR, "app.ico")) : null
});
function renderHtml(csrfToken, nonce, isIsland = false) {
  const b = loadUiBundle(), tpl = isIsland ? b.islandHtml : b.html, css = isIsland ? b.islandCss : b.css, js = isIsland ? b.islandJs : b.js;
  return tpl
    .replace("<!--__STYLES__-->", () => `<style nonce="${nonce}">\n${css}\n</style>`)
    .replace("<!--__SCRIPT__-->", () => `<script nonce="${nonce}">\nconst CSRF = ${JSON.stringify(csrfToken)};\n${b.icons}\n${b.charts}\n${js}\n</script>`);
}

const pickEnum = (v, list, fb) => { const n = String(v || "").trim().toLowerCase(); return list.includes(n) ? n : fb; };
const isLoopbackAddr = (a) => a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1";
const isLoopbackHost = (h, p) => { const v = String(h || "").trim().toLowerCase(); return v === `127.0.0.1:${p}` || v === `localhost:${p}` || v === `[::1]:${p}`; };
function safeEq(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8"), bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length !== bb.length) { crypto.timingSafeEqual(ba, ba); return false; }
  return crypto.timingSafeEqual(ba, bb);
}
async function readJsonBody(req, maxBytes = 128 * 1024) {
  const chunks = []; let total = 0;
  for await (const c of req) { total += c.length; if (total > maxBytes) throw new Error("Body too large"); chunks.push(c); }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? JSON.parse(raw) : {};
}
function writeJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" });
  res.end(JSON.stringify(obj));
}
function parseCookies(hdr) {
  const out = Object.create(null);
  for (const part of String(hdr || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) { const k = part.slice(0, i).trim(); if (k) out[k] = part.slice(i + 1).trim(); }
  }
  return out;
}

function openStudioWindow(portNum, mode = "app") {
  try {
    const p = Number.parseInt(String(portNum), 10);
    if (!Number.isInteger(p) || p < 1 || p > 65535) return { ok: false, error: "Invalid local port" };
    if (process.platform !== "win32") return { ok: false, error: "Studio window popout is only supported on Windows" };
    const url = `http://127.0.0.1:${p}`;
    if (String(mode || "app").toLowerCase() !== "browser") {
      const nativePanel = path.join(__dirname, "bin", "hub-panel.exe");
      if (fs.existsSync(nativePanel)) {
        const child = spawn(nativePanel, [`--url=${url}/island`], { detached: true, stdio: "ignore", windowsHide: false });
        child.on("error", () => {}); child.unref();
        return { ok: true, method: "native-panel", binary: "hub-panel.exe" };
      }
      const pf = process.env.ProgramFiles || "C:\\Program Files", pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", la = process.env.LOCALAPPDATA || "";
      const bins = [
        path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"), path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
        path.join(pf, "Google", "Chrome", "Application", "chrome.exe"), path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
        la && path.join(la, "Google", "Chrome", "Application", "chrome.exe"), la && path.join(la, "Microsoft", "Edge", "Application", "msedge.exe")
      ].filter(Boolean);
      const bin = bins.find((b) => { try { return fs.existsSync(b); } catch { return false; } });
      if (bin) {
        const child = spawn(bin, [`--app=${url}`, "--window-size=380,820", `--user-data-dir=${path.join(os.tmpdir(), "gemini-hub-studio-profile")}`], { detached: true, stdio: "ignore", windowsHide: false });
        child.on("error", () => {}); child.unref();
        return { ok: true, method: "app-window", binary: path.basename(bin) };
      }
    }
    const child = spawn("rundll32.exe", ["url.dll,FileProtocolHandler", url], { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => {}); child.unref();
    return { ok: true, method: "browser" };
  } catch { return { ok: false, error: "Failed to open local studio window" }; }
}

export function startAdminConsole(opts = {}) {
  loadUiBundle();
  const port = opts.port ?? 0, mcpPort = opts.mcpPort ?? 28790, version = opts.version || "4.0.0", dataDir = opts.dataDir || os.tmpdir();
  const getConfig = opts.getConfig || (() => ({}));
  const applyUpdate = opts.updateConfigLive || opts.updateConfig || ((p) => ({ ...(getConfig() || {}), ...p }));
  const subLive = opts.subscribeLiveEvents || opts.subscribeLive;
  const doCancel = opts.cancelLiveTask || opts.cancelTask || (async () => ({ ok: false, error: "Task cancel not configured" }));
  const doReconnect = opts.reconnectMcpHub || (opts.mcpHub?.reconnect ? (id) => opts.mcpHub.reconnect(id) : async () => ({ ok: false, error: "MCP Hub not configured" }));
  const releaseLock = opts.releaseLock || (() => ({ released: 0 }));
  const maskSecretPath = opts.maskSecretPath || ((p) => String(p || ""));
  const runValidate = opts.validatePolicyPatch || validatePolicyPatch;

  const csrfToken = crypto.randomBytes(24).toString("hex");
  const urlFile = path.join(dataDir, "current-public-url.txt");
  const stampFile = path.join(dataDir, ".studio-auto-open.json");
  const sseClients = new Set();
  let hbTimer = null, lastHbMs = 0, autoOpened = false, listening = false, unsubLive = null;

  const stopHb = () => { if (sseClients.size === 0 && hbTimer) { clearInterval(hbTimer); hbTimer = null; } };
  const dropSse = (r) => { sseClients.delete(r); stopHb(); };
  const pruneSse = () => { for (const r of [...sseClients]) if (r.writableEnded || r.destroyed) sseClients.delete(r); stopHb(); };
  function ensureHb() {
    if (hbTimer) return;
    hbTimer = setInterval(() => {
      if (sseClients.size === 0) return stopHb();
      let alive = 0;
      for (const r of [...sseClients]) {
        if (r.writableEnded || r.destroyed) { sseClients.delete(r); continue; }
        try { r.write(": ping\n\n"); alive++; } catch { sseClients.delete(r); }
      }
      if (alive > 0) lastHbMs = Date.now();
      stopHb();
    }, SSE_HEARTBEAT_MS);
    hbTimer.unref?.();
  }
  function broadcastSse(evt) {
    if (!sseClients.size) return;
    const payload = `data: ${JSON.stringify(evt)}\n\n`;
    for (const r of [...sseClients]) {
      if (r.writableEnded || r.destroyed) { dropSse(r); continue; }
      try { r.write(payload); } catch { dropSse(r); }
    }
  }
  if (typeof subLive === "function") unsubLive = subLive(broadcastSse);

  function maybeAutoOpen(trigger) {
    if (!listening || autoOpened || process.env.GEMINI_HUB_NO_AUTO_OPEN === "1" || process.env.NODE_ENV === "test") return;
    const cfg = getConfig() || {}, mode = String(cfg.autoOpenStudio || "on-activity").trim().toLowerCase();
    if (mode === "off" || (trigger === "start" && mode !== "on-start") || (trigger === "client" && mode !== "on-activity" && mode !== "on-client")) return;
    let recent = false;
    try { if (fs.existsSync(stampFile)) { const d = JSON.parse(fs.readFileSync(stampFile, "utf8")); recent = Number.isFinite(d?.atMs) && (Date.now() - d.atMs) < 90000; } } catch {}
    if (sseClients.size > 0 || (Date.now() - lastHbMs) < 15000 || recent) { autoOpened = true; return; }
    autoOpened = true;
    try { fs.writeFileSync(stampFile, JSON.stringify({ atMs: Date.now() }), "utf8"); } catch {}
    const out = openStudioWindow(server.address()?.port || port, cfg.studioWindowMode || "app");
    if (out.ok) console.log(`[admin-console] Auto-opened companion console (${out.method})`);
  }

  const resolveTunnelMode = (cfg) =>
    String(opts.tunnelModeOverride || process.env.GEMINI_HUB_TUNNEL_MODE_OVERRIDE || "").trim().toLowerCase()
    || String(cfg.tunnelMode || "").trim().toLowerCase()
    || (fs.existsSync(path.join(dataDir, "tunnel-config.yml")) ? "cloudflare-named" : "cloudflare-quick");

  function fallbackEndpoints(cfg) {
    let origin = `http://127.0.0.1:${mcpPort}`;
    const tm = resolveTunnelMode(cfg);
    if (tm !== "none") {
      const dom = String(cfg.publicDomain || "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
      const validDom = dom && dom.toLowerCase() !== "mcp.example.com" ? dom : "";
      let fileOrigin = "";
      try { if (fs.existsSync(urlFile)) { const raw = fs.readFileSync(urlFile, "utf8").trim(); if (raw) fileOrigin = new URL(raw).origin; } } catch {}
      if (tm === "cloudflare-named" && validDom) origin = `https://${validDom}`;
      else if (fileOrigin) origin = fileOrigin;
      else if (validDom && tm !== "cloudflare-quick") origin = `https://${validDom}`;
    }
    return { oauthUrl: `${origin}/mcp`, legacyMasked: `${origin}${maskSecretPath(cfg.secretPath)}`, legacyFull: `${origin}${cfg.secretPath || ""}` };
  }

  function buildState(effPort) {
    const cfg = getConfig() || {}, authMode = pickEnum(cfg.authMode, ENUMS.authMode, "legacy"), tunnelMode = resolveTunnelMode(cfg);
    const oa = opts.oauth2?.getStatus ? opts.oauth2.getStatus() : (typeof opts.getOAuthStatus === "function" ? opts.getOAuthStatus() : null);
    const toks = Array.isArray(oa?.tokens) ? oa.tokens : (Array.isArray(oa?.activeTokens) ? oa.activeTokens : []);
    return {
      version, platform: process.platform, mcpPort, adminPort: effPort, tunnelMode,
      endpoints: typeof opts.getEndpoints === "function" ? opts.getEndpoints(cfg) : fallbackEndpoints(cfg),
      policy: {
        pauseWrites: Boolean(cfg.pauseWrites), allowAllPaths: Boolean(cfg.allowAllPaths), allowedRoots: Array.isArray(cfg.allowedRoots) ? cfg.allowedRoots : [],
        autoOpenStudio: pickEnum(cfg.autoOpenStudio, ENUMS.autoOpenStudio, "on-activity"), studioWindowMode: pickEnum(cfg.studioWindowMode, ENUMS.studioWindowMode, "app"),
        securityProfile: pickEnum(cfg.securityProfile, ENUMS.securityProfile, "power"), authMode, tunnelMode,
        strictBuiltInPaths: Boolean(cfg.strictBuiltInPaths), allowBuiltInMcpScan: Boolean(cfg.allowBuiltInMcpScan), enabledToolGroups: cfg.enabledToolGroups ?? null
      },
      oauth: {
        enabled: oa?.enabled !== undefined ? Boolean(oa.enabled) : authMode !== "legacy", pin: String(oa?.pin || ""),
        tokens: toks.map((t) => ({ id: String(t.id || t.hash || ""), clientName: String(t.clientName || t.client_name || t.client_id || "client"), expiresAt: t.expiresAt || t.expires_at || null }))
      }
    };
  }
  function defaultLive() {
    const cfg = getConfig() || {};
    return {
      ts: new Date().toISOString(), uptimeSec: Math.floor(process.uptime()), inFlight: [], recentActivity: [], tasks: [], runningTasksCount: 0,
      activeLocks: typeof opts.getLocks === "function" ? (opts.getLocks() || {}) : {}, pauseWrites: Boolean(cfg.pauseWrites),
      securityProfile: pickEnum(cfg.securityProfile, ENUMS.securityProfile, "power"),
      tunnel: typeof opts.getTunnelStatus === "function" ? opts.getTunnelStatus() : { mode: resolveTunnelMode(cfg), status: "local", readyConnections: 0, protocol: "", publicDomain: "", lastCheckedAt: null },
      externalMcp: opts.mcpHub?.listServers ? opts.mcpHub.listServers() : [],
      speedStats: { totalCalls: 0, errCount: 0, lastMs: 0, p50Ms: 0, p95Ms: 0, recentMs: [] }, activePulse: null
    };
  }

  function handlePolicy(body, res) {
    const patch = {};
    for (const k of POLICY_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(body, k)) continue;
      if (ENUMS[k]) {
        const v = String(body[k] ?? "").trim().toLowerCase();
        if (!ENUMS[k].includes(v)) return writeJson(res, 400, { ok: false, error: `Invalid ${k} "${v}".` });
        patch[k] = v;
      } else if (BOOL_KEYS.has(k)) {
        if (typeof body[k] !== "boolean") return writeJson(res, 400, { ok: false, error: `${k} must be a boolean.` });
        patch[k] = body[k];
      } else patch[k] = body[k];
    }
    const v = runValidate(patch, getConfig() || {});
    if (!v.ok) return writeJson(res, 400, { ok: false, error: (v.errors || []).join("; "), errors: v.errors || [] });
    const updated = applyUpdate(patch) || {};
    return writeJson(res, 200, { ok: true, policy: patch, version, updatedKeys: Object.keys(patch), restartRequired: v.restartRequired || [], allowedRoots: updated.allowedRoots });
  }

  const server = http.createServer(async (req, res) => {
    if (!isLoopbackAddr(req.socket?.remoteAddress)) return writeJson(res, 403, { error: "Loopback only." });
    for (const h of PROXY_HEADERS) if (req.headers[h]) return writeJson(res, 403, { error: `Proxy header "${h}" rejected.` });
    const effPort = server.address()?.port || port;
    if (!isLoopbackHost(req.headers.host, effPort)) return writeJson(res, 403, { error: "Invalid Host header." });
    let url;
    try { url = new URL(req.url || "/", `http://127.0.0.1:${effPort}`); } catch { return writeJson(res, 400, { error: "Invalid URL." }); }
    if (url.pathname === "/favicon.ico" && req.method === "GET") { const fav = loadUiBundle().favicon; if (fav) { res.writeHead(200, { "Content-Type": "image/x-icon", "Cache-Control": "public, max-age=86400", "X-Content-Type-Options": "nosniff" }); return res.end(fav); } res.writeHead(204, { "Cache-Control": "public, max-age=86400" }); return res.end(); }

    if ((url.pathname === "/" || url.pathname === "/island") && req.method === "GET") {
      lastHbMs = Date.now();
      const nonce = crypto.randomBytes(16).toString("base64");
      const isIslandReq = url.pathname === "/island" || url.searchParams.get("mode") === "island";
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store",
        "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
        "Set-Cookie": `hub_admin_csrf=${csrfToken}; HttpOnly; SameSite=Strict; Path=/api`,
        "Content-Security-Policy": `default-src 'self'; style-src 'nonce-${nonce}'; style-src-attr 'unsafe-inline'; script-src 'nonce-${nonce}'; frame-ancestors 'none'`
      });
      return res.end(renderHtml(csrfToken, nonce, isIslandReq));
    }

    if (req.headers.origin) {
      let ok = false;
      try { const o = new URL(String(req.headers.origin)); ok = (o.protocol === "http:" || o.protocol === "https:") && isLoopbackHost(o.host, effPort); } catch {}
      if (!ok) return writeJson(res, 403, { error: "Cross-origin request blocked." });
    }
    const sfs = String(req.headers["sec-fetch-site"] || "").toLowerCase();
    if (sfs && sfs !== "same-origin" && sfs !== "none") return writeJson(res, 403, { error: "Cross-site request blocked." });

    if (url.pathname === "/api/pulse" && req.method === "POST") {
      try {
        const b = await readJsonBody(req, 16 * 1024);
        const pulse = typeof opts.recordPulse === "function" ? opts.recordPulse(b) : (broadcastSse({ type: "pulse", ...(b || {}) }), b || {});
        return writeJson(res, 200, { ok: true, pulse });
      } catch (err) {
        return writeJson(res, err?.message === "Body too large" ? 413 : (err instanceof SyntaxError ? 400 : 500), { ok: false, error: err?.message === "Body too large" ? "Body too large" : (err instanceof SyntaxError ? "Invalid JSON body" : "Internal server error") });
      }
    }
    const cookies = parseCookies(req.headers.cookie);
    if (url.pathname === "/api/events" && req.method === "GET") {
      if (url.searchParams.has("csrf") || !safeEq(cookies.hub_admin_csrf, csrfToken)) return writeJson(res, 403, { error: "Invalid CSRF token." });
      pruneSse();
      if (sseClients.size >= MAX_SSE_CLIENTS) return writeJson(res, 429, { error: `Too many SSE clients (max ${MAX_SSE_CLIENTS}).` });
      lastHbMs = Date.now(); autoOpened = true;
      res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Connection": "keep-alive" });
      res.on("error", () => dropSse(res)); req.on("close", () => dropSse(res)); res.on("close", () => dropSse(res));
      res.write(`data: ${JSON.stringify({ type: "hello", ts: new Date().toISOString() })}\n\n`);
      sseClients.add(res); ensureHb();
      return;
    }

    const hdrCsrf = req.headers["x-hub-csrf"] || req.headers["x-csrf-token"];
    if (!safeEq(hdrCsrf, csrfToken) || (cookies.hub_admin_csrf !== undefined && !safeEq(cookies.hub_admin_csrf, csrfToken))) {
      return writeJson(res, 403, { error: "Invalid CSRF token." });
    }

    try {
      switch (`${req.method} ${url.pathname}`) {
        case "GET /api/live": lastHbMs = Date.now(); return writeJson(res, 200, typeof opts.getLiveSnapshot === "function" ? opts.getLiveSnapshot() : defaultLive());
        case "GET /api/state": lastHbMs = Date.now(); return writeJson(res, 200, buildState(effPort));
        case "POST /api/policy": return handlePolicy(await readJsonBody(req), res);
        case "POST /api/tasks/cancel": { const b = await readJsonBody(req); if (!b?.id) return writeJson(res, 400, { ok: false, error: "Missing task id" }); const out = await doCancel(String(b.id)); return writeJson(res, out?.ok ? 200 : 400, out); }
        case "POST /api/locks/release": { const b = await readJsonBody(req); return writeJson(res, 200, { ok: true, ...releaseLock(b?.slot ? String(b.slot) : "") }); }
        case "POST /api/mcp-hub/reconnect": { const b = await readJsonBody(req); try { return writeJson(res, 200, { ok: true, ...(await doReconnect(b?.server ? String(b.server) : undefined)) }); } catch { return writeJson(res, 400, { ok: false, error: "MCP Hub reconnect failed" }); } }
        case "POST /api/studio/popout": { const b = await readJsonBody(req); const out = openStudioWindow(effPort, b?.mode || getConfig()?.studioWindowMode || "app"); return writeJson(res, out.ok ? 200 : 500, out); }
        case "POST /api/oauth/rotate-pin": return writeJson(res, 200, { ok: true, pin: opts.oauth2?.rotatePin ? opts.oauth2.rotatePin() : (typeof opts.rotatePin === "function" ? opts.rotatePin() : "") });
        case "POST /api/oauth/revoke": {
          const b = await readJsonBody(req);
          if (b?.all) return writeJson(res, 200, { ok: true, ...(opts.oauth2?.revokeAllTokens ? opts.oauth2.revokeAllTokens() : (typeof opts.revokeAllTokens === "function" ? opts.revokeAllTokens() : { revoked: 0 })) });
          const id = String(b?.id || "").trim();
          if (!id) return writeJson(res, 400, { ok: false, error: "Token id is required." });
          return writeJson(res, 200, { ok: Boolean(opts.oauth2?.revokeTokenByHash ? opts.oauth2.revokeTokenByHash(id) : (typeof opts.revokeToken === "function" ? opts.revokeToken(id) : false)) });
        }
        default: return writeJson(res, 404, { error: "Not Found" });
      }
    } catch (err) {
      if (err?.message === "Body too large") return writeJson(res, 413, { error: "Body too large" });
      if (err instanceof SyntaxError) return writeJson(res, 400, { error: "Invalid JSON body" });
      return writeJson(res, 500, { error: "Internal server error" });
    }
  });

  server.on("error", (err) => console.error(`[admin-console] Listen failed on 127.0.0.1:${port}: ${err?.message || err}`));
  server.listen(port, "127.0.0.1", () => {
    listening = true;
    console.log(`[admin-console] Companion console ready at http://127.0.0.1:${server.address()?.port || port}`);
    setTimeout(() => maybeAutoOpen("start"), 800).unref();
  });

  return {
    server,
    get port() { return server.address()?.port || port; },
    csrfToken,
    notifyClientActivity: (cid, ev, tool) => {
      if (!ev || ev === "connect" || ev === "tool_start" || ev === "activity") maybeAutoOpen("client");
      if (typeof opts.onClientActivity === "function") { try { opts.onClientActivity(cid, ev, tool); } catch {} }
    },
    openWindow: (mode) => openStudioWindow(server.address()?.port || port, mode || getConfig()?.studioWindowMode || "app"),
    close: () => {
      try { unsubLive?.(); } catch {}
      if (hbTimer) { clearInterval(hbTimer); hbTimer = null; }
      for (const r of [...sseClients]) { sseClients.delete(r); try { r.end(); } catch {} }
      try { server.close(); } catch {}
    }
  };
}
