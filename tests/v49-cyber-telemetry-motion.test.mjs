import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function loadHubCharts() {
  const ctx = {};
  ctx.globalThis = ctx;
  ctx.window = ctx;
  vm.runInNewContext(fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "charts.js"), "utf8"), ctx);
  assert.ok(ctx.HubCharts && typeof ctx.HubCharts.renderExecStage === "function");
  return ctx.HubCharts;
}

test("v4.9.0 HubCharts.renderExecStage renders busy optical pipeline, emerald echo-ok, rose echo-err & idle empty", () => {
  const C = loadHubCharts();

  assert.equal(C.renderExecStage([], [], null), "");

  const busyHtml = C.renderExecStage([{ toolName: "run_script", argsSummary: "python" }], [], null);
  assert.match(busyHtml, /exec-stage is-busy/);
  assert.match(busyHtml, /CLOUD/);
  assert.match(busyHtml, /LOCAL/);
  assert.match(busyHtml, /pipe-flow/);
  assert.match(busyHtml, /stage-ripple/);
  assert.match(busyHtml, /eq-bars/);
  assert.match(busyHtml, /run_script/);
  assert.doesNotMatch(busyHtml, /NaN|Infinity/);

  const echoOk = C.renderExecStage([], [], { toolName: "read_file", ok: true, durationMs: 14, totalTokens: 420 });
  assert.match(echoOk, /exec-stage is-ok/);
  assert.match(echoOk, /pipe-rev/);
  assert.match(echoOk, /完成 · 14ms · ~420t/);

  const echoErr = C.renderExecStage([], [], { toolName: "web_fetch", ok: false, durationMs: 85, totalTokens: 40 });
  assert.match(echoErr, /exec-stage is-err/);
  assert.match(echoErr, /pipe-err/);
  assert.match(echoErr, /失败 · 85ms/);

  // Chart arrival ripple & rising bar hooks
  const lat = C.renderLatencyChart([{ ts: "2026-12-25T08:30:00Z", tool: "read_file", ms: 12, ok: true }], 12);
  assert.match(lat.svg, /class="pt-radar"/);
  const tok = C.renderTokenChart([{ ts: "2026-12-25T08:30:00Z", tool: "read_file", inTok: 18, outTok: 240, ok: true }]);
  assert.match(tok.svg, /class="tok-latest"/);
});

test("v4.9.0 GPU-only conic border beam, 420ms echo, reduced-motion, paused-when-hidden & native laser scanner invariants", () => {
  const css = fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "styles.css"), "utf8");
  for (const tok of ["@property --beam-deg", "beamSpin", "pipeRun", "stageRipple", "eqDance", "radarPing", "barRise", ".shell.is-paused", "prefers-reduced-motion"]) {
    assert.ok(css.includes(tok), `styles.css missing required v4.9.0 motion token: ${tok}`);
  }

  const app = fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "app.js"), "utf8");
  assert.match(app, /execEcho/);
  assert.match(app, /420\)/);
  assert.match(app, /renderExecStage/);
  assert.match(app, /is-paused/);

  const panelDir = path.join(REPO_ROOT, "hub", "native", "hub-panel");
  const prog = fs.readdirSync(panelDir).filter((f) => f.endsWith(".cs")).sort().map((f) => fs.readFileSync(path.join(panelDir, f), "utf8")).join("\n");
  assert.match(prog, /LinearGradientBrush/);
  assert.match(prog, /Interval = 33/);

  const emojiRe = /\p{Extended_Pictographic}/u;
  for (const rel of ["hub/ui/index.html", "hub/ui/styles.css", "hub/ui/app.js", "hub/ui/icons.js", "hub/ui/charts.js", "hub/native/hub-panel/Program.cs", "hub/native/hub-panel/HubPanelForm.cs", "hub/native/hub-panel/EdgeHandleForm.cs", "hub/native/hub-panel/DynamicIslandForm.cs"]) {
    assert.equal(fs.readFileSync(path.join(REPO_ROOT, rel), "utf8").match(emojiRe), null, `Emoji found in ${rel}`);
  }

  const core4 = ["hub/admin-console.mjs", "hub/ui/index.html", "hub/ui/styles.css", "hub/ui/app.js"];
  const totalLines = core4.reduce((acc, f) => acc + fs.readFileSync(path.join(REPO_ROOT, f), "utf8").split(/\r?\n/).length, 0);
  assert.ok(totalLines <= 960, `Core 4 UI+Admin line budget exceeded: ${totalLines} > 960`);
});
