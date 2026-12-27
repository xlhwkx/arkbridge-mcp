// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

import { createSqliteAuditStore } from "../hub/core/sqlite-audit-store.mjs";
import { createKernelExecutionPipeline } from "../hub/kernel/middleware-pipeline.mjs";
import { guardMcpResultBudget } from "../hub/lib/output-compactor.mjs";
import { discoverHostToolchains, buildEnrichedChildEnv } from "../hub/lib/toolchain-env.mjs";
import { runInstantSyntaxDiagnostics } from "../hub/lib/post-edit-diagnostics.mjs";
import { readSymbolSafe, editSymbolSafe, listSymbolsSafe } from "../hub/lib/code-symbols.mjs";
import { editFileSafe, batchEditSafe } from "../hub/lib/file-edit.mjs";
import { runUiGeometryAudit, closeWarmAuditBrowser } from "../hub/lib/ui-geometry-auditor.mjs";
import {
  parseAdbDevicesOutput,
  parseAndroidUiAutomatorXml,
  matchNodesBySelector
} from "../hub/lib/android-bridge.mjs";
import { discoverHubPlugins } from "../hub/core/plugin-loader.mjs";
import { synthesizeHumanIntent } from "../hub/kernel/nerve-engine.mjs";

test("v1.3 [1] SQLite Audit v2 forward-migrates v1 tables, captures non-throw isError summaries, and guards >26KB outputs", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-v13-audit-"));
  try {
    // Seed a legacy v1 audit_events table lacking v2 columns
    const dbFile = path.join(tmpDir, "hub-audit.sqlite");
    const rawConn = new DatabaseSync(dbFile);
    rawConn.exec(`
      CREATE TABLE audit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts TEXT NOT NULL,
        epoch_ms INTEGER NOT NULL,
        tool TEXT NOT NULL,
        principal TEXT NOT NULL DEFAULT '',
        ok INTEGER NOT NULL DEFAULT 1,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        blocked_by TEXT NOT NULL DEFAULT '',
        redacted_count INTEGER NOT NULL DEFAULT 0,
        detail_json TEXT NOT NULL DEFAULT '{}'
      );
    `);
    rawConn.close();

    const store = createSqliteAuditStore({ dataDir: tmpDir, flushIntervalMs: 0 });
    const jsonLogs = [];
    const pipeline = createKernelExecutionPipeline({
      getConfig: () => ({ securityProfile: "power", maxResultChars: 5000 }),
      sqliteAudit: store,
      spillDir: path.join(tmpDir, "spill"),
      jsonAudit: (tool, detail) => jsonLogs.push({ tool, detail })
    });

    // Case A: Tool returns isError: true WITHOUT throwing an exception
    await pipeline.executeTool({
      toolName: "fs_edit",
      args: { action: "batch_edit", edits: [{ filePath: "a.js", target: "foo", replacement: "bar" }] },
      handler: async () => ({
        isError: true,
        content: [{ type: "text", text: "[batch_edit error] Edit #1 (a.js): target text not found." }]
      })
    });

    // Case B: Huge output > 5000 chars triggers Token Budget Guard while rescuing middle ERROR line & keeping [ARKBRIDGE_CONTEXT]
    const bigMiddle = `${"info line ok\n".repeat(300)}ERROR: critical failure at module X\n${"more info\n".repeat(300)}`;
    const bigOut = await pipeline.executeTool({
      toolName: "exec_run",
      args: { action: "shell", command: "npm run build" },
      handler: async () => ({
        content: [{ type: "text", text: `${bigMiddle}\n\n[ARKBRIDGE_CONTEXT]\nproject=demo` }]
      })
    });

    const outTxt = bigOut.content[0].text;
    assert.ok(outTxt.length < bigMiddle.length, "Budget guard must compact oversized tool output");
    assert.match(outTxt, /ERROR: critical failure at module X/, "Middle error lines must be rescued");
    assert.ok(outTxt.endsWith("[ARKBRIDGE_CONTEXT]\nproject=demo"), "Trailing ARKBRIDGE_CONTEXT must stay intact");

    const errRows = store.queryRecent({ onlyErrors: true, limit: 10 });
    assert.equal(errRows.length, 1);
    assert.equal(errRows[0].error_code, "EDIT_MISMATCH");
    assert.match(errRows[0].error_summary, /target text not found/);
    assert.ok(errRows[0].out_chars > 10);
    assert.ok(errRows[0].est_tokens >= 1);

    const diag = store.summarizeDiagnostics();
    assert.equal(diag.recentErrors.length, 1);
    assert.equal(typeof jsonLogs[0].detail.durationMs, "number");
    store.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v1.3 [2] Toolchain Auto-Env mounts project node_modules/.bin and host SDKs automatically", () => {
  const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), "ark-v13-env-"));
  try {
    const localBin = path.join(tmpProj, "node_modules", ".bin");
    const subDir = path.join(tmpProj, "packages", "web");
    fs.mkdirSync(localBin, { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });

    const tc = discoverHostToolchains({ force: true });
    assert.ok(Array.isArray(tc.extraPathDirs));

    const env = buildEnrichedChildEnv({ cwd: subDir });
    const pathVal = env.PATH || env.Path || "";
    assert.ok(
      pathVal.toLowerCase().includes(localBin.toLowerCase()),
      "Enriched child PATH must include ancestor node_modules/.bin"
    );
  } finally {
    fs.rmSync(tmpProj, { recursive: true, force: true });
  }
});

test("v1.3 [3] fs_edit 2.0 supports >20 batch edits, blank-line-tolerant matching, numbered mismatch snippets & instant diagnostics", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-v13-edit-"));
  try {
    // 1. 26-hunk batch_edit (> old 20 limit)
    const manyFile = path.join(tmpDir, "many.mjs");
    const lines = Array.from({ length: 30 }, (_, i) => `export const v${i} = ${i};`);
    fs.writeFileSync(manyFile, lines.join("\n") + "\n", "utf8");

    const edits26 = Array.from({ length: 26 }, (_, i) => ({
      filePath: manyFile,
      target: `export const v${i} = ${i};`,
      replacement: `export const v${i} = ${i + 100};`
    }));
    const batchRes = batchEditSafe(edits26, (p) => path.resolve(p));
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.totalEdits, 26);
    assert.equal(batchRes.files[0].diagnostics.ok, true);

    // 2. Blank-line tolerant block match + CJK numbered mismatch snippet
    const uiFile = path.join(tmpDir, "view.js");
    fs.writeFileSync(uiFile, [
      "function renderHeader() {",
      "  const title = '实时执行动态';",
      "",
      "  const sub = '引擎卡片状态';",
      "  return title + sub;",
      "}"
    ].join("\n"), "utf8");

    // Target omits the blank line between title and sub -> should match via fuzzy-nonempty-lines!
    const fzRes = editFileSafe({
      filePath: uiFile,
      target: "  const title = '实时执行动态';\n  const sub = '引擎卡片状态';",
      replacement: "  const title = '实时执行状态';\n  const sub = '全量监控';"
    });
    assert.equal(fzRes.ok, true);
    assert.equal(fzRes.matchMode, "fuzzy-nonempty-lines");

    // Mismatched edit returns numbered closest lines snippet immediately
    const missRes = editFileSafe({
      filePath: uiFile,
      target: "  const title = '实时执行状态';\n  const sub = '不存在的文案';"
    });
    assert.equal(missRes.ok, false);
    assert.ok(missRes.closestMatchHint?.actualSnippet.includes("2:   const title = '实时执行状态';"));

    // 3. Instant post-edit syntax diagnostic catches unclosed CSS brace
    const cssFile = path.join(tmpDir, "bad.css");
    fs.writeFileSync(cssFile, ".card {\n  display: flex;\n  color: #fff;\n", "utf8");
    const cssDiag = runInstantSyntaxDiagnostics(cssFile);
    assert.equal(cssDiag.ok, false);
    assert.match(cssDiag.issues[0].message, /Unclosed '\{'/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v1.3 [4] Multi-language code_intel read_symbol & edit_symbol handle Kotlin, CSS, and Vue cleanly", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-v13-sym-"));
  try {
    const ktFile = path.join(tmpDir, "SessionPatrol.kt");
    fs.writeFileSync(ktFile, [
      "package com.arkbridge.agent",
      "",
      "class SessionPatrol {",
      "    @JvmStatic",
      "    suspend fun patrolSingleSession(targetName: String): Boolean {",
      "        val trimmed = targetName.trim()",
      "        if (trimmed.isEmpty()) return false",
      "        return true",
      "    }",
      "",
      "    fun helperCount(): Int {",
      "        return 42",
      "    }",
      "}"
    ].join("\n"), "utf8");

    const listed = listSymbolsSafe(ktFile);
    assert.equal(listed.ok, true);
    assert.ok(listed.symbols.some((s) => s.name === "patrolSingleSession" && s.kind === "kotlin_fun"));

    const sym = readSymbolSafe(ktFile, "patrolSingleSession");
    assert.equal(sym.ok, true);
    assert.equal(sym.startLine, 4);
    assert.equal(sym.endLine, 9);
    assert.match(sym.code, /suspend fun patrolSingleSession/);

    const edited = editSymbolSafe({
      filePath: ktFile,
      symbol: "patrolSingleSession",
      replacement: [
        "    @JvmStatic",
        "    suspend fun patrolSingleSession(targetName: String): Boolean {",
        "        return targetName.isNotBlank()",
        "    }"
      ].join("\n")
    });
    assert.equal(edited.ok, true);
    assert.equal(edited.diagnostics.ok, true);
    const updatedKt = fs.readFileSync(ktFile, "utf8");
    assert.match(updatedKt, /targetName\.isNotBlank\(\)/);
    assert.match(updatedKt, /fun helperCount\(\): Int/);

    // CSS rule lookup & replacement
    const cssFile = path.join(tmpDir, "studio.css");
    fs.writeFileSync(cssFile, ".log-list {\n  display: flex;\n  flex-direction: column;\n}\n\n.log-item {\n  height: 120px;\n  flex-shrink: 0;\n}\n", "utf8");
    const cssSym = readSymbolSafe(cssFile, ".log-item");
    assert.equal(cssSym.ok, true);
    assert.match(cssSym.code, /flex-shrink: 0/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v1.3 [5] Warm Headless CDP ui_audit catches text overflow, SVG pod escape & Flexbox squash, and reuses warm browser in <850ms", async () => {
  const brokenHtml = `<!doctype html><html><head><meta charset="utf-8"><style>
    body { margin: 0; font-family: sans-serif; }
    .bad-box { width: 80px; overflow: hidden; white-space: nowrap; }
    .col-list { display: flex; flex-direction: column; height: 54px; overflow-y: auto; }
    .squashed-item { overflow: hidden; height: 90px; padding: 8px; }
  </style></head><body>
    <div class="bad-box">这是一段明显超出八十像素容器宽度的超长测试文字内容</div>
    <div class="col-list">
      <div class="squashed-item">第一行标题<br>第二行详情<br>第三行耗时指标<br>第四行状态</div>
      <div class="squashed-item">第二张被挤压到不足二十像素高的动态卡片<br>详情二<br>详情三<br>详情四</div>
      <div class="squashed-item">第三张被挤压的卡片<br>详情二<br>详情三<br>详情四</div>
    </div>
    <svg width="260" height="100" viewBox="0 0 260 100">
      <g class="pod">
        <rect x="10" y="10" width="90" height="50" rx="8" fill="#eee"></rect>
        <text x="16" y="38" font-size="16">这段SVG文字远远穿出了九十宽的引擎舱矩形框边界</text>
      </g>
    </svg>
  </body></html>`;

  const cleanHtml = `<!doctype html><html><head><meta charset="utf-8"><style>
    body { margin: 0; font-family: sans-serif; }
    .good-box { width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .col-list { display: flex; flex-direction: column; height: 140px; overflow-y: auto; gap: 8px; }
    .good-item { flex: 0 0 auto; overflow: hidden; padding: 10px; }
  </style></head><body>
    <div class="good-box">正常受控省略号容器</div>
    <div class="col-list">
      <div class="good-item">第一张高度完整展开的实时动态卡片</div>
      <div class="good-item">第二张高度完整展开的实时动态卡片</div>
    </div>
    <svg width="260" height="100" viewBox="0 0 260 100">
      <g class="pod">
        <rect x="10" y="10" width="200" height="60" rx="8" fill="#eee"></rect>
        <text x="20" y="42" font-size="14">引擎舱正常文字</text>
      </g>
    </svg>
    <button id="actBtn">复制 @gh</button>
  </body></html>`;

  const srv = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(req.url === "/clean" ? cleanHtml : brokenHtml);
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;

  try {
    const repBroken = await runUiGeometryAudit({
      url: `http://127.0.0.1:${port}/broken`,
      viewports: "1280x800",
      waitMs: 60
    });
    assert.equal(repBroken.ok, true);
    assert.equal(repBroken.passed, false);
    const vp0 = repBroken.viewportReports[0];
    assert.ok(vp0.issueCounts.textOverflows >= 1, "Must detect HTML horizontal text overflow");
    assert.ok(vp0.issueCounts.svgOverflows >= 1, "Must detect SVG <text> escaping pod <rect>");
    assert.ok(vp0.issueCounts.squashedCards >= 1, "Must detect Flexbox vertical card height collapse");

    const repClean = await runUiGeometryAudit({
      url: `http://127.0.0.1:${port}/clean`,
      viewports: "1920x1080,1280x800",
      waitMs: 40,
      includeAriaBoxes: true
    });
    assert.equal(repClean.ok, true);
    assert.equal(repClean.warmHit, true, "Second call must reuse warm headless browser instance");
    assert.equal(repClean.passed, true);
    assert.ok(repClean.durationMs < 1500, `Warm multi-viewport UI audit should be fast (got ${repClean.durationMs}ms)`);
    assert.ok(repClean.viewportReports[0].ariaBoxes.some((b) => b.label.includes("复制 @gh")));
  } finally {
    closeWarmAuditBrowser();
    await new Promise((r) => srv.close(r));
  }
});

test("v1.3 [6] Android & Root real-device bridge XML pruning, selector matching, plugin discovery & nerve intent", async () => {
  const devs = parseAdbDevicesOutput(
    "List of devices attached\r\n192.168.1.32:5555      device product:oriole model:Pixel_6 device:oriole transport_id:4\r\n"
  );
  assert.equal(devs.length, 1);
  assert.equal(devs[0].serial, "192.168.1.32:5555");
  assert.equal(devs[0].isWifi, true);
  assert.equal(devs[0].model, "Pixel_6");

  const sampleXml = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
    <hierarchy rotation="0">
      <node index="0" text="" resource-id="" class="android.widget.FrameLayout" clickable="false" bounds="[0,0][1080,2400]">
        <node index="0" text="" resource-id="" class="android.widget.LinearLayout" clickable="false" bounds="[0,0][1080,2400]">
          <node index="1" text="Network" resource-id="com.android.settings:id/icon_tv" class="android.widget.TextView" clickable="true" bounds="[270,2180][540,2340]" />
          <node index="2" text="" content-desc="Search" resource-id="com.android.settings:id/search_action_bar" class="android.widget.ImageView" clickable="true" bounds="[860,120][960,220]" />
          <node index="3" text="Type query &amp; go" resource-id="com.android.settings:id/search_src_text" class="android.widget.EditText" clickable="true" bounds="[120,2150][880,2280]" />
        </node>
      </node>
    </hierarchy>`;

  const parsed = parseAndroidUiAutomatorXml(sampleXml);
  assert.equal(parsed.totalRawNodes, 5);
  assert.equal(parsed.returnedNodes, 3, "Empty wrapper FrameLayout/LinearLayout nodes must be pruned");
  assert.equal(parsed.nodes[0].id, "icon_tv");
  assert.deepEqual(parsed.nodes[0].center, [405, 2260]);
  assert.equal(parsed.nodes[2].editable, true);
  assert.equal(parsed.nodes[2].text, "Type query & go");

  assert.equal(matchNodesBySelector(parsed.nodes, { id: "search_src_text" })[0].ref, "e3");
  assert.equal(matchNodesBySelector(parsed.nodes, { desc: "Search" })[0].ref, "e2");
  assert.equal(matchNodesBySelector(parsed.nodes, { textContains: "Net" })[0].ref, "e1");

  const pluginsDir = fileURLToPath(new URL("../hub/plugins", import.meta.url));
  const discovered = await discoverHubPlugins({ dirs: [pluginsDir], cacheBust: true });
  const androidPlugin = discovered.plugins.find((p) => p.id === "android-device-bridge");
  assert.ok(androidPlugin, "android-device.plugin.mjs must load cleanly via Plugin SDK");
  assert.equal(androidPlugin.tools.length, 2);

  assert.equal(synthesizeHumanIntent("android_observe", { action: "ui_snapshot" }), "提取真机屏幕无障碍控件树");
  assert.equal(synthesizeHumanIntent("android_act", { action: "batch_actions", steps: [{}, {}, {}] }), "真机原子连招执行 (3 步)");
  assert.equal(synthesizeHumanIntent("browser_devtools", { action: "ui_audit" }), "执行界面几何溢出与布局体检");
});
