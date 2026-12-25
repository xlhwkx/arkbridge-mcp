import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { startAdminConsole } from "../hub/admin-console.mjs";
import { createLiveTelemetry, estimateTextTokens, estimateMcpCallTokens } from "../hub/core/task-engine.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function loadUiCharts() {
  const ctx = {};
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.runInNewContext(fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "icons.js"), "utf8"), ctx);
  vm.runInNewContext(fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "charts.js"), "utf8"), ctx);
  return { HubIcons: ctx.HubIcons, HubCharts: ctx.HubCharts };
}

test("v4.8.0 estimateTextTokens & estimateMcpCallTokens handle ASCII, CJK, images & RTK savings accurately", () => {
  assert.equal(estimateTextTokens(""), 0);
  assert.equal(estimateTextTokens("a"), 1);
  // 400 ASCII chars -> ~100 tokens
  assert.equal(estimateTextTokens("a".repeat(400)), 100);
  // 100 CJK chars -> ~72 tokens (much more accurate than naive /4 = 25)
  const cjk = estimateTextTokens("中".repeat(100));
  assert.ok(cjk >= 65 && cjk <= 80, `Expected CJK token estimate ~72, got ${cjk}`);

  // Image block must count fixed 258 tokens instead of blowing up on huge base64 data
  const hugeBase64 = "A".repeat(200_000);
  const imgTok = estimateMcpCallTokens("desktop_screenshot", { quality: 80 }, {
    content: [
      { type: "text", text: "Captured 2560x1600" },
      { type: "image", data: hugeBase64, mimeType: "image/png" }
    ]
  });
  assert.equal(imgTok.imageCount, 1);
  assert.ok(imgTok.outTokens >= 260 && imgTok.outTokens < 400, `Image outTokens must not count raw base64 bytes, got ${imgTok.outTokens}`);

  // RTK compactor savings detection
  const rtkTok = estimateMcpCallTokens("run_shell", { command: "npm test" }, {
    content: [{ type: "text", text: "pass 120\n[RTK compact: 5000 -> 1000 chars, -80%]" }]
  });
  assert.equal(rtkTok.savedTokens, 1000);
  assert.equal(rtkTok.totalTokens, rtkTok.inTokens + rtkTok.outTokens);
});

test("v4.8.0 createLiveTelemetry tracks tokenStats, schemaTokens & SSE schema_update", () => {
  const telemetry = createLiveTelemetry({
    dataDir: os.tmpdir(),
    getConfig: () => ({ pauseWrites: false, securityProfile: "power", secretShield: true }),
    resourceLocker: { getLocks: () => ({}) },
    listLiveTasks: () => []
  });

  const events = [];
  const unsub = telemetry.subscribeLive((e) => events.push(e));
  try {
    telemetry.recordSchemaSnapshot({ toolCount: 57, schemaTokens: 9820 });
    assert.ok(events.some((e) => e.type === "schema_update" && e.schemaTokens === 9820 && e.schemaToolCount === 57));

    telemetry.recordCallEnd({ callId: "t1", clientId: "legacy", principal: "legacy", toolName: "read_file", argsSummary: "a.js", ok: true, durationMs: 12, inTokens: 30, outTokens: 600, savedTokens: 0, imageCount: 0 });
    telemetry.recordCallEnd({ callId: "t2", clientId: "legacy", principal: "legacy", toolName: "run_shell", argsSummary: "npm test", ok: true, durationMs: 85, inTokens: 25, outTokens: 200, savedTokens: 950, imageCount: 0 });
    telemetry.recordCallEnd({ callId: "t3", clientId: "legacy", principal: "legacy", toolName: "read_file", argsSummary: "b.js", ok: true, durationMs: 18, inTokens: 40, outTokens: 900, savedTokens: 0, imageCount: 0 });

    const snap = telemetry.getLiveSnapshot();
    assert.equal(snap.tokenStats.inTokens, 95);
    assert.equal(snap.tokenStats.outTokens, 1700);
    assert.equal(snap.tokenStats.totalTokens, 1795);
    assert.equal(snap.tokenStats.savedTokens, 950);
    assert.equal(snap.tokenStats.schemaTokens, 9820);
    assert.equal(snap.tokenStats.schemaToolCount, 57);
    assert.equal(snap.tokenStats.topTools[0].tool, "read_file");
    assert.equal(snap.tokenStats.topTools[0].totalTokens, 1570);
    assert.equal(snap.recentActivity[0].outTokens, 900);
  } finally {
    unsub();
  }
});

test("v4.8.0 top 3-tab drawer-free layout, pure-chart overview, HubCharts token/heat renderers & <=960L budget", async () => {
  const { HubIcons, HubCharts } = loadUiCharts();
  for (const name of ["grid", "list", "coins", "flame", "search"]) {
    assert.match(HubIcons.svg(name, 14), /<svg[^>]*viewBox="0 0 24 24"/);
  }

  // Empty & adversarial chart rendering
  const emptyTok = HubCharts.renderTokenChart([]);
  assert.match(emptyTok.svg, /等待首次 MCP Token 采样/);
  assert.doesNotMatch(emptyTok.svg, /NaN|Infinity/);

  const samples = Array.from({ length: 36 }, (_, i) => ({
    ts: `2026-12-25T08:15:${String(i % 60).padStart(2, "0")}Z`,
    tool: i % 3 === 0 ? "read_document" : "local_skills",
    inTok: 20 + i,
    outTok: i === 25 ? 0 : 180 + i * 25,
    savedTok: i === 20 ? 600 : 0,
    ok: i !== 25
  }));
  const tokChart = HubCharts.renderTokenChart(samples);
  assert.equal(tokChart.points.length, 36);
  assert.equal((tokChart.svg.match(/class="tok-hit"/g) || []).length, 36);
  assert.doesNotMatch(tokChart.svg, /NaN|Infinity/);

  const tokBars = HubCharts.renderTokenBreakdown([], samples);
  assert.match(tokBars, /read_document/);
  assert.match(tokBars, /seg-in/);
  assert.match(tokBars, /seg-out/);

  const heat = HubCharts.renderHeatStrip(samples.map((s) => ({ ...s, ms: 40 })), samples);
  assert.equal((heat.match(/class="heat-cell /g) || []).length, 24);
  assert.match(heat, /lverr/);

  // Drawer-free 3-tab HTML/CSS contract + zero emoji + <=960L core budget
  const html = fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "index.html"), "utf8");
  const css = fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "styles.css"), "utf8");
  assert.doesNotMatch(html, /drawerBackdrop|drawerToggleBtn/, "Slide-over drawer must be completely removed");
  assert.doesNotMatch(css, /\.drawer-backdrop/, "Slide-over drawer CSS must be completely removed");
  assert.match(html, /data-tab="overview"/);
  assert.match(html, /data-tab="logs"/);
  assert.match(html, /data-tab="settings"/);
  assert.match(html, /id="tokSvg"/);
  assert.match(html, /id="heatBody"/);
  assert.match(html, /id="logSearch"/);

  const core4 = ["hub/admin-console.mjs", "hub/ui/index.html", "hub/ui/styles.css", "hub/ui/app.js"];
  const totalLines = core4.reduce((acc, f) => acc + fs.readFileSync(path.join(REPO_ROOT, f), "utf8").split(/\r?\n/).length, 0);
  assert.ok(totalLines <= 960, `Core 4 UI+Admin line budget exceeded: ${totalLines} > 960`);

  const emojiRe = /\p{Extended_Pictographic}/u;
  for (const rel of ["hub/ui/index.html", "hub/ui/styles.css", "hub/ui/app.js", "hub/ui/icons.js", "hub/ui/charts.js", "hub/native/hub-panel/Program.cs", "hub/native/hub-panel/HubPanelForm.cs", "hub/native/hub-panel/EdgeHandleForm.cs", "hub/native/hub-panel/DynamicIslandForm.cs"]) {
    assert.equal(fs.readFileSync(path.join(REPO_ROOT, rel), "utf8").match(emojiRe), null, `Emoji found in ${rel}`);
  }

  const handle = startAdminConsole({
    port: 0,
    mcpPort: 28790,
    version: "4.8.0",
    getConfig: () => ({ secretPath: "/mcp-0123456789abcdef", authMode: "legacy" }),
    updateConfigLive: (p) => p
  });
  await new Promise((r) => handle.server.once("listening", r));
  try {
    const body = await (await fetch(`http://127.0.0.1:${handle.port}/`)).text();
    assert.match(body, /renderTokenChart/);
    assert.match(body, /renderHeatStrip/);
    assert.match(body, /id="mainTabs"/);
  } finally {
    handle.close();
  }
});
