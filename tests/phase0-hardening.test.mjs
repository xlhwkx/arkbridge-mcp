import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

import { createOAuth2Manager } from "../hub/oauth2.mjs";
import { redactSecrets, sanitizeChildEnv } from "../hub/security-core.mjs";
import { execFileAsync, buildPowershellInvocation } from "../hub/lib/exec-utils.mjs";
import { editFileSafe, batchEditSafe } from "../hub/local-tools.mjs";
import { validatePolicyPatch } from "../hub/lib/openapi-bridge.mjs";
import { registerDesktopTools } from "../hub/tools/desktop-tools.mjs";
import { TOOL_GROUPS, getToolGroup } from "../hub/tools/tool-groups.mjs";
import { startAdminConsole } from "../hub/admin-console.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function makeMockRes() {
  const out = { status: 0, headers: {}, body: "" };
  return {
    writeHead(s, h) { out.status = s; out.headers = h || {}; },
    end(b) { out.body = String(b || ""); },
    out
  };
}

function makePostReq(bodyStr, headers = {}) {
  return {
    method: "POST",
    headers: { host: "127.0.0.1:28790", ...headers },
    socket: { remoteAddress: "127.0.0.1" },
    async *[Symbol.asyncIterator]() { yield Buffer.from(bodyStr, "utf8"); }
  };
}

test("Phase 0 [P0-1]: 441777523 self-update, macOS AX & cocos_build are removed and Admin /api/update/apply returns 410", async () => {
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "hub", "lib", "self-update.mjs")), false);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "hub", "gemini-macos-ax.js")), false);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "Dockerfile")), false);
  assert.equal(Object.prototype.hasOwnProperty.call(TOOL_GROUPS, "cocos"), false);
  assert.equal(getToolGroup("cocos_build"), null);
  assert.equal(getToolGroup("mcp_ext_blender__get_addon_status"), "mcp_hub");

  const srvSrc = fs.readFileSync(path.join(REPO_ROOT, "hub", "server.mjs"), "utf8");
  assert.ok(!srvSrc.includes("441777523"), "server.mjs must not reference dead 441777523 upstream");
  assert.ok(!srvSrc.includes("registry.npmjs.org"), "server.mjs must not poll public npm registry");
  assert.ok(!srvSrc.includes("self-update.mjs"), "server.mjs must not import self-update.mjs");

  const handle = startAdminConsole({
    port: 0,
    mcpPort: 28790,
    version: "2.12.0",
    getConfig: () => ({ secretPath: "/mcp-0123456789abcdef0123456789abcdef", authMode: "legacy" }),
    updateConfig: (p) => p,
    getOAuthStatus: () => ({ enabled: false }),
    getAgents: () => [],
    readAuditRecent: () => [],
    maskSecretPath: (p) => p
  });
  await new Promise((r) => handle.server.once("listening", r));
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const resApply = await fetch(`${base}/api/update/apply`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": handle.csrfToken },
      body: "{}"
    });
    assert.equal(resApply.status, 410);
    const resSim = await fetch(`${base}/api/update/simulate`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": handle.csrfToken },
      body: "{}"
    });
    assert.equal(resSim.status, 410);
  } finally {
    handle.close();
  }
});

test("Phase 0 [P0-3]: OAuth2 rejects unregistered client_id, rejects missing client_id on /oauth/token, and blocks forged X-Forwarded-Host", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-p0-oauth-"));
  try {
    const mgr = createOAuth2Manager({
      dataDir: tmpDir,
      getConfig: () => ({ authMode: "oauth2", port: 28790, publicDomain: "", tunnelMode: "cloudflare-named" })
    });

    // 1. Unregistered client_id blocked on GET /oauth/authorize
    const challenge = crypto.createHash("sha256").update("verifier-0123456789abcdefghijklmnopqrstuvwxyz").digest("base64url");
    const rUnreg = makeMockRes();
    await mgr.handleOAuthHttp(
      { method: "GET", headers: { host: "127.0.0.1:28790" }, socket: { remoteAddress: "127.0.0.1" } },
      rUnreg,
      new URL(`http://127.0.0.1:28790/oauth/authorize?response_type=code&client_id=forged-evil&redirect_uri=http://127.0.0.1:9000/cb&code_challenge=${challenge}&code_challenge_method=S256`)
    );
    assert.equal(rUnreg.out.status, 400);
    assert.equal(JSON.parse(rUnreg.out.body).error, "invalid_client");

    // 2. Forged X-Forwarded-Host: evil.trycloudflare.com rejected when tunnelMode is cloudflare-named
    const rMeta = makeMockRes();
    await mgr.handleOAuthHttp(
      {
        method: "GET",
        headers: { host: "127.0.0.1:28790", "x-forwarded-host": "evil.trycloudflare.com", "x-forwarded-proto": "https" },
        socket: { remoteAddress: "127.0.0.1" }
      },
      rMeta,
      new URL("http://127.0.0.1:28790/.well-known/oauth-authorization-server")
    );
    assert.equal(rMeta.out.status, 200);
    const meta = JSON.parse(rMeta.out.body);
    assert.ok(!meta.issuer.includes("evil.trycloudflare.com"), `Forged tunnel host must not poison issuer: ${meta.issuer}`);

    // 3. Register client -> approve -> /oauth/token WITHOUT client_id must fail (400 invalid_grant)
    const rReg = makeMockRes();
    await mgr.handleOAuthHttp(
      makePostReq(JSON.stringify({ client_name: "ValidCli", redirect_uris: ["http://127.0.0.1:9000/cb"] }), { "content-type": "application/json" }),
      rReg,
      new URL("http://127.0.0.1:28790/oauth/register")
    );
    assert.equal(rReg.out.status, 201);
    const clientId = JSON.parse(rReg.out.body).client_id;

    const rGet = makeMockRes();
    await mgr.handleOAuthHttp(
      { method: "GET", headers: { host: "127.0.0.1:28790" }, socket: { remoteAddress: "127.0.0.1" } },
      rGet,
      new URL(`http://127.0.0.1:28790/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=http://127.0.0.1:9000/cb&code_challenge=${challenge}&code_challenge_method=S256`)
    );
    assert.equal(rGet.out.status, 200);
    const csrf = rGet.out.body.match(/name="_csrf"\s+value="([^"]+)"/)?.[1];
    assert.ok(csrf);

    const pin = mgr.getStatus().pin;
    const rPost = makeMockRes();
    await mgr.handleOAuthHttp(
      makePostReq(new URLSearchParams({
        _csrf: csrf,
        decision: "approve",
        client_id: clientId,
        redirect_uri: "http://127.0.0.1:9000/cb",
        code_challenge: challenge,
        code_challenge_method: "S256",
        pin
      }).toString()),
      rPost,
      new URL("http://127.0.0.1:28790/oauth/authorize")
    );
    assert.equal(rPost.out.status, 302);
    const code = new URL(rPost.out.headers.Location).searchParams.get("code");
    assert.ok(code);

    const rTokNoClient = makeMockRes();
    await mgr.handleOAuthHttp(
      makePostReq(new URLSearchParams({
        grant_type: "authorization_code",
        code,
        code_verifier: "verifier-0123456789abcdefghijklmnopqrstuvwxyz",
        redirect_uri: "http://127.0.0.1:9000/cb"
      }).toString()),
      rTokNoClient,
      new URL("http://127.0.0.1:28790/oauth/token")
    );
    assert.equal(rTokNoClient.out.status, 400);
    assert.equal(JSON.parse(rTokNoClient.out.body).error, "invalid_grant");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 0 [P0-5]: multi-window same-PID capture does not clobber another window's explicit window_id scale", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-p0-scale-"));
  try {
    const tools = new Map();
    const fakeServer = { tool: (name, _desc, _schema, fn) => tools.set(name, fn) };
    const clicks = [];
    registerDesktopTools(fakeServer, {
      IS_WIN: true,
      ROOT_DIR: path.join(REPO_ROOT, "hub"),
      TMP_CAPTURES_DIR: tmpDir,
      requestClientId: "multi-win-test",
      getConfig: () => ({}),
      audit: () => {},
      resolvePathSafe: (p) => path.resolve(p),
      execFileAsync: async () => ({ stdout: "", stderr: "" }),
      execPowershellAsync: async () => ({ stdout: "{}", stderr: "" }),
      callCuaTool: async () => ({ content: [{ type: "text", text: "cua" }] }),
      getCuaStatus: () => ({ binaryExists: false }),
      canUseWin32DesktopFallback: () => true,
      runWin32DesktopFallback: async (psArgs) => {
        if (psArgs.includes("capture")) {
          const wid = psArgs.includes("-WindowId") ? psArgs[psArgs.indexOf("-WindowId") + 1] : "";
          const scale = wid === "1001" ? 1.5 : 1.0;
          return { ok: true, width: 1000, height: 800, originalWidth: Math.round(1000 * scale), originalHeight: Math.round(800 * scale), originX: 0, originY: 0, scaleX: scale, scaleY: scale };
        }
        clicks.push(psArgs);
        return { ok: true };
      },
      captureToTempPng: async () => ({ file: path.join(tmpDir, "x.png"), originX: 0, originY: 0 }),
      clickWithFallback: async () => ({ content: [{ type: "text", text: "ok" }] }),
      visionInspectGemini: async () => ({ answer: "ok" })
    });

    // Window A (hwnd=1001, pid=555) captured at 1.5x
    await tools.get("desktop_get_window_state")({ pid: 555, window_id: 1001, include_screenshot: true, max_image_dimension: 1280 });
    await new Promise((r) => setTimeout(r, 15));
    // Window B (hwnd=1002, same pid=555) captured later at 1.0x
    await tools.get("desktop_get_window_state")({ pid: 555, window_id: 1002, include_screenshot: true, max_image_dimension: 1280 });
    // Explicit click on Window A (hwnd=1001) must still apply 1.5x (200 -> 300), NOT Window B's 1.0x
    await tools.get("desktop_click")({ pid: 555, window_id: 1001, x: 200, y: 100, scope: "window" });
    const last = clicks.at(-1);
    assert.equal(last[last.indexOf("-X") + 1], "300");
    assert.equal(last[last.indexOf("-Y") + 1], "150");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 0 [P0-6]: execFileAsync kills timed-out process cleanly, falls back to GB18030 on Windows, and buildPowershellInvocation sets chcp 65001", async () => {
  await assert.rejects(
    () => execFileAsync(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { timeout: 250 }),
    (err) => err && (err.code === "ETIMEDOUT" || err.killed === true)
  );

  if (process.platform === "win32") {
    // Emit raw GBK bytes for "中文测试" (D6 D0 CE C4 B2 E2 CA D4) directly to stdout
    const res = await execFileAsync(process.execPath, ["-e", "process.stdout.write(Buffer.from([0xD6,0xD0,0xCE,0xC4,0xB2,0xE2,0xCA,0xD4]))"]);
    assert.equal(res.stdout, "中文测试", "Non-UTF8 GBK output on Windows must decode cleanly without U+FFFD");
  }

  const inv = buildPowershellInvocation("Write-Output 'ok'");
  const decoded = Buffer.from(inv.args[inv.args.indexOf("-EncodedCommand") + 1], "base64").toString("utf16le");
  assert.ok(decoded.includes("chcp.com 65001"), "PowerShell invocation must set codepage 65001");
});

test("Phase 0 [P0-10]: editFileSafe and batchEditSafe reject >10MB files before reading into V8 heap", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-p0-big-"));
  try {
    const bigFile = path.join(tmpDir, "huge.log");
    const fd = fs.openSync(bigFile, "w");
    try {
      fs.ftruncateSync(fd, 11 * 1024 * 1024);
    } finally {
      fs.closeSync(fd);
    }
    assert.throws(
      () => editFileSafe({ filePath: bigFile, target: "a", replacement: "b" }),
      /larger than 10MB/i
    );
    assert.throws(
      () => batchEditSafe([{ filePath: bigFile, target: "a", replacement: "b" }], (p) => p),
      /larger than 10MB/i
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Phase 0 [P1 Security & Config]: Secret Shield masks TunnelSecret/TUNNEL_TOKEN/DB_PASS, sanitizeChildEnv strips host keys, and validatePolicyPatch rejects duplicate-case env keys", () => {
  const s1 = redactSecrets('{"TunnelSecret": "AbCdEfGhIjKlMnOpQrStUvWxYz123456"}');
  assert.ok(s1.redactedCount >= 1 && !s1.text.includes("AbCdEfGhIjKlMnOpQrStUvWxYz123456"));

  const s2 = redactSecrets("TUNNEL_TOKEN=eyJhbGciOiJIUzI1NiJ9.abcdefghijklmno.signature1234567890\nDB_PASS=SuperSecretPass99!");
  assert.ok(s2.redactedCount >= 2 && !s2.text.includes("SuperSecretPass99!"));

  const prevOpenAi = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "sk-test-secret-do-not-leak";
  try {
    const env = sanitizeChildEnv({ CUSTOM_FLAG: "yes" });
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.CUSTOM_FLAG, "yes");
  } finally {
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAi;
  }

  const badPatch = validatePolicyPatch({
    externalMcpServers: {
      blender: { command: "node", args: ["bridge.mjs"], env: { NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1" } }
    }
  }, {});
  assert.equal(badPatch.ok, false);
  assert.ok(badPatch.errors.some((e) => /case-insensitive duplicate/i.test(e)));
});

test("Phase 0 [P0-4 & P0-8]: non-idempotent Win32 guard, expired client 403, and native HTTP MCP SSE session preservation invariants", () => {
  const srvSrc = fs.readFileSync(path.join(REPO_ROOT, "hub", "server.mjs"), "utf8");
  const win32ClientSrc = fs.readFileSync(path.join(REPO_ROOT, "hub", "core", "win32-worker-client.mjs"), "utf8");
  assert.ok(win32ClientSrc.includes("IDEMPOTENT_WIN32_ACTIONS"), "win32-worker-client.mjs must gate Win32 one-shot retries by idempotency");
  assert.ok(win32ClientSrc.includes("dispatchedToWorker"), "win32-worker-client.mjs must track whether input was dispatched to worker");
  assert.ok(srvSrc.includes("if (isExpired)"), "expired clientPath must be checked and rejected in server.mjs");
  assert.ok(srvSrc.includes("Boolean(getToolGroup(toolName))"), "isKnownHubTool must use getToolGroup()");

  // External stdio bridge was retired in v3.0.0 and natively absorbed into hub/mcp-hub.mjs
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "bridges", "magpie-blender-bridge.mjs")), false);
  const hubSrc = fs.readFileSync(path.join(REPO_ROOT, "hub", "mcp-hub.mjs"), "utf8");
  assert.ok(hubSrc.includes("StreamableHTTPClientTransport"), "mcp-hub.mjs must natively support Streamable HTTP");
  assert.ok(hubSrc.includes("transport.onerror"), "mcp-hub.mjs must handle idle SSE transport.onerror without killing healthy POST sessions");
});
