import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startAdminConsole } from "../hub/admin-console.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

test("v5.0.0 GET /island & /?mode=island serve lightweight Dynamic Island HTML with CSP/CSRF & live SSE access", async () => {
  const admin = startAdminConsole({
    port: 0,
    version: "5.0.0",
    getConfig: () => ({ securityProfile: "power", autoOpenStudio: "off" }),
    getLiveSnapshot: () => ({
      ts: new Date().toISOString(),
      inFlight: [],
      tasks: [],
      tunnel: { status: "online", readyConnections: 4 },
      speedStats: { totalCalls: 12, errCount: 1, lastMs: 85, p50Ms: 64, p95Ms: 140, recentMs: [{ ms: 64, ok: true, tool: "run_python" }] },
      tokenStats: { totalTokens: 4200, inTokens: 1200, outTokens: 3000, savedTokens: 800, schemaTokens: 2100, schemaToolCount: 15, recent: [{ inTok: 300, outTok: 700, savedTok: 200, ok: true, tool: "run_python" }] }
    })
  });

  try {
    if (!admin.server.listening) await once(admin.server, "listening");
    const base = `http://127.0.0.1:${admin.port}`;
    for (const reqPath of ["/island", "/?mode=island"]) {
      const res = await fetch(`${base}${reqPath}`);
      assert.equal(res.status, 200, `${reqPath} should return 200`);
      const html = await res.text();
      const csp = res.headers.get("content-security-policy") || "";
      const setCookie = res.headers.get("set-cookie") || "";

      assert.match(csp, /script-src 'nonce-[^']+'/);
      assert.match(csp, /style-src 'nonce-[^']+'/);
      assert.match(setCookie, /hub_admin_csrf=[a-f0-9]+; HttpOnly; SameSite=Strict; Path=\/api/);

      for (const token of [
        "HubIcons", "HubCharts", "island-root", "pill-bar", "island-stage", "island-charts",
        "tokSvg", "trendSvg", "mCalls", "mRate", "mTok", "mLat", "islandMode", "startDrag", "contextMenu", "toggleCharts"
      ]) {
        assert.ok(html.includes(token), `${reqPath} missing token: ${token}`);
      }
      for (const forbidden of ["drawerBackdrop", "feedList", "swGrpDesktop", "pane-logs", "pane-settings", "mainTabs"]) {
        assert.ok(!html.includes(forbidden), `${reqPath} should not contain heavy console element: ${forbidden}`);
      }

      // Verify CSRF cookie & token embedded in /island can query /api/live
      const csrfMatch = html.match(/const CSRF = "([a-f0-9]+)"/);
      assert.ok(csrfMatch, `${reqPath} missing inline CSRF`);
      const cookieVal = setCookie.split(";")[0];
      const liveRes = await fetch(`${base}/api/live`, {
        headers: { "X-Hub-CSRF": csrfMatch[1], Cookie: cookieVal }
      });
      assert.equal(liveRes.status, 200, `${reqPath} CSRF should authorize /api/live`);
      const live = await liveRes.json();
      assert.equal(live.speedStats.totalCalls, 12);
      assert.equal(live.tokenStats.totalTokens, 4200);
    }

    // Root GET / must remain full 3-tab browser console
    const rootRes = await fetch(`${base}/`);
    assert.equal(rootRes.status, 200);
    const rootHtml = await rootRes.text();
    assert.ok(rootHtml.includes("feedList") && rootHtml.includes("pane-logs") && rootHtml.includes("pane-settings") && rootHtml.includes("mainTabs"));
  } finally {
    admin.close();
  }
});

test("v5.0.0 zero-emoji, zero-Magpie, <=960L core budget & version 5.0.0 parity", () => {
  const uiAll = [
    "hub/ui/island.html", "hub/ui/island.css", "hub/ui/island.js",
    "hub/ui/index.html", "hub/ui/styles.css", "hub/ui/app.js", "hub/ui/icons.js", "hub/ui/charts.js",
    "hub/native/hub-panel/Program.cs"
  ];
  for (const rel of uiAll) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
    assert.equal(/\p{Extended_Pictographic}/u.test(src), false, `Found prohibited emoji in ${rel}`);
    if (rel.startsWith("hub/ui/")) {
      assert.equal(/magpie/i.test(src), false, `Found prohibited Magpie text in ${rel}`);
    }
  }

  const core4 = ["hub/admin-console.mjs", "hub/ui/index.html", "hub/ui/styles.css", "hub/ui/app.js"];
  const totalLines = core4.reduce((n, rel) => n + fs.readFileSync(path.join(REPO_ROOT, rel), "utf8").split(/\r?\n/).length, 0);
  assert.ok(totalLines <= 960, `Core 4 UI+Admin line budget exceeded: ${totalLines} > 960`);

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "hub", "package.json"), "utf8"));
  const plg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "plugin.json"), "utf8"));
  const srv = fs.readFileSync(path.join(REPO_ROOT, "hub", "server.mjs"), "utf8");
  assert.equal(pkg.version, "5.0.0");
  assert.equal(plg.version, "5.0.0");
  assert.ok(srv.includes('"5.0.0"'), "hub/server.mjs should declare version 5.0.0");
});

test("v5.0.0 native Program.cs DynamicIslandForm per-pixel alpha & --drawer compatibility contract", () => {
  const prog = fs.readFileSync(path.join(REPO_ROOT, "hub", "native", "hub-panel", "Program.cs"), "utf8");
  const islandCss = fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "island.css"), "utf8");
  const required = [
    'DefaultUrl = "http://127.0.0.1:28791/island"',
    '"--drawer"',
    "class DynamicIslandForm",
    "IdleWidthDip = 368",
    "IdleHeightDip = 38",
    "BusyWidthDip = 456",
    "BusyHeightDip = 124",
    "ChartsWidthDip = 456",
    "ChartsHeightDip = 336",
    "WsExNoActivate",
    "ShowWithoutActivation => true",
    "DwmEnableBlurBehindWindow",
    "WEBVIEW2_DEFAULT_BACKGROUND_COLOR",
    "Color.Transparent",
    "DwmwcpDoNotRound",
    "DwmwaColorNone",
    "island-state.json",
    'case "islandMode":',
    'case "startDrag":',
    'case "contextMenu":',
    '"toggleCharts"',
    "在浏览器打开完整控制台",
    "归位到屏幕顶部居中"
  ];
  for (const token of required) {
    assert.ok(prog.includes(token), `Program.cs missing DynamicIslandForm token: ${token}`);
  }
  const islandClassSrc = prog.slice(prog.indexOf("class DynamicIslandForm"));
  assert.ok(!islandClassSrc.includes("ApplyRoundedRegion"), "DynamicIslandForm must not use jagged 1-bit ApplyRoundedRegion");
  assert.ok(!islandClassSrc.includes("new Region("), "DynamicIslandForm must not use jagged 1-bit GDI Region");
  assert.ok(islandCss.includes("background: transparent"), "island.css must use transparent body background");
  assert.ok(islandCss.includes("box-shadow:"), "island.css must include smooth GPU drop shadow");
  assert.ok(fs.existsSync(path.join(REPO_ROOT, "hub", "bin", "hub-panel.exe")));
});
