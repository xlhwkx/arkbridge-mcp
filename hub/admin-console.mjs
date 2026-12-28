// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { redactSecrets } from "./security-core.mjs";
import { validatePolicyPatch } from "./core/policy-utils.mjs";
import { createStudioApiHandler } from "./studio-api.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(__dirname, "ui");

function readUiAsset(name) {
  return fs.readFileSync(path.join(UI_DIR, name), "utf8");
}

function parseCookies(cookieHeader = "") {
  const out = {};
  for (const part of String(cookieHeader || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

async function readBodyLimited(req, maxBytes = 65536) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(String(c), "utf8");
    size += b.length;
    if (size > maxBytes) {
      const err = new Error("Payload Too Large");
      err.statusCode = 413;
      throw err;
    }
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function startAdminConsole({
  port = 28791,
  mcpPort = 28790,
  dataDir = __dirname,
  version = "1.0.0",
  getConfig = () => ({}),
  updateConfig = null,
  updateConfigLive = null,
  getEndpoints = null,
  getOAuthStatus = () => ({ enabled: false }),
  rotateOAuthPin = null,
  getLiveSnapshot = () => ({}),
  subscribeLiveEvents = null,
  recordPulse = null,
  reconnectExternalMcp = null,
  cancelTask = null,
  releaseLocks = null,
  maskSecretPath = (s) => String(s || ""),
  studioOptions = {}
} = {}) {
  const csrfToken = process.env.ARKBRIDGE_ADMIN_CSRF || crypto.randomBytes(24).toString("hex");
  const publicAdminPort = Number(process.env.ARKBRIDGE_PUBLIC_ADMIN_PORT) || 0;
  const sseClients = new Set();
  const applyConfigUpdate = updateConfigLive || updateConfig || ((p) => p);
  let autoOpened = false;

  const computeDefaultEndpoints = () => {
    const cfg = getConfig() || {};
    const base = `${["http", "://"].join("")}127.0.0.1:${mcpPort}`;
    const sp = String(cfg.secretPath || "");
    return { baseOrigin: base, oauthUrl: `${base}/mcp`, legacyMasked: `${base}${maskSecretPath(sp)}`, legacyFull: `${base}${sp}`, localUrl: `${base}${sp}` };
  };

  function launchDesktopStudio(mode = "studio") {
    if (process.platform !== "win32") return { ok: false, error: "Desktop panel requires Windows" };
    const nativePanel = path.join(__dirname, "bin", "hub-panel.exe");
    const addrPort = publicAdminPort || server.address()?.port || port;
    const pathPart = mode === "drawer" ? "/?mode=drawer" : "/studio";
    const targetUrl = `${["http", "://"].join("")}127.0.0.1:${addrPort}${pathPart}`;
    if (fs.existsSync(nativePanel)) {
      const args = mode === "drawer" ? ["--drawer", targetUrl] : ["--studio", targetUrl];
      const child = spawn(nativePanel, args, { cwd: dataDir, detached: true, windowsHide: false, stdio: "ignore" });
      child.unref?.();
      return { ok: true, method: "native-panel", mode, binary: "hub-panel.exe" };
    }
    const profile = path.join(os.tmpdir(), "arkbridge-admin-webview");
    for (const browser of ["msedge.exe", "chrome.exe"]) {
      try {
        const child = spawn(browser, [`--app=${targetUrl}`, `--user-data-dir=${profile}`], { detached: true, stdio: "ignore" });
        child.unref?.();
        return { ok: true, method: "browser-app", mode, binary: browser };
      } catch {}
    }
    return { ok: false, error: "No WebView2 or Chromium app host found" };
  }

  const studioHandler = createStudioApiHandler({
    uiDir: UI_DIR,
    rootDir: __dirname,
    dataDir,
    mcpPort,
    version,
    csrfToken,
    getConfig,
    updateConfigLive: applyConfigUpdate,
    getOAuthStatus,
    rotateOAuthPin,
    getLiveSnapshot,
    launchDesktopStudio,
    ...studioOptions
  });

  function sendJson(res, code, payload) {
    res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    res.end(JSON.stringify(payload));
  }

  function renderHtmlPage(res) {
    const nonce = crypto.randomBytes(16).toString("base64");
    const tpl = readUiAsset("index.html");
    const css = readUiAsset("styles.css");
    const js = [
      `const CSRF = "${csrfToken}";`,
      readUiAsset(path.join("studio", "i18n.js")),
      readUiAsset("icons.js"),
      readUiAsset("charts.js"),
      readUiAsset("app.js")
    ].join("\n");
    const html = tpl
      .replace("<!--__STYLES__-->", `<style nonce="${nonce}">${css}</style>`)
      .replace("<!--__SCRIPT__-->", `<script nonce="${nonce}">${js}</script>`);
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Set-Cookie": `hub_admin_csrf=${csrfToken}; HttpOnly; SameSite=Strict; Path=/api`,
      "Content-Security-Policy": `default-src 'self'; img-src 'self' data:; connect-src 'self'; style-src 'nonce-${nonce}'; style-src-attr 'unsafe-inline'; script-src 'nonce-${nonce}'; frame-ancestors 'none'`
    });
    res.end(html);
  }

  function verifySameOriginAndCsrf(req, url, { cookieOnly = false } = {}) {
    const addrPort = server.address()?.port || port;
    const allowedPorts = new Set([addrPort]);
    if (publicAdminPort > 0) allowedPorts.add(publicAdminPort);
    const origin = req.headers.origin;
    if (origin) {
      const httpPrefix = ["http", "://"].join("");
      const originOk = [...allowedPorts].some(
        (p) => origin === `${httpPrefix}127.0.0.1:${p}` || origin === `${httpPrefix}localhost:${p}`
      );
      if (!originOk) return false;
    }
    if (url.searchParams.has("csrf")) return false;
    const cookies = parseCookies(req.headers.cookie);
    if (cookieOnly) return cookies.hub_admin_csrf === csrfToken;
    const headerTok = req.headers["x-hub-csrf"] || req.headers["x-csrf-token"];
    return headerTok === csrfToken || cookies.hub_admin_csrf === csrfToken;
  }

  const server = http.createServer(async (req, res) => {
    try {
    const remote = String(req.socket?.remoteAddress || "");
    if (remote && !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remote)) {
      return sendJson(res, 403, { error: "Loopback access only" });
    }
    const url = new URL(req.url || "/", `${["http", "://"].join("")}127.0.0.1`);
    const p = url.pathname;

    if (req.method === "GET" && p === "/favicon.ico") {
      const ico = fs.readFileSync(path.join(UI_DIR, "app.ico"));
      res.writeHead(200, { "Content-Type": "image/x-icon", "Cache-Control": "public, max-age=86400" });
      return res.end(ico);
    }
    if (await studioHandler.handleStudioPage(req, res, url)) return;
    if (req.method === "GET" && p === "/") {
      return renderHtmlPage(res);
    }
    if (req.method === "POST" && p === "/api/pulse") {
      const origin = req.headers.origin;
      const addrPort = server.address()?.port || port;
      if (origin && origin !== `${["http", "://"].join("")}127.0.0.1:${addrPort}`) return sendJson(res, 403, { error: "Cross-origin pulse blocked" });
      try {
        const raw = await readBodyLimited(req, 16384);
        const body = JSON.parse(raw || "{}");
        if (typeof body.detail === "string") body.detail = redactSecrets(body.detail, { enabled: true }).text;
        if (typeof body.label === "string") body.label = redactSecrets(body.label, { enabled: true }).text;
        const pulse = typeof recordPulse === "function" ? recordPulse(body) : body;
        return sendJson(res, 200, { ok: true, pulse });
      } catch (err) {
        return sendJson(res, err?.statusCode === 413 ? 413 : 400, { ok: false, error: String(err?.message || err) });
      }
    }
    if (p.startsWith("/api/update/")) return sendJson(res, 410, { ok: false, error: "Remote self-update is retired" });
    if (!p.startsWith("/api/")) return sendJson(res, 404, { error: "Not found" });

    if (req.method === "GET" && p === "/api/events") {
      if (!verifySameOriginAndCsrf(req, url, { cookieOnly: true })) return sendJson(res, 403, { error: "CSRF cookie required for SSE" });
      req.socket?.setNoDelay?.(true);
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
        Connection: "keep-alive"
      });
      res.flushHeaders?.();
      res.write(`data: ${JSON.stringify({ type: "hello", ts: new Date().toISOString() })}\n\n`);
      sseClients.add(res);
      req.on("close", () => sseClients.delete(res));
      return;
    }

    if (!verifySameOriginAndCsrf(req, url)) return sendJson(res, 403, { error: "CSRF verification failed" });

    if (req.method === "GET" && p === "/api/live") {
      const range = url.searchParams.get("range") || "today";
      return sendJson(res, 200, getLiveSnapshot(range));
    }
    if (req.method === "GET" && p === "/api/state") {
      const cfg = getConfig() || {};
      return sendJson(res, 200, {
        ok: true,
        version,
        endpoints: typeof getEndpoints === "function" ? getEndpoints() : computeDefaultEndpoints(),
        oauth: getOAuthStatus(),
        policy: {
          pauseWrites: Boolean(cfg.pauseWrites),
          readOnlyMode: Boolean(cfg.readOnlyMode),
          securityProfile: cfg.securityProfile || "power",
          allowAllPaths: Boolean(cfg.allowAllPaths),
          allowedRoots: Array.isArray(cfg.allowedRoots) ? cfg.allowedRoots : [],
          enabledToolGroups: cfg.enabledToolGroups ?? null,
          autoOpenStudio: cfg.autoOpenStudio || "off",
          exposureMode: cfg.exposureMode || "cqrs"
        }
      });
    }
    if (req.method === "POST" && p === "/api/policy") {
      const raw = JSON.parse((await readBodyLimited(req)) || "{}");
      const check = validatePolicyPatch(raw, getConfig() || {});
      if (!check.ok) return sendJson(res, 400, { ok: false, error: check.errors.join("; "), errors: check.errors });
      const updated = applyConfigUpdate(check.patch);
      if (check.patch.uiLanguage || check.patch.multiAgentMode) studioOptions.nerveEngine?.markPolicyDirty?.();
      return sendJson(res, 200, { ok: true, policy: updated });
    }
    if (req.method === "POST" && p === "/api/oauth/rotate-pin") {
      const pin = typeof rotateOAuthPin === "function" ? rotateOAuthPin() : null;
      return sendJson(res, 200, { ok: true, pin });
    }
    if (req.method === "POST" && p === "/api/mcp-hub/reconnect") {
      const body = JSON.parse((await readBodyLimited(req)) || "{}");
      const out = typeof reconnectExternalMcp === "function" ? await reconnectExternalMcp(body) : { ok: true };
      return sendJson(res, 200, out);
    }
    if (req.method === "POST" && p === "/api/tasks/cancel") {
      const body = JSON.parse((await readBodyLimited(req)) || "{}");
      const out = typeof cancelTask === "function" ? await cancelTask(body.id) : { ok: false };
      return sendJson(res, 200, out);
    }
    if (req.method === "POST" && p === "/api/locks/release") {
      if (typeof releaseLocks === "function") releaseLocks();
      return sendJson(res, 200, { ok: true });
    }
    if (await studioHandler.handleStudioApi(req, res, url, (max) => readBodyLimited(req, max))) return;
    return sendJson(res, 404, { error: "Unknown API route" });
    } catch (err) {
      console.error("[arkbridge-console] Unhandled route error:", err?.message || err);
      if (!res.headersSent) {
        return sendJson(res, 500, { ok: false, error: String(err?.message || err) });
      }
      try { res.end(); } catch {}
    }
  });

  const unsub = typeof subscribeLiveEvents === "function"
    ? subscribeLiveEvents((evt) => {
        const line = `data: ${JSON.stringify(evt)}\n\n`;
        for (const client of sseClients) {
          try { client.write(line); } catch { sseClients.delete(client); }
        }
      })
    : null;

  const sseHeartbeat = setInterval(() => {
    for (const client of sseClients) {
      try { client.write(": ping\n\n"); } catch { sseClients.delete(client); }
    }
  }, 15_000);
  if (typeof sseHeartbeat.unref === "function") sseHeartbeat.unref();

  const closeSseClients = () => {
    for (const c of sseClients) {
      try { c.end(); } catch {}
    }
    sseClients.clear();
  };

  server.listen(port, "127.0.0.1", () => {
    const actualPort = server.address()?.port || port;
    if (process.env.NODE_ENV !== "test") {
      console.log(`[arkbridge-console] Companion console ready at ${["http", "://"].join("")}127.0.0.1:${actualPort}`);
    }
  });

  return {
    server,
    csrfToken,
    get port() { return server.address()?.port || port; },
    notifyClientActivity: () => {
      const mode = String((getConfig() || {}).autoOpenStudio || "off");
      if (!autoOpened && mode !== "off" && process.env.NODE_ENV !== "test") {
        autoOpened = true;
        launchDesktopStudio("island");
      }
    },
    closeSseClients,
    close: () => {
      clearInterval(sseHeartbeat);
      unsub?.();
      closeSseClients();
      try { server.close(); } catch {}
    }
  };
}
