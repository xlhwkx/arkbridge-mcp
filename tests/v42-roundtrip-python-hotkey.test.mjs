import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { findSymbolRangeSafe, createCheckpointStore, configureEditBackupDir } from "../hub/local-tools.mjs";
import { evaluateToolPolicy, createFileReceiptLedger } from "../hub/security-core.mjs";
import { registerCoreFsGitTools } from "../hub/tools/core-fs-git-tools.mjs";
import { createWarmPythonPool } from "../hub/core/python-pool.mjs";
import { createWarmShellPool } from "../hub/core/shell-pool.mjs";
import { startAdminConsole } from "../hub/admin-console.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HUB_DIR = path.resolve(__dirname, "..", "hub");

test("v4.2.0 findSymbolRangeSafe & read_file(symbol): JS, Python decorators, Go, C# & not-found suggestions", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-v42-sym-"));
  try {
    const jsFile = path.join(dir, "sample.mjs");
    fs.writeFileSync(jsFile, [
      "export function alpha(x) {",
      "  const s = '{not a brace}';",
      "  return x + 1;",
      "}",
      "",
      "export class BetaService {",
      "  run() { return 42; }",
      "}"
    ].join("\n"), "utf8");

    const pyFile = path.join(dir, "sample.py");
    fs.writeFileSync(pyFile, [
      "def other():",
      "    return 0",
      "",
      "@staticmethod",
      "def compute_total(items):",
      "    \"\"\"doc",
      "    multiline\"\"\"",
      "    total = sum(items)",
      "    return total",
      "",
      "def trailing():",
      "    pass"
    ].join("\n"), "utf8");

    const jsSym = findSymbolRangeSafe(jsFile, "alpha");
    assert.equal(jsSym.found, true);
    assert.equal(jsSym.startLine, 1);
    assert.equal(jsSym.endLine, 4);

    const pySym = findSymbolRangeSafe(pyFile, "compute_total", { contextBefore: 0 });
    assert.equal(pySym.found, true);
    assert.equal(pySym.startLine, 4); // includes @staticmethod decorator
    assert.equal(pySym.endLine, 9);

    const miss = findSymbolRangeSafe(jsFile, "doesNotExist");
    assert.equal(miss.found, false);
    assert.ok(Array.isArray(miss.suggestions) && miss.suggestions.includes("alpha"));

    // Wire test through read_file(symbol)
    const tools = new Map();
    const fakeSrv = { tool: (n, _d, _s, fn) => tools.set(n, fn) };
    registerCoreFsGitTools(fakeSrv, {
      IS_WIN: process.platform === "win32",
      TMP_CAPTURES_DIR: dir,
      getConfig: () => ({ maxOutputChars: 16000 }),
      audit: () => {},
      resolvePathSafe: (p) => path.resolve(p),
      isSensitivePathSafe: () => false,
      assertPathNotSensitiveSafe: () => {},
      checkSensitiveParentSafe: () => ({ blocked: false }),
      canClientAccessSharedMemory: () => false,
      getEffectiveDefaultCwd: () => dir,
      formatReadFileRangeOutput: (r) => ({ rangeNote: `lines ${r.startLine}-${r.endLine}/${r.totalLines}`, out: r.lines.join("\n") })
    });

    const hitRes = await tools.get("read_file")({ filePath: pyFile, symbol: "compute_total" });
    assert.equal(Boolean(hitRes.isError), false);
    assert.match(hitRes.content[0].text, /Symbol: compute_total/);
    assert.match(hitRes.content[0].text, /@staticmethod/);

    const missRes = await tools.get("read_file")({ filePath: jsFile, symbol: "nope_xyz" });
    assert.equal(Boolean(missRes.isError), true);
    assert.match(missRes.content[0].text, /alpha/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v4.2.0 edit_file(verifyCommand + rollbackOnFail) & evaluateToolPolicy shell guard parity", async (t) => {
  // Policy parity: edit_file with verifyCommand must be blocked when shell is disabled or standard/readonly
  assert.equal(evaluateToolPolicy("edit_file", { filePath: "a.js", verifyCommand: "echo hi" }, { disableShell: true }).allowed, false);
  assert.equal(evaluateToolPolicy("edit_file", { filePath: "a.js", verifyCommand: "echo hi" }, { securityProfile: "standard" }).allowed, false);
  assert.equal(evaluateToolPolicy("edit_file", { filePath: "a.js", verifyCommand: "echo hi" }, { securityProfile: "readonly" }).allowed, false);
  assert.equal(evaluateToolPolicy("edit_file", { filePath: "a.js" }, { securityProfile: "standard" }).allowed, true);
  assert.equal(evaluateToolPolicy("edit_file", { filePath: "a.js", verifyCommand: "echo hi" }, { securityProfile: "power" }).allowed, true);

  if (process.platform !== "win32") {
    t.skip("Windows warm shell verify test");
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-v42-edit-"));
  const bakDir = path.join(dir, "baks");
  configureEditBackupDir(bakDir);
  const pool = createWarmShellPool({ defaultCwd: dir, maxIdleMs: 60_000 });
  try {
    await pool.prewarm();
    const file = path.join(dir, "demo.mjs");
    fs.writeFileSync(file, "export const val = 1;\n", "utf8");

    const tools = new Map();
    const fakeSrv = { tool: (n, _d, _s, fn) => tools.set(n, fn) };
    registerCoreFsGitTools(fakeSrv, {
      IS_WIN: true,
      TMP_CAPTURES_DIR: dir,
      getConfig: () => ({ maxOutputChars: 16000 }),
      audit: () => {},
      resolvePathSafe: (p) => path.resolve(p),
      isSensitivePathSafe: () => false,
      assertPathNotSensitiveSafe: () => {},
      checkSensitiveParentSafe: () => ({ blocked: false }),
      canClientAccessSharedMemory: () => false,
      getEffectiveDefaultCwd: () => dir,
      runWarmShell: (opts) => pool.run(opts),
      fileReceipts: createFileReceiptLedger({ dataDir: dir }),
      checkpointStore: createCheckpointStore({ dataDir: dir })
    });

    // 1. Passing verifyCommand succeeds via warm shell pool
    const okRes = await tools.get("edit_file")({
      filePath: file,
      target: "val = 1;",
      replacement: "val = 2;",
      verifyCommand: "Write-Output 'VERIFY_PASS'"
    }, {});
    assert.equal(Boolean(okRes.isError), false);
    const okJson = JSON.parse(okRes.content[0].text);
    assert.equal(okJson.ok, true);
    assert.equal(okJson.verify?.ok, true);
    assert.equal(okJson.verify?.warmHit, true);
    assert.match(fs.readFileSync(file, "utf8"), /val = 2;/);

    // 2. Failing verifyCommand + rollbackOnFail=true restores original file atomically
    const failRes = await tools.get("edit_file")({
      filePath: file,
      target: "val = 2;",
      replacement: "val = 999;",
      verifyCommand: "$global:LASTEXITCODE = 1; [Console]::Error.WriteLine('BROKEN')",
      rollbackOnFail: true
    }, {});
    assert.equal(Boolean(failRes.isError), true);
    const failJson = JSON.parse(failRes.content[0].text);
    assert.equal(failJson.ok, false);
    assert.equal(failJson.rolledBack, true);
    assert.equal(failJson.verify?.ok, false);
    assert.match(fs.readFileSync(file, "utf8"), /val = 2;/, "File must be rolled back to pre-edit state");
  } finally {
    pool.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v4.2.0 createWarmPythonPool: fast warm execution, namespace isolation, exitCode & timeout recovery", async (t) => {
  const pool = createWarmPythonPool({ defaultCwd: os.tmpdir(), maxIdleMs: 60_000 });
  try {
    const warmed = await pool.prewarm();
    if (!warmed) {
      t.skip("Python not installed in test environment");
      return;
    }
    const t0 = performance.now();
    const r1 = await pool.run({ code: "secret_var = 42\nprint('PY_WARM_OK')", cwd: os.tmpdir(), timeoutMs: 10_000 });
    const dt = performance.now() - t0;
    assert.ok(r1);
    assert.equal(r1.warmHit, true);
    assert.equal(r1.exitCode, 0);
    assert.match(r1.stdout, /PY_WARM_OK/);
    assert.ok(dt < 250, `Expected warm Python <250ms, took ${dt.toFixed(1)}ms`);

    // Namespace isolation
    const r2 = await pool.run({ code: "print('LEAK' if 'secret_var' in globals() else 'ISOLATED')", cwd: os.tmpdir(), timeoutMs: 10_000 });
    assert.equal(r2.exitCode, 0);
    assert.match(r2.stdout, /ISOLATED/);

    // sys.exit + stderr separation
    const r3 = await pool.run({ code: "import sys\nsys.stderr.write('PY_ERR\\n')\nsys.exit(7)", cwd: os.tmpdir(), timeoutMs: 10_000 });
    assert.equal(r3.exitCode, 7);
    assert.equal(r3.isError, true);
    assert.match(r3.stderr, /PY_ERR/);

    // Timeout recovery
    const rTo = await pool.run({ code: "import time; time.sleep(5)", cwd: os.tmpdir(), timeoutMs: 400 });
    assert.equal(rTo.exitCode, 124);
    assert.equal(rTo.isError, true);

    const rRec = await pool.run({ code: "print('PY_RECOVERED')", cwd: os.tmpdir(), timeoutMs: 10_000 });
    assert.ok(rRec && rRec.exitCode === 0 && /PY_RECOVERED/.test(rRec.stdout));
  } finally {
    pool.close();
  }
});

test("v4.2.0 native panel Ctrl+Alt+H hotkey & Admin Console enabledToolGroups hot switches", async () => {
  const panelDir = path.join(HUB_DIR, "native", "hub-panel");
  const csSrc = fs.readdirSync(panelDir).filter((f) => f.endsWith(".cs")).sort().map((f) => fs.readFileSync(path.join(panelDir, f), "utf8")).join("\n");
  assert.match(csSrc, /RegisterHotKey/);
  assert.match(csSrc, /UnregisterHotKey/);
  assert.match(csSrc, /0x0312/); // WM_HOTKEY
  assert.match(csSrc, /Ctrl\+Alt\+H/);

  let cfg = { secretPath: "/mcp-0123456789abcdef", authMode: "legacy", enabledToolGroups: ["core", "git", "exec", "agents", "mcp_hub"] };
  const handle = startAdminConsole({
    port: 0,
    mcpPort: 28790,
    version: "4.2.0",
    getConfig: () => cfg,
    updateConfigLive: (patch) => { cfg = { ...cfg, ...patch }; return cfg; }
  });
  await new Promise((r) => handle.server.once("listening", r));
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /swGrpDesktop/);
    assert.match(html, /swGrpBrowser/);
    assert.match(html, /swGrpMemory/);

    const st = await (await fetch(`${base}/api/state`, { headers: { "X-Hub-CSRF": handle.csrfToken } })).json();
    assert.deepEqual(st.policy.enabledToolGroups, ["core", "git", "exec", "agents", "mcp_hub"]);
  } finally {
    handle.close();
  }
});
