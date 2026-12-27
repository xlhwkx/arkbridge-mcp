// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

test("v1.2 UI Quality Gate: zero internal jargon, SVG dual-layer clip & truncation, session wake hint, and multi-monitor DPI self-heal", () => {
  const stageJs = fs.readFileSync(path.join(repoRoot, "hub/ui/studio/stage.js"), "utf8");
  const studioJs = fs.readFileSync(path.join(repoRoot, "hub/ui/studio.js"), "utf8");
  const studioCss = fs.readFileSync(path.join(repoRoot, "hub/ui/studio.css"), "utf8");
  const studioHtml = fs.readFileSync(path.join(repoRoot, "hub/ui/studio.html"), "utf8");
  const studioFormCs = fs.readFileSync(path.join(repoRoot, "hub/native/hub-panel/StudioWindowForm.cs"), "utf8");

  // 1. Strict Zero Internal / VFX Jargon Gate across user-facing templates & strings
  const bannedTerms = [
    "特效引擎",
    "12 重场景动效",
    "对数光谱",
    "蓝绿零停机",
    "微内核守护服务",
    "全链路中间件",
    "联邦目录",
    "零知识保险箱"
  ];
  for (const term of bannedTerms) {
    assert.ok(!studioJs.includes(term), `studio.js must not expose internal jargon: ${term}`);
    assert.ok(!stageJs.includes(term), `stage.js must not expose internal jargon: ${term}`);
    assert.ok(!studioHtml.includes(term), `studio.html must not expose internal jargon: ${term}`);
    assert.ok(!studioFormCs.includes(term), `StudioWindowForm.cs must not expose internal jargon: ${term}`);
  }

  // 2. Execute StudioStage in isolated sandbox and verify fitSvgPodText & fmtCompactCount bounds
  const sandbox = { window: {} };
  vm.createContext(sandbox);
  vm.runInContext(stageJs, sandbox);
  const Stage = sandbox.window.StudioStage;
  assert.ok(Stage && typeof Stage.fitSvgPodText === "function" && typeof Stage.splitSvgPodLines === "function", "StudioStage must export fitSvgPodText and splitSvgPodLines");
  assert.ok(typeof Stage.fmtCompactCount === "function", "StudioStage must export fmtCompactCount");
  assert.ok(stageJs.includes('viewBox="0 0 1200 492"') && stageJs.includes("const podH = 144;") && stageJs.includes('id="arkPodSubClip"') && stageJs.includes("data-pod-meta3"), "Stage must use enlarged 224x144 3-line detail pods inside 1200x492 constellation canvas");
  const [l1, l2] = Stage.splitSvgPodLines("按行或符号精准读取源码，支持原子级多文件批改与 PDF、Office 文档解析", 18.8, 2);
  assert.ok(l1.length >= 15 && l2.length >= 8 && !l2.endsWith("…"), "splitSvgPodLines must display full module capabilities across 2 lines with zero truncation");

  const shortTxt = Stage.fitSvgPodText("读取源码与目录", 12.6);
  assert.equal(shortTxt, "读取源码与目录", "Short CJK descriptions must not be truncated");

  const longCjk = Stage.fitSvgPodText("正在执行一段超长四十八字意图压力测试检验容器是否还会出现任何文字溢出边界的严重问题", 12.6);
  assert.ok(longCjk.endsWith("…"), "Long CJK intent must terminate with clean ellipsis");
  assert.ok(Array.from(longCjk).length <= 13, `Truncated CJK length (${Array.from(longCjk).length}) must stay <= 13 chars to fit 144px pod clip`);

  const longPath = Stage.fitSvgPodText("C:\\workspace\\arkbridge-mcp\\hub\\ui\\studio\\stage.js", 12.6);
  assert.ok(longPath.endsWith("…") && longPath.length <= 24, "Long ASCII file path must truncate within pod visual budget");

  assert.equal(Stage.fmtCompactCount(980), "980");
  assert.equal(Stage.fmtCompactCount(12500), "1.3万");
  assert.equal(Stage.fmtCompactCount(128456), "13万");

  // 3. CSS & Active Session Radar Guardrails
  assert.ok(studioJs.includes("renderSessionRadar") && studioJs.includes("活跃会话雷达") && studioJs.includes("round_done") && studioJs.includes("task_done"), "Overview right rail must surface Active Session Radar with distinct round_done and task_done states");
  assert.ok(studioCss.includes(".wake-hint-row") && studioCss.includes(".nerve-tag.tone-green"), "studio.css must style session wake-up hint row with overflow protection");
  assert.ok(studioCss.includes("clamp(388px, 31.5vw, 496px)") && studioCss.includes(".log-tool-tag") && studioCss.includes(".anchor-file-chip") && studioCss.includes(".log-detail-box"), "Overview right execution stream must use widened proportional column and structured 3-tier detail cards");
  assert.ok(/\.log-item\s*\{[^}]*flex:\s*0\s+0\s+auto/s.test(studioCss) && studioCss.includes("flex-shrink: 0;"), "Vertical flex scroll cards (.log-item, .rank-row, .env-check-row) must enforce flex-shrink: 0 so overflow: hidden never collapses card height");
  assert.ok(studioJs.includes("formatRelativeTarget("), "Overview execution stream must display project-relative file paths");
  assert.ok(studioCss.includes("overflow-wrap: anywhere"), "studio.css must enforce anywhere token wrapping for unspaced paths/domains");

  // 4. Native Desktop Multi-Monitor & Per-Monitor V2 DPI Self-Healing Guardrails
  assert.ok(studioFormCs.includes("TryClampToActiveMonitor") && studioFormCs.includes("DisplaySettingsChanged") && studioFormCs.includes("DpiChanged"), "StudioWindowForm.cs must clamp off-screen bounds and self-heal on monitor unplug or DPI change");
});
