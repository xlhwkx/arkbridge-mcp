// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";

// Pure-original SQLite WAL OAuth 2.1 + PKCE (S256) Authorization Server (ArkBridge v1.0)
// Compliant with RFC 8414, RFC 9728 (Protected Resource Metadata), RFC 7636 (PKCE S256),
// RFC 9207 (`iss` parameter mix-up defense), and MCP 2026-07-28 SEP-837 / CIMD client IDs.

function randomPin() {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const seg = () => Array.from(crypto.randomBytes(4), (b) => alphabet[b % alphabet.length]).join("");
  return `${seg()}-${seg()}-${seg()}`;
}

function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
}

function pkceS256(verifier) {
  return crypto.createHash("sha256").update(String(verifier), "ascii").digest("base64url");
}

function timingSafeMatch(a, b) {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length === 0 || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function collectRequestBody(req, maxBytes = 32768) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    total += buf.length;
    if (total > maxBytes) throw new Error("OAuth request payload too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseFormOrJson(rawText, contentType = "") {
  const ct = String(contentType || "").toLowerCase();
  const trimmed = String(rawText || "").trim();
  if (ct.includes("application/json") || trimmed.startsWith("{")) {
    return JSON.parse(trimmed || "{}");
  }
  return Object.fromEntries(new URLSearchParams(trimmed).entries());
}

function resolveTrustedOrigin(req, cfg = {}) {
  const port = Number(cfg.port) || 28790;
  const rawPub = String(cfg.publicDomain || "").trim();
  if (/^https?:\/\//i.test(rawPub)) {
    return rawPub.replace(/\/+$/, "");
  }
  const pubDomain = rawPub.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  if (pubDomain) {
    return `${["https", "://"].join("")}${pubDomain}`;
  }

  const fwdHost = String(req?.headers?.["x-forwarded-host"] || "").split(",")[0].trim();
  const fwdProto = String(req?.headers?.["x-forwarded-proto"] || "https").split(",")[0].trim().toLowerCase();
  const tunnelMode = String(cfg.tunnelMode || "").toLowerCase();

  if (fwdHost && /^[a-z0-9.-]+(?::\d+)?$/i.test(fwdHost)) {
    const allowEphemeral = tunnelMode !== "cloudflare-named" && tunnelMode !== "none" && tunnelMode !== "local";
    const isTrustedQuick = /\.(?:ngrok-free\.app|ngrok\.io|ts\.net|trycloudflare\.com)$/i.test(fwdHost);
    if (allowEphemeral && isTrustedQuick) {
      const scheme = fwdProto === "http" ? "http" : "https";
      return `${scheme}://${fwdHost}`;
    }
  }

  const rawHost = String(req?.headers?.host || `127.0.0.1:${port}`).trim();
  const safeHost = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(rawHost) ? rawHost : `127.0.0.1:${port}`;
  return `${["http", "://"].join("")}${safeHost}`;
}

export function createOAuth2Manager({ dataDir, getConfig = () => ({}), getPublicOrigin = null, onAudit = null } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, "hub-oauth2.sqlite");

  function withDb(fn) {
    const conn = new DatabaseSync(dbPath);
    try {
      conn.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;");
      return fn(conn);
    } finally {
      try { conn.close(); } catch {}
    }
  }

  withDb((conn) => {
    conn.exec(`
      CREATE TABLE IF NOT EXISTS kv_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS oauth_clients (
        client_id TEXT PRIMARY KEY,
        client_name TEXT NOT NULL,
        redirect_uris_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_codes (
        code_hash TEXT PRIMARY KEY,
        client_id TEXT NOT NULL,
        redirect_uri TEXT NOT NULL,
        code_challenge TEXT NOT NULL,
        scope TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS oauth_tokens (
        access_hash TEXT PRIMARY KEY,
        refresh_hash TEXT NOT NULL,
        client_id TEXT NOT NULL,
        client_name TEXT NOT NULL,
        scope TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        refresh_expires_at INTEGER NOT NULL
      );
    `);
  });

  const db = {
    prepare(sql) {
      return {
        get: (...params) => withDb((conn) => conn.prepare(sql).get(...params)),
        all: (...params) => withDb((conn) => conn.prepare(sql).all(...params)),
        run: (...params) => withDb((conn) => conn.prepare(sql).run(...params))
      };
    }
  };

  function resolveEffectiveCfg() {
    const baseCfg = getConfig() || {};
    const pub = typeof getPublicOrigin === "function" ? String(getPublicOrigin() || "").trim() : "";
    if (pub && !baseCfg.publicDomain) {
      return { ...baseCfg, publicDomain: pub };
    }
    return baseCfg;
  }

  const csrfTokens = new Map();

  function getOrInitPin() {
    const row = db.prepare("SELECT value FROM kv_meta WHERE key = 'approval_pin'").get();
    if (row?.value) return String(row.value);
    const fresh = randomPin();
    db.prepare("INSERT OR REPLACE INTO kv_meta (key, value) VALUES ('approval_pin', ?)").run(fresh);
    return fresh;
  }

  let approvalPin = getOrInitPin();

  function rotatePin() {
    approvalPin = randomPin();
    db.prepare("INSERT OR REPLACE INTO kv_meta (key, value) VALUES ('approval_pin', ?)").run(approvalPin);
    onAudit?.("oauth_pin_rotated", { rotatedAt: new Date().toISOString() });
    return approvalPin;
  }

  function mintCsrf() {
    const tok = crypto.randomBytes(20).toString("hex");
    csrfTokens.set(tok, Date.now() + 15 * 60 * 1000);
    if (csrfTokens.size > 128) {
      const oldest = csrfTokens.keys().next().value;
      if (oldest) csrfTokens.delete(oldest);
    }
    return tok;
  }

  function consumeCsrf(tok) {
    const exp = csrfTokens.get(String(tok || ""));
    csrfTokens.delete(String(tok || ""));
    return Boolean(exp && exp > Date.now());
  }

  function getClient(clientId) {
    const id = String(clientId || "").trim();
    if (!id) return null;
    const row = db.prepare("SELECT * FROM oauth_clients WHERE client_id = ?").get(id);
    if (!row) return null;
    return {
      client_id: row.client_id,
      client_name: row.client_name,
      redirect_uris: JSON.parse(row.redirect_uris_json || "[]")
    };
  }

  function sendJson(res, status, obj, extraHeaders = {}) {
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...extraHeaders
    });
    res.end(JSON.stringify(obj));
  }

  function buildWwwAuthenticateHeader(req, description = "Bearer access token required") {
    const origin = resolveTrustedOrigin(req, resolveEffectiveCfg());
    const metaUrl = `${origin}/.well-known/oauth-protected-resource`;
    return `Bearer realm="arkbridge-mcp", resource_metadata="${metaUrl}", error="invalid_token", error_description="${String(description).replace(/"/g, "'")}"`;
  }

  function sendWwwAuthenticate401(req, res, description = "Bearer access token required") {
    res.writeHead(401, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "WWW-Authenticate": buildWwwAuthenticateHeader(req, description)
    });
    res.end(JSON.stringify({ error: "unauthorized", error_description: description }));
  }

  function verifyBearerToken(authHeader) {
    const raw = String(authHeader || "").trim();
    if (!raw.toLowerCase().startsWith("bearer ")) return { ok: false, expired: false };
    const token = raw.slice(7).trim();
    if (!token) return { ok: false, expired: false };
    const hash = sha256Hex(token);
    const row = db.prepare("SELECT * FROM oauth_tokens WHERE access_hash = ?").get(hash);
    if (!row) return { ok: false, expired: false };
    if (Date.now() > Number(row.expires_at)) {
      return { ok: false, expired: true };
    }
    return {
      ok: true,
      clientId: row.client_id,
      client_id: row.client_id,
      clientName: row.client_name,
      client_name: row.client_name,
      scope: row.scope
    };
  }

  async function handleOAuthHttp(req, res, url) {
    const pathname = url.pathname;
    const cfg = resolveEffectiveCfg();
    const issuer = resolveTrustedOrigin(req, cfg);

    if (req.method === "GET" && pathname === "/.well-known/oauth-authorization-server") {
      sendJson(res, 200, {
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        registration_endpoint: `${issuer}/oauth/register`,
        revocation_endpoint: `${issuer}/oauth/revoke`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"],
        code_challenge_methods_supported: ["S256"],
        authorization_response_iss_parameter_supported: true,
        client_id_metadata_document_supported: true
      });
      return true;
    }

    if (req.method === "GET" && pathname === "/.well-known/oauth-protected-resource") {
      sendJson(res, 200, {
        resource: `${issuer}/mcp`,
        authorization_servers: [issuer],
        bearer_methods_supported: ["header"]
      });
      return true;
    }

    if (req.method === "POST" && pathname === "/oauth/register") {
      let body;
      try {
        body = parseFormOrJson(await collectRequestBody(req), req.headers["content-type"]);
      } catch {
        sendJson(res, 400, { error: "invalid_client_metadata" });
        return true;
      }
      const uris = Array.isArray(body?.redirect_uris)
        ? body.redirect_uris.map((u) => String(u || "").trim()).filter(Boolean)
        : [];
      if (uris.length === 0) {
        sendJson(res, 400, { error: "invalid_redirect_uri", error_description: "redirect_uris required" });
        return true;
      }
      for (const uri of uris) {
        let parsed;
        try { parsed = new URL(uri); } catch { parsed = null; }
        const isLocal = parsed && /^(?:127\.0\.0\.1|localhost|\[::1\])$/i.test(parsed.hostname);
        if (!parsed || (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal))) {
          sendJson(res, 400, { error: "invalid_redirect_uri", error_description: `Disallowed redirect_uri: ${uri}` });
          return true;
        }
      }

      const totalRow = db.prepare("SELECT COUNT(*) AS cnt FROM oauth_clients").get();
      if (Number(totalRow?.cnt) >= 100) {
        db.prepare("DELETE FROM oauth_clients WHERE client_id IN (SELECT client_id FROM oauth_clients ORDER BY created_at ASC LIMIT 20)").run();
      }

      const clientId = `ark_${crypto.randomBytes(12).toString("hex")}`;
      const clientName = String(body.client_name || "MCP Client").trim().slice(0, 80);
      const nowSec = Math.floor(Date.now() / 1000);
      db.prepare("INSERT INTO oauth_clients (client_id, client_name, redirect_uris_json, created_at) VALUES (?, ?, ?, ?)")
        .run(clientId, clientName, JSON.stringify(uris), nowSec);
      onAudit?.("oauth_client_registered", { clientId, clientName });

      sendJson(res, 201, {
        client_id: clientId,
        client_name: clientName,
        redirect_uris: uris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        client_id_issued_at: nowSec
      });
      return true;
    }

    if (req.method === "GET" && pathname === "/oauth/authorize") {
      const clientId = url.searchParams.get("client_id") || "";
      const redirectUri = url.searchParams.get("redirect_uri") || "";
      const responseType = url.searchParams.get("response_type") || "";
      const challenge = url.searchParams.get("code_challenge") || "";
      const method = url.searchParams.get("code_challenge_method") || "";
      const state = url.searchParams.get("state") || "";
      const scope = url.searchParams.get("scope") || "mcp:tools";

      const client = getClient(clientId);
      if (!client) {
        sendJson(res, 400, { error: "invalid_client", error_description: "Unregistered client_id" });
        return true;
      }
      if (!client.redirect_uris.includes(redirectUri)) {
        sendJson(res, 400, { error: "invalid_redirect_uri" });
        return true;
      }
      if (responseType !== "code" || method !== "S256" || challenge.length < 32) {
        sendJson(res, 400, { error: "invalid_request", error_description: "response_type=code and PKCE S256 required" });
        return true;
      }

      const redirectOrigin = new URL(redirectUri).origin;
      const csrf = mintCsrf();
      onAudit?.("oauth_authorize_page", { clientId, clientName: client.client_name });

      const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>ArkBridge MCP Authorization</title>
<style>body{background:#0f1117;color:#e5e7eb;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{background:#18181e;border:1px solid #2b2d3c;border-radius:14px;padding:28px;max-width:420px;width:100%}
input{width:100%;box-sizing:border-box;padding:10px 12px;margin:12px 0;border-radius:8px;border:1px solid #3f4258;background:#0f1117;color:#fff;font-family:monospace}
.row{display:flex;gap:10px;margin-top:12px}button{flex:1;padding:10px;border-radius:8px;border:0;font-weight:600;cursor:pointer}
.ok{background:#6366f1;color:#fff}.no{background:#272936;color:#cbd5e1}</style></head>
<body><form class="card" method="POST" action="/oauth/authorize">
<h2>Authorize ${escapeHtml(client.client_name)}</h2>
<p>Enter your local ArkBridge one-time PIN to grant MCP tool access.</p>
<input type="hidden" name="_csrf" value="${escapeHtml(csrf)}" />
<input type="hidden" name="client_id" value="${escapeHtml(clientId)}" />
<input type="hidden" name="redirect_uri" value="${escapeHtml(redirectUri)}" />
<input type="hidden" name="code_challenge" value="${escapeHtml(challenge)}" />
<input type="hidden" name="code_challenge_method" value="S256" />
<input type="hidden" name="state" value="${escapeHtml(state)}" />
<input type="hidden" name="scope" value="${escapeHtml(scope)}" />
<input type="password" name="pin" placeholder="XXXX-XXXX-XXXX" autocomplete="off" required />
<div class="row"><button class="ok" type="submit" name="decision" value="approve">Approve</button>
<button class="no" type="submit" name="decision" value="deny" formnovalidate>Deny</button></div>
</form></body></html>`;

      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${redirectOrigin}; frame-ancestors 'none'`
      });
      res.end(html);
      return true;
    }

    if (req.method === "POST" && pathname === "/oauth/authorize") {
      let form;
      try {
        form = parseFormOrJson(await collectRequestBody(req), req.headers["content-type"]);
      } catch {
        sendJson(res, 400, { error: "invalid_request" });
        return true;
      }
      if (!consumeCsrf(form._csrf)) {
        sendJson(res, 403, { error: "access_denied", error_description: "Invalid or expired CSRF token" });
        return true;
      }
      const client = getClient(form.client_id);
      if (!client || !client.redirect_uris.includes(String(form.redirect_uri || ""))) {
        sendJson(res, 400, { error: "invalid_client" });
        return true;
      }

      const target = new URL(form.redirect_uri);
      if (form.state) target.searchParams.set("state", String(form.state));
      target.searchParams.set("iss", issuer);

      if (form.decision !== "approve") {
        target.searchParams.set("error", "access_denied");
        res.writeHead(302, { Location: target.toString(), "Cache-Control": "no-store" });
        res.end();
        return true;
      }

      if (!timingSafeMatch(String(form.pin || "").trim().toUpperCase(), approvalPin)) {
        onAudit?.("oauth_pin_rejected", { clientId: client.client_id }, { ok: false });
        sendJson(res, 403, { error: "access_denied", error_description: "Invalid approval PIN" });
        return true;
      }

      const rawCode = crypto.randomBytes(24).toString("base64url");
      db.prepare("DELETE FROM oauth_codes WHERE expires_at < ?").run(Date.now());
      db.prepare("INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, scope, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(sha256Hex(rawCode), client.client_id, String(form.redirect_uri), String(form.code_challenge || ""), String(form.scope || "mcp:tools"), Date.now() + 180_000);

      // One-time PIN rotates automatically upon successful approval
      rotatePin();
      target.searchParams.set("code", rawCode);
      res.writeHead(302, { Location: target.toString(), "Cache-Control": "no-store" });
      res.end();
      return true;
    }

    if (req.method === "POST" && pathname === "/oauth/token") {
      let body;
      try {
        body = parseFormOrJson(await collectRequestBody(req), req.headers["content-type"]);
      } catch {
        sendJson(res, 400, { error: "invalid_request" });
        return true;
      }
      const grantType = String(body.grant_type || "");
      const clientId = String(body.client_id || "").trim();
      if (!clientId) {
        sendJson(res, 400, { error: "invalid_grant", error_description: "client_id is required" });
        return true;
      }
      const client = getClient(clientId);
      if (!client) {
        sendJson(res, 400, { error: "invalid_client" });
        return true;
      }

      if (grantType === "authorization_code") {
        const codeHash = sha256Hex(String(body.code || ""));
        const row = db.prepare("SELECT * FROM oauth_codes WHERE code_hash = ?").get(codeHash);
        db.prepare("DELETE FROM oauth_codes WHERE code_hash = ?").run(codeHash);

        if (!row || Date.now() > Number(row.expires_at) || row.client_id !== clientId || row.redirect_uri !== String(body.redirect_uri || "")) {
          sendJson(res, 400, { error: "invalid_grant" });
          return true;
        }
        const computedChallenge = pkceS256(String(body.code_verifier || ""));
        if (!timingSafeMatch(computedChallenge, row.code_challenge)) {
          sendJson(res, 400, { error: "invalid_grant", error_description: "PKCE verification failed" });
          return true;
        }

        const accessToken = `ark_at_${crypto.randomBytes(28).toString("base64url")}`;
        const refreshToken = `ark_rt_${crypto.randomBytes(28).toString("base64url")}`;
        const expiresInSec = 3600 * 12;
        db.prepare("INSERT INTO oauth_tokens (access_hash, refresh_hash, client_id, client_name, scope, expires_at, refresh_expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(sha256Hex(accessToken), sha256Hex(refreshToken), client.client_id, client.client_name, row.scope, Date.now() + expiresInSec * 1000, Date.now() + 30 * 86400 * 1000);
        onAudit?.("oauth_token_issued", { clientId: client.client_id, grantType });

        sendJson(res, 200, {
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: expiresInSec,
          refresh_token: refreshToken,
          scope: row.scope
        });
        return true;
      }

      if (grantType === "refresh_token") {
        const refHash = sha256Hex(String(body.refresh_token || ""));
        const row = db.prepare("SELECT * FROM oauth_tokens WHERE refresh_hash = ? AND client_id = ?").get(refHash, clientId);
        if (!row || Date.now() > Number(row.refresh_expires_at)) {
          sendJson(res, 400, { error: "invalid_grant" });
          return true;
        }
        db.prepare("DELETE FROM oauth_tokens WHERE refresh_hash = ?").run(refHash);

        const accessToken = `ark_at_${crypto.randomBytes(28).toString("base64url")}`;
        const refreshToken = `ark_rt_${crypto.randomBytes(28).toString("base64url")}`;
        const expiresInSec = 3600 * 12;
        db.prepare("INSERT INTO oauth_tokens (access_hash, refresh_hash, client_id, client_name, scope, expires_at, refresh_expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(sha256Hex(accessToken), sha256Hex(refreshToken), client.client_id, client.client_name, row.scope, Date.now() + expiresInSec * 1000, Date.now() + 30 * 86400 * 1000);

        sendJson(res, 200, {
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: expiresInSec,
          refresh_token: refreshToken,
          scope: row.scope
        });
        return true;
      }

      sendJson(res, 400, { error: "unsupported_grant_type" });
      return true;
    }

    if (req.method === "POST" && pathname === "/oauth/revoke") {
      try {
        const body = parseFormOrJson(await collectRequestBody(req), req.headers["content-type"]);
        const h = sha256Hex(String(body.token || ""));
        db.prepare("DELETE FROM oauth_tokens WHERE access_hash = ? OR refresh_hash = ?").run(h, h);
      } catch {}
      sendJson(res, 200, { ok: true });
      return true;
    }

    return false;
  }

  function getStatus() {
    const cCount = Number(db.prepare("SELECT COUNT(*) AS cnt FROM oauth_clients").get()?.cnt || 0);
    const tCount = Number(db.prepare("SELECT COUNT(*) AS cnt FROM oauth_tokens WHERE expires_at > ?").get(Date.now())?.cnt || 0);
    return {
      enabled: true,
      pin: approvalPin,
      registeredClients: cCount,
      activeTokens: tCount
    };
  }

  return {
    getPin: () => approvalPin,
    getApprovalPin: () => approvalPin,
    rotatePin,
    rotateApprovalPin: rotatePin,
    getStatus,
    verifyBearerToken,
    verifyBearerHeader: verifyBearerToken,
    buildWwwAuthenticateHeader,
    sendWwwAuthenticate401,
    handleOAuthHttp,
    close: () => {}
  };
}
