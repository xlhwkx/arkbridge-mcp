// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { spawn } from "node:child_process";
import { startArkBridgeServer } from "../hub/server.mjs";
import { findLocalChromeExecutable } from "../hub/devtools-bridge.mjs";
import {
  runUiGeometryAudit,
  closeWarmAuditBrowser,
  IN_PAGE_GEOMETRY_AUDIT_EXPR
} from "../hub/lib/ui-geometry-auditor.mjs";

const PROTO = ["ht", "tp://127.0.0.1:"].join("");

async function callMcpTool(mcpUrl, id, name, args) {
  const r = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream"
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args }
    })
  });
  const body = await r.text();
  return { status: r.status, body };
}

test("v1.4 Live Execution Feedback: unified /api/live nerve snapshot, non-explicit intent summary refresh, and policy-blocked call retention", async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "ark-live-feedback-"));
  fs.writeFileSync(
    path.join(tmpData, "config.json"),
    JSON.stringify({
      secretPath: "/mcp-test-live",
      onboardingCompleted: true,
      securityProfile: "power",
      allowAllPaths: false,
      allowedRoots: [tmpData]
    }),
    "utf8"
  );
  // Make tmpData look like a project root so anchor updates are exercised
  fs.writeFileSync(path.join(tmpData, "package.json"), JSON.stringify({ name: "demo-workspace" }), "utf8");
  const sampleFile = path.join(tmpData, "hello.txt");
  fs.writeFileSync(sampleFile, "line1\nline2\n", "utf8");

  const runtime = await startArkBridgeServer({
    port: 0,
    adminPort: 0,
    dataDir: tmpData,
    withTunnel: false
  });

  try {
    const mcpUrl = `${PROTO}${runtime.port}/mcp-test-live`;
    const adminBase = `${PROTO}${runtime.adminPort}`;

    const studioRes = await fetch(`${adminBase}/studio`);
    assert.equal(studioRes.status, 200);
    const cookiePair = (studioRes.headers.get("set-cookie") || "").split(";")[0];
    const html = await studioRes.text();
    const csrf = (html.match(/const CSRF\s*=\s*"([^"]+)"/) || [])[1] || "";
    assert.ok(csrf && cookiePair, "Studio must issue CSRF token and cookie");
    const adminHeaders = { "X-Hub-CSRF": csrf, Cookie: cookiePair };

    // 1. Call WITH explicit _intent
    await callMcpTool(mcpUrl, 1, "fs_read", {
      action: "read_file",
      filePath: sampleFile,
      _intent: "首次显式意图读取",
      _step: "1/3"
    });

    // 2. Call WITHOUT explicit _intent — anchor.lastSummary must update to newest synthesized intent, NOT freeze on old one!
    await callMcpTool(mcpUrl, 2, "fs_read", {
      action: "read_file",
      filePath: sampleFile,
      startLine: 1,
      endLine: 2
    });

    // 3. Call BLOCKED by PathGuard before stageExecutor — must STILL be persisted into nerve.timeline with matching callId!
    const outsideFile = path.join(os.tmpdir(), `outside_${Date.now()}.txt`);
    await callMcpTool(mcpUrl, 3, "fs_read", {
      action: "read_file",
      filePath: outsideFile,
      _intent: "越界读取拦截验证",
      _step: "3/3"
    });

    const liveSnap = await (await fetch(`${adminBase}/api/live?range=today`, { headers: adminHeaders })).json();
    assert.ok(liveSnap.nerve && Array.isArray(liveSnap.nerve.timeline), "/api/live must include atomic nerve.timeline snapshot");
    assert.equal(liveSnap.nerve.timeline.length >= 3, true);

    // Top item #0 must be the blocked call #3 (newest-first, not lost!)
    const top0 = liveSnap.nerve.timeline[0];
    assert.equal(top0.intent, "越界读取拦截验证");
    assert.equal(top0.ok, false);
    assert.ok(top0.callId && top0.callId === liveSnap.recentActivity[0].callId, "Blocked call must share identical callId across nerve.timeline and recentActivity");

    // Item #1 must be the non-explicit intent call #2, and activeAnchor.lastSummary must reflect #3 (never stuck on #1)
    const top1 = liveSnap.nerve.timeline[1];
    assert.match(top1.intent, /hello\.txt/);
    assert.match(liveSnap.nerve.activeAnchor?.lastSummary || "", /越界读取拦截验证/);
  } finally {
    await runtime.shutdown();
    try { fs.rmSync(tmpData, { recursive: true, force: true }); } catch {}
  }
});

test("v1.4 Live Browser Temporal DOM Gate: task appears during execution, stays #1 after 2.6s echo & 4.5s poll, and survives SSE drop", async (t) => {
  const browserExe = findLocalChromeExecutable();
  if (!browserExe) {
    t.skip("No local Chromium/Edge executable available for headless CDP test");
    return;
  }

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "ark-cdp-temporal-"));
  fs.writeFileSync(
    path.join(tmpData, "config.json"),
    JSON.stringify({
      secretPath: "/mcp-cdp-live",
      onboardingCompleted: true,
      securityProfile: "power",
      allowAllPaths: true
    }),
    "utf8"
  );

  const runtime = await startArkBridgeServer({
    port: 0,
    adminPort: 0,
    dataDir: tmpData,
    withTunnel: false
  });

  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-cdp-prof-"));
  const proc = spawn(browserExe, [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDir}`,
    "about:blank"
  ], { stdio: ["ignore", "pipe", "pipe"] });

  let ws = null;
  let inflightReq = null;
  try {
    const wsBrowserUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP launch timeout")), 10_000);
      const onChunk = (buf) => {
        const m = String(buf).match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      };
      proc.stderr.on("data", onChunk);
      proc.stdout.on("data", onChunk);
    });

    const cdpPort = Number(new URL(wsBrowserUrl).port);
    const targets = await (await fetch(`${PROTO}${cdpPort}/json`)).json();
    const pageTarget = targets.find((x) => x.type === "page");
    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

    let seq = 1;
    const pending = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      }
    };
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = seq++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

    await cdp("Page.enable");
    await cdp("Runtime.enable");
    await cdp("Runtime.evaluate", {
      expression: `localStorage.setItem("arkbridge_onboarded_v2", "1");`
    });
    await cdp("Page.navigate", { url: `${PROTO}${runtime.adminPort}/studio?lang=zh-CN` });
    await new Promise((r) => setTimeout(r, 900));

    const readUiState = async () => {
      const out = await cdp("Runtime.evaluate", {
        returnByValue: true,
        expression: `(() => ({
          headline: document.getElementById("stageHeadline")?.textContent || "",
          radarIntent: document.querySelector("#ovSessionRadar .sr-intent")?.textContent || "",
          execPodLine3: document.querySelector('[data-pod-meta3="exec"]')?.textContent || "",
          items: [...document.querySelectorAll("#ovRailList .log-item")].map((el) => ({
            active: el.classList.contains("active"),
            isLatest: el.classList.contains("is-latest"),
            hasLatestBadge: Boolean(el.querySelector(".latest-tag")),
            name: el.querySelector(".log-name")?.textContent || ""
          }))
        }))()`
      });
      return out.result.value;
    };

    const mcpUrl = `${PROTO}${runtime.port}/mcp-cdp-live`;

    // Seed an older task first so timeline.length > 0!
    await callMcpTool(mcpUrl, 10, "system_inspect", {
      category: "machine_overview",
      _intent: "历史前置旧任务",
      _step: "1/2"
    });
    await new Promise((r) => setTimeout(r, 200));

    // Fire a 750ms live task and inspect DURING, RIGHT AFTER (in echo), and AFTER 3.1s (echo expired!)
    const targetIntent = "最新执行任务置顶长留存验收";
    inflightReq = callMcpTool(mcpUrl, 11, "exec_run", {
      action: "script",
      runtime: "node",
      esm: true,
      _intent: targetIntent,
      _step: "2/2",
      code: "await new Promise(r => setTimeout(r, 2400)); console.log('ok');"
    });

    let duringState = await readUiState();
    const duringDeadline = Date.now() + 2200;
    while (!/正在执行：最新执行任务置顶长留存验收/.test(duringState.headline) && Date.now() < duringDeadline) {
      await new Promise((r) => setTimeout(r, 45));
      duringState = await readUiState();
    }
    assert.match(duringState.headline, /正在执行：最新执行任务置顶长留存验收/);
    assert.equal(duringState.items[0]?.active, true);
    assert.equal(duringState.items[0]?.name, targetIntent);

    await inflightReq;
    inflightReq = null;
    let echoState = await readUiState();
    const echoDeadline = Date.now() + 600;
    while (!/刚刚完成：最新执行任务置顶长留存验收/.test(echoState.headline) && Date.now() < echoDeadline) {
      await new Promise((r) => setTimeout(r, 45));
      echoState = await readUiState();
    }
    assert.match(echoState.headline, /刚刚完成：最新执行任务置顶长留存验收/, "2.6s echo must display exact human task intent");
    assert.equal(echoState.items[0]?.active, false);
    assert.equal(echoState.items[0]?.name, targetIntent);
    assert.equal(echoState.items[0]?.isLatest, true);

    // Wait 2,900ms so the 2,600ms liveEcho timer expires completely!
    await new Promise((r) => setTimeout(r, 2900));
    const postEchoState = await readUiState();
    assert.match(postEchoState.headline, /最新完成：最新执行任务置顶长留存验收/, "Stage headline must retain latest completed task after echo timer expires");
    assert.match(postEchoState.radarIntent, /最新执行任务置顶长留存验收/, "Session radar must retain latest completed task intent at top");
    assert.match(postEchoState.execPodLine3, /最近：最新执行任务置顶长留存验收/, "Capability pod must retain latest task trace");
    assert.equal(postEchoState.items[0]?.name, targetIntent, "Newest task must NEVER disappear from #1 position after echo expires");
    assert.equal(postEchoState.items[0]?.isLatest, true);
    assert.equal(postEchoState.items[0]?.hasLatestBadge, true);

    // Simulate SSE connection drop / worker swap gap by disabling EventSource in page, firing a new call, and waiting for /api/live poll
    await cdp("Runtime.evaluate", {
      expression: `window.EventSource = function() { return { close(){} }; };`
    });
    runtime.adminHandle?.closeSseClients?.();
    const pollOnlyIntent = "SSE断流轮询兜底置顶验证";
    await callMcpTool(mcpUrl, 12, "system_inspect", {
      category: "disk_space",
      _intent: pollOnlyIntent,
      _step: "3/3"
    });
    await new Promise((r) => setTimeout(r, 4700));
    const postPollState = await readUiState();
    assert.equal(postPollState.items[0]?.name, pollOnlyIntent, "/api/live poll must still place newest completed task at #1 even without SSE");
    assert.match(postPollState.headline, /最新完成：SSE断流轮询兜底置顶验证/);
    assert.match(postPollState.radarIntent, /SSE断流轮询兜底置顶验证/);
  } finally {
    if (inflightReq) {
      await inflightReq.catch(() => {});
    }
    try { ws?.close(); } catch {}
    try { proc.kill(); } catch {}
    await runtime.shutdown();
    try { fs.rmSync(userDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(tmpData, { recursive: true, force: true }); } catch {}
  }
});

test("v1.4 Live Execution Rail 3-Line Clamp & Smooth Scroll Gate: 0.0px 4th-line bleed, click-to-expand scrollable detail, and zero-thrash scroll preservation", async (t) => {
  const browserExe = findLocalChromeExecutable();
  if (!browserExe) {
    t.skip("No local Chromium/Edge executable available for headless CDP test");
    return;
  }

  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "ark-cdp-clamp-"));
  fs.writeFileSync(
    path.join(tmpData, "config.json"),
    JSON.stringify({
      secretPath: "/mcp-cdp-clamp",
      onboardingCompleted: true,
      securityProfile: "power",
      allowAllPaths: true
    }),
    "utf8"
  );
  const deepDir = path.join(tmpData, "packages", "execution-microkernel", "telemetry-stream", "components");
  fs.mkdirSync(deepDir, { recursive: true });
  const longFileA = path.join(deepDir, "realtime-execution-rail-clamp-inspector-alpha.mjs");
  const longFileB = path.join(deepDir, "realtime-execution-rail-clamp-inspector-beta.mjs");
  const longFileC = path.join(deepDir, "realtime-execution-rail-clamp-inspector-gamma.mjs");
  fs.writeFileSync(longFileA, "export const alpha = 1;\n", "utf8");
  fs.writeFileSync(longFileB, "export const beta = 2;\n", "utf8");
  fs.writeFileSync(longFileC, "export const gamma = 3;\n", "utf8");

  const runtime = await startArkBridgeServer({
    port: 0,
    adminPort: 0,
    dataDir: tmpData,
    withTunnel: false
  });

  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-cdp-clamp-prof-"));
  const proc = spawn(browserExe, [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-debugging-port=0",
    `--user-data-dir=${userDir}`,
    "about:blank"
  ], { stdio: ["ignore", "pipe", "pipe"] });

  let ws = null;
  try {
    const mcpUrl = `${PROTO}${runtime.port}/mcp-cdp-clamp`;
    const studioUrl = `${PROTO}${runtime.adminPort}/studio?lang=zh-CN`;

    // Seed 14 history entries so #ovRailList genuinely overflows vertically and becomes scrollable
    for (let idx = 1; idx <= 13; idx++) {
      await callMcpTool(mcpUrl, 100 + idx, "fs_read", {
        action: "read_file",
        filePath: longFileA,
        _intent: `前置滚动填充步骤 #${idx}`,
        _step: `${idx}/14`
      });
    }
    // Newest #1 entry with long multi-path payload guaranteed to wrap >= 5 lines inside narrow rail card
    await callMcpTool(mcpUrl, 120, "fs_read", {
      action: "batch_read",
      items: [
        { filePath: longFileA, startLine: 1, endLine: 1 },
        { filePath: longFileB, startLine: 1, endLine: 1 },
        { filePath: longFileC, startLine: 1, endLine: 1 }
      ],
      _intent: "多行长摘要截断与展开验收",
      _step: "14/14"
    });

    const wsBrowserUrl = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP launch timeout")), 10_000);
      const onChunk = (buf) => {
        const m = String(buf).match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]);
        }
      };
      proc.stderr.on("data", onChunk);
      proc.stdout.on("data", onChunk);
    });

    const cdpPort = Number(new URL(wsBrowserUrl).port);
    const targets = await (await fetch(`${PROTO}${cdpPort}/json`)).json();
    const pageTarget = targets.find((x) => x.type === "page");
    ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

    let seq = 1;
    const pending = new Map();
    ws.onmessage = (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message));
        else p.resolve(msg.result);
      }
    };
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = seq++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });

    await cdp("Page.enable");
    await cdp("Runtime.enable");
    await cdp("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false
    });
    await cdp("Runtime.evaluate", {
      expression: `localStorage.setItem("arkbridge_onboarded_v2", "1");`
    });
    await cdp("Page.navigate", { url: studioUrl });
    await new Promise((r) => setTimeout(r, 950));

    const measureTopBox = async () => {
      const res = await cdp("Runtime.evaluate", {
        returnByValue: true,
        expression: `(() => {
          const box = document.querySelector("#ovRailList .log-item .log-detail-box");
          const txt = box?.querySelector(".log-detail-text");
          if (!box || !txt) return null;
          const boxRect = box.getBoundingClientRect();
          const txtRect = txt.getBoundingClientRect();
          const boxCs = getComputedStyle(box);
          const txtCs = getComputedStyle(txt);
          const clipBottom = txtRect.bottom - (parseFloat(txtCs.borderBottomWidth || "0") || 0);
          const range = document.createRange();
          range.selectNodeContents(txt);
          const raw = Array.from(range.getClientRects()).filter((r) => r.width > 0.5 && r.height > 0.5 && r.top < clipBottom - 0.5);
          const bands = [];
          for (const cr of raw) {
            const prev = bands[bands.length - 1];
            if (!prev || Math.abs(cr.top - prev.top) > 3) {
              bands.push({ top: cr.top, bottom: Math.min(cr.bottom, clipBottom) });
            } else {
              prev.bottom = Math.max(prev.bottom, Math.min(cr.bottom, clipBottom));
            }
          }
          return {
            isExpandable: box.classList.contains("is-expandable"),
            isExpanded: box.classList.contains("is-expanded"),
            hintText: box.querySelector(".log-expand-hint")?.textContent || "",
            txtPadTop: txtCs.paddingTop,
            txtPadBottom: txtCs.paddingBottom,
            txtOverflowY: txtCs.overflowY,
            txtScrollHeight: txt.scrollHeight,
            txtClientHeight: txt.clientHeight,
            visibleLineCount: bands.length,
            fourthLineBleedPx: bands.length > 3 ? Number((bands[3].bottom - bands[3].top).toFixed(2)) : 0,
            boxHeight: Number(boxRect.height.toFixed(1))
          };
        })()`
      });
      return res.result.value;
    };

    // 1. Collapsed state: strictly 3 lines visible, 0.0px 4th-line bleed, auto-detected "展开全文"
    const collapsed = await measureTopBox();
    assert.ok(collapsed, "Newest execution card must render .log-detail-box > .log-detail-text");
    assert.equal(collapsed.txtPadTop, "0px");
    assert.equal(collapsed.txtPadBottom, "0px");
    assert.equal(collapsed.visibleLineCount, 3, "Clamped detail text must render strictly 3 visible lines (zero 4th-line bleed)");
    assert.equal(collapsed.fourthLineBleedPx, 0);
    assert.equal(collapsed.isExpandable, true, "Multi-line overflowing box must expose click-to-expand affordance");
    assert.equal(collapsed.hintText, "展开全文");

    // 2. Click to expand -> full text visible & scrollable ("收起详情"), click again -> cleanly collapses to 3 lines
    await cdp("Runtime.evaluate", {
      expression: `document.querySelector("#ovRailList .log-item .log-detail-box").click();`
    });
    await new Promise((r) => setTimeout(r, 80));
    const expanded = await measureTopBox();
    assert.equal(expanded.isExpanded, true);
    assert.equal(expanded.hintText, "收起详情");
    assert.equal(expanded.txtOverflowY, "auto");
    assert.ok(expanded.visibleLineCount >= 4, `Expanded box must reveal all wrapped lines (got ${expanded.visibleLineCount})`);

    await cdp("Runtime.evaluate", {
      expression: `document.querySelector("#ovRailList .log-item .log-detail-box").click();`
    });
    await new Promise((r) => setTimeout(r, 80));
    const recollapsed = await measureTopBox();
    assert.equal(recollapsed.isExpanded, false);
    assert.equal(recollapsed.visibleLineCount, 3);
    assert.equal(recollapsed.hintText, "展开全文");

    // 3. Scroll #ovRailList & wait past a full 4.5s /api/live poll -> zero DOM node destruction & scrollTop preserved
    const beforeScroll = await cdp("Runtime.evaluate", {
      returnByValue: true,
      expression: `(() => {
        const rail = document.getElementById("ovRailList");
        const first = rail.querySelector(".log-item");
        first.dataset.domKeepProbe = "alive_1";
        rail.dispatchEvent(new WheelEvent("wheel", { deltaY: 120, bubbles: true }));
        rail.scrollTop = 132;
        return { scrollHeight: rail.scrollHeight, clientHeight: rail.clientHeight, scrollTop: rail.scrollTop };
      })()`
    });
    assert.ok(beforeScroll.result.value.scrollHeight > beforeScroll.result.value.clientHeight + 140, "#ovRailList must be scrollable");
    assert.equal(Math.round(beforeScroll.result.value.scrollTop), 132);

    await new Promise((r) => setTimeout(r, 4800));
    const afterPoll = await cdp("Runtime.evaluate", {
      returnByValue: true,
      expression: `(() => {
        const rail = document.getElementById("ovRailList");
        const first = rail.querySelector(".log-item");
        return {
          probe: first?.dataset?.domKeepProbe || "",
          scrollTop: Math.round(rail.scrollTop)
        };
      })()`
    });
    assert.equal(afterPoll.result.value.probe, "alive_1", "Unchanged /api/live poll must NOT destroy/recreate #ovRailList DOM nodes");
    assert.equal(afterPoll.result.value.scrollTop, 132, "Periodic poll must NOT yank user scrollTop back to 0");

    // 4. Upgraded runUiGeometryAudit must pass 0 issues on Studio AND catch legacy padding+line-clamp bleed when injected
    const cleanAudit = await runUiGeometryAudit({
      url: studioUrl,
      viewports: ["1280x800", "1060x720"],
      waitMs: 450
    });
    assert.equal(cleanAudit.passed, true, `Clean Studio must pass ui_audit with 0 issues: ${JSON.stringify(cleanAudit.viewportReports)}`);
    assert.equal(cleanAudit.summary.geometryIssues, 0);

    // Inject a synthetic legacy broken box (padding + -webkit-line-clamp on same element) to verify detector catches it
    await cdp("Runtime.evaluate", {
      expression: `(() => {
        const wrap = document.createElement("div");
        wrap.id = "legacyBleedProbeWrap";
        wrap.style.cssText = "position:fixed;top:12px;left:12px;width:160px;z-index:99999;";
        const bad = document.createElement("div");
        bad.className = "legacy-bad-clamp";
        bad.style.cssText = "display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;padding:6px 8px;font-size:12px;line-height:16px;";
        bad.innerHTML = "Line 1 clamp overflow probe<br>Line 2 clamp overflow probe<br>Line 3 clamp overflow probe<br>Line 4 vertical padding bleed<br>Line 5 extra";
        wrap.appendChild(bad);
        document.body.appendChild(wrap);
      })()`
    });
    const probeEval = await cdp("Runtime.evaluate", {
      returnByValue: true,
      expression: IN_PAGE_GEOMETRY_AUDIT_EXPR("#legacyBleedProbeWrap", false)
    });
    const bleedHit = (probeEval.result.value?.textOverflows || []).find((x) => x.reason === "line-clamp-padding-bleed");
    assert.ok(bleedHit, "Upgraded ui_audit must detect N+1th-line pixel bleed on padded -webkit-line-clamp elements");
    assert.ok(bleedHit.bleedPx >= 2, `Expected bleedPx >= 2px on legacy padded clamp box, got ${bleedHit.bleedPx}`);
  } finally {
    closeWarmAuditBrowser();
    try { ws?.close(); } catch {}
    try { proc.kill(); } catch {}
    await runtime.shutdown();
    try { fs.rmSync(userDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(tmpData, { recursive: true, force: true }); } catch {}
  }
});
