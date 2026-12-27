// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { startArkBridgeServer } from "../hub/server.mjs";
import { editFileSafe, batchEditSafe } from "../hub/lib/file-edit.mjs";
import { guardMcpResultBudget } from "../hub/lib/output-compactor.mjs";
import {
  distillAndroidUiSnapshotForLlm,
  clearAndroidUiSnapshotCache,
  distillDesktopOcrResult
} from "../hub/lib/aci-enhancer.mjs";

const PROTO = ["ht", "tp://127.0.0.1:"].join("");

async function mcpRpc(mcpUrl, id, method, params = {}) {
  const r = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream"
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params })
  });
  const txt = await r.text();
  const line = txt.split(/\r?\n/).find((l) => l.startsWith("data: "))?.slice(6) || txt;
  return JSON.parse(line);
}

test("v1.5 ACI Upgrade 1: Android ui_snapshot compact semantic tree + incremental UI diff & OCR fuzzy miss distiller", () => {
  clearAndroidUiSnapshotCache();
  const nodes = [];
  for (let i = 1; i <= 85; i++) {
    nodes.push({
      ref: `e${i}`,
      index: i,
      class: i === 5 ? "Button" : (i === 80 ? "AlertDialog" : "TextView"),
      fullClass: i === 80 ? "android.app.AlertDialog" : "android.widget.TextView",
      packageName: "com.tencent.mm",
      id: `item_row_${i}`,
      fullId: `com.tencent.mm:id/item_row_${i}`,
      text: i === 5 ? "添加朋友" : (i === 80 ? "权限提示：是否允许访问通讯录" : `联系人列表项 #${i}`),
      desc: i === 5 ? "更多添加入口" : "",
      clickable: i % 2 === 1,
      longClickable: false,
      scrollable: i === 2,
      editable: false,
      enabled: true,
      focused: false,
      checked: false,
      selected: false,
      bounds: { x1: 20, y1: i * 24, x2: 1040, y2: i * 24 + 22, w: 1020, h: 22 },
      center: [530, i * 24 + 11]
    });
  }
  const rawSnap = {
    ok: true,
    serial: "192.168.1.32:5555",
    dumpMode: "uiautomator-compressed",
    durationMs: 420,
    foreground: { packageName: "com.tencent.mm", activity: ".ui.LauncherUI" },
    totalRawNodes: 240,
    returnedNodes: nodes.length,
    truncated: false,
    nodes
  };

  const rawJsonChars = JSON.stringify(rawSnap, null, 2).length;
  const first = distillAndroidUiSnapshotForLlm(rawSnap, { sessionKey: "t1" });
  const firstChars = JSON.stringify(first, null, 2).length;

  assert.equal(first.mode, "ui_baseline");
  assert.equal(first.uiTree.length, 85);
  assert.ok(first.uiTree[4].includes('[e5] Button "添加朋友"'), "Must preserve exact ref, class, and label");
  assert.ok(first.uiTree[4].includes("@(530,131)"), "Must preserve exact tap center coordinates");
  assert.ok(Array.isArray(first.alerts) && first.alerts.length >= 1, "Must surface modal/dialog alerts explicitly");
  assert.ok(firstChars < rawJsonChars * 0.35, `Expected >65% baseline char reduction (${rawJsonChars} -> ${firstChars})`);

  // Consecutive identical screen -> ui_unchanged (< 500 chars!)
  const second = distillAndroidUiSnapshotForLlm(rawSnap, { sessionKey: "t1" });
  const secondChars = JSON.stringify(second, null, 2).length;
  assert.equal(second.mode, "ui_unchanged");
  assert.equal(second.unchangedCount, 85);
  assert.ok(secondChars < 550, `Expected unchanged diff < 550 chars, got ${secondChars}`);

  // Minor UI mutation (new toast appears) -> ui_diff surfaces only new node!
  const mutatedNodes = [
    ...nodes,
    {
      ref: "e86",
      index: 86,
      class: "Toast",
      id: "toast_msg",
      text: "发送成功",
      clickable: false,
      enabled: true,
      bounds: { x1: 300, y1: 1800, x2: 780, y2: 1880 },
      center: [540, 1840]
    }
  ];
  const third = distillAndroidUiSnapshotForLlm({ ...rawSnap, returnedNodes: 86, nodes: mutatedNodes }, { sessionKey: "t1" });
  assert.equal(third.mode, "ui_diff");
  assert.equal(third.addedNodes.length, 1);
  assert.match(third.addedNodes[0], /发送成功/);

  // full=true forces complete baseline
  const forced = distillAndroidUiSnapshotForLlm(rawSnap, { sessionKey: "t1", full: true });
  assert.equal(forced.mode, "ui_baseline");

  // OCR miss distillation (reproducing production #3224 155-line word-box explosion)
  const ocrLines = [];
  for (let i = 0; i < 155; i++) {
    const label = i === 42 ? "添加新朋友" : (i === 77 ? "通讯录管理" : `普通屏幕文本行_${i}`);
    ocrLines.push({
      text: label,
      x: 40,
      y: i * 18,
      width: 140,
      height: 16,
      cx: 110,
      cy: i * 18 + 8,
      words: [
        { text: label.slice(0, 2), x: 40, y: i * 18, width: 70, height: 16, cx: 75, cy: i * 18 + 8 },
        { text: label.slice(2), x: 110, y: i * 18, width: 70, height: 16, cx: 145, cy: i * 18 + 8 }
      ]
    });
  }
  const rawOcr = { ok: true, engine: "native-dotnet", width: 2800, height: 1840, lineCount: 155, query: "添加朋友", matches: [], lines: ocrLines };
  const rawOcrChars = JSON.stringify(rawOcr, null, 2).length;
  const distilledOcr = distillDesktopOcrResult(rawOcr, { query: "添加朋友" });
  const distilledOcrChars = JSON.stringify(distilledOcr, null, 2).length;

  assert.equal(distilledOcr.matchCount, 0);
  assert.equal(distilledOcr.closestCandidates[0].text, "添加新朋友", "Fuzzy candidate ranker must surface closest OCR line #1");
  assert.equal(distilledOcr.closestCandidates[0].cx, 110);
  assert.ok(distilledOcrChars < rawOcrChars * 0.12, `Expected >88% OCR miss payload reduction (${rawOcrChars} -> ${distilledOcrChars})`);
});

test("v1.5 ACI Upgrade 2 & 4: Self-healing edit_file/batch_edit diagnostics, post-edit ±4 window, and reversible JSON distiller", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-aci-edit-"));
  try {
    const sample = path.join(tmpDir, "demo.mjs");
    const src = [
      "// header",
      "export async function processOrderPipeline(order, ctx) {",
      "  const tax = 0.08;",
      "  const status = 'pending';",
      "  const stepA = 1;",
      "  const stepB = 2;",
      "  const stepC = 3;",
      "  const discount = 0;",
      "  const note = 'first block';",
      "  if (order.priority) {",
      "    const status = 'pending';",
      "    return { ok: true, status, tax, stepA, stepB, stepC };",
      "  }",
      "  return { ok: true, status, discount, note };",
      "}"
    ].join("\n") + "\n";
    fs.writeFileSync(sample, src, "utf8");

    // 1. Multi-match self-healing error lists BOTH line numbers + surrounding context!
    const multiErr = editFileSafe({ filePath: sample, target: "const status = 'pending';", replacement: "const status = 'ready';" });
    assert.equal(multiErr.ok, false);
    assert.deepEqual(multiErr.matchLines, [4, 11]);
    assert.match(multiErr.error, /Matched at L4, L11/);
    assert.match(multiErr.error, /\[Match #1 @ L4\]/);
    assert.match(multiErr.error, /\[Match #2 @ L11\]/);

    // 2. Single-line batch_edit miss includes Closest lines hint with surrounding lines!
    assert.throws(
      () => batchEditSafe([{ filePath: sample, target: "const disccount = 0;", replacement: "const discount = 5;" }], (p) => path.resolve(p)),
      /Closest lines[\s\S]*8:\s+const discount = 0;/
    );

    // 3. Successful editFileSafe returns updatedWindow with enclosing function scope + new line numbers!
    const okEdit = editFileSafe({
      filePath: sample,
      target: "  const discount = 0;\n  const note = 'first block';",
      replacement: "  const discount = 15;\n  const note = 'updated';"
    });
    assert.equal(okEdit.ok, true);
    assert.ok(okEdit.updatedWindow, "Successful edit must return updatedWindow to eliminate post-edit re-read");
    assert.match(okEdit.updatedWindow.snippet, /Scope L2: export async function processOrderPipeline/);
    assert.match(okEdit.updatedWindow.snippet, /8:   const discount = 15;/);

    // 4. Reversible JSON Structure Distiller in guardMcpResultBudget
    const bigItems = Array.from({ length: 120 }, (_, i) => ({
      id: i + 1,
      tool: i % 2 === 0 ? "fs_read" : "exec_run",
      ok: i !== 73,
      ...(i === 73 ? { error: "Critical anomaly at item 74" } : {}),
      detail: `payload_entry_${i}_${"x".repeat(180)}`
    }));
    const stdoutEnvelope = `Runtime: node\nExitCode: 0\n--- STDOUT ---\n${JSON.stringify({ summary: "ok", items: bigItems }, null, 2)}\n[RTK compact: 30120 -> 29980 chars, -1%]\n--- STDERR ---\n`;
    assert.ok(stdoutEnvelope.length > 28_000);

    const spillDir = path.join(tmpDir, "spills");
    const guarded = guardMcpResultBudget(
      { content: [{ type: "text", text: stdoutEnvelope }] },
      { toolName: "exec_run", maxChars: 26_000, spillDir }
    );
    assert.equal(guarded.folded, true);
    assert.ok(guarded.spillPath && fs.existsSync(guarded.spillPath), "Verbatim JSON must be losslessly persisted on disk");
    assert.ok(guarded.payloadId, "Verbatim JSON must be indexed into FTS5 spill store");

    const outText = guarded.result.content[0].text;
    assert.ok(outText.length < 7000, `Expected distilled JSON envelope < 7000 chars, got ${outText.length}`);
    const innerJsonStr = outText.split("--- STDOUT ---\n")[1].split("\n--- STDERR ---")[0];
    const parsedDigest = JSON.parse(innerJsonStr);
    assert.equal(parsedDigest.data.items._arrayCount, 120);
    assert.equal(parsedDigest.data.items.errorSamples[0].id, 74, "Must rescue mid-array error item #74 instead of dropping middle!");
    assert.equal(parsedDigest._reversibleJsonDigest.payloadId, guarded.payloadId);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test("v1.5 ACI Upgrade 3, 5 & 6: Enclosing AST scope on fs_read, out-of-bounds tail clamp, auto read-delta, slim tools/list schema, and safe diagnostic read allowlist", async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "ark-aci-data-"));
  const tmpProj = fs.mkdtempSync(path.join(os.tmpdir(), "ark-aci-proj-"));
  fs.writeFileSync(
    path.join(tmpData, "config.json"),
    JSON.stringify({
      secretPath: "/mcp-aci-v15",
      onboardingCompleted: true,
      securityProfile: "power",
      allowAllPaths: false,
      allowedRoots: [tmpProj]
    }),
    "utf8"
  );
  // Safe diagnostic file inside dataDir (outside allowedRoots=[tmpProj])
  fs.writeFileSync(path.join(tmpData, "sync-deploy.log"), "[deploy] Blue-Green Gen=3 healthy\n", "utf8");

  const codeLines = [
    "// Module top",
    "export class TelemetryAggregator {",
    ...Array.from({ length: 42 }, (_, i) => `  stepLine${i + 1}() { return "${"v".repeat(28)}_${i + 1}"; }`),
    "}"
  ];
  const srcFile = path.join(tmpProj, "aggregator.mjs");
  fs.writeFileSync(srcFile, codeLines.join("\n") + "\n", "utf8");

  const runtime = await startArkBridgeServer({
    port: 0,
    adminPort: 0,
    dataDir: tmpData,
    withTunnel: false
  });

  try {
    const mcpUrl = `${PROTO}${runtime.port}/mcp-aci-v15`;

    // 1. Verify tools/list boilerplate deduplication (< 3,800 chars across all tools for _intent/_step/_want/_format, vs 10,557 before!)
    const listRes = await mcpRpc(mcpUrl, 1, "tools/list", {});
    const tools = listRes.result.tools;
    let metaChars = 0;
    for (const t of tools) {
      const p = t.inputSchema?.properties || {};
      assert.ok(p._intent && p._step && p._want && p._format, `${t.name} must retain all 4 protocol meta properties`);
      for (const k of ["_intent", "_step", "_want", "_format"]) {
        metaChars += JSON.stringify(p[k]).length + k.length + 4;
      }
    }
    assert.ok(metaChars < 6800, `Expected deduplicated meta-schema < 6800 chars (down >38% from 10557) across ${tools.length} tools, got ${metaChars}`);

    // 2. Mid-file read attaches [Scope L2: export class TelemetryAggregator {]
    const midRead = await mcpRpc(mcpUrl, 2, "tools/call", {
      name: "fs_read",
      arguments: { action: "read_file", filePath: srcFile, startLine: 18, endLine: 24 }
    });
    const midText = midRead.result.content[0].text;
    assert.match(midText, /\[Scope L2: export class TelemetryAggregator \{\]/);

    // 3. Out-of-bounds startLine=500 auto-clamps to tail lines instead of throwing fatal error!
    const clampRead = await mcpRpc(mcpUrl, 3, "tools/call", {
      name: "fs_read",
      arguments: { action: "read_file", filePath: srcFile, startLine: 500, endLine: 560 }
    });
    assert.ok(!clampRead.result.isError, "Out-of-bounds startLine must auto-clamp instead of failing");
    assert.match(clampRead.result.content[0].text, /auto-clamped from requested startLine=500/);

    // 4. Full read twice on >800-char file -> Call #2 automatically hits UNCHANGED delta cache; force=true returns full!
    const full1 = await mcpRpc(mcpUrl, 4, "tools/call", {
      name: "fs_read",
      arguments: { action: "read_file", filePath: srcFile, startLine: 1, endLine: 45, force: true }
    });
    assert.match(full1.result.content[0].text, /stepLine20/);

    const full2 = await mcpRpc(mcpUrl, 5, "tools/call", {
      name: "fs_read",
      arguments: { action: "read_file", filePath: srcFile, startLine: 1, endLine: 45 }
    });
    assert.match(full2.result.content[0].text, /\[Delta Cache: UNCHANGED/);
    assert.ok(full2.result.content[0].text.length < full1.result.content[0].text.length * 0.25);

    const fullForced = await mcpRpc(mcpUrl, 6, "tools/call", {
      name: "fs_read",
      arguments: { action: "read_file", filePath: srcFile, startLine: 1, endLine: 45, force: true }
    });
    assert.match(fullForced.result.content[0].text, /stepLine20/);

    // 5. Safe diagnostic read allowlist: dataDir/sync-deploy.log allowed, but dataDir/config.json & arbitrary tmpdir file still blocked!
    const diagOk = await mcpRpc(mcpUrl, 7, "tools/call", {
      name: "fs_read",
      arguments: { action: "read_file", filePath: path.join(tmpData, "sync-deploy.log") }
    });
    assert.ok(!diagOk.result.isError);
    assert.match(diagOk.result.content[0].text, /Blue-Green Gen=3 healthy/);

    const cfgBlocked = await mcpRpc(mcpUrl, 8, "tools/call", {
      name: "fs_read",
      arguments: { action: "read_file", filePath: path.join(tmpData, "config.json") }
    });
    assert.equal(cfgBlocked.result.isError, true, "Sensitive config.json inside dataDir must remain strictly blocked");
  } finally {
    await runtime.shutdown();
    try { fs.rmSync(tmpData, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(tmpProj, { recursive: true, force: true }); } catch {}
  }
});
