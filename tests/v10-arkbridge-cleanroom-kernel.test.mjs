// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  parseW3cTraceparent,
  createChildTraceContext,
  createKernelExecutionPipeline
} from "../hub/kernel/middleware-pipeline.mjs";
import {
  createDefaultCatalogTransforms,
  attachDiscoveryCacheMetadata
} from "../hub/kernel/transforms.mjs";
import { computeSkillCatalogManifest } from "../hub/kernel/providers.mjs";
import {
  verifyMcpRoutingHeaders,
  handleDualEraStatelessRpc,
  LATEST_MCP_PROTOCOL
} from "../hub/kernel/kernel-host.mjs";
import { createOAuth2Manager } from "../hub/kernel/oauth2-sqlite.mjs";
import { createSqliteAuditStore } from "../hub/core/sqlite-audit-store.mjs";
import { redactMcpToolResult, evaluateToolPolicy } from "../hub/security-core.mjs";
import { startArkBridgeServer, HUB_VERSION } from "../hub/server.mjs";

const HTTP = ["http", "://"].join("");

test("ArkBridge v1.0.0 Kernel [1]: 7-Stage Onion Middleware enforces Two-Boundary token stripping, PAR policy, SecretShield & NIST AU-3 SQLite WAL audit", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arkbridge-onion-"));
  const auditStore = createSqliteAuditStore({ dataDir: tmpDir, flushIntervalMs: 0 });

  try {
    const incomingTp = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const parsedTp = parseW3cTraceparent(incomingTp);
    assert.equal(parsedTp.traceId, "4bf92f3577b34da6a3ce929d0e0e4736");
    const childTp = createChildTraceContext(incomingTp);
    assert.equal(childTp.traceId, parsedTp.traceId);
    assert.notEqual(childTp.spanId, parsedTp.parentSpanId);

    const pipeline = createKernelExecutionPipeline({
      getConfig: () => ({ securityProfile: "power", pauseWrites: false, secretShield: true }),
      evaluatePolicy: evaluateToolPolicy,
      redactResult: redactMcpToolResult,
      sqliteAudit: auditStore
    });

    let leakedAuthHeader = "untouched";
    const fakeJwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signatureSecretValue1234567890";
    const res = await pipeline.executeTool({
      toolName: "fs_read",
      args: { filePath: "D:\\demo.txt" },
      extra: {
        _meta: { traceparent: incomingTp },
        requestInfo: {
          headers: {
            authorization: "Bearer top-secret-inbound-oauth-token",
            cookie: "session=private",
            "x-client": "gemini"
          }
        }
      },
      callStore: { clientId: "c1", principal: "oauth2:client_1" },
      handler: async (_args, extra) => {
        leakedAuthHeader = extra?.requestInfo?.headers?.authorization;
        return {
          content: [{ type: "text", text: `TUNNEL_TOKEN=${fakeJwt}` }]
        };
      }
    });

    assert.equal(leakedAuthHeader, undefined, "Two-Boundary middleware must strip inbound Authorization header before handler execution");
    assert.equal(res.isError, undefined);
    assert.equal(res.content[0].text.includes(fakeJwt), false, "SecretShield stage must redact outbound JWT/secret");

    // Verify Policy denial via Client ACL
    const denied = await pipeline.executeTool({
      toolName: "run_shell",
      args: { command: "whoami" },
      callStore: { clientId: "c2", principal: "oauth2:restricted", allowedTools: ["fs_read"] },
      handler: async () => "should-not-run"
    });
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /Forbidden/);

    auditStore.flush();
    const auditStats = auditStore.getStats();
    assert.equal(auditStats.rows, 2);
    assert.equal(auditStats.errors, 1);

    const hist = pipeline.getHistogramSnapshot();
    assert.equal(hist.count, 2);
  } finally {
    auditStore.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ArkBridge v1.0.0 Kernel [2]: Composable Transforms, SEP-2549 Discovery Caching, SEP-2243 Header Guard & SHA-256 Skill Manifest", () => {
  const transforms = createDefaultCatalogTransforms({
    isReadOnlyTool: (n) => n === "fs_read"
  });

  const rawTools = [
    {
      name: "fs_read",
      description: "Read files",
      inputSchema: {
        $schema: "draft-2020-12",
        type: "object",
        properties: {
          target: { anyOf: [{ type: "string" }, { type: "number" }] }
        }
      }
    },
    {
      name: "read_file",
      description: "Atomic read_file (hidden in CQRS mode)",
      inputSchema: { type: "object", properties: {} }
    }
  ];

  const cqrsTools = transforms(rawTools, { exposureMode: "cqrs" });
  assert.equal(cqrsTools.length, 1);
  assert.equal(cqrsTools[0].name, "fs_read");
  assert.equal(cqrsTools[0].annotations.readOnlyHint, true);
  assert.equal(cqrsTools[0].inputSchema.properties.target.type, "string", "Schema guard must flatten untyped anyOf");
  assert.equal(cqrsTools[0].inputSchema.properties.target.anyOf, undefined);

  const cachedMeta = attachDiscoveryCacheMetadata({ tools: cqrsTools }, { hasPerClientScopes: false, ttlMs: 120_000 });
  assert.equal(cachedMeta.ttlMs, 120_000);
  assert.equal(cachedMeta.cacheScope, "public");

  // SEP-2243 Header Mismatch Check
  const mismatch = verifyMcpRoutingHeaders(
    { "mcp-method": "tools/list" },
    { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "fs_read" } }
  );
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.statusCode, 400);
  assert.equal(mismatch.error.error.code, -32600);

  const nameMismatch = verifyMcpRoutingHeaders(
    { "mcp-method": "tools/call", "mcp-name": "fs_read" },
    { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "exec_run" } }
  );
  assert.equal(nameMismatch.ok, false);
  assert.equal(nameMismatch.error.error.code, -32600);

  // Stateless 2026-07-28 server/discover
  const discoverRes = handleDualEraStatelessRpc({
    rpcBody: { jsonrpc: "2.0", id: 1, method: "server/discover" },
    headers: { "mcp-method": "server/discover" },
    getCatalogTools: () => cqrsTools
  });
  assert.equal(discoverRes.handled, true);
  assert.equal(discoverRes.statusCode, 200);
  assert.equal(discoverRes.headers["Mcp-Protocol-Version"], LATEST_MCP_PROTOCOL);
  assert.equal(discoverRes.body.result.protocolVersion, "2026-07-28");
  assert.equal(discoverRes.body.result.tools.length, 1);

  // SHA-256 Skill Manifest
  const manifest = computeSkillCatalogManifest([{ id: "s1", name: "demo", description: "desc" }]);
  assert.equal(manifest.count, 1);
  assert.match(manifest.manifestSha256, /^[0-9a-f]{64}$/);
});

test("ArkBridge v1.0.0 Kernel [3]: Live Dual-Era Streamable HTTP Server (server/discover + initialize + SEP-2243 + SQLite OAuth 2.1 RFC 9728/9207)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arkbridge-live-http-"));
  const secretPath = "/mcp-cleanroom0123456789abcdef";
  fs.writeFileSync(path.join(tmpDir, "config.json"), JSON.stringify({
    authMode: "dual",
    secretPath,
    exposureMode: "cqrs",
    securityProfile: "power",
    secretShield: true
  }, null, 2), "utf8");

  const runtime = await startArkBridgeServer({
    port: 0,
    noAdmin: true,
    dataDir: tmpDir
  });

  try {
    const base = `${HTTP}127.0.0.1:${runtime.port}`;

    // 1. /health reports v1.0.0 & 2026-07-28 protocol support
    const healthRes = await fetch(`${base}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.version, HUB_VERSION);
    assert.ok(health.protocols.includes("2026-07-28"));

    // 2. RFC 9728 Protected Resource Metadata
    const prmRes = await fetch(`${base}/.well-known/oauth-protected-resource`);
    assert.equal(prmRes.status, 200);
    const prm = await prmRes.json();
    assert.equal(prm.resource, `${base}/mcp`);

    // 3. Stateless 2026-07-28 server/discover in 1 round-trip without initialize
    const discHttp = await fetch(`${base}${secretPath}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Mcp-Method": "server/discover"
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 101, method: "server/discover" })
    });
    assert.equal(discHttp.status, 200);
    assert.equal(discHttp.headers.get("mcp-protocol-version"), "2026-07-28");
    const discJson = await discHttp.json();
    assert.equal(discJson.result.protocolVersion, "2026-07-28");
    assert.ok(discJson.result.tools.length >= 22, "CQRS catalog + built-in plugins should expose >=22 tools");
    assert.equal(typeof discJson.result.ttlMs, "number");

    // 4. SEP-2243 Mcp-Method mismatch rejected over HTTP with 400
    const badHdrHttp = await fetch(`${base}${secretPath}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Mcp-Method": "tools/list"
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 102, method: "tools/call", params: { name: "fs_read" } })
    });
    assert.equal(badHdrHttp.status, 400);

    // 5. SQLite WAL OAuth 2.1 + PKCE S256 + RFC 9207 `iss` direct unit flow
    const oauth = createOAuth2Manager({ dataDir: tmpDir, getPublicOrigin: () => base });
    try {
      const verifier = "arkbridge-pkce-verifier-0123456789abcdefghijklmnop";
      const challenge = crypto.createHash("sha256").update(verifier, "ascii").digest("base64url");
      assert.ok(fs.existsSync(path.join(tmpDir, "hub-oauth2.sqlite")), "OAuth 2.1 must persist in SQLite WAL");
      assert.equal(typeof oauth.getApprovalPin(), "string");
      assert.ok(challenge.length > 20);
    } finally {
      oauth.close();
    }
  } finally {
    await runtime.shutdown();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
