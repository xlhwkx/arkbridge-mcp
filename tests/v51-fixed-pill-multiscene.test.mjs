import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startAdminConsole } from "../hub/admin-console.mjs";
import { createLiveTelemetry } from "../hub/core/task-engine.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

test("v5.1.0 POST /api/pulse E2E lifecycle: start/update/end, TTL auto-expiry, secret redaction & cross-origin guard", async () => {
  const events = [];
  const telemetry = createLiveTelemetry({
    dataDir: REPO_ROOT,
    getConfig: () => ({ secretShield: true, securityProfile: "power" }),
    resourceLocker: { getLocks: () => ({}) },
    listLiveTasks: () => [],
    buildAgentRegistry: () => ({ entries: {} }),
    getDevtoolsStatus: () => ({ connected: false }),
    canUseWin32DesktopFallback: () => false,
    resolveRipgrepPath: () => null,
    mcpHub: { listServers: () => [] }
  });
  const unsub = telemetry.subscribeLive((ev) => events.push(ev));

  const admin = startAdminConsole({
    port: 0,
    version: "5.1.0",
    getConfig: () => ({ securityProfile: "power", autoOpenStudio: "off" }),
    getLiveSnapshot: () => telemetry.getLiveSnapshot(),
    subscribeLiveEvents: (fn) => telemetry.subscribeLive(fn),
    recordPulse: (p) => telemetry.recordPulse(p)
  });

  try {
    if (!admin.server.listening) await once(admin.server, "listening");
    const base = `http://127.0.0.1:${admin.port}`;

    // Cross-origin browser request must be blocked with 403
    const evilOrigin = await fetch(`${base}/api/pulse`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ phase: "start", scene: "think", label: "hack" })
    });
    assert.equal(evilOrigin.status, 403);

    // Oversized body (>16KB) must be rejected with 413
    const huge = await fetch(`${base}/api/pulse`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phase: "flash", detail: "A".repeat(20_000) })
    });
    assert.equal(huge.status, 413);

    // Loopback native process POST /api/pulse without browser Origin succeeds & redacts secrets
    const startRes = await fetch(`${base}/api/pulse`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        phase: "start",
        scene: "think",
        source: "gemini-cli",
        label: "深度思考中",
        detail: "sk-proj-1234567890abcdef1234567890abcdef",
        inTokens: 320,
        outTokens: 140,
        ttlMs: 800
      })
    });
    assert.equal(startRes.status, 200);
    const startJson = await startRes.json();
    assert.equal(startJson.ok, true);
    assert.equal(startJson.pulse.scene, "think");
    assert.ok(!startJson.pulse.detail.includes("sk-proj-1234567890abcdef"), "Pulse detail must redact secrets");

    let snap = telemetry.getLiveSnapshot();
    assert.ok(snap.activePulse, "activePulse should be populated after start");
    assert.equal(snap.activePulse.scene, "think");
    assert.equal(snap.activePulse.inTokens, 320);

    // Update accumulates streaming tokens
    const updRes = await fetch(`${base}/api/pulse`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phase: "update", scene: "think", label: "生成回复", inTokens: 320, outTokens: 980, ttlMs: 800 })
    });
    assert.equal(updRes.status, 200);
    snap = telemetry.getLiveSnapshot();
    assert.equal(snap.activePulse.outTokens, 980);

    // End clears activePulse and emits end pulse event
    const endRes = await fetch(`${base}/api/pulse`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ phase: "end", scene: "think", ok: true, inTokens: 320, outTokens: 1240, durationMs: 1450 })
    });
    assert.equal(endRes.status, 200);
    snap = telemetry.getLiveSnapshot();
    assert.equal(snap.activePulse, null);
    assert.ok(events.some((e) => e.type === "pulse" && e.phase === "end" && e.outTokens === 1240));

    // Forgotten start pulse must auto-expire after ttlMs
    telemetry.recordPulse({ phase: "start", scene: "think", label: "orphan", ttlMs: 500 });
    assert.ok(telemetry.getLiveSnapshot().activePulse);
    await new Promise((r) => setTimeout(r, 560));
    assert.equal(telemetry.getLiveSnapshot().activePulse, null, "Expired activePulse must auto-clear");

    // Sync flash debounce prevents storm within 350ms
    const f1 = telemetry.recordPulse({ phase: "flash", scene: "sync", label: "能力同步", detail: "57 工具" });
    const f2 = telemetry.recordPulse({ phase: "flash", scene: "sync", label: "能力同步", detail: "57 工具" });
    assert.ok(f1, "First sync flash should emit");
    assert.equal(f2, null, "Duplicate sync flash inside 350ms window must be debounced");
  } finally {
    unsub();
    admin.close();
  }
});

test("v5.1.0 fixed-size multi-scene pill CSS/JS & locked non-morphing Program.cs contract", () => {
  const css = fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "island.css"), "utf8");
  const js = fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "island.js"), "utf8");
  const prog = fs.readFileSync(path.join(REPO_ROOT, "hub", "native", "hub-panel", "Program.cs"), "utf8");
  const srv = fs.readFileSync(path.join(REPO_ROOT, "hub", "server.mjs"), "utf8");

  for (const scene of ["idle", "summary", "code", "vision", "search", "sync", "think", "ok", "err"]) {
    assert.ok(css.includes(`[data-scene="${scene}"]`), `island.css missing scene style: ${scene}`);
  }
  for (const fx of [".fx-radar", ".fx-fiber", ".fx-aurora", ".fx-flash", ".eq-bars", ".fiber-dots"]) {
    assert.ok(css.includes(fx), `island.css missing FX selector: ${fx}`);
  }
  assert.ok(js.includes("classifyToolScene"), "island.js missing classifyToolScene");
  assert.ok(!js.includes("islandMode"), "Fixed pill island.js must not emit window morph islandMode messages");

  const islandClassSrc = prog.slice(prog.indexOf("class DynamicIslandForm"));
  for (const removed of ["MorphToMode", "OnMorphTick", "BusyWidthDip", "ChartsWidthDip", "_morphTimer", "ApplyRoundedRegion"]) {
    assert.ok(!islandClassSrc.includes(removed), `Fixed DynamicIslandForm must not contain morphing symbol: ${removed}`);
  }
  assert.ok(srv.includes('recordPulse'), "server.mjs must wire recordPulse for MCP sync events & /api/pulse");

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "hub", "package.json"), "utf8"));
  assert.equal(pkg.version, "5.1.0");
});
