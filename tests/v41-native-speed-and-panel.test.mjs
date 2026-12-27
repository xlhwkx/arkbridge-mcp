import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createWarmShellPool } from "../hub/core/shell-pool.mjs";
import { createWin32WorkerClient } from "../hub/core/win32-worker-client.mjs";
import { createTaskEngine } from "../hub/core/task-engine.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HUB_DIR = path.resolve(__dirname, "..", "hub");

test("v4.1.0 warm shell pool: executes fast warm commands, separates stdout/stderr, preserves exitCode, and recovers from timeout", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows-only warm shell pool test");
    return;
  }
  const pool = createWarmShellPool({ defaultCwd: os.tmpdir(), maxIdleMs: 60_000 });
  try {
    await pool.prewarm();
    const t0 = performance.now();
    const r1 = await pool.run({ command: "Write-Output 'WARM_OK_1'", cwd: os.tmpdir(), timeoutMs: 10_000 });
    const dt1 = performance.now() - t0;
    assert.ok(r1, "Warm pool must handle non-busy sync command");
    assert.equal(r1.warmHit, true);
    assert.equal(r1.exitCode, 0);
    assert.match(r1.stdout, /WARM_OK_1/);
    assert.ok(dt1 < 400, `Expected warm shell call <400ms, took ${dt1.toFixed(1)}ms`);

    const rErr = await pool.run({
      command: "[Console]::Out.WriteLine('OUT_LINE'); [Console]::Error.WriteLine('ERR_LINE'); $global:LASTEXITCODE = 7",
      cwd: os.tmpdir(),
      timeoutMs: 10_000
    });
    assert.equal(rErr.exitCode, 7);
    assert.equal(rErr.isError, true);
    assert.match(rErr.stdout, /OUT_LINE/);
    assert.match(rErr.stderr, /ERR_LINE/);

    const rTo = await pool.run({ command: "Start-Sleep -Seconds 5", cwd: os.tmpdir(), timeoutMs: 450 });
    assert.equal(rTo.isError, true);
    assert.equal(rTo.exitCode, 124);

    // Must recover cleanly after timeout kill
    const rAfter = await pool.run({ command: "Write-Output 'RECOVERED_OK'", cwd: os.tmpdir(), timeoutMs: 10_000 });
    assert.ok(rAfter);
    assert.equal(rAfter.exitCode, 0);
    assert.match(rAfter.stdout, /RECOVERED_OK/);
  } finally {
    pool.close();
  }
});

test("v4.1.0 native win32-fast-worker.exe: list-windows, list-ports & ROI OCR cacheHit", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows-only native worker test");
    return;
  }
  const nativeExe = path.join(HUB_DIR, "bin", "win32-fast-worker.exe");
  assert.equal(fs.existsSync(nativeExe), true, "Expected compiled hub/bin/win32-fast-worker.exe");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-v41-native-"));
  const client = createWin32WorkerClient({
    win32Script: path.join(HUB_DIR, "win32-desktop.ps1"),
    tmpCapturesDir: tmpDir,
    dataDir: tmpDir,
    canUseWin32DesktopFallback: () => true
  });
  try {
    await client.prewarmWin32Worker();
    const t0 = performance.now();
    const lw = await client.runWin32WorkerAction({ Action: "list-windows" });
    const lwMs = performance.now() - t0;
    assert.equal(lw.ok, true);
    assert.equal(lw.engine, "native-dotnet");
    assert.ok(lwMs < 200, `Expected warm native list-windows <200ms, took ${lwMs.toFixed(1)}ms`);

    const t1 = performance.now();
    const lp = await client.runWin32WorkerAction({ Action: "list-ports" });
    const lpMs = performance.now() - t1;
    assert.equal(lp.ok, true);
    assert.ok(Array.isArray(lp.ports));
    assert.ok(lpMs < 200, `Expected warm native list-ports <200ms, took ${lpMs.toFixed(1)}ms`);

    const staticShot = path.join(tmpDir, "v41_ocr_static.png");
    const cap = await client.runWin32WorkerAction({ Action: "capture", OutPath: staticShot, Format: "png", MaxDim: 1280 });
    assert.equal(cap.ok, true);
    const crop = JSON.stringify({ x: 0.2, y: 0.2, w: 0.4, h: 0.25 });
    const o1 = await client.runWin32WorkerAction({ Action: "ocr", ImagePath: staticShot, Crop: crop, Query: "nonexistent_v41_xyz" });
    assert.equal(o1.ok, true);
    assert.equal(o1.engine, "native-dotnet");
    const t2 = performance.now();
    const o2 = await client.runWin32WorkerAction({ Action: "ocr", ImagePath: staticShot, Crop: crop, Query: "another_v41_abc" });
    const o2Ms = performance.now() - t2;
    assert.equal(o2.ok, true);
    assert.equal(o2.cacheHit, true);
    assert.ok(o2Ms < 150, `Expected cached native ROI OCR <150ms, took ${o2Ms.toFixed(1)}ms`);
  } finally {
    client.closeWin32DesktopWorker();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v4.1.0 buildAgentRegistry pure-JS cache & native hub-panel.exe artifact", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-v41-reg-"));
  try {
    const engine = createTaskEngine({
      tasksDir: tmpDir,
      spillDir: tmpDir,
      userHome: os.homedir(),
      localAppData: process.env.LOCALAPPDATA || tmpDir,
      getConfig: () => ({ agents: {} }),
      readFreshConfigSafe: () => ({ agents: {} }),
      getEffectiveDefaultWorkspace: () => tmpDir,
      resolvePathSafe: (p) => p,
      isSensitivePathSafe: () => false,
      getCallStore: () => null,
      emitLiveEvent: () => {},
      detectProxyUrl: () => "",
      execFileAsync: async () => ({ stdout: "", stderr: "" })
    });
    const r1 = engine.buildAgentRegistry();
    const t0 = performance.now();
    const r2 = engine.buildAgentRegistry();
    const dt = performance.now() - t0;
    assert.ok(r1.entries && r2.entries);
    assert.ok(dt < 20, `Cached buildAgentRegistry must complete <20ms, took ${dt.toFixed(2)}ms`);

    if (process.platform === "win32") {
      assert.equal(fs.existsSync(path.join(HUB_DIR, "bin", "hub-panel.exe")), true, "Expected compiled hub/bin/hub-panel.exe");
      const adminSrc = fs.readFileSync(path.join(HUB_DIR, "admin-console.mjs"), "utf8");
      assert.match(adminSrc, /hub-panel\.exe/);
      assert.match(adminSrc, /--user-data-dir=/);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
