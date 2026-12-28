// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { pruneHubStorage } from "../hub/lib/storage-memory.mjs";
import { extractResultMetricsAndError } from "../hub/kernel/middleware-pipeline.mjs";
import { captureAndroidUiSnapshot } from "../hub/lib/android-bridge.mjs";
import { summarizeJsonValue, tryDistillOversizedJsonPayload } from "../hub/lib/aci-enhancer.mjs";
import { registerCoreFsGitTools } from "../hub/tools/core-fs-git-tools.mjs";
import { systemInspectSafe } from "../hub/lib/system-inspect.mjs";

test("v6.7 storage pruning: dataDir auto-resolution, edit_backups cap & active checkpoint protection", () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ark_prune_test_"));
  try {
    const spillDir = path.join(tmpDataDir, "tmp_spill");
    const editBackupsDir = path.join(tmpDataDir, "edit_backups");
    const checkpointsDir = path.join(tmpDataDir, "checkpoints");
    fs.mkdirSync(spillDir, { recursive: true });
    fs.mkdirSync(editBackupsDir, { recursive: true });
    fs.mkdirSync(checkpointsDir, { recursive: true });

    // Old spilled file (>24h) should be removed via dataDir auto-resolution
    const oldSpill = path.join(spillDir, "old_spill.log");
    fs.writeFileSync(oldSpill, "old spill", "utf8");
    const twoDaysAgo = new Date(Date.now() - 2 * 86400 * 1000);
    fs.utimesSync(oldSpill, twoDaysAgo, twoDaysAgo);

    // Create 35 edit backup files, one of which is old but referenced by an active checkpoint
    const protectedBak = path.join(editBackupsDir, "000_protected.bak");
    fs.writeFileSync(protectedBak, "protected backup", "utf8");
    const tenDaysAgo = new Date(Date.now() - 10 * 86400 * 1000);
    fs.utimesSync(protectedBak, tenDaysAgo, tenDaysAgo);

    fs.writeFileSync(
      path.join(checkpointsDir, "cp_active_1.json"),
      JSON.stringify({
        id: "cp_active_1",
        files: [{ filePath: "demo.mjs", backupPath: protectedBak }]
      }),
      "utf8"
    );

    for (let i = 0; i < 34; i++) {
      const f = path.join(editBackupsDir, `bak_${String(i).padStart(3, "0")}.bak`);
      fs.writeFileSync(f, `bak ${i}`, "utf8");
      const ts = new Date(Date.now() - i * 1000);
      fs.utimesSync(f, ts, ts);
    }

    const res = pruneHubStorage({
      dataDir: tmpDataDir,
      editBackupMaxCount: 20,
      editBackupMaxAgeMs: 3 * 86400 * 1000
    });

    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(oldSpill), false, "stale tmp_spill file should be pruned via dataDir");
    assert.equal(res.details.spill, 1);
    assert.equal(fs.existsSync(protectedBak), true, "checkpoint-referenced backup must never be deleted");
    const remainingBaks = fs.readdirSync(editBackupsDir);
    assert.equal(remainingBaks.length, 21, "20 newest backups + 1 older checkpoint-protected backup remain");
  } finally {
    fs.rmSync(tmpDataDir, { recursive: true, force: true });
  }
});

test("v6.7 extractResultMetricsAndError: ignores wrapper banners/JVM warnings and parses run_checks failures", () => {
  // 1. Error-First wrapper banner should not mask actual compiler failure
  const r1 = extractResultMetricsAndError("exec_run", {}, {
    isError: true,
    content: [{
      type: "text",
      text: "ExitCode: 101\n--- STDOUT ---\n[Error-First Tail (last 30 of 337 lines)]\nCompiling demo v0.1.0\n--- STDERR ---\nerror[E0425]: cannot find value `missing_var` in this scope"
    }]
  });
  assert.match(r1.errorSummary, /error\[E0425\]: cannot find value/);

  // 2. Harmless Java 'will be blocked in a future release' warning must not mask real failure
  const r2 = extractResultMetricsAndError("exec_run", {}, {
    isError: true,
    content: [{
      type: "text",
      text: "ExitCode: 1\n--- STDOUT ---\nWARNING: Restricted methods will be blocked in a future release\n--- STDERR ---\nFAILURE: Build failed with an exception."
    }]
  });
  assert.equal(r2.errorSummary, "FAILURE: Build failed with an exception.");

  // 3. Timeout envelope with empty body produces clear TIMEOUT code & summary instead of 'Runtime: node'
  const r3 = extractResultMetricsAndError("exec_run", {}, {
    isError: true,
    content: [{
      type: "text",
      text: "Runtime: node\nExitCode: 124\n--- STDOUT ---\n\n--- STDERR ---\n"
    }]
  });
  assert.equal(r3.errorCode, "TIMEOUT");
  assert.match(r3.errorSummary, /ExitCode 124/);
  assert.doesNotMatch(r3.errorSummary, /^Runtime: node$/);

  // 4. run_checks JSON failure extracts the failing check name and diagnostic line
  const r4 = extractResultMetricsAndError("exec_run", {}, {
    isError: true,
    content: [{
      type: "text",
      text: JSON.stringify({
        allPassed: false,
        passedCount: 1,
        failedCount: 1,
        results: [
          { name: "lint", ok: true, exitCode: 0, output: "OK" },
          { name: "unit", ok: false, exitCode: 1, output: "Running suite...\nAssertionError: expected 200 to equal 201" }
        ]
      })
    }]
  });
  assert.match(r4.errorSummary, /Check "unit" failed: AssertionError: expected 200 to equal 201/);
});

test("v6.7 captureAndroidUiSnapshot: falls through to dumpsys View Hierarchy when uiautomator & root dump fail", async () => {
  const sampleDumpsys = [
    "TASK com.demo.agent id=42",
    "  ACTIVITY com.demo.agent/.MainActivity 1234abcd pid=999",
    "    View Hierarchy:",
    "      DecorView{a1b2c3d V.E..... ........ 0,0-1080,2400}",
    "        LinearLayout{b2c3d4e V.E..... ........ 0,0-1080,2400}",
    "          AppCompatButton{c3d4e5f VFED..C. ........ 80,400-1000,540 #7f080012 app:id/btn_confirm}"
  ].join("\n");

  const calls = [];
  const mockAdb = async (args) => {
    const joined = args.join(" ");
    calls.push(joined);
    if (joined === "devices -l") {
      return { stdout: "List of devices attached\nSERIAL123 device product:p model:Pixel transport_id:1\n", stderr: "" };
    }
    if (joined.includes("dumpsys activity activities")) {
      return { stdout: "  topResumedActivity=ActivityRecord{11 u0 com.demo.agent/.MainActivity t42}\n", stderr: "" };
    }
    if (joined.includes("su -c id")) {
      return { stdout: "uid=0(root) gid=0(root)\n", stderr: "" };
    }
    if (joined.includes("uiautomator dump")) {
      throw new Error("ERROR: could not get idle state.");
    }
    if (joined.includes("dumpsys activity com.demo.agent")) {
      return { stdout: sampleDumpsys, stderr: "" };
    }
    return { stdout: "", stderr: "" };
  };

  const snap = await captureAndroidUiSnapshot({ _adbRunner: mockAdb });
  assert.equal(snap.ok, true);
  assert.equal(snap.dumpMode, "dumpsys-view-hierarchy-coexist");
  assert.equal(snap.activeAccessibilityCoexistence, true);
  assert.ok(snap.returnedNodes >= 1);
  assert.equal(snap.nodes[0].id, "btn_confirm");

  // Also verify 'already registered' skips redundant root uiautomator retry immediately
  const conflictCalls = [];
  const conflictAdb = async (args) => {
    const joined = args.join(" ");
    conflictCalls.push(joined);
    if (joined.includes("uiautomator dump")) {
      throw new Error("java.lang.IllegalStateException: UiAutomationService already registered!");
    }
    return mockAdb(args);
  };
  const snap2 = await captureAndroidUiSnapshot({ _adbRunner: conflictAdb });
  assert.equal(snap2.dumpMode, "dumpsys-view-hierarchy-coexist");
  assert.equal(conflictCalls.some((c) => c.includes("su -c 'uiautomator")), false, "must skip root retry on already registered");
});

test("v6.7 summarizeJsonValue: preserves flat scalar leaf records at maxDepth instead of {Object(N)} placeholders", () => {
  const rows = Array.from({ length: 8 }, (_, idx) => ({
    tool: `tool_${idx}`,
    calls: 10 + idx,
    errs: idx === 3 ? 1 : 0,
    avgMs: 42
  }));
  const bigPayload = {
    meta: { host: "arkbridge", padding: "x".repeat(9500) },
    sqliteReport: {
      byToolToday: rows
    }
  };
  const distilled = tryDistillOversizedJsonPayload(JSON.stringify(bigPayload), { minCharsToDistill: 5000 });
  assert.ok(distilled, "should produce reversible JSON digest");
  const parsed = JSON.parse(distilled);
  const firstSample = parsed.data.sqliteReport.byToolToday.firstSamples[0];
  assert.equal(typeof firstSample, "object");
  assert.equal(firstSample.tool, "tool_0");
  assert.equal(firstSample.calls, 10);
  const errSample = parsed.data.sqliteReport.byToolToday.errorSamples[0];
  assert.equal(errSample.tool, "tool_3");
  assert.equal(errSample.errs, 1);

  // Non-scalar nested objects at maxDepth still collapse safely
  const nonScalarAtMax = summarizeJsonValue({ a: { b: { c: { nestedObj: { k: 1 } } } } }, 0, false);
  assert.match(String(nonScalarAtMax.a.b.c), /^\{Object\(1\)/);
});

test("v6.7 run_shell Windows routing: fast commands use warmShell while heavy builds/long timeouts auto-promote at 50s for remote clients", async () => {
  const tools = new Map();
  const fakeServer = {
    tool(name, _desc, _schema, handler) {
      tools.set(name, handler);
    }
  };

  let currentPrincipal = "legacy:remote_client";
  const warmCalls = [];
  const managedCalls = [];

  registerCoreFsGitTools(fakeServer, {
    IS_WIN: true,
    DATA_DIR: os.tmpdir(),
    TMP_CAPTURES_DIR: os.tmpdir(),
    requestPrincipal: () => currentPrincipal,
    getConfig: () => ({ maxOutputChars: 16000 }),
    getMemoryPaths: () => ({}),
    audit: () => {},
    resolvePathSafe: (p) => path.resolve(p),
    isSensitivePathSafe: () => false,
    assertPathNotSensitiveSafe: () => {},
    checkSensitiveParentSafe: () => ({ blocked: false }),
    canClientAccessSharedMemory: () => true,
    getEffectiveDefaultCwd: () => os.tmpdir(),
    execFileAsync: async () => ({ stdout: "", stderr: "" }),
    buildShellInvocation: (cmd) => ({ exe: "powershell.exe", args: ["-Command", cmd], mode: "inline", cleanup: () => {} }),
    prepareTempScriptFile: () => ({ filePath: "tmp.js", cleanup: () => {} }),
    spawnAsyncJob: () => ({ id: "sh_1" }),
    runWarmShell: async (opts) => {
      warmCalls.push(opts);
      return { exitCode: 0, isError: false, stdout: "warm ok", stderr: "" };
    },
    runWarmPython: async () => null,
    runManagedSyncProcess: async (opts) => {
      managedCalls.push(opts);
      return {
        exitCode: 0,
        isError: false,
        promotedToBackground: true,
        taskId: "shbg_test_1",
        stdout: "Compiling crate...",
        stderr: "[Promoted to background taskId=shbg_test_1]"
      };
    },
    recordCallProgress: () => {},
    fileReceipts: { checkDuplicate: () => ({ duplicate: false }), record: () => {} },
    checkpointStore: { createCheckpoint: () => ({ checkpointId: "cp_1" }) },
    resolveRipgrepPath: () => "rg",
    formatReadFileRangeOutput: () => ""
  });

  const runShell = tools.get("run_shell");
  assert.ok(runShell);

  // 1. Fast non-build command with default 30s timeout uses warmShell
  const fastRes = await runShell({ command: "Get-Date", asyncMode: false, timeoutSec: 30, asyncTimeoutSec: 0 }, {});
  assert.equal(warmCalls.length, 1);
  assert.equal(managedCalls.length, 0);
  assert.match(fastRes.content[0].text, /warm ok/);

  // 2. Heavy build command with timeoutSec=120 from remote client bypasses warmShell and caps foreground wait to 50s with promoteOnTimeout
  const buildRes = await runShell({ command: "cargo build --release", asyncMode: false, timeoutSec: 120, asyncTimeoutSec: 0 }, {});
  assert.equal(warmCalls.length, 1, "must not route cargo build --release into warmShell");
  assert.equal(managedCalls.length, 1);
  assert.equal(managedCalls[0].timeoutMs, 50_000, "remote client sync wait capped at 50s before 60s RPC deadline");
  assert.equal(managedCalls[0].promoteOnTimeout, true);
  assert.equal(managedCalls[0].backgroundTtlMs, 300_000);
  assert.match(buildRes.content[0].text, /Status: backgrounded_on_timeout \(taskId=shbg_test_1\)/);

  // 3. Local principal preserves full requested timeoutMs
  currentPrincipal = "local";
  await runShell({ command: "cargo test", asyncMode: false, timeoutSec: 90, asyncTimeoutSec: 0 }, {});
  assert.equal(managedCalls.length, 2);
  assert.equal(managedCalls[1].timeoutMs, 90_000);
});

test("v6.7 systemInspectSafe: passes 2MB maxOutputChars to runWarmShell and never crashes at 12800-char middle truncation", async () => {
  if (process.platform !== "win32") return;
  const warmOptsSeen = [];
  const res = await systemInspectSafe({
    category: "processes",
    query: "arkbridge_nonexistent_process_probe_xyz",
    runWarmShell: async (opts) => {
      warmOptsSeen.push(opts);
      // Simulate a >32KB JSON response that previously got middle-truncated at position 12800
      return {
        exitCode: 0,
        stdout: "[{\"Id\":1,\"ProcessName\":\"init\"\n... [212000 chars omitted from middle (total 244000)] ...\n}]",
        stderr: ""
      };
    }
  });
  assert.equal(res.ok, true);
  assert.equal(res.count, 0);
  assert.ok(warmOptsSeen.length >= 1);
  assert.equal(warmOptsSeen[0].maxOutputChars, 2 * 1024 * 1024);
});
