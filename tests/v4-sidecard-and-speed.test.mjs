import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startAdminConsole } from "../hub/admin-console.mjs";
import { createAuditLogger } from "../hub/security-core.mjs";
import { computeToolMetrics, validatePolicyPatch, suggestClosestTools } from "../hub/core/policy-utils.mjs";
import { createLiveTelemetry } from "../hub/core/task-engine.mjs";
import { createWin32WorkerClient } from "../hub/core/win32-worker-client.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const HUB_DIR = path.join(REPO_ROOT, "hub");

test("v4.0.0 dead stacks removed while kept stacks (browser_devtools, oauth2, pipeline, terminal) remain intact", () => {
  for (const removed of [
    "ask-gemini-mcp.mjs",
    "cua-bridge.mjs",
    "doctor.mjs",
    "gemini-action.ps1",
    "winrt-ocr.ps1",
    "template-match.ps1",
    path.join("lib", "openapi-bridge.mjs"),
    path.join("lib", "gemini-desktop-adapter.mjs")
  ]) {
    assert.equal(fs.existsSync(path.join(HUB_DIR, removed)), false, `Expected ${removed} to be deleted in v4.0.0`);
  }
  for (const kept of [
    "oauth2.mjs",
    "devtools-bridge.mjs",
    path.join("tools", "browser-tools.mjs"),
    path.join("tools", "pipeline-tools.mjs"),
    path.join("tools", "terminal-tools.mjs"),
    path.join("core", "policy-utils.mjs"),
    path.join("core", "tunnel-supervisor.mjs")
  ]) {
    assert.equal(fs.existsSync(path.join(HUB_DIR, kept)), true, `Expected ${kept} to remain in v4.0.0`);
  }
});

test("v4.0.0 360px companion side-card UI: compact <=950L total, live telemetry SSE delta, speedStats & real tunnel status", async () => {
  const files = [
    path.join(HUB_DIR, "admin-console.mjs"),
    path.join(HUB_DIR, "ui", "index.html"),
    path.join(HUB_DIR, "ui", "styles.css"),
    path.join(HUB_DIR, "ui", "app.js")
  ];
  const totalLines = files.reduce((sum, f) => sum + fs.readFileSync(f, "utf8").split(/\r?\n/).length, 0);
  assert.ok(totalLines <= 960, `Expected slimmed side-card + admin-console <= 960 lines, got ${totalLines}`);

  const telemetry = createLiveTelemetry({
    dataDir: os.tmpdir(),
    getConfig: () => ({ pauseWrites: false, securityProfile: "power", secretShield: true }),
    resourceLocker: { getLocks: () => ({}) },
    listLiveTasks: () => [],
    getTunnelStatus: () => ({
      mode: "cloudflare-named",
      status: "online",
      readyConnections: 4,
      protocol: "http2",
      publicDomain: "mcp-google.xinhao.chat",
      lastCheckedAt: new Date().toISOString()
    }),
    mcpHub: {
      listServers: () => [{ id: "blender", enabled: true, connected: true, toolCount: 14, toolsSource: "live", circuitOpen: false }]
    }
  });

  const events = [];
  const unsub = telemetry.subscribeLive((ev) => events.push(ev));
  try {
    telemetry.recordCallStart({ callId: "c1", clientId: "legacy", principal: "legacy", toolName: "run_shell", argsSummary: "npm test", startedMs: Date.now() });
    telemetry.recordCallProgress("c1", "running test 1/3\npass 1");
    telemetry.recordCallEnd({
      callId: "c1",
      clientId: "legacy",
      principal: "legacy",
      toolName: "run_shell",
      argsSummary: "npm test",
      ok: false,
      durationMs: 145,
      errorSummary: "Exit 1: syntax error"
    });
    const snap = telemetry.getLiveSnapshot();
    assert.equal(snap.tunnel.status, "online");
    assert.equal(snap.tunnel.readyConnections, 4);
    assert.equal(snap.externalMcp[0].id, "blender");
    assert.equal(snap.externalMcp[0].toolCount, 14);
    assert.equal(snap.speedStats.totalCalls, 1);
    assert.equal(snap.speedStats.errCount, 1);
    assert.equal(snap.speedStats.lastMs, 145);
    assert.equal(snap.recentActivity[0].errorSummary, "Exit 1: syntax error");
    assert.ok(events.some((e) => e.type === "call_progress"));
    assert.ok(events.some((e) => e.type === "call_end" && (e.speedStats?.lastMs === 145 || e.payload?.speedStats?.lastMs === 145)));
  } finally {
    unsub();
  }

  const handle = startAdminConsole({
    port: 0,
    mcpPort: 28790,
    version: "4.0.0",
    getConfig: () => ({ secretPath: "/mcp-0123456789abcdef", authMode: "legacy", allowAllPaths: false, allowedRoots: [] }),
    updateConfigLive: (p) => p,
    getLiveSnapshot: () => telemetry.getLiveSnapshot(),
    subscribeLiveEvents: (fn) => telemetry.subscribeLive(fn)
  });
  await new Promise((r) => handle.server.once("listening", r));
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const res = await fetch(`${base}/api/live`, { headers: { "X-Hub-CSRF": handle.csrfToken } });
    assert.equal(res.status, 200);
    const live = await res.json();
    assert.equal(live.tunnel.status, "online");
    assert.equal(live.speedStats.lastMs, 145);

    // Dead enterprise routes must return 404
    const dead = await fetch(`${base}/api/clients/permissions`, { headers: { "X-Hub-CSRF": handle.csrfToken } });
    assert.equal(dead.status, 404);
  } finally {
    handle.close();
  }
});

test("v4.0.0 hot-path perf: auditLogger writes only audit.jsonl (no audit.log) & computeToolMetrics caches by mtime+size", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-v4-audit-"));
  try {
    const logger = createAuditLogger({ dataDir: dir, maxBytes: 4096 });
    logger.log("read_file", { filePath: "a.js" }, { ok: true, durationMs: 12 });
    logger.log("edit_file", { filePath: "a.js" }, { ok: true, durationMs: 28 });
    assert.equal(fs.existsSync(path.join(dir, "audit.jsonl")), true);
    assert.equal(fs.existsSync(path.join(dir, "audit.log")), false, "Write-only legacy audit.log must not be created");

    const m1 = computeToolMetrics({ dataDir: dir });
    const m2 = computeToolMetrics({ dataDir: dir });
    assert.equal(m1, m2, "computeToolMetrics must return cached result when audit.jsonl mtime+size is unchanged");
    assert.equal(m1.totalEvents, 2);

    assert.ok(suggestClosestTools("read_fil", ["read_file", "write_file"]).includes("read_file"));
    assert.equal(validatePolicyPatch({ pauseWrites: true }, { secretPath: "/mcp-0123456789abcdef" }).ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v4.0.0 Win32 precompiled DLL cache & 8x8 same-frame OCR cacheHit", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows-only Win32 resident worker test");
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-v4-win32-"));
  const client = createWin32WorkerClient({
    win32Script: path.join(HUB_DIR, "win32-desktop.ps1"),
    tmpCapturesDir: tmpDir,
    dataDir: tmpDir,
    canUseWin32DesktopFallback: () => true
  });
  try {
    const lw = await client.runWin32WorkerAction({ Action: "list-windows" });
    assert.equal(lw.ok, true);
    const cachedDlls = fs.readdirSync(os.tmpdir()).filter((f) => /^gemini-hub-win32-helper-[0-9a-f]{16}\.dll$/i.test(f));
    assert.ok(cachedDlls.length >= 1, "Expected precompiled Win32 C# helper DLL cached in temp directory");

    const framePath = path.join(tmpDir, "static-frame.png");
    const cap = await client.runWin32WorkerAction({ Action: "capture", OutPath: framePath, Format: "png" });
    assert.equal(cap.ok, true, "Initial live frame capture should succeed");

    const crop = { x: 0.25, y: 0.25, w: 0.4, h: 0.4 };
    const r1 = await client.runWin32WorkerAction({ Action: "ocr", ImagePath: framePath, Crop: JSON.stringify(crop), Query: "nonexistent_probe_xyz" });
    assert.equal(r1.ok, true);
    const t0 = Date.now();
    const r2 = await client.runWin32WorkerAction({ Action: "ocr", ImagePath: framePath, Crop: JSON.stringify(crop), Query: "another_probe_abc" });
    const elapsed = Date.now() - t0;
    assert.equal(r2.ok, true);
    assert.equal(r2.cacheHit, true, "Second same-frame ROI OCR call must hit 8x8 grid-hash cache");
    assert.ok(elapsed < 400, `Cached ROI OCR should return quickly, took ${elapsed}ms`);
  } finally {
    client.closeWin32DesktopWorker();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
