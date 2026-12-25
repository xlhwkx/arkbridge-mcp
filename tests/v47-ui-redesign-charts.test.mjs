import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { startAdminConsole } from "../hub/admin-console.mjs";
import { createLiveTelemetry } from "../hub/core/task-engine.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function loadUiModules() {
  const ctx = {};
  ctx.globalThis = ctx;
  ctx.window = ctx;
  const iconsSrc = fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "icons.js"), "utf8");
  const chartsSrc = fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "charts.js"), "utf8");
  vm.runInNewContext(iconsSrc, ctx);
  vm.runInNewContext(chartsSrc, ctx);
  assert.ok(ctx.HubIcons && typeof ctx.HubIcons.svg === "function");
  assert.ok(ctx.HubCharts && typeof ctx.HubCharts.renderLatencyChart === "function");
  return { HubIcons: ctx.HubIcons, HubCharts: ctx.HubCharts };
}

test("v4.7.0 zero-emoji policy, zero duplication & core UI+Admin line budget <= 960L", () => {
  const zeroEmojiFiles = [
    "hub/ui/index.html",
    "hub/ui/styles.css",
    "hub/ui/app.js",
    "hub/ui/icons.js",
    "hub/ui/charts.js",
    "hub/native/hub-panel/Program.cs",
    "hub/native/hub-panel/PanelSettings.cs",
    "hub/native/hub-panel/HubPanelForm.cs",
    "hub/native/hub-panel/EdgeHandleForm.cs",
    "hub/native/hub-panel/DynamicIslandForm.cs"
  ];
  const emojiRe = /\p{Extended_Pictographic}/u;
  for (const rel of zeroEmojiFiles) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    const hit = src.match(emojiRe);
    assert.equal(hit, null, `${rel} must not contain any emoji character, found: ${hit?.[0]}`);
  }
  for (const rel of ["hub/ui/index.html", "hub/ui/styles.css", "hub/ui/app.js", "hub/ui/icons.js", "hub/ui/charts.js"]) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    assert.doesNotMatch(src, /magpie/i, `${rel} must not contain Magpie branding`);
  }

  const core4 = ["hub/admin-console.mjs", "hub/ui/index.html", "hub/ui/styles.css", "hub/ui/app.js"];
  const totalLines = core4.reduce((acc, f) => acc + fs.readFileSync(path.join(REPO_ROOT, f), "utf8").split(/\r?\n/).length, 0);
  assert.ok(totalLines <= 960, `Core UI+Admin line budget exceeded: ${totalLines} > 960`);

  const html = fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "index.html"), "utf8");
  assert.doesNotMatch(html, /id="pillHub"/, "Redundant Hub status pill must stay removed");
  assert.doesNotMatch(html, /id="secondaryBtn"/, "Redundant footer copy button must stay removed");
  assert.match(html, /id="popoutRow"/, "Popout row must exist so native panel can hide it");
  assert.match(html, /id="focusCard" hidden/, "Focus card must be hidden when idle");
  assert.match(html, /id="sseStatusBtn"[^>]*hidden/, "SSE alert button must be hidden when healthy");

  const prog = fs.readFileSync(path.join(REPO_ROOT, "hub", "native", "hub-panel", "HubPanelForm.cs"), "utf8");
  assert.match(prog, /FormBorderStyle = FormBorderStyle\.None;/);
  assert.match(prog, /WmNcLButtonDown = 0x00A1/);
  assert.match(prog, /HtLeft = 10/);
});

test("v4.7.0 HubIcons & HubCharts handle empty, single-point, 48-sample mixed & bucket histograms with zero NaN", () => {
  const { HubIcons, HubCharts } = loadUiModules();

  assert.match(HubIcons.brandLogo(20), /<svg[\s\S]*#6366F1[\s\S]*#22C55E/);
  for (const name of ["pin", "settings", "collapse", "copy", "close", "trash", "shieldOff", "check", "alert"]) {
    const s = HubIcons.svg(name, 15);
    assert.match(s, /<svg[^>]*viewBox="0 0 24 24"/);
    assert.ok(s.includes("<path") || s.includes("<line") || s.includes("<rect") || s.includes("<circle"));
  }

  // Empty state
  const empty = HubCharts.renderLatencyChart([], 0);
  assert.match(empty.svg, /等待首次工具调用/);
  assert.doesNotMatch(empty.svg, /NaN|Infinity/);
  assert.match(HubCharts.renderToolBreakdown([], []), /暂无工具耗时统计/);
  assert.match(HubCharts.renderLatencyBuckets([], []), /暂无延迟分布数据/);

  // Single 0ms sample (divide-by-zero edge case)
  const single = HubCharts.renderLatencyChart([{ ts: "2026-12-25T08:00:00Z", tool: "read_file", ms: 0, ok: true }], 0);
  assert.equal(single.points.length, 1);
  assert.doesNotMatch(single.svg, /NaN|Infinity/);

  // 48 mixed samples including error and slow outlier
  const samples = Array.from({ length: 48 }, (_, i) => ({
    ts: `2026-12-25T08:00:${String(i % 60).padStart(2, "0")}Z`,
    tool: i % 5 === 0 ? "desktop_ocr_find" : (i % 3 === 0 ? "run_shell" : "read_file"),
    ms: i === 20 ? 1850 : (i % 5 === 0 ? 420 : (i % 3 === 0 ? 95 : 18)),
    ok: i !== 20
  }));
  const trend = HubCharts.renderLatencyChart(samples, 41);
  assert.equal(trend.points.length, 48);
  assert.doesNotMatch(trend.svg, /NaN|Infinity/);
  assert.match(trend.svg, /id="latAreaGrad"/);
  assert.match(trend.svg, /fill="var\(--red\)"/);
  assert.equal((trend.svg.match(/class="lat-hit"/g) || []).length, 48);

  const ring = HubCharts.renderSuccessRing(96, 1);
  assert.match(ring, /stroke="var\(--amber\)"/);
  assert.doesNotMatch(ring, /NaN/);

  const bars = HubCharts.renderToolBreakdown([], samples);
  assert.match(bars, /read_file/);
  assert.match(bars, /desktop_ocr_find/);
  assert.doesNotMatch(bars, /NaN/);

  const hist = HubCharts.renderLatencyBuckets([], samples);
  assert.match(hist, /&lt;50ms/);
  assert.match(hist, /&gt;1s/);
  assert.doesNotMatch(hist, /NaN/);
});

test("v4.7.0 createLiveTelemetry computes toolBreakdown & 4-tier latency buckets and Admin Console inlines charts", async () => {
  const telemetry = createLiveTelemetry({
    dataDir: os.tmpdir(),
    getConfig: () => ({ pauseWrites: false, securityProfile: "power", secretShield: true }),
    resourceLocker: { getLocks: () => ({}) },
    listLiveTasks: () => []
  });

  const calls = [
    { toolName: "read_file", durationMs: 12, ok: true },
    { toolName: "read_file", durationMs: 28, ok: true },
    { toolName: "read_file", durationMs: 20, ok: true },
    { toolName: "run_shell", durationMs: 120, ok: true },
    { toolName: "desktop_ocr_find", durationMs: 450, ok: true },
    { toolName: "web_fetch", durationMs: 1450, ok: false, errorSummary: "timeout" }
  ];
  calls.forEach((c, idx) => {
    telemetry.recordCallEnd({ callId: `c${idx}`, clientId: "legacy", principal: "legacy", argsSummary: "arg", ...c });
  });

  const snap = telemetry.getLiveSnapshot();
  assert.equal(snap.speedStats.totalCalls, 6);
  assert.equal(snap.speedStats.errCount, 1);
  assert.equal(snap.speedStats.toolBreakdown[0].tool, "read_file");
  assert.equal(snap.speedStats.toolBreakdown[0].count, 3);
  assert.equal(snap.speedStats.toolBreakdown[0].avgMs, 20);
  const wf = snap.speedStats.toolBreakdown.find((t) => t.tool === "web_fetch");
  assert.equal(wf.errCount, 1);

  const bucketSum = snap.speedStats.buckets.reduce((a, b) => a + b.count, 0);
  assert.equal(bucketSum, 6);
  assert.deepEqual(snap.speedStats.buckets.map((b) => b.count), [3, 1, 1, 1]);

  const handle = startAdminConsole({
    port: 0,
    mcpPort: 28790,
    version: "4.7.0",
    getConfig: () => ({ secretPath: "/mcp-0123456789abcdef", authMode: "legacy" }),
    updateConfigLive: (p) => p,
    getLiveSnapshot: () => telemetry.getLiveSnapshot()
  });
  await new Promise((r) => handle.server.once("listening", r));
  try {
    const html = await (await fetch(`http://127.0.0.1:${handle.port}/`)).text();
    assert.match(html, /HubIcons/);
    assert.match(html, /HubCharts/);
    assert.match(html, /kpi-strip/);
    assert.match(html, /trendSvg/);
    assert.match(html, /anaTabs/);
  } finally {
    handle.close();
  }
});
