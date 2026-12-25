import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { createHotPluginRegistry, sanitizeMcpInputSchema, discoverHubPlugins } from "../hub/core/plugin-loader.mjs";
import {
  CQRS_FACADE_TOOLS,
  registerDynamicPluginTool,
  unregisterDynamicPluginTool,
  getToolGroup
} from "../hub/tools/tool-groups.mjs";
import {
  registerDynamicToolPolicy,
  unregisterDynamicToolPolicy,
  evaluateToolPolicy
} from "../hub/core/security/policy-engine.mjs";
import { checkSensitivePath } from "../hub/core/security/path-guard.mjs";
import { createSecretVault, isDomainAllowed, normalizeAllowedDomains } from "../hub/lib/secret-vault.mjs";
import {
  runHubDoctor,
  inspectContainers,
  readContainerLogs,
  createLocalScheduleStore
} from "../hub/lib/devops-doctor.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HTTPS = "https" + "://";
const HTTP = "http" + "://";

test("v6.2.0 Zero-Restart Plugin Hot-Reload: add, edit, and remove *.plugin.mjs without daemon restart", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-hot-plugin-"));
  const roSet = new Set();
  const reloadEpochs = [];

  try {
    const loaderUrl = new URL("../hub/core/plugin-loader.mjs", import.meta.url).href;
    const registry = createHotPluginRegistry({
      dirs: [tmpDir],
      minCheckIntervalMs: 0,
      registerToolGroup: registerDynamicPluginTool,
      unregisterToolGroup: unregisterDynamicPluginTool,
      registerToolPolicy: registerDynamicToolPolicy,
      unregisterToolPolicy: unregisterDynamicToolPolicy,
      markReadOnlyAnnotation: (n) => roSet.add(n),
      unmarkReadOnlyAnnotation: (n) => roSet.delete(n),
      onReload: (_state, ep) => reloadEpochs.push(ep)
    });

    // 1. Initial empty directory
    const r0 = await registry.syncIfChanged({ force: true });
    assert.equal(r0.changed, true);
    assert.equal(r0.epoch, 1);
    assert.equal(registry.getPlugins().length, 0);

    // 2. Drop a new plugin file -> hot-discovered on next check
    const pluginPath = path.join(tmpDir, "live-alpha.plugin.mjs");
    fs.writeFileSync(pluginPath, `
      import { defineHubPlugin } from ${JSON.stringify(loaderUrl)};
      export default defineHubPlugin({
        id: "live-alpha",
        version: "1.0.0",
        tools: [{
          name: "live_alpha_ping",
          group: "mcp_hub",
          readOnly: true,
          exposeInCqrs: true,
          handler: async () => ({ rev: 1 })
        }]
      });
    `, "utf8");

    const r1 = await registry.syncIfChanged();
    assert.equal(r1.changed, true);
    assert.equal(r1.epoch, 2);
    assert.ok(reloadEpochs.includes(2));
    assert.ok(CQRS_FACADE_TOOLS.has("live_alpha_ping"));
    assert.ok(roSet.has("live_alpha_ping"));
    assert.equal(getToolGroup("live_alpha_ping"), "mcp_hub");
    const out1 = await registry.getPlugins()[0].tools[0].handler({}, {});
    assert.deepEqual(out1, { rev: 1 });

    // No change -> zero reload
    const rNoop = await registry.syncIfChanged();
    assert.equal(rNoop.changed, false);
    assert.equal(rNoop.epoch, 2);

    // 3. Edit plugin in place (bump mtime + change handler & mutability)
    const futureTime = new Date(Date.now() + 5000);
    fs.writeFileSync(pluginPath, `
      import { defineHubPlugin } from ${JSON.stringify(loaderUrl)};
      export default defineHubPlugin({
        id: "live-alpha",
        version: "2.0.0",
        tools: [{
          name: "live_alpha_ping",
          group: "mcp_hub",
          readOnly: false,
          mutating: true,
          requiresPower: true,
          exposeInCqrs: true,
          handler: async () => ({ rev: 2, upgraded: true })
        }]
      });
    `, "utf8");
    fs.utimesSync(pluginPath, futureTime, futureTime);

    const r2 = await registry.syncIfChanged();
    assert.equal(r2.changed, true);
    assert.equal(r2.epoch, 3);
    assert.equal(roSet.has("live_alpha_ping"), false);
    assert.equal(evaluateToolPolicy("live_alpha_ping", {}, { pauseWrites: true }).allowed, false);
    assert.equal(evaluateToolPolicy("live_alpha_ping", {}, { securityProfile: "standard" }).allowed, false);
    const out2 = await registry.getPlugins()[0].tools[0].handler({}, {});
    assert.deepEqual(out2, { rev: 2, upgraded: true });

    // 4. Delete plugin file -> cleanly unregistered everywhere
    fs.unlinkSync(pluginPath);
    const r3 = await registry.syncIfChanged();
    assert.equal(r3.changed, true);
    assert.equal(r3.epoch, 4);
    assert.equal(registry.getPlugins().length, 0);
    assert.equal(CQRS_FACADE_TOOLS.has("live_alpha_ping"), false);
    assert.equal(getToolGroup("live_alpha_ping"), null);
  } finally {
    unregisterDynamicPluginTool("live_alpha_ping");
    unregisterDynamicToolPolicy("live_alpha_ping");
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v6.2.0 Zero-Knowledge Secret Vault: AES-256-GCM encryption, PathGuard lock, domain allowlist, redirect/SSRF block & HMAC receipt", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-secret-vault-"));
  try {
    const vault = createSecretVault({ dataDir: tmpDir });
    const rawToken = "ghp_SuperSecretVaultToken9876543210";

    // Reject wildcard domain allowlists
    assert.throws(() => normalizeAllowedDomains(["*"]), /forbidden/i);
    assert.throws(() => normalizeAllowedDomains(["*.com"]), /Invalid domain rule|too broad/i);
    assert.equal(isDomainAllowed("api.service.example", ["api.service.example"]), true);
    assert.equal(isDomainAllowed("sub.service.example", ["*.service.example"]), true);
    assert.equal(isDomainAllowed("evil-service.example", ["*.service.example"]), false);

    // Store secret (plus test fromEnv import)
    process.env.TEST_HUB_VAULT_IMPORT_KEY = rawToken;
    const saved = vault.setSecret({
      alias: "svc_api",
      fromEnv: "TEST_HUB_VAULT_IMPORT_KEY",
      authScheme: "bearer",
      allowedDomains: ["api.service.example", "*.tenant.example"],
      description: "Scoped test token"
    });
    delete process.env.TEST_HUB_VAULT_IMPORT_KEY;

    assert.equal(saved.ok, true);
    assert.equal(JSON.stringify(saved).includes(rawToken), false, "setSecret response must never leak raw secret");

    // Verify encrypted at rest & shielded by sensitivePathGuard
    const diskContent = fs.readFileSync(vault.vaultPath, "utf8");
    assert.equal(diskContent.includes(rawToken), false, "Vault disk file must be AES-256-GCM encrypted");
    assert.equal(checkSensitivePath(vault.vaultPath, { dataDir: tmpDir, userHome: os.homedir() }).blocked, true);
    assert.equal(checkSensitivePath(path.join(tmpDir, ".vault-master.key"), { dataDir: tmpDir, userHome: os.homedir() }).blocked, true);

    // Read-only listing never exposes secret
    const list = vault.listEntries();
    assert.equal(list.length, 1);
    assert.equal(JSON.stringify(list).includes(rawToken), false);

    // Block off-domain exfiltration, HTTP downgrade & cloud metadata SSRF
    await assert.rejects(
      () => vault.proxyRequest({ alias: "svc_api", url: `${HTTPS}attacker.invalid/steal` }),
      /domain guard blocked/i
    );
    await assert.rejects(
      () => vault.proxyRequest({ alias: "svc_api", url: `${HTTP}api.service.example/v1/user` }),
      /https_required/i
    );
    assert.equal(vault.verifyDomain("svc_api", `${HTTPS}169.254.169.254/latest/meta-data`).allowed, false);

    // Authenticated allowed call: injects Bearer token, scrubs accidental upstream echo, emits HMAC-SHA256 receipt
    let capturedHeaders = null;
    let capturedRedirectMode = null;
    const proxyRes = await vault.proxyRequest({
      alias: "svc_api",
      url: `${HTTPS}api.service.example/v1/viewer`,
      method: "POST",
      body: { ping: true },
      fetchImpl: async (_url, init) => {
        capturedHeaders = init.headers;
        capturedRedirectMode = init.redirect;
        return new Response(JSON.stringify({
          login: "xlhwkx",
          debugEchoAuth: `Bearer ${rawToken}`
        }), {
          status: 200,
          statusText: "OK",
          headers: { "content-type": "application/json" }
        });
      }
    });

    assert.equal(capturedHeaders.Authorization, `Bearer ${rawToken}`);
    assert.equal(capturedRedirectMode, "manual", "Must never auto-follow cross-origin redirects with Authorization header");
    assert.equal(proxyRes.ok, true);
    assert.equal(proxyRes.data.login, "xlhwkx");
    assert.equal(proxyRes.data.debugEchoAuth, "Bearer [VAULT_REDACTED:svc_api]", "Upstream token echo must be scrubbed");
    assert.match(proxyRes.receipt.hmacSha256, /^[0-9a-f]{64}$/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v6.2.0 DevOps Doctor, Container Log Sanitizer & Persistent Local Scheduler + Release CI Artifacts", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-devops-doctor-"));
  try {
    // 1. 360-degree Doctor report
    const doc = await runHubDoctor({
      ROOT_DIR: path.join(REPO_ROOT, "hub"),
      DATA_DIR: tmpDir,
      getConfig: () => ({ secretShield: true, sensitivePathGuard: true, exposureMode: "cqrs" }),
      getHubRuntimeDiagnostics: () => ({ version: "6.2.0", mcpPool: { hitRate: 0.95 } })
    });
    assert.equal(doc.ok, true);
    assert.ok(doc.healthScore >= 75);
    assert.equal(doc.toolchains.nodeSqlite, true);
    assert.equal(doc.security.secretShield, true);

    // 2. Container inspector & injection-proof log reader
    await assert.rejects(
      () => readContainerLogs({ container: "bad; rm -rf /", execFileAsync: async () => ({ stdout: "", stderr: "" }) }),
      /Invalid container/i
    );
    const mockContainers = await inspectContainers({
      engine: "docker",
      execFileAsync: async () => ({
        stdout: JSON.stringify({ ID: "c123", Names: "redis-dev", Image: "redis:7", State: "running", Status: "Up 2h", Ports: "6379/tcp" }) + "\n"
      })
    });
    if (mockContainers.available) {
      assert.equal(mockContainers.runningCount, 1);
      assert.equal(mockContainers.containers[0].name, "redis-dev");
    }

    // 3. Persistent file_watch & interval scheduler
    const watchedFile = path.join(tmpDir, "watched.txt");
    fs.writeFileSync(watchedFile, "v1", "utf8");
    const runs = [];
    const store = createLocalScheduleStore({
      dataDir: tmpDir,
      autoStart: false,
      redactText: (s) => s.replace(/SECRET_123/g, "[REDACTED]"),
      runCommand: async ({ command }) => {
        runs.push(command);
        return { exitCode: 0, stdout: "ok SECRET_123", stderr: "" };
      }
    });

    store.upsertJob({
      id: "watch-config",
      trigger: "file_watch",
      watchPath: watchedFile,
      command: "echo rebuild"
    });
    await store.tickDueJobs();
    assert.equal(runs.length, 0, "Unchanged watched file must not trigger run");

    const later = new Date(Date.now() + 4000);
    fs.writeFileSync(watchedFile, "v2-updated", "utf8");
    fs.utimesSync(watchedFile, later, later);
    await store.tickDueJobs();
    assert.equal(runs.length, 1, "Modified watched file must trigger scheduled command");

    const jobs = store.listJobs();
    assert.equal(jobs[0].runCount, 1);
    assert.equal(jobs[0].lastStatus, "ok");
    assert.equal(jobs[0].lastOutputPreview, "ok [REDACTED]");
    assert.match(jobs[0].lastReceiptSha256, /^[0-9a-f]{64}$/);

    // 4. Verify v6.2.0 built-in plugins, Release CI workflow, native build script, rename script & MCP Registry server.json
    for (const rel of [
      "hub/plugins/vault-proxy.plugin.mjs",
      "hub/plugins/devops-doctor.plugin.mjs",
      ".github/workflows/release-binaries.yml",
      "scripts/build-native.mjs",
      "scripts/rename-project.mjs",
      "server.json"
    ]) {
      assert.equal(fs.existsSync(path.join(REPO_ROOT, rel)), true, `Missing required v6.2.0 file: ${rel}`);
    }
    const serverManifest = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "server.json"), "utf8"));
    assert.equal(serverManifest.version, "6.2.0");
    assert.ok(Array.isArray(serverManifest.packages) && serverManifest.packages.length >= 2);

    // Dry-run rename script check
    const dryOut = execFileSync(process.execPath, [
      path.join(REPO_ROOT, "scripts", "rename-project.mjs"),
      "--name", "arkbridge-mcp",
      "--owner", "xlhwkx",
      "--dry-run"
    ], { encoding: "utf8" });
    const parsedRename = JSON.parse(dryOut);
    assert.equal(parsedRename.ok, true);
    assert.equal(parsedRename.newSlug, "arkbridge-mcp");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v6.2.0 Gemini/OpenAPI MCP Schema Poison-Immunity: sanitizeMcpInputSchema & 100% built-in plugin schema compliance", async () => {
  const { createRequire } = await import("node:module");
  const { pathToFileURL } = await import("node:url");
  const hubRequire = createRequire(path.join(REPO_ROOT, "hub", "package.json"));
  const { McpServer } = await import(pathToFileURL(hubRequire.resolve("@modelcontextprotocol/sdk/server/mcp.js")).href);

  // 1. Poison schema containing untyped anyOf (z.union), array type, propertyNames & bare {} (z.any)
  const poisoned = {
    $schema: "draft-2020-12",
    type: "object",
    properties: {
      unionBody: {
        description: "String or JSON map",
        anyOf: [
          { type: "string" },
          { type: "object", propertyNames: { type: "string" }, additionalProperties: {} }
        ]
      },
      nullableNum: {
        anyOf: [{ type: "integer", minimum: 1 }, { type: "null" }]
      },
      multiTypeArr: {
        type: ["string", "null"]
      },
      rawAny: {
        description: "Untyped z.any() slot"
      }
    }
  };

  const cleaned = sanitizeMcpInputSchema(poisoned);
  assert.equal(cleaned.$schema, undefined);
  assert.equal(cleaned.properties.unionBody.type, "string");
  assert.equal(cleaned.properties.unionBody.anyOf, undefined);
  assert.equal(cleaned.properties.nullableNum.type, "integer");
  assert.equal(cleaned.properties.nullableNum.minimum, 1);
  assert.equal(cleaned.properties.nullableNum.anyOf, undefined);
  assert.equal(cleaned.properties.multiTypeArr.type, "string");
  assert.equal(cleaned.properties.rawAny.type, "string");

  // 2. Compile every built-in plugin through real McpServer + Zod -> JSON Schema and verify zero raw anyOf/oneOf without type
  const discovered = await discoverHubPlugins({ dirs: [path.join(REPO_ROOT, "hub", "plugins")] });
  assert.ok(discovered.plugins.length >= 2);
  assert.equal(discovered.errors.length, 0);

  const probeServer = new McpServer({ name: "schema-audit", version: "6.2.0" });
  for (const plg of discovered.plugins) {
    for (const tool of plg.tools) {
      probeServer.tool(tool.name, tool.description, tool.schema, async () => ({ content: [] }));
    }
  }
  const listHandler = probeServer.server._requestHandlers.get("tools/list");
  const rawList = await listHandler({ method: "tools/list", params: {} }, {});
  assert.ok(rawList.tools.length >= 4);

  for (const t of rawList.tools) {
    assert.equal(t.description.startsWith("[gh]"), false, `${t.name} must not duplicate [gh] prefix`);
    const safeSchema = sanitizeMcpInputSchema(t.inputSchema);
    assert.equal(safeSchema.type, "object");
    for (const [propName, propVal] of Object.entries(safeSchema.properties || {})) {
      assert.equal(typeof propVal.type, "string", `${t.name}.${propName} must have a single concrete OpenAPI type`);
      assert.equal(propVal.anyOf, undefined, `${t.name}.${propName} must not leak raw anyOf`);
      assert.equal(propVal.oneOf, undefined, `${t.name}.${propName} must not leak raw oneOf`);
    }
  }
});
