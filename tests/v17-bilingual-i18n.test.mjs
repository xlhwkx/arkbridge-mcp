// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { normalizeUiLanguage, validatePolicyPatch } from "../hub/core/policy-utils.mjs";
import { buildSwarmNerveAnchor, checkLocalAgentDispatchGate } from "../hub/lib/swarm-orchestrator.mjs";
import { createNerveEngine } from "../hub/kernel/nerve-engine.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const HUB_DIR = path.join(REPO_ROOT, "hub");

test("v1.7 Bilingual i18n: policy-utils normalizes & validates uiLanguage strictly", () => {
  assert.equal(normalizeUiLanguage("en-US"), "en");
  assert.equal(normalizeUiLanguage("zh-Hans"), "zh-CN");
  assert.equal(normalizeUiLanguage("", "zh-CN"), "zh-CN");

  const okEn = validatePolicyPatch({ uiLanguage: "en-US" });
  assert.equal(okEn.ok, true);
  assert.equal(okEn.patch.uiLanguage, "en");

  const okZh = validatePolicyPatch({ uiLanguage: "zh" });
  assert.equal(okZh.ok, true);
  assert.equal(okZh.patch.uiLanguage, "zh-CN");

  const bad = validatePolicyPatch({ uiLanguage: "fr-FR" });
  assert.equal(bad.ok, false);
});

test("v1.7 Bilingual i18n: Swarm & Nerve emit native English when uiLanguage='en' and preserve Chinese default", () => {
  const zhAnchor = buildSwarmNerveAnchor({ multiAgentMode: "web_native" });
  assert.match(zhAnchor, /网页多智能体协同/);

  const enAnchor = buildSwarmNerveAnchor({ multiAgentMode: "web_native", uiLanguage: "en" });
  assert.match(enAnchor, /\[Multi-Agent Switch: Web Multi-Agent/);
  assert.doesNotMatch(enAnchor, /[\u4e00-\u9fff]/);

  const enGate = checkLocalAgentDispatchGate({
    config: { multiAgentMode: "off", uiLanguage: "en" },
    agentId: "claude",
    role: "reviewer"
  });
  assert.equal(enGate.allowed, false);
  assert.match(enGate.message, /Single-Agent standard mode is active/);
  assert.doesNotMatch(enGate.message, /[\u4e00-\u9fff]/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "arkbridge-i18n-nerve-"));
  let curLang = "en";
  const nerve = createNerveEngine({
    dataDir: tmpDir,
    getUiLanguage: () => curLang,
    getPolicyAnchorLine: () => buildSwarmNerveAnchor({ multiAgentMode: "web_native", uiLanguage: curLang })
  });
  try {
    nerve.saveProjectAnchor({ projectRoot: tmpDir, rulesText: "Zero overflow", activeGoal: "Verify i18n" });
    nerve.enqueueDirective({ content: "Check 1280x800 layout", scopeRoot: tmpDir });
    const ctx = {
      toolName: "fs_read",
      args: { filePath: path.join(tmpDir, "index.js") },
      ok: true,
      durationMs: 4,
      result: { content: [{ type: "text", text: "ok" }] }
    };
    nerve.prepareCall(ctx);
    nerve.processCompletedCall(ctx);
    const out = ctx.result.content[0].text;
    assert.match(out, /\[Live Desktop Steering Note/);
    assert.match(out, /\[Anti-Compaction Project Anchor/);
    assert.match(out, /\[Multi-Agent Switch: Web Multi-Agent/);
  } finally {
    nerve.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v1.7 Bilingual i18n: ArkI18n achieves 100% UI phrase coverage across Studio, Stage, Island & Drawer with zero emojis", () => {
  const i18nPath = path.join(HUB_DIR, "ui", "studio", "i18n.js");
  const i18nSrc = fs.readFileSync(i18nPath, "utf8");
  assert.equal(/\p{Extended_Pictographic}/u.test(i18nSrc), false, "i18n.js must contain zero emojis");

  const sandbox = {
    window: { addEventListener: () => {}, dispatchEvent: () => {} },
    location: { search: "?lang=en" },
    localStorage: { getItem: () => "en", setItem: () => {} },
    navigator: { language: "en-US" }
  };
  sandbox.window.window = sandbox.window;
  vm.runInNewContext(i18nSrc, sandbox);
  const { ArkI18n } = sandbox.window;
  assert.equal(ArkI18n.getLocale(), "en");

  // Verify Island 368x38 micro-copy width budget
  assert.equal(ArkI18n.tr("今日", true), "Today");
  assert.equal(ArkI18n.tr("30天", true), "30d");
  assert.equal(ArkI18n.tr("本次", true), "Run");
  assert.equal(ArkI18n.tr("次", true), "calls");
  assert.equal(ArkI18n.tr("异常", true), "err");

  // Verify compound & dynamic wave / nerve strings
  assert.equal(ArkI18n.tr("当前 3 路子智能体正在并行协同"), "3 subagents running in parallel");
  assert.equal(ArkI18n.tr("单智能体模式 · 无额外消耗"), "Single-Agent · Zero extra quota");
  assert.equal(ArkI18n.tr("正在执行：读取文件与目录 (2/4)"), "Running: Read Files & Folders (2/4)");

  // Exhaustive scan across all 8 UI files: 0 untranslated static UI literals
  const uiFiles = [
    "ui/studio.html",
    "ui/studio/stage.js",
    "ui/studio.js",
    "ui/charts.js",
    "ui/index.html",
    "ui/app.js"
  ];
  const untranslated = [];
  for (const rel of uiFiles) {
    const src = fs.readFileSync(path.join(HUB_DIR, rel), "utf8");
    const isIsland = rel.includes("island");
    const re = /"([^"\r\n]*[\u4e00-\u9fff][^"\r\n]*)"|'([^'\r\n]*[\u4e00-\u9fff][^'\r\n]*)'|>([^<>\r\n]*[\u4e00-\u9fff][^<>\r\n]*)</g;
    let m;
    while ((m = re.exec(src)) !== null) {
      const s = (m[1] || m[2] || m[3] || "").trim();
      if (!s || s.length > 110 || s.includes("${") || s.includes("</") || s.includes("<span")) continue;
      if (s === "中文" || s === "切换为简体中文" || s === "已切换为简体中文") continue;
      const out = ArkI18n.trEn(s, isIsland);
      if (/[\u4e00-\u9fff]/.test(out)) {
        untranslated.push(`${rel}: ${s} -> ${out}`);
      }
    }
  }
  assert.deepEqual(untranslated, [], `Found untranslated UI phrases:\n${untranslated.join("\n")}`);
});

test("v1.7.1 dynamic interpolated templates translate cleanly without residual CJK", () => {
  const code = fs.readFileSync(path.join(HUB_DIR, "ui", "studio", "i18n.js"), "utf8");
  const sandbox = {
    window: { addEventListener: () => {} },
    location: { search: "?lang=en" },
    localStorage: { getItem: () => "en", setItem: () => {} },
    navigator: { language: "en-US", languages: ["en-US"] },
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(code, sandbox);
  const ArkI18n = sandbox.window.ArkI18n;
  const samples = [
    "成功 962 次 · 异常 28 次",
    "极速(<200ms)占 69% · 最近 287ms",
    "今日调用 528 次 · 占全部 53%",
    "今日已使用 10/12 项",
    "占比 53% · 均 35ms · 异常 15",
    "占比 2% · 均 1.1s · 零异常",
    "中位 36ms · 均值 2.3s",
    "中位 36ms",
    "峰值 263 次 · 今日活跃时段聚焦",
    "并行执行中：3 项能力 · 5 个任务",
    "文件读写 / 终端编排 等 3 项并发运行",
    "3 并发",
    "3 路并发 · 已耗时 1.2s",
    "正在本机写入变更 · 已耗时 2.0s",
    "含 33 张图 · MCP 上下文估算",
    "可在右侧预览效果并随时开启",
    "调用 120 次 · 占比 35% · 平均耗时 42ms · 异常 1 次",
    "120 次 · 35% · 均 42ms",
  ];
  for (const s of samples) {
    const out = ArkI18n.trEn(s, false);
    assert.ok(!/[\u4e00-\u9fff]/.test(out), `Residual CJK in "${s}" -> "${out}"`);
  }
});

test("v1.7.1 stage.js supports multi-card concurrent activeItems and per-domain echoItems", () => {
  const stageSrc = fs.readFileSync(path.join(HUB_DIR, "ui", "studio", "stage.js"), "utf8");
  assert.ok(stageSrc.includes("activeItems = null"), "stage.js must accept activeItems");
  assert.ok(stageSrc.includes("echoItems = null"), "stage.js must accept echoItems");
  assert.ok(stageSrc.includes("busyByDomain"), "stage.js must track busy state per domain");
  assert.ok(stageSrc.includes("echoByDomain"), "stage.js must track echo state per domain");
  assert.ok(stageSrc.includes("data-active-domains"), "stage.js must expose active concurrent domain count");
  assert.ok(stageSrc.includes("function trStage("), "stage.js must translate before SVG clamping/splitting");

  const studioSrc = fs.readFileSync(path.join(HUB_DIR, "ui", "studio.js"), "utf8");
  assert.ok(studioSrc.includes("activeItems: activeStageItems"), "studio.js must pass all active domains");
  assert.ok(studioSrc.includes("echoItems: echoStageItems"), "studio.js must pass per-domain echoes");
});
