import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getOrBuildDirectorySidecar, buildLargeFileOutlineHint, closeDirSidecarDb } from "../hub/lib/dir-sidecar.mjs";
import { commitSessionMemories, recallSemanticMemory } from "../hub/lib/semantic-memory.mjs";
import { createNerveEngine, buildArkBridgeServerInstructions } from "../hub/kernel/nerve-engine.mjs";
import { normalizeCommonToolArgAliases } from "../hub/kernel/middleware-pipeline.mjs";
import { resolveResourceLockSlot } from "../hub/core/security/resource-locker.mjs";

test("v1.1: zero-VLM directory L0/L1 sidecar caches in SQLite without polluting target dir", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-v11-data-"));
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-v11-repo-"));
  try {
    fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ name: "demo-app", version: "1.2.0", description: "Fast local engine" }), "utf8");
    fs.writeFileSync(path.join(repoDir, "index.mjs"), "export function bootEngine() {}\nexport class CoreRouter {}\n", "utf8");
    fs.mkdirSync(path.join(repoDir, "sub"));

    const first = getOrBuildDirectorySidecar({ dataDir, dirPath: repoDir, level: "L1" });
    assert.ok(first, "sidecar should be generated");
    assert.equal(first.cached, false);
    assert.match(first.l0, /pkg=demo-app@1\.2\.0/);
    assert.match(first.l1, /index\.mjs/);

    const second = getOrBuildDirectorySidecar({ dataDir, dirPath: repoDir, level: "L0" });
    assert.equal(second.cached, true, "second read should hit SQLite cache");

    // Ensure ZERO sidecar files were written inside the user's repo directory
    const repoEntries = fs.readdirSync(repoDir);
    assert.equal(repoEntries.some((n) => n.includes(".abstract") || n.includes(".overview") || n.endsWith(".sqlite")), false);
  } finally {
    closeDirSidecarDb();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test("v1.1: buildLargeFileOutlineHint generates compact symbol map for >220-line code files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-v11-outline-"));
  try {
    const file = path.join(dir, "big.mjs");
    const lines = [];
    for (let i = 1; i <= 260; i++) {
      if (i === 10) lines.push("export function alphaHandler(req) { return req; }");
      else if (i === 120) lines.push("export function betaWorker(job) { return job; }");
      else if (i === 230) lines.push("export class GammaStore {}");
      else lines.push(`// padding line ${i}`);
    }
    fs.writeFileSync(file, lines.join("\n"), "utf8");
    const hint = buildLargeFileOutlineHint(file, lines.length);
    assert.match(hint, /Symbol Map/);
    assert.match(hint, /alphaHandler/);
    assert.match(hint, /betaWorker/);
    assert.match(hint, /GammaStore/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v1.1: commitSessionMemories deduplicates exact entries and supersedes entityKey conflicts", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-v11-mem-"));
  try {
    const r1 = commitSessionMemories({
      dataDir,
      scope: "arkbridge",
      items: [
        { category: "preference", entityKey: "ark:port", content: "ArkBridge runs on port 38890", tags: ["port"] },
        { category: "experience", content: "Use batch_read instead of sequential fs_read", tags: ["perf"] }
      ]
    });
    assert.equal(r1.inserted, 2);
    assert.equal(r1.skippedDuplicate, 0);

    // Re-committing exact duplicate skips; updating same entityKey supersedes old fact
    const r2 = commitSessionMemories({
      dataDir,
      scope: "arkbridge",
      items: [
        { category: "experience", content: "Use batch_read instead of sequential fs_read" },
        { category: "preference", entityKey: "ark:port", content: "ArkBridge runs on port 38891" }
      ]
    });
    assert.equal(r2.skippedDuplicate, 1);
    assert.equal(r2.inserted, 1);
    assert.equal(r2.superseded, 1);

    const recalled = recallSemanticMemory({ dataDir, query: "ArkBridge port", scope: "arkbridge", limit: 5 });
    assert.ok(recalled.memories.some((m) => m.content.includes("38891")));
    assert.equal(recalled.memories.some((m) => m.content.includes("38890")), false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("v1.1: nerve-engine whispers project semantic memory on hydration and emits zero-spam efficiency/memory nudges", () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-v11-nerve-"));
  const projDir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-v11-proj-"));
  const projName = path.basename(projDir);
  fs.mkdirSync(path.join(projDir, ".git"));
  const sampleFile = path.join(projDir, "app.mjs");
  fs.writeFileSync(sampleFile, "export const x = 1;\n", "utf8");

  commitSessionMemories({
    dataDir,
    scope: projName,
    items: [{ category: "experience", content: `${projName} uses strict 1000-line modular cap` }]
  });

  const nerve = createNerveEngine({ dataDir });
  try {
    // 1. First call hydrates project semantic memory automatically
    const ctx1 = {
      toolName: "fs_read",
      args: { action: "read_file", filePath: sampleFile },
      extra: { sessionId: "sess-a" },
      ok: true,
      result: { content: [{ type: "text", text: "ok" }] }
    };
    nerve.prepareCall(ctx1);
    nerve.processCompletedCall(ctx1);
    assert.match(ctx1.result.content[0].text, /项目语义记忆/);
    assert.match(ctx1.result.content[0].text, /1000-line modular cap/);

    // 2. 4th sequential read triggers one-time batch_read efficiency tip
    let lastText = "";
    for (let i = 0; i < 3; i++) {
      const ctxN = {
        toolName: "fs_read",
        args: { action: "read_file", filePath: sampleFile },
        extra: { sessionId: "sess-a" },
        ok: true,
        result: { content: [{ type: "text", text: "ok" }] }
      };
      nerve.prepareCall(ctxN);
      nerve.processCompletedCall(ctxN);
      lastText = ctxN.result.content[0].text;
    }
    assert.match(lastText, /提效建议/);

    // 3. After 2 edits + git commit without memory_write, triggers one-time session_commit tip
    for (let i = 0; i < 2; i++) {
      const eCtx = {
        toolName: "fs_edit",
        args: { action: "edit_file", filePath: sampleFile },
        extra: { sessionId: "sess-a" },
        ok: true,
        result: { content: [{ type: "text", text: "edited" }] }
      };
      nerve.prepareCall(eCtx);
      nerve.processCompletedCall(eCtx);
    }
    const cCtx = {
      toolName: "git_action",
      args: { action: "commit", repoDir: projDir, message: "feat: test" },
      extra: { sessionId: "sess-a" },
      ok: true,
      result: { content: [{ type: "text", text: "committed" }] }
    };
    nerve.prepareCall(cCtx);
    nerve.processCompletedCall(cCtx);
    assert.match(cCtx.result.content[0].text, /记忆沉淀建议/);
    assert.match(buildArkBridgeServerInstructions(), /session_commit/);
  } finally {
    nerve.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});

test("v1.1: normalizeCommonToolArgAliases repairs LLM parameter slips & Android ADB lock isolates per device", () => {
  const editFixed = normalizeCommonToolArgAliases("fs_edit", {
    path: "D:/a.js",
    old_str: "foo",
    new_str: "bar"
  });
  assert.equal(editFixed.filePath, "D:/a.js");
  assert.equal(editFixed.target, "foo");
  assert.equal(editFixed.replacement, "bar");

  const execFixed = normalizeCommonToolArgAliases("exec_run", { cmd: "npm test" });
  assert.equal(execFixed.command, "npm test");

  assert.equal(resolveResourceLockSlot("android_act", { action: "tap", serial: "192.168.5.248:37509" }), "android:192.168.5.248:37509");
  assert.equal(resolveResourceLockSlot("android_act", { action: "tap" }), "android:default");
  assert.equal(resolveResourceLockSlot("android_observe", { action: "devices" }), null);
});
