// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "../hub/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StreamableHTTPClientTransport } from "../hub/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js";

import { createPrivacyMasker } from "../hub/kernel/privacy-masker.mjs";
import { exportEvidenceBundle, verifyEvidenceBundle } from "../hub/kernel/evidence-ledger.mjs";
import { buildClientCatalog, inspectClientsStatus, wireClientConfig, unwireClientConfig } from "../hub/lib/client-wiring.mjs";
import { startArkBridgeServer } from "../hub/server.mjs";
import { startArkBridgeAll } from "../hub/run-all.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const HTTP = ["http", "://"].join("");

test("v1.0.0 Pillar 1: Reversible Privacy Placeholder Masking round-trip in RAM", () => {
  const masker = createPrivacyMasker();
  const rawSecret = "sk-proj-TestReversibleSecretKey1234567890abcdef";
  const rawText = `Token=${rawSecret} Email=alice.sec@corp.local Host=192.168.12.34`;

  const masked = masker.maskText(rawText, { enabled: true });
  assert.ok(!masked.text.includes(rawSecret), "Outbound text must mask raw API key");
  assert.ok(!masked.text.includes("alice.sec@corp.local"), "Outbound text must mask email");
  assert.ok(/\{\{ARK_MASK_[A-Z0-9_]+_[a-f0-9]{8}\}\}/.test(masked.text), "Must emit deterministic ARK_MASK placeholder");

  const maskedAgain = masker.maskText(`Second mention: ${rawSecret}`, { enabled: true });
  const tokenPlaceholder = masked.text.match(/\{\{ARK_MASK_[A-Z0-9_]+_[a-f0-9]{8}\}\}/)[0];
  assert.ok(maskedAgain.text.includes(tokenPlaceholder), "Same secret must map to identical placeholder in session");

  const restored = masker.unmaskArgs({
    headers: { Authorization: `Bearer ${tokenPlaceholder}` },
    nested: [masked.text]
  });
  assert.equal(restored.value.headers.Authorization, `Bearer ${rawSecret}`);
  assert.equal(restored.value.nested[0], rawText);
  assert.ok(restored.restored >= 2);

  const preview = masker.previewMasking(rawText);
  assert.equal(preview.roundTripExact, true);
});

test("v1.0.0 Pillar 2: Tamper-Evident SHA-256 Hash-Linked Audit Evidence Bundle", () => {
  const rows = [
    { id: 1, ts: "2026-12-25T10:00:00.000Z", tool: "fs_read", principal: "local:studio", ok: true, durationMs: 4, detail: { action: "read_file" } },
    { id: 2, ts: "2026-12-25T10:00:01.000Z", tool: "exec_run", principal: "oauth2:gemini", ok: false, blockedBy: "policy", durationMs: 1, detail: { action: "shell" } }
  ];
  const bundle = exportEvidenceBundle({ auditRows: rows, serverVersion: "1.0.0" });
  assert.equal(bundle.schema, "arkbridge.evidence.v1");
  assert.equal(bundle.entryCount, 2);

  const verified = verifyEvidenceBundle(bundle);
  assert.equal(verified.valid, true);
  assert.equal(verified.entryCount, 2);

  const tampered = JSON.parse(JSON.stringify(bundle));
  tampered.entries[0].ok = false;
  const failed = verifyEvidenceBundle(tampered);
  assert.equal(failed.valid, false);
  assert.equal(failed.failedIndex, 0);
});

test("v1.0.0 Pillar 3: 1-Click Local AI Client Wiring preserves existing servers & .arkbridge.bak rollback", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-wire-"));
  try {
    const cfgFile = path.join(tmpDir, "mcp_config.json");
    const originalContent = JSON.stringify({
      mcpServers: {
        existingTool: { command: "npx", args: ["-y", "existing-mcp"] }
      },
      theme: "dark"
    }, null, 2);
    fs.writeFileSync(cfgFile, originalContent, "utf8");

    const wired = wireClientConfig({
      clientId: "custom-ide",
      mode: "stdio",
      customConfigPath: cfgFile,
      hubRootDir: path.join(REPO_ROOT, "hub")
    });
    assert.equal(wired.ok, true);
    assert.equal(wired.backupCreated, true);
    assert.ok(fs.existsSync(`${cfgFile}.arkbridge.bak`));

    const afterWire = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
    assert.ok(afterWire.mcpServers.existingTool, "Existing user MCP server must remain untouched");
    assert.ok(afterWire.mcpServers.arkbridge, "arkbridge entry must be injected");
    assert.equal(afterWire.theme, "dark");

    const unwired = unwireClientConfig({
      clientId: "custom-ide",
      customConfigPath: cfgFile
    });
    assert.equal(unwired.ok, true);
    const afterUnwire = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
    assert.equal(afterUnwire.mcpServers.arkbridge, undefined);
    assert.ok(afterUnwire.mcpServers.existingTool);

    const restored = unwireClientConfig({
      clientId: "custom-ide",
      customConfigPath: cfgFile,
      restoreBackup: true
    });
    assert.equal(restored.action, "restored_backup");
    assert.equal(fs.readFileSync(cfgFile, "utf8"), originalContent);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v1.0.0 Pillar 4 & 5: Anti-Disconnect HTTP Invariants, Dynamic Island Zero-Leak Telemetry & Clean Chinese-First Studio UI", async () => {
  const filesToCheck = [
    path.join(REPO_ROOT, "hub", "ui", "icons.js"),
    path.join(REPO_ROOT, "hub", "ui", "studio.html"),
    path.join(REPO_ROOT, "hub", "ui", "studio.css"),
    path.join(REPO_ROOT, "hub", "ui", "studio.js"),
    path.join(REPO_ROOT, "hub", "ui", "studio", "tokens.css"),
    path.join(REPO_ROOT, "hub", "ui", "studio", "theme.js"),
    path.join(REPO_ROOT, "hub", "ui", "studio", "stage.js"),
    path.join(REPO_ROOT, "hub", "native", "hub-panel", "StudioWindowForm.cs"),
    path.join(REPO_ROOT, "hub", "native", "hub-panel", "DaemonWatchdog.cs")
  ];
  const emojiRe = /\p{Extended_Pictographic}/u;
  for (const fp of filesToCheck) {
    assert.ok(fs.existsSync(fp), `Expected file to exist: ${fp}`);
    const content = fs.readFileSync(fp, "utf8");
    assert.equal(emojiRe.test(content), false, `Zero-emoji rule violated in ${path.basename(fp)}`);
  }

  const studioHtml = fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "studio.html"), "utf8");
  const stageJs = fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "studio", "stage.js"), "utf8");
  const studioJs = fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "studio.js"), "utf8");
  assert.ok(
    studioHtml.includes("概览") &&
    studioHtml.includes("能力库") &&
    studioHtml.includes("隐私与安全") &&
    !studioHtml.includes('data-tab="connect"') &&
    !studioHtml.includes('data-tab="clients"') &&
    !studioHtml.includes(">网页连接<") &&
    !studioHtml.includes(">客户端<"),
    "Sidebar must contain ONLY the 3 core daily modules (概览 / 能力库 / 隐私与安全) without connect/clients tabs"
  );
  assert.ok(
    studioHtml.includes('id="onboardingModal"') &&
    studioHtml.includes('id="tunnelChip"') &&
    !studioHtml.includes("btnOpenWizard") &&
    !studioJs.includes("FULL_CLIENT_SPECS"),
    "Web Gemini connection & onboarding must be a mandatory full-stage modal re-openable via #tunnelChip"
  );
  assert.ok(
    studioHtml.includes('data-theme-set="light"') &&
    studioHtml.includes('data-theme-set="dark"') &&
    studioHtml.includes('data-theme-set="system"'),
    "3-mode theme switcher (浅色 / 深色 / 系统) must exist in studio.html"
  );
  assert.ok(stageJs.includes("live-stage") && studioJs.includes("activity-rail"), "Animated live stage + compact right activity rail must exist");
  assert.ok(!studioHtml.includes("工具调试台") && !studioHtml.includes("RUNTIME INSPECTOR"), "Removed clutter must not remain in studio.html");

  const studioCss = fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "studio.css"), "utf8");
  assert.ok(studioCss.includes("100dvh") && studioCss.includes("overflow: hidden"));

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "ark-studio-e2e-"));
  const sampleFile = path.join(tmpData, "hello.txt");
  fs.writeFileSync(sampleFile, "line-one\nline-two\n", "utf8");
  fs.writeFileSync(path.join(tmpData, "config.json"), JSON.stringify({
    authMode: "dual",
    secretPath: "/mcp-studio-e2e",
    publicDomain: "mcp-demo.example.chat",
    securityProfile: "power",
    exposureMode: "cqrs",
    allowAllPaths: true,
    autoOpenStudio: "off"
  }), "utf8");

  const runtime = await startArkBridgeServer({
    port: 0,
    adminPort: 0,
    dataDir: tmpData
  });

  try {
    // 1. Verify anti-disconnect HTTP keep-alive & DELETE 204 invariants
    assert.equal(runtime.httpServer.keepAliveTimeout, 65_000, "keepAliveTimeout must be 65s to outlive Cloudflare Tunnel 60s pool");
    const mcpBase = `${HTTP}127.0.0.1:${runtime.port}/mcp-studio-e2e`;
    const adminBase = `${HTTP}127.0.0.1:${runtime.adminPort}`;

    const delRes = await fetch(mcpBase, { method: "DELETE" });
    assert.equal(delRes.status, 204, "DELETE on MCP endpoint must return 204 No Content to preserve sticky sessions");

    // 2. Verify standard tools/list returns pure { tools } without top-level extra fields
    const rawListRes = await fetch(mcpBase, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })
    });
    assert.equal(rawListRes.status, 200);
    const rawListText = await rawListRes.text();
    const jsonPayloadLine = rawListText.startsWith("event:")
      ? rawListText.split(/\r?\n/).find((ln) => ln.startsWith("data:"))?.slice(5).trim()
      : rawListText;
    const parsedList = JSON.parse(jsonPayloadLine);
    assert.deepEqual(Object.keys(parsedList.result), ["tools"], "Standard tools/list must only contain 'tools' key");

    // 3. Full MCP SDK Client exercises Resources, Prompts, and CQRS tools
    const client = new Client({ name: "arkbridge-e2e-verifier", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(mcpBase));
    await client.connect(transport);

    const resList = await client.listResources();
    assert.ok(resList.resources.some((r) => r.uri === "arkbridge://runtime/health"));
    const promptList = await client.listPrompts();
    assert.ok(promptList.prompts.some((p) => p.name === "arkbridge-diagnose"));

    const readOut = await client.callTool({
      name: "fs_read",
      arguments: { action: "read_file", filePath: sampleFile }
    });
    assert.ok(!readOut.isError);
    assert.ok(readOut.content[0].text.includes("1: line-one"));

    const scriptOut = await client.callTool({
      name: "exec_run",
      arguments: { action: "script", runtime: "node", code: "console.log('ARK_SCRIPT_OK_' + (21 * 2));" }
    });
    assert.ok(!scriptOut.isError);
    assert.ok(scriptOut.content[0].text.includes("ARK_SCRIPT_OK_42"));

    await client.close();

    // 4. Verify Dynamic Island telemetry has ZERO stuck inFlight items & single-counted top-level calls
    const pageRes = await fetch(`${adminBase}/studio`);
    assert.equal(pageRes.status, 200);
    const cookie = pageRes.headers.get("set-cookie") || "";
    const csrfMatch = cookie.match(/hub_admin_csrf=([a-f0-9]+)/);
    assert.ok(csrfMatch);
    const csrf = csrfMatch[1];
    const pageHtml = await pageRes.text();
    assert.ok(pageHtml.includes("ArkBridge 工作台"));

    const headers = {
      Cookie: `hub_admin_csrf=${csrf}`,
      "X-Hub-CSRF": csrf,
      "Content-Type": "application/json"
    };

    const liveRes = await fetch(`${adminBase}/api/live`, { headers });
    assert.equal(liveRes.status, 200);
    const liveJson = await liveRes.json();
    assert.equal(liveJson.inFlight.length, 0, "Dynamic Island inFlight queue MUST be 0 after calls complete");
    assert.equal(liveJson.speedStats.totalCalls, 2, "CQRS calls must be counted once (top-level only, no internal delegation double-count)");
    assert.equal(liveJson.windowStats.today.totalCalls, 2, "windowStats.today must stay synchronized with live calls");
    assert.ok(Array.isArray(liveJson.windowStats.today.series) && liveJson.windowStats.today.series.length >= 6);
    assert.equal(liveJson.windowStats["24h"].series.length, 24);
    assert.equal(liveJson.windowStats["30d"].series.length, 30);
    assert.equal(liveJson.domainStats.fs.calls, 1, "Domain telemetry must track fs_read in 'fs' pod");
    assert.equal(liveJson.domainStats.exec.calls, 1, "Domain telemetry must track exec_run in 'exec' pod");
    assert.equal(Object.keys(liveJson.domainStats).length, 12, "All 12 Core Capability Modules must be tracked independently");
    assert.equal(liveJson.callBreakdown.today.totalCalls, 2, "callBreakdown.today must track exact ground-truth tool invocations");
    assert.equal(liveJson.callBreakdown.today.tools.length, 2, "callBreakdown.today.tools must rank distinct invoked tools");
    assert.equal(liveJson.callBreakdown.session.series.length, 12, "callBreakdown.session.series must provide 12 5-min invocation slots");
    assert.ok(pageHtml.includes('pathLength="100"') && pageHtml.includes("mountOrUpdateStage"), "Persistent 60fps constellation stage must be bundled");
    assert.ok(!stageJs.includes('preserveAspectRatio="none"') && !studioJs.includes('preserveAspectRatio="none"'), "Zero distorted preserveAspectRatio='none' SVG charts may remain in Studio UI");
    assert.ok(pageHtml.includes("12 项能力待命中") && pageHtml.includes("全盘与语义检索") && pageHtml.includes("代码版本控制") && pageHtml.includes("密钥保险箱与扩展"), "All 12 capability modules must be bundled in Studio UI");
    assert.ok(!pageHtml.includes("demo-pulse") && !pageHtml.includes("体验全链路脉冲"), "Zero test/demo simulation buttons may appear in user-facing Studio UI");
    assert.ok(!studioJs.includes("tokenStats") && !studioJs.includes("totalTokens") && !stageJs.includes("totalTokens") && !pageHtml.includes("省流"), "Zero estimated Token metrics may appear in Studio UI");
    assert.ok(!pageHtml.includes("高频工具排行") && pageHtml.includes("调用频次走势") && pageHtml.includes("响应耗时走势"), "Wide 2-column panoramic analytics (without tool ranking clutter) must be bundled in Studio UI");
    assert.ok(studioJs.indexOf("ov-kpi-strip") > 0 && studioJs.indexOf("ov-kpi-strip") < studioJs.indexOf("ovStageMount"), "Compact 4-card KPI strip must sit at the top layer above the live stage");

    // 5. Verify clean Studio API & physical removal of dead debug routes
    const bootRes = await fetch(`${adminBase}/api/studio/bootstrap`, { headers });
    assert.equal(bootRes.status, 200);
    const boot = await bootRes.json();
    assert.equal(boot.ok, true);
    assert.ok(boot.pairing.oauthEndpoint.includes("mcp-demo.example.chat"), "publicDomain fallback must populate remote pairing URL");

    const pvRes = await fetch(`${adminBase}/api/studio/privacy/preview`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sampleText: "Token sk-proj-TestReversibleSecretKey1234567890abcdef" })
    });
    assert.equal(pvRes.status, 200);
    const pvJson = await pvRes.json();
    assert.equal(pvJson.roundTripExact, true);

    const deadRouteRes = await fetch(`${adminBase}/api/studio/playground/call`, {
      method: "POST",
      headers,
      body: "{}"
    });
    assert.equal(deadRouteRes.status, 404, "Removed debug playground route must return 404");
  } finally {
    await runtime.shutdown();
    try { fs.rmSync(tmpData, { recursive: true, force: true }); } catch {}
  }
});

test("v1.0.0 Pillar 6: Performance & Reliability Hardening (single-write audit, 120s non-timeout exec_run, .gitignore fs_search, fast system_inspect, zero-key vision_inspect)", async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "arkbridge-perf-e2e-"));
  const repoDir = path.join(tmpData, "workspace-repo");
  fs.mkdirSync(path.join(repoDir, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.mkdirSync(path.join(repoDir, "ignored_dist"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, ".gitignore"), "ignored_dist/\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "src", "main.mjs"), "export const TOKEN = 'ARK_PERF_NEEDLE_99';\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "ignored_dist", "bundle.js"), "const B = 'ARK_PERF_NEEDLE_99';\n", "utf8");

  // Restrict allowedRoots to repoDir ONLY (so tmpData/tmp_captures is outside allowedRoots)
  // and omit visionGeminiApiKey to verify zero-key native MCP image fallback.
  fs.writeFileSync(path.join(tmpData, "config.json"), JSON.stringify({
    authMode: "none",
    secretPath: "/mcp-perf-e2e",
    exposureMode: "cqrs",
    allowAllPaths: false,
    allowedRoots: [repoDir],
    autoOpenStudio: "off"
  }), "utf8");

  const savedEnvKeys = {
    VISION_GEMINI_API_KEY: process.env.VISION_GEMINI_API_KEY,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GOOGLE_API_KEY: process.env.GOOGLE_API_KEY
  };
  delete process.env.VISION_GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  delete process.env.GOOGLE_API_KEY;

  const runtime = await startArkBridgeServer({
    port: 0,
    adminPort: 0,
    dataDir: tmpData
  });

  try {
    const capturesDir = path.join(tmpData, "tmp_captures");
    fs.mkdirSync(capturesDir, { recursive: true });
    // Minimal 1x1 transparent PNG
    const png1x1 = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
      "base64"
    );
    const capturePngPath = path.join(capturesDir, "test_capture.png");
    fs.writeFileSync(capturePngPath, png1x1);

    const mcpBase = `${HTTP}127.0.0.1:${runtime.port}/mcp-perf-e2e`;
    const client = new Client({ name: "arkbridge-perf-verifier", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(mcpBase));
    await client.connect(transport);

    // 1. .gitignore-aware fs_search skips ignored_dist/ by default, includes it when includeIgnored=true
    const defaultSearch = await client.callTool({
      name: "fs_search",
      arguments: { action: "grep", rootDir: repoDir, query: "ARK_PERF_NEEDLE_99" }
    });
    assert.ok(!defaultSearch.isError);
    const defaultParsed = JSON.parse(defaultSearch.content[0].text);
    assert.equal(defaultParsed.matchCount, 1, "Default fs_search must respect .gitignore");

    const fullSearch = await client.callTool({
      name: "fs_search",
      arguments: { action: "grep", rootDir: repoDir, query: "ARK_PERF_NEEDLE_99", includeIgnored: true }
    });
    assert.ok(!fullSearch.isError);
    const fullParsed = JSON.parse(fullSearch.content[0].text);
    assert.equal(fullParsed.matchCount, 2, "includeIgnored=true must scan .gitignore-excluded files");

    // 2. exec_run supports 120s timeoutSec (>60s) and treats normal non-zero exit codes as completed runs (isError: false)
    const nonZeroExec = await client.callTool({
      name: "exec_run",
      arguments: {
        action: "script",
        runtime: "node",
        cwd: repoDir,
        timeoutSec: 95,
        code: "console.log('TDD_ASSERT_CHECK'); process.exit(3);"
      }
    });
    assert.ok(!nonZeroExec.isError, "Non-timeout non-zero exit code in exec_run must return isError: false");
    assert.ok(nonZeroExec.content[0].text.includes("ExitCode: 3"));
    assert.ok(nonZeroExec.content[0].text.includes("TDD_ASSERT_CHECK"));

    // 3. system_inspect(listening_ports) fast path returns structured ports
    const portsRes = await client.callTool({
      name: "system_inspect",
      arguments: { category: "listening_ports", limit: 10 }
    });
    assert.ok(!portsRes.isError);
    const portsParsed = JSON.parse(portsRes.content[0].text);
    assert.equal(portsParsed.ok, true);
    assert.ok(Array.isArray(portsParsed.ports));

    // 4. desktop_observe(vision_inspect) reads tmp_captures outside allowedRoots & returns native MCP image without API key
    const visionRes = await client.callTool({
      name: "desktop_observe",
      arguments: {
        action: "vision_inspect",
        image_path: capturePngPath,
        query: "Check button state"
      }
    });
    assert.ok(!visionRes.isError, `vision_inspect failed: ${visionRes.content?.[0]?.text}`);
    assert.equal(visionRes.content[0].type, "image", "Zero-key vision_inspect must return native MCP image block");
    assert.equal(visionRes.content[0].mimeType, "image/png");
    const visionMeta = JSON.parse(visionRes.content[1].text);
    assert.equal(visionMeta.ok, true);
    assert.equal(visionMeta.mode, "native-mcp-image+local-ocr");

    await client.close();

    // 5. Single-write audit verification: 5 top-level CQRS calls must produce exactly 5 JSONL lines (0 duplicate inner calls)
    const auditJsonlPath = path.join(tmpData, "audit.jsonl");
    const auditLines = fs.readFileSync(auditJsonlPath, "utf8").trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(auditLines.length, 5, `Expected 5 single-write audit records, got ${auditLines.length}: ${auditLines.map((x) => x.tool).join(",")}`);
    assert.deepEqual(
      auditLines.map((x) => x.tool),
      ["fs_search", "fs_search", "exec_run", "system_inspect", "desktop_observe"]
    );
  } finally {
    for (const [k, v] of Object.entries(savedEnvKeys)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await runtime.shutdown();
    try { fs.rmSync(tmpData, { recursive: true, force: true }); } catch {}
  }
});

test("v1.0.0 Pillar 7: 24-Client Official Brand Vector Ecosystem, 12-Scenario Stage VFX, Widescreen Bento Audit & Zero-Downtime Blue-Green Master Hot-Swap", async () => {
  // 1. Verify full 24-client 2026 MCP ecosystem catalog & rootKey formats (mcpServers, servers, context_servers)
  const catalog = buildClientCatalog();
  assert.equal(catalog.length, 24, `Expected 24 MCP clients in catalog, got ${catalog.length}`);
  const statusList = inspectClientsStatus();
  assert.equal(statusList.length, 24);

  const tmpWireDir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-wire-24-"));
  try {
    const zedCfg = path.join(tmpWireDir, "zed_settings.json");
    fs.writeFileSync(zedCfg, JSON.stringify({ vim_mode: true }, null, 2), "utf8");
    const zedWired = wireClientConfig({
      clientId: "zed",
      customConfigPath: zedCfg,
      hubRootDir: path.join(REPO_ROOT, "hub")
    });
    assert.equal(zedWired.ok, true);
    const zedAfter = JSON.parse(fs.readFileSync(zedCfg, "utf8"));
    assert.equal(zedAfter.vim_mode, true);
    assert.ok(zedAfter.context_servers?.arkbridge?.command, "Zed context_servers.arkbridge must include command");

    const vsCfg = path.join(tmpWireDir, "vscode_mcp.json");
    const vsWired = wireClientConfig({
      clientId: "vscode",
      customConfigPath: vsCfg,
      hubRootDir: path.join(REPO_ROOT, "hub")
    });
    assert.equal(vsWired.ok, true);
    const vsAfter = JSON.parse(fs.readFileSync(vsCfg, "utf8"));
    assert.ok(vsAfter.servers?.arkbridge, "VS Code servers.arkbridge must be injected");
  } finally {
    fs.rmSync(tmpWireDir, { recursive: true, force: true });
  }

  // 2. Verify all 24 official vector brand SVG logos & 12 distinct capability module icons in icons.js
  const iconsCode = fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "icons.js"), "utf8");
  new Function(iconsCode)();
  const HubIcons = globalThis.HubIcons;
  assert.ok(HubIcons && typeof HubIcons.clientLogo === "function", "HubIcons.clientLogo must be exported");
  for (const modKey of ["modFs", "modSearch", "modGit", "modCode", "modExec", "modData", "modDesktop", "modBrowser", "modAgents", "modMemory", "modSystem", "modSecurity"]) {
    assert.ok(HubIcons.names.includes(modKey) && HubIcons.svg(modKey).includes("<svg"), `Missing distinct capability icon ${modKey}`);
  }
  for (const item of catalog) {
    assert.ok(HubIcons.brands.includes(item.id), `Missing dedicated official brand SVG entry for ${item.id}`);
    const svg = HubIcons.clientLogo(item.id, 22);
    assert.ok(svg.includes("<svg") && svg.includes("</svg>"), `Client ${item.id} must render authentic vector SVG logo`);
  }

  // 3. Verify 12-Scenario 60fps Stage VFX & Widescreen Bento Layout Overhaul (zero space-around stretching)
  const stageJs = fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "studio", "stage.js"), "utf8");
  const studioCss = [
    fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "studio.css"), "utf8"),
    fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "studio", "vfx.css"), "utf8"),
    fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "studio", "modals.css"), "utf8")
  ].join("\n");
  const studioJs = fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "studio.js"), "utf8");

  for (const vfxToken of [
    "arkHexShield",
    "arkFusionCoil",
    "arkOrbitSatellites",
    "arkComboRing",
    "arkTunnelRing",
    "vfx-radar-cone",
    "vfx-scan-beam",
    "vfx-synapse-group",
    "vfx-crystal-diamond",
    "pod-impact-ring"
  ]) {
    assert.ok(stageJs.includes(vfxToken) || studioCss.includes(vfxToken), `Missing 12-scenario VFX token: ${vfxToken}`);
  }
  for (const bannedJargon of ["特效：", "动效引擎", "对数光谱", "蓝绿零停机", "双螺旋电弧"]) {
    assert.equal(stageJs.includes(bannedJargon), false, `stage.js must not expose developer jargon: ${bannedJargon}`);
    assert.equal(studioJs.includes(bannedJargon), false, `studio.js must not expose developer jargon: ${bannedJargon}`);
  }

  assert.ok(!studioJs.includes("justify-content:space-around"), "Broken space-around vertical stretch must be eliminated");
  for (const layoutClass of [
    "privacy-workspace",
    "privacy-main-grid",
    "toggle-grid-2x2",
    "protected-scope-grid",
    "mask-compare-grid",
    "vault-steps-bar",
    "wizard-overlay",
    "wizard-dialog",
    "wizard-head-steps",
    "env-check-list",
    "tunnel-choice-grid",
    "gemini-steps-3",
    "verify-result-bar",
    "prompt-try-list",
    "ext-grid",
    "win-controls",
    "speed-tier-inline"
  ]) {
    assert.ok(
      (studioJs.includes(layoutClass) || fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "studio.html"), "utf8").includes(layoutClass)) &&
      studioCss.includes(layoutClass),
      `Missing overhauled layout class: ${layoutClass}`
    );
  }

  // 3b. Verify Single-Logo Frameless Custom Titlebar & Perceptual Multi-Zone Latency Spectrum Chart
  const studioCs = fs.readFileSync(path.join(REPO_ROOT, "hub", "native", "hub-panel", "StudioWindowForm.cs"), "utf8");
  assert.ok(studioCs.includes("FormBorderStyle.None"), "StudioWindowForm must use FormBorderStyle.None to eliminate duplicate Win32 outer titlebar/logo");
  assert.ok(studioCs.includes("dragWindow") && studioCs.includes("windowControl") && studioCs.includes("toggleMaximize"), "StudioWindowForm must handle native OS window drag and custom window controls");
  assert.ok(studioJs.includes("initNativeWindowChrome"), "studio.js must initialize custom frameless window chrome");

  const stageWin = {};
  new Function("window", stageJs)(stageWin);
  const StudioStage = stageWin.StudioStage;
  assert.ok(typeof StudioStage.renderLatencySpectrumChart === "function" && typeof StudioStage.renderVolumeColumnChart === "function");
  const extremeLatencyOut = StudioStage.renderSmoothAreaChart([
    { value: 12, label: "1m前", meta: "fs_read" },
    { value: 38, label: "40s前", meta: "fs_search" },
    { value: 95, label: "20s前", meta: "system_inspect" },
    { value: 12500, label: "刚刚", meta: "exec_run" }
  ], { mode: "latency", width: 440, height: 180, refValue: 66, refLabel: "中位 66ms" });
  const baseY180 = 180 - 22;
  const fast12BarHeight = baseY180 - extremeLatencyOut.points[0].y;
  assert.ok(fast12BarHeight >= 15, `12ms call must remain clearly visible (>=15px tall) despite 12,500ms outlier, got ${fast12BarHeight}px`);
  assert.ok(extremeLatencyOut.html.includes("200ms") && extremeLatencyOut.html.includes("50ms"), "Latency spectrum chart must display 50ms and 200ms speed-zone thresholds");

  // 4. Verify Zero-Downtime Blue-Green Master-Worker Hot-Swap (Gen 1 -> Gen 2 with 0 failed HTTP/MCP requests)
  const tmpBgDir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-bluegreen-e2e-"));
  fs.writeFileSync(path.join(tmpBgDir, "config.json"), JSON.stringify({
    authMode: "none",
    secretPath: "/mcp-bg-e2e",
    tunnelMode: "off",
    exposureMode: "cqrs",
    allowAllPaths: true,
    autoOpenStudio: "off"
  }), "utf8");

  const master = await startArkBridgeAll({
    port: 0,
    adminPort: 0,
    dataDir: tmpBgDir,
    argv: ["node", "run-all.mjs", "--no-tunnel"]
  });

  try {
    assert.equal(master.getGeneration(), 1);
    const pidGen1 = master.getActiveWorkerPid();
    assert.ok(pidGen1 > 0);

    const adminBase = `${HTTP}127.0.0.1:${master.adminPort}`;
    const mcpBase = `${HTTP}127.0.0.1:${master.port}/mcp-bg-e2e`;

    const studioRes1 = await fetch(`${adminBase}/studio`);
    assert.equal(studioRes1.status, 200);
    const cookie = studioRes1.headers.get("set-cookie") || "";
    const csrf = cookie.match(/hub_admin_csrf=([a-f0-9]+)/)?.[1];
    assert.ok(csrf, "Master CSRF cookie must be issued");

    // Fire concurrent requests BEFORE, DURING, and AFTER Blue-Green worker hot-swap
    const reloadTask = master.reloadWorker("e2e-zero-downtime-swap");
    const probes = await Promise.all([
      fetch(`${adminBase}/api/live`, { headers: { Cookie: `hub_admin_csrf=${csrf}`, "X-Hub-CSRF": csrf } }),
      fetch(mcpBase, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })
      }),
      reloadTask
    ]);

    assert.equal(probes[0].status, 200, "Admin API must remain 200 OK with stable CSRF across Blue-Green reload");
    assert.equal(probes[1].status, 200, "MCP Gateway must remain 200 OK with zero 502 gap across Blue-Green reload");
    assert.equal(master.getGeneration(), 2);
    const pidGen2 = master.getActiveWorkerPid();
    assert.ok(pidGen2 > 0 && pidGen2 !== pidGen1, "Active worker PID must atomically advance to Gen 2");

    const postSwapRes = await fetch(`${adminBase}/api/live`, {
      headers: { Cookie: `hub_admin_csrf=${csrf}`, "X-Hub-CSRF": csrf }
    });
    assert.equal(postSwapRes.status, 200, "Master CSRF token must stay valid on Gen 2 worker without re-login");

    // 5. Verify Web Gemini 4-Step Onboarding & End-to-End Handshake Verification APIs
    const bgHeaders = {
      Cookie: `hub_admin_csrf=${csrf}`,
      "X-Hub-CSRF": csrf,
      "Content-Type": "application/json"
    };
    const obStatusRes = await fetch(`${adminBase}/api/studio/onboarding/status`, { headers: bgHeaders });
    assert.equal(obStatusRes.status, 200);
    const obStatus = await obStatusRes.json();
    assert.equal(obStatus.ok, true);
    assert.equal(obStatus.checks.length, 4, "Onboarding doctor must inspect all 4 foundational environment pillars");

    const obHealRes = await fetch(`${adminBase}/api/studio/onboarding/heal`, {
      method: "POST",
      headers: bgHeaders,
      body: JSON.stringify({ action: "enable_shields" })
    });
    assert.equal(obHealRes.status, 200);
    const obHeal = await obHealRes.json();
    assert.equal(obHeal.ok, true);

    const obVerifyRes = await fetch(`${adminBase}/api/studio/onboarding/verify`, {
      method: "POST",
      headers: bgHeaders,
      body: "{}"
    });
    assert.equal(obVerifyRes.status, 200);
    const obVerify = await obVerifyRes.json();
    assert.equal(obVerify.ok, true);
    assert.equal(obVerify.localOk, true);
    assert.ok(obVerify.toolCount >= 20, `Expected >=20 verified MCP tools during handshake, got ${obVerify.toolCount}`);
    assert.equal(obVerify.activeModuleCount, 12);
    assert.equal(obVerify.onboardingCompleted, true);
  } finally {
    await master.stopAll({ preserveNamedTunnel: true });
    try { fs.rmSync(tmpBgDir, { recursive: true, force: true }); } catch {}
  }
});
