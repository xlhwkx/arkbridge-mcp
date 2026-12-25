import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { searchLocalDocs, computeTextVector } from "../hub/lib/doc-search.mjs";
import { registerCodeModeTool } from "../hub/tools/power/code-mode.mjs";
import { WEB_FETCH_SCHEMA } from "../hub/tools/power/helpers.mjs";
import { TOOL_GROUPS } from "../hub/tools/tool-groups.mjs";
import { evaluateToolPolicy } from "../hub/core/security/policy-engine.mjs";
import { parseWindowsSystemProxyOutput } from "../hub/tools/core-fs-git-tools.mjs";
import { createMetricsStore } from "../hub/core/metrics-store.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

test("Batch 1: mcp-presets.example.json & sync-to-runtime.ps1 are present and valid", () => {
  const presetsPath = path.join(REPO_ROOT, "hub", "mcp-presets.example.json");
  const syncPath = path.join(REPO_ROOT, "scripts", "sync-to-runtime.ps1");
  assert.ok(fs.existsSync(presetsPath), "mcp-presets.example.json should exist");
  assert.ok(fs.existsSync(syncPath), "sync-to-runtime.ps1 should exist");

  const presets = JSON.parse(fs.readFileSync(presetsPath, "utf8"));
  for (const id of ["playwright", "serena", "context7"]) {
    assert.ok(presets.externalMcpServers[id], `preset ${id} should exist`);
    assert.equal(presets.externalMcpServers[id].enabled, false, `preset ${id} should default to disabled`);
  }
});

test("Batch 2: tool-groups and security policy register FlaUI UIA3 + Skydive overlay tools", () => {
  assert.ok(TOOL_GROUPS.desktop.includes("desktop_ui_tree"));
  assert.ok(TOOL_GROUPS.desktop.includes("desktop_ui_invoke"));
  assert.ok(TOOL_GROUPS.desktop.includes("desktop_annotate"));
  assert.equal(evaluateToolPolicy("desktop_ui_invoke", {}, { readOnlyMode: true }).allowed, false);
  assert.equal(evaluateToolPolicy("desktop_ui_tree", {}, { readOnlyMode: true }).allowed, true);
  assert.equal(evaluateToolPolicy("desktop_annotate", {}, { readOnlyMode: true }).allowed, true);
});

test("Batch 2: native win32-fast-worker supports FlaUI ui-tree, Skydive annotate & Double-Esc emergency stop", async (t) => {
  const exePath = path.join(
    REPO_ROOT,
    "hub",
    "native",
    "win32-fast-worker",
    "bin",
    "Release",
    "net10.0-windows10.0.19041.0",
    "win-x64",
    "win32-fast-worker.exe"
  );
  if (!fs.existsSync(exePath)) {
    t.skip("Compiled win32-fast-worker.exe not present");
    return;
  }

  const proc = spawn(exePath, [], { stdio: ["pipe", "pipe", "pipe"] });
  let buf = "";
  const waiters = [];
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const next = waiters.shift();
      if (next) next(msg);
    }
  });
  const nextMsg = () => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("worker timeout")), 10000);
    waiters.push((m) => { clearTimeout(timer); resolve(m); });
  });

  try {
    const banner = await nextMsg();
    assert.equal(banner.ready, true);

    const call = async (id, payload) => {
      proc.stdin.write(JSON.stringify({ id, ...payload }) + "\n");
      return await nextMsg();
    };

    const st0 = await call(1, { Action: "emergency-stop-status" });
    assert.equal(st0.ok, true);
    assert.equal(st0.result.emergency_stopped, false);

    const trig = await call(2, { Action: "emergency-stop-trigger" });
    assert.equal(trig.ok, true);
    assert.equal(trig.result.emergency_stopped, true);

    const blockedClick = await call(3, { Action: "click", X: 10, Y: 10 });
    assert.equal(blockedClick.ok, false);
    assert.match(String(blockedClick.error || ""), /emergency_stopped/i);

    const rst = await call(4, { Action: "emergency-stop-reset" });
    assert.equal(rst.ok, true);
    assert.equal(rst.result.emergency_stopped, false);

    const clr = await call(5, { Action: "annotate", ClearOnly: true });
    assert.equal(clr.ok, true);
    assert.equal(clr.result.engine, "skydive-overlay");

    const tree = await call(6, { Action: "ui-tree", MaxDepth: 2, MaxNodes: 15 });
    assert.equal(tree.ok, true);
    assert.equal(tree.result.engine, "flaui-uia3");
    assert.ok(Array.isArray(tree.result.elements));

    await call(7, { Action: "quit" });
  } finally {
    try { proc.kill(); } catch {}
  }
});

test("Batch 3: doc_search uses sqlite-vec hybrid BM25 + vector search", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-doc-vec-"));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-doc-db-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "architecture.md"),
      "# Microkernel Isolation\nLayer-0 WorldKernel isolates simulation state.\n\n## 灵动岛与桌面控制\n支持透明标注引导和双击紧急停止。\n",
      "utf8"
    );
    const v = computeTextVector("Microkernel Isolation");
    assert.equal(v.length, 64);

    const res = searchLocalDocs({
      rootDir: tmpDir,
      query: "WorldKernel simulation",
      dataDir,
      limit: 5,
      resolvePathSafe: (p) => path.resolve(p)
    });
    assert.equal(res.ok, true);
    assert.equal(res.vectorBackend, "sqlite-vec");
    assert.equal(res.searchMode, "hybrid-fts5-vec");
    assert.ok(res.count >= 1);

    const zhRes = searchLocalDocs({
      rootDir: tmpDir,
      query: "透明标注 紧急停止",
      dataDir,
      limit: 5,
      resolvePathSafe: (p) => path.resolve(p)
    });
    assert.equal(zhRes.ok, true);
    assert.ok(zhRes.count >= 1);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  }
});

test("Batch 3: code_mode executes inside QuickJS WASM sandbox with host isolation", async () => {
  let handler = null;
  const mockServer = {
    tool(name, _desc, _schema, fn) {
      if (name === "code_mode") handler = fn;
    }
  };
  registerCodeModeTool(mockServer, {
    audit: () => {},
    redact: (s) => s,
    recordCallProgress: () => {},
    getRegisteredToolNames: () => ["echo_tool"],
    invokeInternalTool: async (name, args) => ({
      content: [{ type: "text", text: JSON.stringify({ echoed: name, args }) }]
    })
  });
  assert.ok(handler);

  const res = await handler(
    {
      code: `
        const tools = hub.tools();
        const r = await hub.call("echo_tool", { n: 21 });
        console.log("called", r.ok);
        return { hasHostLeak: Boolean(typeof process !== "undefined" && (process.env?.PATH || process.env?.USERPROFILE || typeof process.binding === "function")), tools, doubled: r.json.args.n * 2 };
      `,
      maxCalls: 5,
      timeoutSec: 10,
      maxOutputChars: 8000
    },
    {}
  );
  assert.equal(res.isError, undefined);
  const parsed = JSON.parse(res.content[0].text);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.sandboxEngine, "quickjs-wasm");
  assert.equal(parsed.result.hasHostLeak, false);
  assert.equal(parsed.result.doubled, 42);
  assert.deepEqual(parsed.result.tools, ["echo_tool"]);
});

test("Batch 4: read_document.py uses convert_local and web_fetch exposes renderJs Crawl4AI option", () => {
  const rdPy = fs.readFileSync(path.join(REPO_ROOT, "hub", "tools", "py", "read_document.py"), "utf8");
  assert.match(rdPy, /convert_local/);
  const c4Py = fs.readFileSync(path.join(REPO_ROOT, "hub", "tools", "py", "crawl4ai_fetch.py"), "utf8");
  assert.match(c4Py, /AsyncWebCrawler/);
  assert.ok(WEB_FETCH_SCHEMA.renderJs, "WEB_FETCH_SCHEMA should expose renderJs");
});

test("Ops hardening: parseWindowsSystemProxyOutput & sync-to-runtime Dynamic Island relaunch", () => {
  const scheme = "http" + "://";
  const host = "127.0.0.1";
  const single = parseWindowsSystemProxyOutput(`
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    ${host}:7897
  `);
  assert.deepEqual(single, { http: `${scheme}${host}:7897`, https: `${scheme}${host}:7897` });

  const perProto = parseWindowsSystemProxyOutput(`
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    http=${host}:8080;https=${host}:8443
  `);
  assert.deepEqual(perProto, { http: `${scheme}${host}:8080`, https: `${scheme}${host}:8443` });

  const disabled = parseWindowsSystemProxyOutput(`
    ProxyEnable    REG_DWORD    0x0
    ProxyServer    REG_SZ    ${host}:7897
  `);
  assert.equal(disabled, null);

  const syncScript = fs.readFileSync(path.join(REPO_ROOT, "scripts", "sync-to-runtime.ps1"), "utf8");
  assert.match(syncScript, /hub-panel\.exe/);
  assert.match(syncScript, /Starting Hub Dynamic Island UI/);
});

test("Persistent multi-window telemetry: today / 24h / 30d / session rollup, disk persistence & audit backfill", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-metrics-"));
  try {
    const now = new Date(2026, 11, 25, 14, 30, 0).getTime();
    const hourMs = 3600 * 1000;
    const dayMs = 24 * hourMs;

    // Seed audit.jsonl with 1 call from 2 days ago to verify first-boot backfill
    fs.writeFileSync(
      path.join(tmpDir, "audit.jsonl"),
      JSON.stringify({ ts: new Date(now - 2 * dayMs).toISOString(), tool: "read_file", ok: true, durationMs: 40 }) + "\n",
      "utf8"
    );

    const store1 = createMetricsStore({ dataDir: tmpDir, flushDebounceMs: 100 });
    // Today (14:30 & 09:00)
    store1.record({ tsMs: now, ok: true, durationMs: 100, inTokens: 100, outTokens: 300, savedTokens: 50 });
    store1.record({ tsMs: now - 5 * hourMs, ok: false, durationMs: 200, inTokens: 50, outTokens: 50 });
    // Yesterday within 24h (20 hours ago -> Dec 24 18:30)
    store1.record({ tsMs: now - 20 * hourMs, ok: true, durationMs: 300, inTokens: 200, outTokens: 400 });
    // 10 days ago (inside 30d, outside 24h)
    store1.record({ tsMs: now - 10 * dayMs, ok: true, durationMs: 500, inTokens: 1000, outTokens: 2000 });
    // 40 days ago (should be pruned)
    store1.record({ tsMs: now - 40 * dayMs, ok: true, durationMs: 999, inTokens: 9999, outTokens: 9999 });
    store1.prune(now);
    assert.equal(store1.flush(), true);

    // Reload from disk (simulating daemon restart)
    const store2 = createMetricsStore({ dataDir: tmpDir });
    const w = store2.getWindows(now, { totalCalls: 1, errCount: 0, inTokens: 10, outTokens: 20, savedTokens: 0, imageCount: 0, avgMs: 15 });

    assert.equal(w.today.totalCalls, 2);
    assert.equal(w.today.errCount, 1);
    assert.equal(w.today.okPct, 50);
    assert.equal(w.today.totalTokens, 500);

    assert.equal(w["24h"].totalCalls, 3);
    assert.equal(w["24h"].totalTokens, 1100);

    // 30d includes today(2) + 20h ago(1) + 10d ago(1) + audit backfill 2d ago(1) = 5; excludes 40d ago
    assert.equal(w["30d"].totalCalls, 5);
    assert.equal(w["30d"].totalTokens, 4100);

    assert.equal(w.session.totalCalls, 1);
    assert.equal(w.session.totalTokens, 30);

    const islandHtml = fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "island.html"), "utf8");
    const indexHtml = fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "index.html"), "utf8");
    assert.match(islandHtml, /id="mRange"/);
    assert.match(indexHtml, /id="rangeTabs"/);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});
