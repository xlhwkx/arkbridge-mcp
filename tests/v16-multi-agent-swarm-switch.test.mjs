// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { validatePolicyPatch } from "../hub/core/policy-utils.mjs";
import { createNerveEngine } from "../hub/kernel/nerve-engine.mjs";
import {
  SWARM_MODE_CATALOG,
  normalizeSwarmConfig,
  buildSwarmNerveAnchor,
  checkLocalAgentDispatchGate,
  stripDangerousWriteFlags,
  wrapPromptWithRoleContract,
  buildSubagentBriefPacket,
  createIsolatedWorktree,
  verifyAndApplyWorktree,
  removeIsolatedWorktree,
  recordSwarmRun,
  getSwarmRoiReport,
  buildSwarmStudioPayload,
  getActiveSwarmWave,
  startSwarmWave,
  finishSwarmWave,
  closeSwarmDbs
} from "../hub/lib/swarm-orchestrator.mjs";

function initTempGitRepo(prefix = "arkbridge-v16-") {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repoDir = path.join(baseDir, "demo-repo");
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, "src", "engine.mjs"),
    [
      "export function computeScore(items = []) {",
      "  return items.reduce((acc, x) => acc + Number(x?.weight || 0), 0);",
      "}",
      "",
      "export function formatVerdict(score) {",
      "  return score >= 80 ? 'PASS' : 'HOLD';",
      "}"
    ].join("\n"),
    "utf8"
  );
  fs.mkdirSync(path.join(repoDir, "node_modules", "canary-pkg"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "node_modules", "canary-pkg", "index.js"), "module.exports = 'ALIVE';\n", "utf8");
  fs.writeFileSync(path.join(repoDir, ".gitignore"), "node_modules/\n", "utf8");

  execFileSync("git", ["init"], { cwd: repoDir, windowsHide: true, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@arkbridge.local"], { cwd: repoDir, windowsHide: true, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "ArkBridge Test"], { cwd: repoDir, windowsHide: true, stdio: "ignore" });
  execFileSync("git", ["add", "."], { cwd: repoDir, windowsHide: true, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: repoDir, windowsHide: true, stdio: "ignore" });

  return { baseDir, repoDir };
}

test("v1.6 3-tier user switch enforces external-CLI quota lock, per-engine allowlist, and recursion lock", () => {
  // 1. Default 'off' mode hard-locks all external local CLIs
  const offGate = checkLocalAgentDispatchGate({ config: {}, agentId: "claude", role: "scout" });
  assert.equal(offGate.allowed, false);
  assert.equal(offGate.code, "EXTERNAL_CLI_QUOTA_LOCKED");
  assert.match(offGate.message, /单智能体标准模式/);

  // 2. 'web_native' mode still hard-locks local external CLIs (0 external quota) and directs to subagent_brief
  const webGate = checkLocalAgentDispatchGate({
    config: { multiAgentMode: "web_native", enabledLocalAgents: ["claude", "codex"] },
    agentId: "claude",
    role: "reviewer"
  });
  assert.equal(webGate.allowed, false);
  assert.equal(webGate.code, "EXTERNAL_CLI_QUOTA_LOCKED");
  assert.match(webGate.message, /纯网页额度多脑协同/);
  assert.match(webGate.message, /subagent_brief/);

  // 3. 'hybrid_swarm' mode enforces user-checked enabledLocalAgents allowlist
  const unCheckedGate = checkLocalAgentDispatchGate({
    config: { multiAgentMode: "hybrid_swarm", enabledLocalAgents: ["claude"] },
    agentId: "codex",
    role: "reviewer"
  });
  assert.equal(unCheckedGate.allowed, false);
  assert.equal(unCheckedGate.code, "AGENT_ENGINE_NOT_ENABLED");

  const checkedGate = checkLocalAgentDispatchGate({
    config: { multiAgentMode: "hybrid_swarm", enabledLocalAgents: ["claude"] },
    agentId: "claude",
    role: "reviewer"
  });
  assert.equal(checkedGate.allowed, true);
  assert.equal(checkedGate.readOnlyRole, true);

  // 4. Recursion lock blocks nested subagents at depth >= 1
  const recGate = checkLocalAgentDispatchGate({
    config: { multiAgentMode: "hybrid_swarm", enabledLocalAgents: ["claude"] },
    agentId: "claude",
    role: "scout",
    swarmDepth: 1
  });
  assert.equal(recGate.allowed, false);
  assert.equal(recGate.code, "SWARM_RECURSION_LOCKED");
});

test("v1.6 read-only role strips dangerous CLI write flags and anchors immutable intentSpec", () => {
  const rawArgs = [
    "exec",
    "--dangerously-skip-permissions",
    "--yolo",
    "--full-auto",
    "-a",
    "never",
    "--sandbox",
    "danger-full-access",
    "audit src/engine.mjs"
  ];
  const stripped = stripDangerousWriteFlags(rawArgs);
  assert.ok(!stripped.includes("--dangerously-skip-permissions"));
  assert.ok(!stripped.includes("--yolo"));
  assert.ok(!stripped.includes("--full-auto"));
  assert.ok(!stripped.includes("never"));
  assert.deepEqual(stripped, ["exec", "--sandbox", "read-only", "audit src/engine.mjs"]);

  const wrapped = wrapPromptWithRoleContract({
    prompt: "Review edge cases in computeScore",
    role: "reviewer",
    intentSpec: "Zero regression on empty or NaN weights"
  });
  assert.match(wrapped, /\[ROLE: INDEPENDENT READ-ONLY CODE REVIEWER\]/);
  assert.match(wrapped, /\[IMMUTABLE_INTENT_SPEC\]\s*Zero regression on empty or NaN weights\s*\[\/IMMUTABLE_INTENT_SPEC\]/);
  assert.match(wrapped, /CRITICAL \/ HIGH \/ MEDIUM \/ LOW/);
});

test("v1.6 web_native subagent_brief packs AST skeleton + git diff and records shielded tokens in ROI ledger", () => {
  const { baseDir, repoDir } = initTempGitRepo("arkbridge-brief-");
  const dataDir = path.join(baseDir, "data");
  try {
    // Modify tracked file to produce real git diff
    fs.writeFileSync(
      path.join(repoDir, "src", "engine.mjs"),
      [
        "export function computeScore(items = []) {",
        "  return items.reduce((acc, x) => acc + (Number.isFinite(Number(x?.weight)) ? Number(x.weight) : 0), 0);",
        "}",
        "",
        "export function formatVerdict(score) {",
        "  return score >= 85 ? 'EXCELLENT' : 'HOLD';",
        "}"
      ].join("\n"),
      "utf8"
    );

    const brief = buildSubagentBriefPacket({
      rootDir: repoDir,
      intentSpec: "Verify NaN weight handling and threshold shift to 85",
      role: "reviewer",
      focusFiles: ["src/engine.mjs"],
      tokenBudget: 1800,
      includeGitDiff: true,
      dataDir,
      config: { multiAgentMode: "web_native" }
    });

    assert.equal(brief.ok, true);
    assert.equal(brief.mode, "subagent_brief");
    assert.ok(brief.runId);
    assert.match(brief.digest, /Immutable User Intent Anchor/);
    assert.match(brief.digest, /Verify NaN weight handling and threshold shift to 85/);
    assert.match(brief.digest, /Unified Diff Excerpt/);
    assert.match(brief.digest, /EXCELLENT/);
    assert.match(brief.digest, /computeScore/);

    recordSwarmRun({
      dataDir,
      mode: "web_native",
      role: "reviewer",
      engine: "gemini_web_subagent",
      intentSummary: "Cross-review caught 2 edge-case issues",
      parentTokensShielded: 4200,
      workerTokensEst: 950,
      issuesCaught: 2,
      verifyPassed: true
    });

    const roi = getSwarmRoiReport({ dataDir });
    assert.equal(roi.totalRuns, 2);
    assert.equal(roi.totalIssuesCaught, 2);
    assert.ok(roi.totalParentTokensShielded >= 4200);
    assert.equal(roi.verifyPassRatePct, 100);
    assert.match(roi.empiricalVerdict, /累计实测 2 次协同/);
  } finally {
    closeSwarmDbs();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test("v1.6 Windows-safe external Git Worktree isolates edits, blocks failed verifyCommand, applies passed diff, and preserves NTFS junction target", () => {
  const { baseDir, repoDir } = initTempGitRepo("arkbridge-wt-");
  const dataDir = path.join(baseDir, "data");
  try {
    const wt = createIsolatedWorktree({
      dataDir,
      repoDir,
      role: "builder",
      engine: "claude",
      intentSummary: "Add clampScore helper in isolated sandbox"
    });
    assert.equal(wt.ok, true);
    // Must reside in external sibling .arkbridge-worktrees container, NEVER nested inside repoDir
    assert.ok(!wt.worktreePath.startsWith(repoDir + path.sep));
    assert.match(path.dirname(wt.worktreePath), /\.arkbridge-worktrees$/);

    // Edit tracked file + create new untracked file inside isolated worktree
    fs.appendFileSync(
      path.join(wt.worktreePath, "src", "engine.mjs"),
      "\nexport function clampScore(v) { return Math.max(0, Math.min(100, v)); }\n",
      "utf8"
    );
    fs.writeFileSync(path.join(wt.worktreePath, "src", "extra.mjs"), "export const EXTRA_READY = true;\n", "utf8");

    // Main workspace must still be 100% untouched before verify & apply
    assert.ok(!fs.readFileSync(path.join(repoDir, "src", "engine.mjs"), "utf8").includes("clampScore"));
    assert.equal(fs.existsSync(path.join(repoDir, "src", "extra.mjs")), false);

    // 1. Failing verifyCommand MUST block applying changes to main workspace
    const failedApply = verifyAndApplyWorktree({
      dataDir,
      worktreeId: wt.worktreeId,
      verifyCommand: "node -e \"process.exit(1)\"",
      applyChanges: true,
      requireVerifyGate: true
    });
    assert.equal(failedApply.ok, false);
    assert.equal(failedApply.blockedByVerifyGate, true);
    assert.ok(!fs.readFileSync(path.join(repoDir, "src", "engine.mjs"), "utf8").includes("clampScore"));

    // 2. Passing verifyCommand applies tracked patch + untracked file cleanly to main workspace
    const passedApply = verifyAndApplyWorktree({
      dataDir,
      worktreeId: wt.worktreeId,
      verifyCommand: "node -e \"process.exit(0)\"",
      applyChanges: true,
      requireVerifyGate: true
    });
    assert.equal(passedApply.ok, true, `Expected apply ok, got: ${JSON.stringify(passedApply)}`);
    assert.equal(passedApply.verifyPassed, true);
    assert.match(fs.readFileSync(path.join(repoDir, "src", "engine.mjs"), "utf8"), /clampScore/);
    assert.equal(fs.existsSync(path.join(repoDir, "src", "extra.mjs")), true);

    // 3. Removing worktree MUST unlink node_modules junction safely without deleting parent node_modules canary!
    const removed = removeIsolatedWorktree({ dataDir, worktreeId: wt.worktreeId });
    assert.equal(removed.ok, true);
    assert.equal(fs.existsSync(wt.worktreePath), false);
    assert.equal(
      fs.readFileSync(path.join(repoDir, "node_modules", "canary-pkg", "index.js"), "utf8").trim(),
      "module.exports = 'ALIVE';"
    );
  } finally {
    closeSwarmDbs();
    fs.rmSync(baseDir, { recursive: true, force: true });
  }
});

test("v1.6 policy validator, Studio payload, and Nerve live switch propagation work end-to-end", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arkbridge-nerve-v16-"));
  fs.writeFileSync(path.join(tmpDir, "package.json"), "{\"name\":\"nerve-v16-demo\"}\n", "utf8");
  let liveCfg = {
    multiAgentMode: "off",
    enabledLocalAgents: ["claude"],
    swarmRequireVerifyGate: true,
    swarmMaxConcurrency: 3
  };
  const nerve = createNerveEngine({
    dataDir: tmpDir,
    getPolicyAnchorLine: () => buildSwarmNerveAnchor(liveCfg)
  });
  try {
    const okPatch = validatePolicyPatch({
      multiAgentMode: "web_native",
      enabledLocalAgents: ["claude", "codex"],
      swarmRequireVerifyGate: true,
      swarmMaxConcurrency: 4
    });
    assert.equal(okPatch.ok, true);
    assert.equal(okPatch.patch.multiAgentMode, "web_native");
    assert.deepEqual(okPatch.patch.enabledLocalAgents, ["claude", "codex"]);

    const badPatch = validatePolicyPatch({
      multiAgentMode: "unlimited_yolo",
      swarmMaxConcurrency: 99
    });
    assert.equal(badPatch.ok, false);
    assert.equal(badPatch.errors.length, 2);

    // Initial project hydration with an existing project anchor injects active off-mode anchor
    nerve.saveProjectAnchor({
      projectRoot: tmpDir,
      rulesText: "保持零回归",
      activeGoal: "测试v1.6"
    });
    const ctx1 = {
      toolName: "fs_read",
      args: { filePath: path.join(tmpDir, "a.js"), _intent: "初次读取" },
      ok: true,
      durationMs: 5,
      result: { content: [{ type: "text", text: "hello" }] }
    };
    nerve.prepareCall(ctx1);
    nerve.processCompletedCall(ctx1);
    assert.match(ctx1.result.content[0].text, /单智能体标准模式/);

    // Flipping switch in Studio + markPolicyDirty() pushes new policy anchor on the very next call!
    liveCfg = { ...liveCfg, multiAgentMode: "web_native" };
    nerve.markPolicyDirty();
    const ctx2 = {
      toolName: "fs_read",
      args: { filePath: path.join(tmpDir, "a.js"), _intent: "切换后读取" },
      ok: true,
      durationMs: 4,
      result: { content: [{ type: "text", text: "world" }] }
    };
    nerve.prepareCall(ctx2);
    nerve.processCompletedCall(ctx2);
    assert.match(ctx2.result.content[0].text, /网页多智能体协同/);

    // Verify live Multi-Agent Wave start -> active Studio payload -> finish & ROI persistence
    assert.equal(getActiveSwarmWave(), null);
    const startedWave = startSwarmWave({
      config: liveCfg,
      title: "开源发布前多维度交叉审查",
      workers: [
        { role: "架构审查", task: "核对微内核与安全边界" },
        { role: "前端走查", task: "检查多视口零溢出与文案纯净度" },
        { role: "发布核验", task: "验证 npm pack 与 server.json 规范" }
      ]
    });
    assert.ok(startedWave?.waveId);
    assert.equal(startedWave.workerCount, 3);
    assert.equal(startedWave.mode, "web_native");

    const payload = buildSwarmStudioPayload({
      config: liveCfg,
      dataDir: tmpDir,
      registry: { claude: { bin: process.execPath } }
    });
    assert.equal(payload.multiAgentMode, "web_native");
    assert.equal(payload.activeWave?.waveId, startedWave.waveId);
    assert.equal(payload.activeWave?.workerCount, 3);
    assert.equal(payload.modes.length, Object.keys(SWARM_MODE_CATALOG).length);
    assert.equal(normalizeSwarmConfig(liveCfg).modeMeta.externalCliLocked, true);

    const endedWave = finishSwarmWave({
      dataDir: tmpDir,
      config: liveCfg,
      waveId: startedWave.waveId,
      issuesCaught: 4,
      verifyPassed: true,
      summary: "3 路子智能体完成开源发布审查"
    });
    assert.equal(endedWave.ok, true);
    assert.equal(endedWave.workerCount, 3);
    assert.equal(endedWave.issuesCaught, 4);
    assert.equal(getActiveSwarmWave(), null);
    const afterPayload = buildSwarmStudioPayload({ config: liveCfg, dataDir: tmpDir, registry: {} });
    assert.equal(afterPayload.activeWave, null);
    assert.equal(afterPayload.roi.totalIssuesCaught, 4);
  } finally {
    nerve.close();
    closeSwarmDbs();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
