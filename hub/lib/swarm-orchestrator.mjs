// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
/**
 * v1.6 User-Controlled Multi-Agent Collaboration Switch, Swarm Engine & Empirical ROI Ledger
 *
 * Architectural foundations:
 *  1. User-sovereign 3-tier switch (off / web_native / hybrid_swarm) with hard external-CLI quota lock.
 *  2. High-density Subagent Brief Packet (AST Personalized PageRank skeleton + bounded git diff + immutable intentSpec)
 *     so Gemini Web native subagents collaborate using 0 external CLI quota while shielding parent context noise.
 *  3. PAL-style role separation (scout / reviewer / builder) with automatic dangerous write-flag stripping on read-only roles
 *     and ARKBRIDGE_SWARM_DEPTH=1 anti-recursion lock.
 *  4. Windows-safe external sibling Git Worktree isolation (realpathSync.native + junction-safe unlink before git worktree remove)
 *     paired with OpenHands-style pre-apply verification gate (verifyCommand).
 *  5. Built-in SQLite WAL empirical ROI & verification ledger (swarm-eval.sqlite) for continuous real-world validation.
 */
import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { estimateTextTokens } from "../core/live-telemetry.mjs";
import { buildRepoSkeletonOrPageRankMap } from "./repo-pagerank-map.mjs";

export const ALLOWED_MULTI_AGENT_MODES = new Set(["off", "web_native", "hybrid_swarm"]);
export const ALLOWED_SWARM_ROLES = new Set(["scout", "reviewer", "builder", "architect"]);
export const KNOWN_LOCAL_AGENT_IDS = ["claude", "codex", "agy", "gemini", "opencode", "aider", "cline", "dsh"];

export const SWARM_MODE_CATALOG = Object.freeze({
  off: Object.freeze({
    id: "off",
    title: "单智能体标准模式",
    badge: "默认 · 无额外消耗",
    quotaCostLabel: "仅基础对话消耗 · 不启用额外助手",
    estimatedMultiplier: 1.0,
    externalCliLocked: true,
    webSubagentEnabled: false,
    summary: "由单个智能体直接完成任务，响应速度最快，不会产生任何额外额度消耗。",
    benefits: [
      "响应直接干脆，适合绝大多数日常修改与单步操作",
      "自动锁定本机其他编程助手，不产生任何外部额度消耗"
    ],
    tradeoffs: [],
    bestFor: "日常代码修改、问题排查、桌面与手机操控"
  }),
  web_native: Object.freeze({
    id: "web_native",
    title: "网页多智能体协同",
    badge: "推荐 · 仅用网页额度",
    quotaCostLabel: "不消耗本机其他软件额度 · 约增加 1–2 倍网页对话量",
    estimatedMultiplier: 2.4,
    externalCliLocked: true,
    webSubagentEnabled: true,
    summary: "遇到复杂任务时，自动分出多个网页助手并行查找资料与交叉核对结果，全程只使用当前网页对话额度。",
    benefits: [
      "不花本机其他编程软件一分钱额度，仅使用当前网页会话额度",
      "多助手并行分工与独立复核，显著减少复杂任务的遗漏"
    ],
    tradeoffs: [],
    bestFor: "跨模块分析、多方案对比、全项目检查"
  }),
  hybrid_swarm: Object.freeze({
    id: "hybrid_swarm",
    title: "本机多模型协同",
    badge: "联动本机助手",
    quotaCostLabel: "按下方开启项消耗对应本机助手额度",
    estimatedMultiplier: 3.5,
    externalCliLocked: false,
    webSubagentEnabled: true,
    summary: "联合电脑上已安装的其他编程助手共同审阅或分工处理，发挥不同大模型的互补优势，并在确认无误后再合并改动。",
    benefits: [
      "不同大模型交叉检查同一份修改，更容易发现隐蔽问题",
      "仅调用您在下方主动开启的本机助手，未开启项保持锁定"
    ],
    tradeoffs: [],
    bestFor: "高难度重构、疑难问题会诊、多模型交叉复核"
  })
});

const ENGINE_METADATA = Object.freeze({
  claude: { label: "Claude 编程助手", quotaSource: "使用本机 Claude 账号额度", recommendedRole: "代码审阅与重构" },
  codex: { label: "Codex 编程助手", quotaSource: "使用本机 OpenAI 账号额度", recommendedRole: "逻辑核对与验证" },
  agy: { label: "Antigravity 助手", quotaSource: "使用本机 Antigravity 额度", recommendedRole: "后台长任务协作" },
  gemini: { label: "Gemini 本地助手", quotaSource: "使用本机 Gemini 额度", recommendedRole: "本地批量检索" },
  opencode: { label: "OpenCode 助手", quotaSource: "使用对应配置模型额度", recommendedRole: "辅助代码修改" },
  aider: { label: "Aider 助手", quotaSource: "使用绑定接口额度", recommendedRole: "补丁辅助" },
  cline: { label: "Cline 助手", quotaSource: "使用绑定接口额度", recommendedRole: "脚本辅助" },
  dsh: { label: "自定义本地助手", quotaSource: "使用本地配置额度", recommendedRole: "批处理辅助" }
});

// Flags that bypass write confirmations on local CLIs — MUST be stripped for read-only scout/reviewer roles.
const DANGEROUS_WRITE_FLAGS = new Set([
  "--dangerously-skip-permissions",
  "--yolo",
  "--full-auto",
  "--yes-always",
  "--no-auto-commits"
]);

const dbCache = new Map();
let activeSwarmWave = null;
const SWARM_WAVE_TTL_MS = 240_000;

export function getActiveSwarmWave(now = Date.now()) {
  if (!activeSwarmWave) return null;
  if (now >= activeSwarmWave.expiresAt) {
    activeSwarmWave = null;
    return null;
  }
  return {
    ...activeSwarmWave,
    elapsedMs: Math.max(0, now - activeSwarmWave.startedMs)
  };
}

export function startSwarmWave({
  config = {},
  mode = "",
  title = "",
  workers = []
} = {}) {
  const now = Date.now();
  const norm = normalizeSwarmConfig(config);
  const resolvedMode = mode || (norm.multiAgentMode === "off" ? "web_native" : norm.multiAgentMode);
  const normalizedWorkers = (Array.isArray(workers) && workers.length > 0 ? workers : [{ role: "并行助手", task: title || "协同分析" }])
    .slice(0, 8)
    .map((w, idx) => ({
      id: `w_${idx + 1}`,
      role: String(w?.role || `子智能体 ${idx + 1}`).trim().slice(0, 28),
      task: String(w?.task || title || "并行分析").trim().slice(0, 90),
      status: "running"
    }));
  const cleanTitle = String(title || normalizedWorkers.map((w) => w.role).join(" · ") || "多智能体并行协同").trim().slice(0, 80);
  activeSwarmWave = {
    waveId: `wave_${now.toString(36)}_${crypto.randomBytes(2).toString("hex")}`,
    mode: resolvedMode,
    title: cleanTitle,
    workerCount: normalizedWorkers.length,
    workers: normalizedWorkers,
    startedMs: now,
    expiresAt: now + SWARM_WAVE_TTL_MS
  };
  return getActiveSwarmWave(now);
}

export function finishSwarmWave({
  dataDir = "",
  config = {},
  waveId = "",
  issuesCaught = 0,
  verifyPassed = -1,
  summary = "",
  ok = true
} = {}) {
  const now = Date.now();
  const prev = getActiveSwarmWave(now);
  if (prev && (!waveId || prev.waveId === waveId)) {
    activeSwarmWave = null;
  } else if (!waveId) {
    activeSwarmWave = null;
  }
  const durationMs = prev ? Math.max(1, now - prev.startedMs) : 0;
  const norm = normalizeSwarmConfig(config);
  const resolvedMode = prev?.mode || (norm.multiAgentMode === "off" ? "web_native" : norm.multiAgentMode);
  const workerCount = prev?.workerCount || 1;
  const cleanSummary = String(summary || prev?.title || `已完成 ${workerCount} 路子智能体并行协同`).trim().slice(0, 160);

  let recorded = null;
  if (dataDir) {
    recorded = recordSwarmRun({
      dataDir,
      mode: resolvedMode,
      role: "reviewer",
      engine: resolvedMode === "hybrid_swarm" ? "local_multi_model" : "gemini_web_subagent",
      intentSummary: cleanSummary,
      durationMs,
      issuesCaught: Number(issuesCaught) || 0,
      verifyPassed: typeof verifyPassed === "boolean" ? verifyPassed : Number(verifyPassed ?? -1),
      quotaMultiplier: resolvedMode === "hybrid_swarm" ? 3.5 : 2.4,
      outcome: ok === false ? "failed" : "wave_completed",
      notes: prev ? `${workerCount} 路并行: ${prev.workers.map((w) => w.role).join(" / ")}` : cleanSummary
    });
  }

  return {
    ok: true,
    waveId: prev?.waveId || waveId || "",
    workerCount,
    durationMs,
    summary: cleanSummary,
    issuesCaught: Number(issuesCaught) || 0,
    recorded
  };
}

function ensureSwarmDb(dataDir) {
  const targetDir = dataDir || path.join(process.cwd(), ".arkbridge-data");
  fs.mkdirSync(targetDir, { recursive: true });
  const dbPath = path.join(targetDir, "swarm-eval.sqlite");
  const cached = dbCache.get(dbPath);
  if (cached) return cached;

  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 3000;

    CREATE TABLE IF NOT EXISTS swarm_runs (
      id TEXT PRIMARY KEY,
      created_at INTEGER NOT NULL,
      mode TEXT NOT NULL,
      role TEXT NOT NULL,
      engine TEXT NOT NULL,
      task_id TEXT DEFAULT '',
      intent_summary TEXT DEFAULT '',
      duration_ms INTEGER DEFAULT 0,
      parent_tokens_shielded INTEGER DEFAULT 0,
      worker_tokens_est INTEGER DEFAULT 0,
      quota_multiplier REAL DEFAULT 1.0,
      issues_caught INTEGER DEFAULT 0,
      verify_passed INTEGER DEFAULT -1,
      files_touched INTEGER DEFAULT 0,
      outcome TEXT DEFAULT 'completed',
      notes TEXT DEFAULT ''
    );

    CREATE INDEX IF NOT EXISTS idx_swarm_runs_created ON swarm_runs(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_swarm_runs_mode ON swarm_runs(mode);

    CREATE TABLE IF NOT EXISTS swarm_worktrees (
      id TEXT PRIMARY KEY,
      repo_dir TEXT NOT NULL,
      worktree_path TEXT NOT NULL,
      branch TEXT NOT NULL,
      role TEXT DEFAULT 'builder',
      engine TEXT DEFAULT '',
      task_id TEXT DEFAULT '',
      intent_summary TEXT DEFAULT '',
      status TEXT DEFAULT 'active',
      verify_passed INTEGER DEFAULT -1,
      verify_command TEXT DEFAULT '',
      verify_output TEXT DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_swarm_wt_status ON swarm_worktrees(status, updated_at DESC);
  `);
  dbCache.set(dbPath, db);
  return db;
}

export function normalizeSwarmConfig(rawConfig = {}) {
  const rawMode = String(rawConfig?.multiAgentMode || "off").trim().toLowerCase();
  const multiAgentMode = ALLOWED_MULTI_AGENT_MODES.has(rawMode) ? rawMode : "off";
  const rawEnabled = Array.isArray(rawConfig?.enabledLocalAgents)
    ? rawConfig.enabledLocalAgents
    : ["claude", "codex"];
  const enabledLocalAgents = [...new Set(
    rawEnabled
      .map((x) => String(x || "").trim().toLowerCase())
      .filter((x) => KNOWN_LOCAL_AGENT_IDS.includes(x))
  )];
  const swarmRequireVerifyGate = rawConfig?.swarmRequireVerifyGate !== false;
  const maxConcNum = Number(rawConfig?.swarmMaxConcurrency);
  const swarmMaxConcurrency = Number.isFinite(maxConcNum)
    ? Math.min(Math.max(Math.trunc(maxConcNum), 1), 6)
    : 3;

  return {
    multiAgentMode,
    enabledLocalAgents,
    swarmRequireVerifyGate,
    swarmMaxConcurrency,
    modeMeta: SWARM_MODE_CATALOG[multiAgentMode]
  };
}

const binaryProbeCache = new Map();
const BINARY_PROBE_TTL_MS = 60_000;

function resolveBinaryExists(binOrCmd) {
  if (!binOrCmd) return { installed: false, resolvedPath: "" };
  const candidate = String(binOrCmd).trim();
  if (!candidate) return { installed: false, resolvedPath: "" };
  const now = Date.now();
  const cached = binaryProbeCache.get(candidate);
  if (cached && now - cached.ts < BINARY_PROBE_TTL_MS) {
    return cached.val;
  }
  if (path.isAbsolute(candidate)) {
    const val = fs.existsSync(candidate)
      ? { installed: true, resolvedPath: candidate }
      : { installed: false, resolvedPath: "" };
    binaryProbeCache.set(candidate, { ts: now, val });
    return val;
  }
  const probeCmd = process.platform === "win32" ? "where.exe" : "which";
  try {
    const out = execFileSync(probeCmd, [candidate], {
      encoding: "utf8",
      timeout: 1200,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"]
    });
    const first = String(out || "").split(/\r?\n/).map((l) => l.trim()).find(Boolean) || "";
    const val = first ? { installed: true, resolvedPath: first } : { installed: false, resolvedPath: "" };
    binaryProbeCache.set(candidate, { ts: now, val });
    return val;
  } catch {
    const val = { installed: false, resolvedPath: "" };
    binaryProbeCache.set(candidate, { ts: now, val });
    return val;
  }
}

export function probeLocalSwarmEngines({ registry = {}, config = {} } = {}) {
  const norm = normalizeSwarmConfig(config);
  const enabledSet = new Set(norm.enabledLocalAgents);
  const engines = [];
  for (const id of KNOWN_LOCAL_AGENT_IDS) {
    const reg = registry?.[id] || {};
    const meta = ENGINE_METADATA[id] || { label: id, quotaSource: "本机外部额度", recommendedRole: "通用子智能体" };
    const probe = resolveBinaryExists(reg.bin || reg.command || id);
    const checked = enabledSet.has(id);
    engines.push({
      id,
      label: meta.label,
      quotaSource: meta.quotaSource,
      recommendedRole: meta.recommendedRole,
      installed: probe.installed,
      binPath: probe.resolvedPath,
      checked,
      activeNow: norm.multiAgentMode === "hybrid_swarm" && checked && probe.installed
    });
  }
  return engines;
}

export function buildSwarmNerveAnchor(config = {}) {
  const norm = normalizeSwarmConfig(config);
  const isEn = String(config?.uiLanguage || "").toLowerCase().startsWith("en");
  if (norm.multiAgentMode === "web_native") {
    return isEn
      ? `[Multi-Agent Switch: Web Multi-Agent (0 local external CLI quota)] Call agent_dispatch(action="wave_start", prompt="Topic", workers=[{role,task},...]) before spawning web subagents to light up ArkBridge Studio live status, and call agent_dispatch(action="wave_end", issuesCaught, notes) upon completion; local external CLIs remain locked.`
      : `[多智能体开关: 网页多智能体协同 (0本机外部消耗)] 派发网页子智能体前请先调用 agent_dispatch(action="wave_start", prompt="协同主题", workers=[{role,task},...]) 点亮本地工作台实时状态，汇总完成后调用 agent_dispatch(action="wave_end", issuesCaught, notes) 收尾；本机外部助手保持锁定。`;
  }
  if (norm.multiAgentMode === "hybrid_swarm") {
    if (isEn) {
      const enginesEn = norm.enabledLocalAgents.length > 0 ? norm.enabledLocalAgents.join(",") : "none";
      return `[Multi-Agent Switch: Local Multi-Model (Authorized: ${enginesEn})] Dispatch authorized local coding CLIs via agent_dispatch(role="scout"|"reviewer"|"builder", isolateWorktree=true) for cross-review or isolated builds.`;
    }
    const engines = norm.enabledLocalAgents.length > 0 ? norm.enabledLocalAgents.join(",") : "未勾选助手";
    return `[多智能体开关: 本机多模型协同 (已授权: ${engines})] 可通过 agent_dispatch(role="scout"|"reviewer"|"builder", isolateWorktree=true) 调度本机异构模型协同审阅或隔离构建。`;
  }
  return isEn
    ? `[Multi-Agent Switch: Single-Agent Standard (1x quota)] Extra subagent overhead is disabled and local external CLIs are locked; complete directly in single-agent mode.`
    : `[多智能体开关: 单智能体标准模式 (1×额度)] 用户已关闭额外子智能体开销，本机外部助手已锁定；请直接以单智能体高效完成。`;
}

export function stripDangerousWriteFlags(argsList = []) {
  if (!Array.isArray(argsList)) return [];
  const cleaned = [];
  for (let i = 0; i < argsList.length; i += 1) {
    const token = String(argsList[i] ?? "");
    if (DANGEROUS_WRITE_FLAGS.has(token)) continue;
    // Codex `-a never` / `--ask-for-approval never` bypasses confirmation; convert to read-only safe mode
    if ((token === "-a" || token === "--ask-for-approval") && String(argsList[i + 1] ?? "") === "never") {
      i += 1;
      continue;
    }
    if ((token === "-s" || token === "--sandbox") && String(argsList[i + 1] ?? "") === "danger-full-access") {
      cleaned.push(token, "read-only");
      i += 1;
      continue;
    }
    cleaned.push(token);
  }
  return cleaned;
}

export function wrapPromptWithRoleContract({ prompt, role = "scout", intentSpec = "" }) {
  const cleanRole = ALLOWED_SWARM_ROLES.has(role) ? role : "scout";
  const immutableIntent = String(intentSpec || prompt || "").trim().slice(0, 1200);
  const roleDirective = cleanRole === "reviewer"
    ? [
        "[ROLE: INDEPENDENT READ-ONLY CODE REVIEWER]",
        "- Strictly READ-ONLY: DO NOT modify, create, or delete any files.",
        "- Output structured findings ordered by severity: CRITICAL / HIGH / MEDIUM / LOW.",
        "- Every finding MUST cite exact file path, line range, concrete failure mechanism, and minimal fix."
      ].join("\n")
    : cleanRole === "builder"
      ? [
          "[ROLE: ISOLATED WORKTREE BUILDER]",
          "- Implement the requested changes cleanly within the current isolated worktree.",
          "- Preserve existing architectural invariants and summarize modified files + verification results concisely."
        ].join("\n")
      : [
          "[ROLE: READ-ONLY ARCHITECTURE SCOUT]",
          "- Strictly READ-ONLY: DO NOT edit any files.",
          "- Return a high-density map of exact file paths, symbol names, line numbers, and root-cause evidence (< 600 words)."
        ].join("\n");

  return [
    roleDirective,
    "",
    "[IMMUTABLE_INTENT_SPEC]",
    immutableIntent,
    "[/IMMUTABLE_INTENT_SPEC]",
    "",
    "[SUBAGENT_TASK]",
    String(prompt || "").trim()
  ].join("\n");
}

function captureBoundedGitContext(rootDir, focusFiles = [], maxDiffChars = 3600) {
  try {
    const statusOut = execFileSync("git", ["status", "--short"], {
      cwd: rootDir,
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();

    const diffArgs = ["diff", "--unified=2", "HEAD"];
    if (Array.isArray(focusFiles) && focusFiles.length > 0) {
      diffArgs.push("--", ...focusFiles.slice(0, 12));
    }
    let diffOut = "";
    try {
      diffOut = execFileSync("git", diffArgs, {
        cwd: rootDir,
        encoding: "utf8",
        timeout: 4000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"]
      }).trim();
    } catch {
      diffOut = "";
    }
    const truncatedDiff = diffOut.length > maxDiffChars
      ? `${diffOut.slice(0, maxDiffChars)}\n... [git diff clamped at ${maxDiffChars} chars]`
      : diffOut;
    return {
      isGitRepo: true,
      statusShort: statusOut.slice(0, 1200),
      diffExcerpt: truncatedDiff
    };
  } catch {
    return { isGitRepo: false, statusShort: "", diffExcerpt: "" };
  }
}

const DEFAULT_BRIEF_SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "build", "out", "bin", "obj", ".venv", "venv",
  "__pycache__", ".next", ".nuxt", "target", "coverage", ".idea", ".vs"
]);
const DEFAULT_BRIEF_SKIP_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".svg", ".mp3", ".mp4", ".wav", ".avi", ".mov",
  ".zip", ".tar", ".gz", ".7z", ".rar", ".pdf", ".exe", ".dll", ".so", ".dylib", ".pdb", ".wasm",
  ".sqlite", ".db", ".ttf", ".otf", ".woff", ".woff2", ".eot", ".pyc", ".class", ".jar"
]);
const DEFAULT_BRIEF_SKIP_BASENAMES = new Set([
  "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "Cargo.lock", "poetry.lock", "uv.lock"
]);

function loadBriefCandidateFiles(rootDir, maxFiles = 180, isSensitivePathSafe = null, redact = (s) => s) {
  const loaded = [];
  const stack = [""];
  while (stack.length && loaded.length < maxFiles) {
    const relDir = stack.pop();
    const absDir = relDir ? path.join(rootDir, relDir) : rootDir;
    let entries;
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { continue; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (loaded.length >= maxFiles) break;
      const rel = relDir ? path.posix.join(relDir, ent.name) : ent.name;
      const abs = path.join(absDir, ent.name);
      if (isSensitivePathSafe && isSensitivePathSafe(abs)) continue;
      if (ent.isDirectory()) {
        if (!DEFAULT_BRIEF_SKIP_DIRS.has(ent.name) && !ent.name.endsWith(".arkbridge-worktrees")) {
          stack.push(rel);
        }
        continue;
      }
      if (!ent.isFile() || DEFAULT_BRIEF_SKIP_BASENAMES.has(ent.name)) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (DEFAULT_BRIEF_SKIP_EXTS.has(ext)) continue;
      try {
        const st = fs.statSync(abs);
        if (st.size === 0 || st.size > 192 * 1024) continue;
        const buf = fs.readFileSync(abs);
        if (buf.includes(0)) continue;
        loaded.push({
          rel,
          abs,
          size: st.size,
          mtimeMs: st.mtimeMs,
          raw: redact(buf.toString("utf8"))
        });
      } catch {}
    }
  }
  return loaded;
}

export function closeSwarmDbs() {
  for (const [key, db] of dbCache.entries()) {
    try { db.close(); } catch {}
    dbCache.delete(key);
  }
}

export function buildSubagentBriefPacket({
  rootDir,
  intentSpec = "",
  role = "scout",
  focusFiles = [],
  tokenBudget = 2200,
  includeGitDiff = true,
  isSensitivePathSafe,
  redact = (s) => s,
  dataDir = "",
  config = {},
  recordTelemetry = true
}) {
  const startedAt = Date.now();
  const norm = normalizeSwarmConfig(config);
  const cleanRole = ALLOWED_SWARM_ROLES.has(role) ? role : "scout";
  const loadedFiles = loadBriefCandidateFiles(rootDir, 180, isSensitivePathSafe, redact);
  const skeleton = buildRepoSkeletonOrPageRankMap({
    rootDir,
    files: loadedFiles,
    mode: "pagerank_map",
    focusFiles,
    tokenBudget: Math.min(Math.max(Number(tokenBudget) || 2200, 400), 12000),
    format: "markdown"
  });

  const gitCtx = includeGitDiff ? captureBoundedGitContext(rootDir, focusFiles) : { isGitRepo: false, statusShort: "", diffExcerpt: "" };
  const roleHeader = cleanRole === "reviewer"
    ? "Independent Cross-Verification Brief (emit CRITICAL/HIGH/MEDIUM/LOW with file:line)"
    : cleanRole === "architect"
      ? "Architecture Trade-Off & Threshold Brief"
      : "High-Density Read-Only Scout Brief (return exact file:line symbols & evidence)";

  const sections = [
    `# ArkBridge Subagent Brief Packet (${cleanRole.toUpperCase()})`,
    `Mode: ${norm.modeMeta.title} | Role Goal: ${roleHeader}`,
    ""
  ];
  if (intentSpec) {
    sections.push("## Immutable User Intent Anchor", String(redact(intentSpec)).trim(), "");
  }
  if (Array.isArray(focusFiles) && focusFiles.length > 0) {
    sections.push("## Focus Scope", focusFiles.map((f) => `- ${f}`).join("\n"), "");
  }
  if (gitCtx.isGitRepo && (gitCtx.statusShort || gitCtx.diffExcerpt)) {
    sections.push("## Active Git Working State");
    if (gitCtx.statusShort) sections.push("```text\n" + redact(gitCtx.statusShort) + "\n```");
    if (gitCtx.diffExcerpt) sections.push("### Unified Diff Excerpt\n```diff\n" + redact(gitCtx.diffExcerpt) + "\n```");
    sections.push("");
  }
  sections.push("## Personalized PageRank AST Call Skeleton", skeleton.digest || "");

  const digest = sections.join("\n");
  const briefTokens = estimateTextTokens(digest);
  const rawEstimatedTokens = Math.max(briefTokens, Number(skeleton.rawTokens) || Math.round(loadedFiles.length * 640));
  const parentTokensShielded = Math.max(0, rawEstimatedTokens - briefTokens);
  const savedPct = rawEstimatedTokens > 0 ? Math.round((parentTokensShielded / rawEstimatedTokens) * 1000) / 10 : 0;
  const durationMs = Math.max(1, Date.now() - startedAt);

  let runRecord = null;
  if (recordTelemetry && dataDir) {
    runRecord = recordSwarmRun({
      dataDir,
      mode: norm.multiAgentMode === "off" ? "web_native" : norm.multiAgentMode,
      role: cleanRole,
      engine: "gemini_web_subagent",
      intentSummary: String(intentSpec || focusFiles.join(", ") || path.basename(rootDir)).slice(0, 140),
      durationMs,
      parentTokensShielded,
      workerTokensEst: briefTokens,
      quotaMultiplier: 1.8,
      filesTouched: skeleton.fileCount || loadedFiles.length,
      outcome: "brief_generated",
      notes: `Generated ${briefTokens}-token brief across ${skeleton.fileCount || loadedFiles.length} files (shielded ~${parentTokensShielded} tokens, -${savedPct}%).`
    });
  }

  return {
    ok: true,
    rootDir,
    mode: "subagent_brief",
    swarmMode: norm.multiAgentMode,
    role: cleanRole,
    fileCount: skeleton.fileCount || loadedFiles.length,
    candidateCount: loadedFiles.length,
    totalTokens: briefTokens,
    rawTokens: rawEstimatedTokens,
    rawEstimatedTokens,
    parentTokensShielded,
    savedPct,
    totalChars: digest.length,
    truncated: false,
    runId: runRecord?.id || null,
    digest
  };
}

function resolveCanonicalPath(p) {
  const resolved = path.resolve(String(p || process.cwd()));
  if (!fs.existsSync(resolved)) return resolved;
  try {
    return typeof fs.realpathSync.native === "function"
      ? fs.realpathSync.native(resolved)
      : fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function copyWorktreeIncludeFiles(repoRoot, wtPath) {
  const includeFile = path.join(repoRoot, ".worktreeinclude");
  if (!fs.existsSync(includeFile)) return [];
  const copied = [];
  try {
    const lines = fs.readFileSync(includeFile, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
    for (const rel of lines.slice(0, 25)) {
      if (rel.includes("..") || path.isAbsolute(rel)) continue;
      const src = path.join(repoRoot, rel);
      const dst = path.join(wtPath, rel);
      if (!fs.existsSync(src)) continue;
      const st = fs.statSync(src);
      if (st.isFile() && st.size <= 512 * 1024) {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
        copied.push(rel);
      }
    }
  } catch {}
  return copied;
}

export function createIsolatedWorktree({
  dataDir,
  repoDir,
  role = "builder",
  engine = "local_cli",
  intentSummary = ""
}) {
  const canonicalRepo = resolveCanonicalPath(repoDir);
  const topLevel = execFileSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: canonicalRepo,
    encoding: "utf8",
    timeout: 4000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  }).trim();
  const repoRoot = resolveCanonicalPath(topLevel);
  const repoName = path.basename(repoRoot);
  // External sibling directory ONLY — never nest worktrees inside the main repo tree!
  const externalContainer = path.join(path.dirname(repoRoot), `${repoName}.arkbridge-worktrees`);
  fs.mkdirSync(externalContainer, { recursive: true });

  const shortId = `${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
  const worktreeId = `wt_${shortId}`;
  const branch = `arkbridge/${shortId}`;
  const wtPath = path.join(externalContainer, worktreeId);

  execFileSync("git", ["worktree", "add", "-b", branch, wtPath, "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 15000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  });

  // Link shared node_modules as a directory junction on Windows so verification tests run fast with 0 disk bloat
  let linkedNodeModules = false;
  const srcModules = path.join(repoRoot, "node_modules");
  const dstModules = path.join(wtPath, "node_modules");
  if (fs.existsSync(srcModules) && !fs.existsSync(dstModules)) {
    try {
      fs.symlinkSync(srcModules, dstModules, process.platform === "win32" ? "junction" : "dir");
      linkedNodeModules = true;
    } catch {}
  }

  const copiedIncludes = copyWorktreeIncludeFiles(repoRoot, wtPath);
  const now = Date.now();
  if (dataDir) {
    const db = ensureSwarmDb(dataDir);
    db.prepare(`
      INSERT INTO swarm_worktrees (
        id, repo_dir, worktree_path, branch, role, engine, intent_summary, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
    `).run(worktreeId, repoRoot, wtPath, branch, role, engine, String(intentSummary || "").slice(0, 160), now, now);
  }

  return {
    ok: true,
    worktreeId,
    repoDir: repoRoot,
    worktreePath: wtPath,
    branch,
    linkedNodeModules,
    copiedIncludes
  };
}

function safelyUnlinkWorktreeJunctions(wtPath) {
  if (!wtPath || !fs.existsSync(wtPath)) return;
  for (const candidate of ["node_modules", ".venv", "venv"]) {
    const target = path.join(wtPath, candidate);
    try {
      const lst = fs.lstatSync(target);
      if (lst.isSymbolicLink()) {
        // Unlink the reparse point / junction itself BEFORE git worktree remove touches the tree!
        fs.unlinkSync(target);
      }
    } catch {}
  }
}

export function verifyAndApplyWorktree({
  dataDir,
  worktreeId,
  verifyCommand = "",
  applyChanges = false,
  requireVerifyGate = true
}) {
  const db = ensureSwarmDb(dataDir);
  const row = db.prepare(`SELECT * FROM swarm_worktrees WHERE id = ?`).get(String(worktreeId || ""));
  if (!row) {
    throw new Error(`Worktree "${worktreeId}" not found in swarm ledger.`);
  }
  if (!fs.existsSync(row.worktree_path)) {
    throw new Error(`Worktree directory no longer exists on disk: ${row.worktree_path}`);
  }

  const statusLines = execFileSync("git", ["status", "--porcelain"], {
    cwd: row.worktree_path,
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true
  }).split(/\r?\n/).filter(Boolean);

  let verifyPassed = row.verify_passed;
  let verifyOutput = row.verify_output || "";
  const cmdToRun = String(verifyCommand || row.verify_command || "").trim();

  if (cmdToRun) {
    const started = Date.now();
    const res = spawnSync(cmdToRun, {
      shell: true,
      cwd: row.worktree_path,
      encoding: "utf8",
      timeout: 45000,
      windowsHide: true,
      env: { ...process.env, CI: "1", ARKBRIDGE_SWARM_DEPTH: "1" }
    });
    const combined = `${res.stdout || ""}\n${res.stderr || ""}`.trim().slice(-2400);
    verifyPassed = res.status === 0 ? 1 : 0;
    verifyOutput = `[exit=${res.status ?? -1} in ${Date.now() - started}ms] ${combined}`;
  } else if (applyChanges && requireVerifyGate) {
    verifyPassed = 0;
    verifyOutput = "合并门禁拦截：当前已开启「合并前强制验证门禁」，请提供 verifyCommand（例如 npm test）验证通过后再合并。";
  }

  let appliedFiles = [];
  let newStatus = row.status;

  if (applyChanges) {
    if (requireVerifyGate && verifyPassed !== 1) {
      db.prepare(`
        UPDATE swarm_worktrees
        SET verify_passed = ?, verify_command = ?, verify_output = ?, updated_at = ?
        WHERE id = ?
      `).run(verifyPassed, cmdToRun, verifyOutput, Date.now(), row.id);
      return {
        ok: false,
        blockedByVerifyGate: true,
        worktreeId: row.id,
        verifyPassed: false,
        verifyOutput,
        changedFilesCount: statusLines.length,
        message: verifyOutput || "Verification gate failed; main workspace left untouched."
      };
    }

    // Apply tracked diff via git diff HEAD -> git apply --3way, plus copy untracked files safely
    const patchText = execFileSync("git", ["diff", "--binary", "HEAD"], {
      cwd: row.worktree_path,
      encoding: "utf8",
      timeout: 10000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true
    });
    if (patchText.trim()) {
      const patchFile = path.join(path.dirname(row.worktree_path), `${row.id}.patch`);
      fs.writeFileSync(patchFile, patchText, "utf8");
      try {
        execFileSync("git", ["apply", "--whitespace=nowarn", patchFile], {
          cwd: row.repo_dir,
          encoding: "utf8",
          timeout: 10000,
          windowsHide: true
        });
      } finally {
        try { fs.unlinkSync(patchFile); } catch {}
      }
    }

    for (const line of statusLines) {
      const code = line.slice(0, 2);
      const relFile = line.slice(3).trim().replace(/^"|"$/g, "");
      if (!relFile || relFile === "node_modules" || relFile.startsWith("node_modules/")) continue;
      appliedFiles.push(relFile);
      if (code === "??") {
        const src = path.join(row.worktree_path, relFile);
        const dst = path.join(row.repo_dir, relFile);
        if (fs.existsSync(src) && fs.statSync(src).isFile()) {
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.copyFileSync(src, dst);
        }
      }
    }
    newStatus = "applied";
  }

  db.prepare(`
    UPDATE swarm_worktrees
    SET status = ?, verify_passed = ?, verify_command = ?, verify_output = ?, updated_at = ?
    WHERE id = ?
  `).run(newStatus, verifyPassed, cmdToRun, verifyOutput, Date.now(), row.id);

  return {
    ok: true,
    worktreeId: row.id,
    status: newStatus,
    verifyPassed: verifyPassed === 1 ? true : (verifyPassed === 0 ? false : null),
    verifyOutput,
    changedFilesCount: statusLines.length,
    appliedFiles
  };
}

export function removeIsolatedWorktree({ dataDir, worktreeId }) {
  const db = ensureSwarmDb(dataDir);
  const row = db.prepare(`SELECT * FROM swarm_worktrees WHERE id = ?`).get(String(worktreeId || ""));
  if (!row) {
    throw new Error(`Worktree "${worktreeId}" not found.`);
  }

  safelyUnlinkWorktreeJunctions(row.worktree_path);

  if (fs.existsSync(row.worktree_path)) {
    try {
      execFileSync("git", ["worktree", "remove", "--force", row.worktree_path], {
        cwd: row.repo_dir,
        encoding: "utf8",
        timeout: 12000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch {
      fs.rmSync(row.worktree_path, { recursive: true, force: true });
    }
  }
  try {
    execFileSync("git", ["worktree", "prune"], {
      cwd: row.repo_dir,
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"]
    });
    execFileSync("git", ["branch", "-D", row.branch], {
      cwd: row.repo_dir,
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"]
    });
  } catch {}

  db.prepare(`UPDATE swarm_worktrees SET status = 'removed', updated_at = ? WHERE id = ?`).run(Date.now(), row.id);
  return { ok: true, worktreeId: row.id, status: "removed" };
}

export function listSwarmWorktrees({ dataDir, includeRemoved = false, limit = 25 } = {}) {
  const db = ensureSwarmDb(dataDir);
  const sql = includeRemoved
    ? `SELECT * FROM swarm_worktrees ORDER BY updated_at DESC LIMIT ?`
    : `SELECT * FROM swarm_worktrees WHERE status != 'removed' ORDER BY updated_at DESC LIMIT ?`;
  return db.prepare(sql).all(Math.min(Math.max(Number(limit) || 25, 1), 100));
}

export function checkLocalAgentDispatchGate({
  config = {},
  agentId = "",
  role = "scout",
  swarmDepth = Number(process.env.ARKBRIDGE_SWARM_DEPTH || 0)
}) {
  const isEn = String(config?.uiLanguage || "").toLowerCase().startsWith("en");
  if (swarmDepth >= 1) {
    return {
      allowed: false,
      code: "SWARM_RECURSION_LOCKED",
      message: isEn
        ? "Nested subagent recursion blocked (ARKBRIDGE_SWARM_DEPTH >= 1): subagents cannot spawn child subagents."
        : "已拦截嵌套子智能体递归派生（ARKBRIDGE_SWARM_DEPTH >= 1）：子智能体严禁再次派生下一层子智能体，防止额度失控。"
    };
  }

  const norm = normalizeSwarmConfig(config);
  const cleanAgent = String(agentId || "").trim().toLowerCase();

  if (norm.multiAgentMode !== "hybrid_swarm") {
    const guidance = isEn
      ? (norm.multiAgentMode === "web_native"
          ? "Web Multi-Agent mode is active (0 local external CLI quota): use repo_pack(mode=\"subagent_brief\") with web-native subagents instead of local CLIs."
          : "Single-Agent standard mode is active (1x quota): complete directly in single-agent mode, or enable Local Multi-Model in ArkBridge Studio (Capabilities -> Multi-Agent).")
      : (norm.multiAgentMode === "web_native"
          ? "当前用户选择了「纯网页额度多脑协同」（零本机外部消耗）：请调用 repo_pack(mode=\"subagent_brief\") 生成高密度切片简报，并使用 Gemini 网页端自身子智能体协同，不消耗本机其他大模型额度。"
          : "当前用户选择了「单智能体标准模式」（1× 额度）：请直接以单智能体结合高保真 ACI 完成任务；如需启用本机多模型蜂群，可由用户在 ArkBridge 工作台「能力库 -> 多智能体协同」中打开开关。");
    return {
      allowed: false,
      code: "EXTERNAL_CLI_QUOTA_LOCKED",
      multiAgentMode: norm.multiAgentMode,
      message: isEn
        ? `[Multi-Agent Quota Gate blocked local CLI: ${cleanAgent || "local_agent"}] ${guidance}`
        : `[多智能体额度门禁已拦截本机 CLI: ${cleanAgent || "local_agent"}] ${guidance}`
    };
  }

  if (cleanAgent && !norm.enabledLocalAgents.includes(cleanAgent)) {
    const allowedList = norm.enabledLocalAgents.length > 0 ? norm.enabledLocalAgents.join(", ") : (isEn ? "none" : "无");
    return {
      allowed: false,
      code: "AGENT_ENGINE_NOT_ENABLED",
      multiAgentMode: norm.multiAgentMode,
      enabledLocalAgents: norm.enabledLocalAgents,
      message: isEn
        ? `[Local CLI Not Authorized] "${cleanAgent}" is not enabled in Multi-Agent settings (authorized: ${allowedList}).`
        : `[本机引擎未勾选] 用户尚未在「多智能体协同」开关中授权启用 "${cleanAgent}"（当前已授权引擎: ${allowedList}）。请改用已授权引擎或由用户在工作台勾选后再调用。`
    };
  }

  const cleanRole = ALLOWED_SWARM_ROLES.has(role) ? role : "scout";
  return {
    allowed: true,
    multiAgentMode: norm.multiAgentMode,
    role: cleanRole,
    readOnlyRole: cleanRole === "scout" || cleanRole === "reviewer",
    requireVerifyGate: norm.swarmRequireVerifyGate
  };
}

export function recordSwarmRun({
  dataDir,
  id,
  mode = "web_native",
  role = "scout",
  engine = "gemini_web_subagent",
  taskId = "",
  intentSummary = "",
  durationMs = 0,
  parentTokensShielded = 0,
  workerTokensEst = 0,
  quotaMultiplier = 1.0,
  issuesCaught = 0,
  verifyPassed = -1,
  filesTouched = 0,
  outcome = "completed",
  notes = ""
}) {
  const db = ensureSwarmDb(dataDir);
  const runId = id || `sw_${Date.now().toString(36)}_${crypto.randomBytes(2).toString("hex")}`;
  const createdAt = Date.now();
  const normalizedVerify = typeof verifyPassed === "boolean" ? (verifyPassed ? 1 : 0) : Number(verifyPassed ?? -1);
  db.prepare(`
    INSERT OR REPLACE INTO swarm_runs (
      id, created_at, mode, role, engine, task_id, intent_summary,
      duration_ms, parent_tokens_shielded, worker_tokens_est, quota_multiplier,
      issues_caught, verify_passed, files_touched, outcome, notes
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    runId,
    createdAt,
    String(mode || "web_native"),
    String(role || "scout"),
    String(engine || "gemini_web_subagent"),
    String(taskId || ""),
    String(intentSummary || "").slice(0, 180),
    Math.max(0, Math.trunc(Number(durationMs) || 0)),
    Math.max(0, Math.trunc(Number(parentTokensShielded) || 0)),
    Math.max(0, Math.trunc(Number(workerTokensEst) || 0)),
    Number.isFinite(Number(quotaMultiplier)) ? Number(quotaMultiplier) : 1.0,
    Math.max(0, Math.trunc(Number(issuesCaught) || 0)),
    Number.isFinite(normalizedVerify) ? Math.trunc(normalizedVerify) : -1,
    Math.max(0, Math.trunc(Number(filesTouched) || 0)),
    String(outcome || "completed"),
    String(notes || "").slice(0, 500)
  );
  return { id: runId, createdAt };
}

export function getSwarmRoiReport({ dataDir, limit = 20 } = {}) {
  const db = ensureSwarmDb(dataDir);
  const totals = db.prepare(`
    SELECT
      COUNT(*) AS totalRuns,
      COALESCE(SUM(parent_tokens_shielded), 0) AS totalParentTokensShielded,
      COALESCE(SUM(worker_tokens_est), 0) AS totalWorkerTokensEst,
      COALESCE(SUM(issues_caught), 0) AS totalIssuesCaught,
      COALESCE(ROUND(AVG(NULLIF(duration_ms, 0)), 0), 0) AS avgDurationMs,
      COALESCE(ROUND(AVG(quota_multiplier), 2), 1.0) AS avgQuotaMultiplier,
      SUM(CASE WHEN verify_passed IN (0, 1) THEN 1 ELSE 0 END) AS verifyGateTotal,
      SUM(CASE WHEN verify_passed = 1 THEN 1 ELSE 0 END) AS verifyGatePassed
    FROM swarm_runs
  `).get() || {};

  const byModeRows = db.prepare(`
    SELECT
      mode,
      COUNT(*) AS runs,
      COALESCE(SUM(parent_tokens_shielded), 0) AS shieldedTokens,
      COALESCE(SUM(worker_tokens_est), 0) AS workerTokens,
      COALESCE(SUM(issues_caught), 0) AS issuesCaught,
      COALESCE(ROUND(AVG(quota_multiplier), 2), 1.0) AS avgMultiplier
    FROM swarm_runs
    GROUP BY mode
  `).all();

  const recentRuns = db.prepare(`
    SELECT
      id, created_at AS createdAt, mode, role, engine, task_id AS taskId,
      intent_summary AS intentSummary, duration_ms AS durationMs,
      parent_tokens_shielded AS parentTokensShielded,
      worker_tokens_est AS workerTokensEst,
      quota_multiplier AS quotaMultiplier,
      issues_caught AS issuesCaught,
      verify_passed AS verifyPassed,
      files_touched AS filesTouched,
      outcome, notes
    FROM swarm_runs
    ORDER BY created_at DESC
    LIMIT ?
  `).all(Math.min(Math.max(Number(limit) || 20, 1), 100));

  const totalRuns = Number(totals.totalRuns || 0);
  const shielded = Number(totals.totalParentTokensShielded || 0);
  const workerTok = Number(totals.totalWorkerTokensEst || 0);
  const rawCombined = shielded + workerTok;
  const contextShieldRatioPct = rawCombined > 0 ? Math.round((shielded / rawCombined) * 1000) / 10 : 0;
  const verifyTotal = Number(totals.verifyGateTotal || 0);
  const verifyPassed = Number(totals.verifyGatePassed || 0);
  const verifyPassRatePct = verifyTotal > 0 ? Math.round((verifyPassed / verifyTotal) * 1000) / 10 : null;
  const issuesCaught = Number(totals.totalIssuesCaught || 0);

  let empiricalVerdict = "尚无多智能体实测样本：开启「纯网页额度多脑协同」或「本机异构多模型蜂群」执行复杂任务后，此处将持续累积真实信噪比与捉虫收益账本。";
  if (totalRuns > 0) {
    empiricalVerdict = `累计实测 ${totalRuns} 次协同：共为主会话屏蔽约 ${shielded.toLocaleString()} Token 搜索噪音（主上下文减负 ${contextShieldRatioPct}%），交叉审阅累计捕获 ${issuesCaught} 项缺陷${verifyPassRatePct !== null ? `，沙箱门禁通过率 ${verifyPassRatePct}%` : ""}。`;
  }

  return {
    totalRuns,
    totalParentTokensShielded: shielded,
    totalWorkerTokensEst: workerTok,
    contextShieldRatioPct,
    totalIssuesCaught: issuesCaught,
    avgDurationMs: Number(totals.avgDurationMs || 0),
    avgQuotaMultiplier: Number(totals.avgQuotaMultiplier || 1.0),
    verifyGateTotal: verifyTotal,
    verifyGatePassed: verifyPassed,
    verifyPassRatePct,
    byMode: byModeRows,
    empiricalVerdict,
    recentRuns
  };
}

export function buildSwarmStudioPayload({ config = {}, dataDir = "", registry = {} } = {}) {
  const norm = normalizeSwarmConfig(config);
  const engines = probeLocalSwarmEngines({ registry, config });
  const roi = getSwarmRoiReport({ dataDir, limit: 15 });
  const worktrees = listSwarmWorktrees({ dataDir, includeRemoved: false, limit: 12 });
  return {
    multiAgentMode: norm.multiAgentMode,
    enabledLocalAgents: norm.enabledLocalAgents,
    swarmRequireVerifyGate: norm.swarmRequireVerifyGate,
    swarmMaxConcurrency: norm.swarmMaxConcurrency,
    activeModeMeta: norm.modeMeta,
    activeWave: getActiveSwarmWave(),
    modes: Object.values(SWARM_MODE_CATALOG),
    engines,
    worktrees,
    roi
  };
}
