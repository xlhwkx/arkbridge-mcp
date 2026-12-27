// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createNerveEngine } from "../hub/kernel/nerve-engine.mjs";
import { editFileSafe, batchEditSafe } from "../hub/lib/file-edit.mjs";
import { createTaskEngine } from "../hub/core/task-engine.mjs";

test("v63.1 nerve-engine isolates project anchors & error streaks per MCP sessionId", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-v63-nerve-"));
  const projA = path.join(tmpDir, "proj-alpha");
  const projB = path.join(tmpDir, "proj-beta");
  fs.mkdirSync(path.join(projA, ".git"), { recursive: true });
  fs.mkdirSync(path.join(projB, ".git"), { recursive: true });
  fs.writeFileSync(path.join(projA, "a.js"), "export const a = 1;\n");
  fs.writeFileSync(path.join(projB, "b.js"), "export const b = 2;\n");

  const nerve = createNerveEngine({ dataDir: tmpDir });
  try {
    nerve.saveProjectAnchor({ projectRoot: projA, projectName: "proj-alpha", rulesText: "Alpha-Only Rule" });
    nerve.saveProjectAnchor({ projectRoot: projB, projectName: "proj-beta", rulesText: "Beta-Only Rule" });

    // Session A touches projA
    const ctxA = {
      toolName: "fs_read",
      args: { filePath: path.join(projA, "a.js") },
      extra: { sessionId: "sess-A" },
      ok: true,
      result: { content: [{ type: "text", text: "ok-a" }] }
    };
    nerve.prepareCall(ctxA);
    nerve.processCompletedCall(ctxA);
    assert.ok(ctxA.result.content[0].text.includes("Alpha-Only Rule"), "Session A should hydrate projA anchor");

    // Session B runs a pathless call (e.g. script with no cwd) -> MUST NOT inherit Session A's projA anchor!
    const ctxBPathless = {
      toolName: "exec_run",
      args: { action: "script", code: "console.log(1)" },
      extra: { sessionId: "sess-B" },
      ok: true,
      result: { content: [{ type: "text", text: "ok-b-pathless" }] }
    };
    nerve.prepareCall(ctxBPathless);
    nerve.processCompletedCall(ctxBPathless);
    assert.equal(ctxBPathless.nerve.projectRoot, "", "Unbound Session B must not inherit Session A's activeProjectRoot");
    assert.ok(!ctxBPathless.result.content[0].text.includes("Alpha-Only Rule"), "Session B must never receive Session A's anchor");

    // Session A fails twice -> triggers error streak guard on Session A only
    for (let i = 0; i < 2; i++) {
      const failA = {
        toolName: "exec_run",
        args: { cwd: projA },
        extra: { sessionId: "sess-A" },
        ok: false,
        result: { content: [{ type: "text", text: "err" }] }
      };
      nerve.prepareCall(failA);
      nerve.processCompletedCall(failA);
    }

    // Session B fails once -> must NOT see Session A's error streak!
    const failB = {
      toolName: "exec_run",
      args: { cwd: projB },
      extra: { sessionId: "sess-B" },
      ok: false,
      result: { content: [{ type: "text", text: "err-b" }] }
    };
    nerve.prepareCall(failB);
    nerve.processCompletedCall(failB);
    assert.ok(!failB.result.content[0].text.includes("连续异常提示"), "Session B single failure must not inherit Session A streak");
  } finally {
    nerve.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v63.2 editFileSafe & batchEditSafe return candidate line snippets on fuzzy multi-match ambiguity", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-v63-edit-"));
  const filePath = path.join(tmpDir, "sample.js");
  fs.writeFileSync(filePath, [
    "function first() {",
    "    const x = 1;",
    "    return x;",
    "}",
    "",
    "function second() {",
    "    const x = 1;",
    "    return x;",
    "}",
    ""
  ].join("\n"));

  try {
    // Indentation differs (2 spaces vs 4 spaces) -> exact match = 0, whitespace-fuzzy = 2 matches
    const res = editFileSafe({
      filePath,
      target: "  const x = 1;\n  return x;",
      replacement: "  const x = 2;\n  return x;"
    });
    assert.equal(res.ok, false);
    assert.equal(res.matchCount, 2);
    assert.deepEqual(res.matchLines, [2, 7]);
    assert.ok(res.error.includes("Match #1 (around L2)"), "should include candidate #1 line snippet");
    assert.ok(res.error.includes("Match #2 (around L7)"), "should include candidate #2 line snippet");

    // Same guard inside batchEditSafe
    assert.throws(
      () => batchEditSafe(
        [{ filePath, target: "  const x = 1;\n  return x;", replacement: "  const x = 2;\n  return x;" }],
        (p) => p
      ),
      (err) => err.message.includes("ambiguous (2 locations)") && err.message.includes("around L2") && err.message.includes("around L7")
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v63.3 runManagedSyncProcess promotes long-running command to background taskId on timeout", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-v63-bg-"));
  const tasksDir = path.join(tmpDir, "tasks");
  fs.mkdirSync(tasksDir, { recursive: true });
  const engine = createTaskEngine({
    userHome: tmpDir,
    localAppData: tmpDir,
    dataDir: tmpDir,
    rootDir: tmpDir,
    tasksDir,
    tasksFile: path.join(tmpDir, "tasks.json"),
    spillDir: path.join(tmpDir, "spills"),
    getConfig: () => ({ maxConcurrentTasks: 8 })
  });

  try {
    const res = await engine.runManagedSyncProcess({
      exe: process.execPath,
      args: ["-e", "console.log('phase-1'); setTimeout(() => { console.log('phase-2-done'); }, 700);"],
      cwd: tmpDir,
      timeoutMs: 200,
      maxOutputChars: 8000,
      promoteOnTimeout: true,
      backgroundLabel: "v63-promote-test",
      backgroundTtlMs: 30_000
    });

    assert.equal(res.promotedToBackground, true);
    assert.equal(res.isError, false);
    assert.ok(res.taskId && res.taskId.startsWith("shbg_"));
    assert.ok(res.stderr.includes("Promoted to background"));

    // Wait for the promoted background job to complete naturally and verify persisted task state
    await new Promise((r) => setTimeout(r, 950));
    const taskJsonPath = path.join(tasksDir, `${res.taskId}.json`);
    assert.ok(fs.existsSync(taskJsonPath), "promoted task JSON should be persisted on disk");
    const finalTask = JSON.parse(fs.readFileSync(taskJsonPath, "utf8"));
    assert.equal(finalTask.status, "done");
    assert.equal(finalTask.exitCode, 0);
    assert.ok(finalTask.stdoutTail.includes("phase-2-done"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v63.4 data_query.py creates schema views so both <table> and data.<table> work on SQLite", () => {
  const pySrc = fs.readFileSync(path.resolve("hub/tools/py/data_query.py"), "utf8");
  assert.ok(pySrc.includes("CREATE SCHEMA IF NOT EXISTS {q_alias}"), "data_query.py must create schema alias for SQLite bindings");
  assert.ok(pySrc.includes("CREATE OR REPLACE VIEW {q_alias}.{qt_src} AS SELECT * FROM {qt_src}"), "data_query.py must expose data.<table> views");
});
