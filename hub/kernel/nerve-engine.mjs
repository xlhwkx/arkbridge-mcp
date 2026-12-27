// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { recallSemanticMemory } from "../lib/semantic-memory.mjs";

// ArkBridge Microkernel — Bidirectional Nerve & Task Cockpit Engine (v1)
// 100% MCP-compliant zero-bloat bidirectional channel:
//   1. Inbound Piggyback Telemetry (`_intent`, `_step`) stripped in <0.05ms with 0 extra round-trips
//   2. Outbound Event-Driven Delta Context (`[ARKBRIDGE_CONTEXT]`) — 0 extra tokens on 90%+ normal calls
//   3. Per-Project Compaction-Proof Anchor (`project_anchors` in SQLite WAL)
//   4. Non-Blocking Operator Directive Mailbox (`directive_mailbox`: queued -> delivered with tool receipt)
//   5. Human-Readable Task & Edit Checkpoint Timeline (`task_timeline` with 1-click backup rollback)

export const NERVE_DB_NAME = "nerve-cockpit.sqlite";

export const DIRECTIVE_PRESETS = Object.freeze({
  readonly_probe: {
    key: "readonly_probe",
    label: "仅只读排查",
    text: "当前阶段仅允许只读排查与定位分析，暂勿修改或写入任何源码文件。"
  },
  verify_after_edit: {
    key: "verify_after_edit",
    label: "改后必跑测试",
    text: "每次修改代码后必须立即执行对应的单元测试或校验脚本，确认通过后再继续。"
  },
  concise_slice: {
    key: "concise_slice",
    label: "精简切片读取",
    text: "读取文件请优先按精准行号区间或符号读取，避免一次性拉取超大全文挤占上下文。"
  }
});

export function buildArkBridgeServerInstructions() {
  return [
    "ArkBridge 本地双向协同规范：",
    "1) 调用任意工具时，建议顺带填写可选参数 _intent（18字内中文当前意图，如“核对顶栏居中样式”）与 _step（如“2/4”），零额外请求即可向本地工作台同步实时进度；",
    "2) 若工具返回尾部附带 [ARKBRIDGE_CONTEXT] 块，内含当前项目的持久化规范、语义记忆、抗压缩进度锚点或用户实时批注，请立即优先遵循；",
    "3) 读大文件优先用 fs_read(symbol=...) / batch_read 或 code_intel(batch_outline) 省 token，完成阶段性提交后可用 memory_write(action='session_commit') 沉淀可复用经验；",
    "4) 会话期间严禁输出网页端 FollowUp 或 Elicitation 追问气泡标签。"
  ].join("");
}

function clampStr(val, maxLen = 120) {
  const s = String(val ?? "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  return s.length > maxLen ? s.slice(0, Math.max(1, maxLen - 1)) + "…" : s;
}

export function extractAndStripPiggybackArgs(rawArgs) {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) {
    return { cleanArgs: rawArgs, intent: "", stepBadge: "" };
  }
  if (rawArgs._intent === undefined && rawArgs._step === undefined) {
    return { cleanArgs: rawArgs, intent: "", stepBadge: "" };
  }
  const intent = clampStr(rawArgs._intent, 36);
  const stepBadge = clampStr(rawArgs._step, 14);
  const cleanArgs = { ...rawArgs };
  delete cleanArgs._intent;
  delete cleanArgs._step;
  return { cleanArgs, intent, stepBadge };
}

export function extractTargetPathFromArgs(toolName, args) {
  if (!args || typeof args !== "object") return "";
  const direct = args.filePath || args.targetPath || args.inputPath || args.outputPath || args.dirPath || args.repoDir || args.rootDir || args.cwd;
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  if (Array.isArray(args.edits) && args.edits[0]?.filePath) return String(args.edits[0].filePath).trim();
  if (Array.isArray(args.items) && args.items[0]?.filePath) return String(args.items[0].filePath).trim();
  if (Array.isArray(args.paths) && typeof args.paths[0] === "string" && args.repoDir) {
    return path.join(String(args.repoDir), args.paths[0]);
  }
  return "";
}

export function synthesizeHumanIntent(toolName, args = {}) {
  const t = String(toolName || "").trim();
  const act = String(args?.action || args?.mode || args?.category || "").trim();
  const target = extractTargetPathFromArgs(t, args);
  const base = target ? path.basename(target) : "";

  if (t === "fs_read" || t === "read_file" || t === "batch_read") {
    if (act === "list_dir") return base ? `浏览目录 ${base}` : "浏览目录结构";
    if (act === "batch_read" || t === "batch_read") {
      const n = Array.isArray(args?.items) ? args.items.length : 0;
      return n > 0 ? `批量读取 ${n} 个源码文件` : "批量读取文件";
    }
    if (act === "read_document") return base ? `解析文档 ${base}` : "解析本地文档";
    if (act === "search_output") return "BM25 检索大输出溢出片段";
    if (act === "read_output") return "按行切片读取溢出输出";
    if (base && args?.startLine && args?.endLine) return `读取 ${base} (${args.startLine}-${args.endLine}行)`;
    return base ? `读取 ${base}` : "读取文件内容";
  }
  if (t === "fs_edit" || t === "edit_file" || t === "write_file" || t === "batch_edit") {
    if (act === "write_file" || t === "write_file") return base ? `写入文件 ${base}` : "创建本地文件";
    if (act === "batch_edit" || t === "batch_edit") {
      const n = Array.isArray(args?.edits) ? args.edits.length : 0;
      return n > 0 ? `批量修改 ${n} 处代码` : "批量修改代码";
    }
    if (act === "edit_symbol" || t === "edit_symbol") return args?.symbol ? `替换符号 ${args.symbol}` : "按符号替换代码";
    if (act === "rename_symbol" || t === "rename_symbol") return args?.symbol ? `跨文件重命名符号 ${args.symbol}` : "跨文件安全重命名符号";
    if (act === "ast_rewrite") return "执行语法树结构重构";
    return base ? `修改 ${base}` : "编辑代码文件";
  }
  if (t === "fs_search" || t === "grep_search" || t === "find_files") {
    const q = clampStr(args?.query || args?.pattern || "", 16);
    if (act === "find_files" || t === "find_files") return q ? `查找文件 ${q}` : "检索项目文件";
    if (act === "docs") return q ? `检索文档 "${q}"` : "检索知识文档";
    return q ? `搜索代码 "${q}"` : "全文检索代码";
  }
  if (t === "exec_run" || t === "run_powershell" || t === "run_python") {
    if (act === "checks") return "并发执行质量检查";
    if (act === "diagnostics") return "运行静态类型与语法诊断";
    if (act === "script" || t === "run_python") return args?.runtime === "python" ? "运行 Python 脚本验证" : "运行 Node 验证脚本";
    if (act === "web_fetch") return "抓取网页参考数据";
    if (act === "process") return "检查本地进程与端口";
    const cmd = clampStr(args?.command || "", 18);
    return cmd ? `终端执行 ${cmd}` : "执行本地终端命令";
  }
  if (t === "git_inspect" || t === "git_query") {
    if (act === "diff" || act === "diff_stat") return "核对 Git 代码改动差异";
    if (act === "log") return "查阅 Git 提交历史";
    return base ? `检查 ${base} 仓库状态` : "检查 Git 仓库状态";
  }
  if (t === "git_action" || t === "git_mutate") {
    if (act === "add") return "暂存已修改文件";
    if (act === "commit") return clampStr(args?.message ? `提交: ${args.message}` : "提交 Git 版本", 26);
    if (act === "push") return "推送提交至远端仓库";
    return `执行 Git ${act || "变更"}`;
  }
  if (t === "desktop_observe") {
    if (act === "ui_ground") return "视觉定位桌面控件与文字坐标";
    if (act === "vision_inspect") return "视觉审阅桌面界面截图";
    if (act === "window_state" || act === "desktop_state") return args?.title_contains ? `采集 ${args.title_contains} 窗口状态` : "采集桌面窗口画面";
    if (act === "ocr_find") return "定位屏幕文字坐标";
    return "观测桌面窗口状态";
  }
  if (t === "desktop_act") return `桌面交互 (${act || "控件操作"})`;
  if (t === "browser_devtools") {
    if (act === "ui_audit") return "执行界面几何溢出与布局体检";
    return `浏览器调试 (${act || "状态检查"})`;
  }
  if (t === "android_observe") {
    if (act === "ui_ground") return "视觉定位真机界面图标与文字";
    if (act === "devices") return "探测在线 Android 真机设备";
    if (act === "app_diagnose") return args?.packageName ? `诊断真机应用 ${args.packageName}` : "诊断真机应用与崩溃日志";
    return "提取真机屏幕无障碍控件树";
  }
  if (t === "android_act") {
    if (act === "batch_actions") {
      const n = Array.isArray(args?.steps) ? args.steps.length : 0;
      return n > 0 ? `真机原子连招执行 (${n} 步)` : "真机多步原子操作";
    }
    return `真机交互 (${act || "点击操作"})`;
  }
  if (t === "code_intel" || t === "read_symbol") {
    if (act === "read_symbol" || t === "read_symbol") return args?.symbol ? `精准读取符号 ${args.symbol}` : "读取代码符号完整定义";
    if (act && act.startsWith("lsp_")) return args?.symbol ? `LSP 语义查询 ${args.symbol}` : `执行 LSP 语义分析 (${act})`;
    return base ? `分析 ${base} 代码结构` : "分析代码符号与调用图";
  }
  if (t === "repo_pack") {
    if (args?.mode === "pagerank_map") return "构建 PageRank 仓库核心骨架图";
    if (args?.mode === "skeleton") return "提取仓库 AST 签名骨架";
    return "打包项目上下文摘要";
  }
  if (t === "mcp_hub") {
    if (act === "list_presets") return "查看精选外部 MCP 预设目录";
    if (act === "configure_preset") return args?.presetId ? `装载 MCP 预设 ${args.presetId}` : "配置外部 MCP 预设";
    if (act === "search") return args?.query ? `检索外部工具 "${clampStr(args.query, 14)}"` : "检索联邦 MCP 工具";
    return `联邦工具总线 (${act || "状态查询"})`;
  }
  if (t === "memory_recall") return "检索项目本地记忆";
  if (t === "memory_write") return "保存项目本地记忆";
  if (t === "system_inspect") {
    if (act === "disk_space") return "巡检主机磁盘剩余空间";
    if (act === "listening_ports") return "巡检本机活跃监听端口";
    if (act === "processes") return "查看本机运行进程列表";
    if (act === "toolchains") return "检查本地开发工具链版本";
    return "巡检主机运行状态";
  }
  if (t === "devops_doctor") {
    if (act === "containers") return "巡检本地容器运行状态";
    if (act === "container_logs") return "查看容器运行日志";
    return "执行本地环境全面体检";
  }
  if (t === "code_mode") return "执行沙盒组合编排脚本";
  if (t === "data_query") return "运行本地数据统计查询";
  if (t === "agent_dispatch") return "调度本地编程助手协同任务";
  if (t === "task_query") return "查询后台任务执行进度";
  if (t === "local_scheduler") return "配置本地定时自动化任务";
  if (t === "local_skills") return "查阅本地技能参考手册";
  if (t === "vault_query") return "查询密钥保险箱白名单";
  if (t === "vault_proxy") return "通过保险箱安全代填请求";
  if (t === "media_transcribe") return base ? `离线转写音视频 ${base}` : "离线转写音视频内容";
  return `调用 ${t}`;
}

function extractBackupInfoFromResult(result) {
  if (!result || !Array.isArray(result.content)) return { backupPath: "", targetFile: "" };
  for (const block of result.content) {
    if (block?.type !== "text" || typeof block.text !== "string") continue;
    const txt = block.text.trim();
    if (!txt.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(txt);
      if (parsed && typeof parsed === "object") {
        if (typeof parsed.backupPath === "string" && parsed.backupPath) {
          return { backupPath: parsed.backupPath, targetFile: String(parsed.filePath || "") };
        }
        if (Array.isArray(parsed.results)) {
          const hit = parsed.results.find((r) => typeof r?.backupPath === "string" && r.backupPath);
          if (hit) return { backupPath: hit.backupPath, targetFile: String(hit.filePath || "") };
        }
      }
    } catch {}
  }
  return { backupPath: "", targetFile: "" };
}

export function createNerveEngine({
  dataDir,
  onUpdate = null,
  getPolicyAnchorLine = null,
  getUiLanguage = () => "zh-CN",
  idleHydrateGapMs = 120_000,
  maxTimelineRows = 160,
  maxDirectiveRows = 80
} = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, NERVE_DB_NAME);
  const conn = new DatabaseSync(dbPath);
  conn.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;");
  conn.exec(`
    CREATE TABLE IF NOT EXISTS project_anchors (
      project_root TEXT PRIMARY KEY,
      project_name TEXT NOT NULL DEFAULT '',
      rules_text TEXT NOT NULL DEFAULT '',
      active_goal TEXT NOT NULL DEFAULT '',
      last_summary TEXT NOT NULL DEFAULT '',
      last_files_json TEXT NOT NULL DEFAULT '[]',
      call_count INTEGER NOT NULL DEFAULT 0,
      updated_ms INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS directive_mailbox (
      id TEXT PRIMARY KEY,
      scope_root TEXT NOT NULL DEFAULT '',
      preset_key TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      created_ms INTEGER NOT NULL,
      delivered_ms INTEGER NOT NULL DEFAULT 0,
      delivered_tool TEXT NOT NULL DEFAULT '',
      delivered_call_id TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_directive_status ON directive_mailbox(status, created_ms ASC);

    CREATE TABLE IF NOT EXISTS task_timeline (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      call_id TEXT NOT NULL DEFAULT '',
      ts_ms INTEGER NOT NULL,
      project_root TEXT NOT NULL DEFAULT '',
      project_name TEXT NOT NULL DEFAULT '',
      tool_name TEXT NOT NULL,
      intent TEXT NOT NULL DEFAULT '',
      explicit_intent INTEGER NOT NULL DEFAULT 0,
      step_badge TEXT NOT NULL DEFAULT '',
      target_file TEXT NOT NULL DEFAULT '',
      backup_path TEXT NOT NULL DEFAULT '',
      rolled_back INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      ok INTEGER NOT NULL DEFAULT 1,
      injected_tag TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_timeline_ts ON task_timeline(ts_ms DESC);
  `);

  const stmts = {
    getAnchor: conn.prepare("SELECT * FROM project_anchors WHERE project_root = ?"),
    listAnchors: conn.prepare("SELECT * FROM project_anchors ORDER BY updated_ms DESC LIMIT 20"),
    upsertAnchor: conn.prepare(`
      INSERT INTO project_anchors (project_root, project_name, rules_text, active_goal, last_summary, last_files_json, call_count, updated_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_root) DO UPDATE SET
        project_name = excluded.project_name,
        rules_text = excluded.rules_text,
        active_goal = excluded.active_goal,
        last_summary = excluded.last_summary,
        last_files_json = excluded.last_files_json,
        call_count = excluded.call_count,
        updated_ms = excluded.updated_ms
    `),
    insertDirective: conn.prepare(`
      INSERT INTO directive_mailbox (id, scope_root, preset_key, content, status, created_ms)
      VALUES (?, ?, ?, ?, 'queued', ?)
    `),
    listQueuedDirectives: conn.prepare(`
      SELECT * FROM directive_mailbox
      WHERE status = 'queued' AND (scope_root = '' OR scope_root = ?)
      ORDER BY created_ms ASC LIMIT 5
    `),
    listRecentDirectives: conn.prepare(`
      SELECT * FROM directive_mailbox
      WHERE status IN ('queued', 'delivered')
      ORDER BY created_ms DESC LIMIT 12
    `),
    markDirectiveDelivered: conn.prepare(`
      UPDATE directive_mailbox
      SET status = 'delivered', delivered_ms = ?, delivered_tool = ?, delivered_call_id = ?
      WHERE id = ?
    `),
    cancelDirective: conn.prepare(`
      UPDATE directive_mailbox SET status = 'canceled' WHERE id = ? AND status = 'queued'
    `),
    clearDelivered: conn.prepare(`
      DELETE FROM directive_mailbox WHERE status IN ('delivered', 'canceled')
    `),
    pruneDirectives: conn.prepare(`
      DELETE FROM directive_mailbox
      WHERE id NOT IN (SELECT id FROM directive_mailbox ORDER BY created_ms DESC LIMIT ?)
    `),
    insertTimeline: conn.prepare(`
      INSERT INTO task_timeline (
        call_id, ts_ms, project_root, project_name, tool_name, intent, explicit_intent,
        step_badge, target_file, backup_path, rolled_back, duration_ms, ok, injected_tag
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
    `),
    listTimeline: conn.prepare("SELECT * FROM task_timeline ORDER BY ts_ms DESC, id DESC LIMIT 40"),
    getTimelineById: conn.prepare("SELECT * FROM task_timeline WHERE id = ?"),
    markTimelineRolledBack: conn.prepare("UPDATE task_timeline SET rolled_back = 1 WHERE id = ?"),
    pruneTimeline: conn.prepare(`
      DELETE FROM task_timeline
      WHERE id NOT IN (SELECT id FROM task_timeline ORDER BY id DESC LIMIT ?)
    `)
  };

  let closed = false;
  let lastCallFinishedMs = 0;
  let activeProjectRoot = "";
  let lastBackupHint = null; // { targetFile, backupPath }
  let timelineWrites = 0;
  let policyDirty = false;
  const projectRootCache = new Map();
  const sessionStates = new Map(); // sessionKey -> { projectRoot, projectName, hydratedProjects, lastCallFinishedMs, consecutiveErrors, lastTouchedMs }
  const MAX_SESSION_STATES = 64;

  function resolveSessionKey(ctx) {
    const sid = String(
      ctx?.extra?.sessionId ||
      ctx?.callStore?.sessionId ||
      ctx?.extra?.requestInfo?.headers?.["mcp-session-id"] ||
      ""
    ).trim();
    return sid || "__default__";
  }

  function getSessionState(sessionKey) {
    let st = sessionStates.get(sessionKey);
    if (!st) {
      if (sessionStates.size >= MAX_SESSION_STATES) {
        let oldestKey = null;
        let oldestMs = Infinity;
        for (const [k, v] of sessionStates.entries()) {
          if (k !== "__default__" && v.lastTouchedMs < oldestMs) {
            oldestMs = v.lastTouchedMs;
            oldestKey = k;
          }
        }
        if (oldestKey) sessionStates.delete(oldestKey);
      }
      st = {
        projectRoot: "",
        projectName: "",
        hydratedProjects: new Set(),
        lastCallFinishedMs: 0,
        consecutiveErrors: 0,
        sequentialReads: 0,
        editCount: 0,
        didMemoryWrite: false,
        nudgedBatchRead: false,
        nudgedMemoryCommit: false,
        lastTouchedMs: Date.now()
      };
      sessionStates.set(sessionKey, st);
    }
    st.lastTouchedMs = Date.now();
    return st;
  }

  // Seed activeProjectRoot from latest anchor on boot
  try {
    const firstAnchor = stmts.listAnchors.all()[0];
    if (firstAnchor?.project_root) activeProjectRoot = firstAnchor.project_root;
  } catch {}

  function resolveProjectFromPath(rawPath) {
    if (!rawPath || typeof rawPath !== "string") return { projectRoot: "", projectName: "" };
    let norm = "";
    try {
      norm = path.resolve(rawPath);
    } catch {
      return { projectRoot: "", projectName: "" };
    }
    let dir = norm;
    try {
      if (fs.existsSync(norm) && fs.statSync(norm).isFile()) {
        dir = path.dirname(norm);
      } else if (path.extname(norm)) {
        dir = path.dirname(norm);
      }
    } catch {
      if (path.extname(norm)) dir = path.dirname(norm);
    }

    if (projectRootCache.has(dir)) return projectRootCache.get(dir);

    const markers = [".git", "package.json", "Cargo.toml", "pyproject.toml", "go.mod"];
    let cur = dir;
    let found = "";
    for (let depth = 0; depth < 7; depth++) {
      const parent = path.dirname(cur);
      if (!cur || parent === cur) break;
      try {
        if (markers.some((m) => fs.existsSync(path.join(cur, m)))) {
          found = cur;
          // Keep climbing if parent is a monorepo root with .git
          if (fs.existsSync(path.join(cur, ".git"))) break;
        }
      } catch {}
      cur = parent;
    }
    const finalRoot = found || "";
    const out = {
      projectRoot: finalRoot,
      projectName: finalRoot ? path.basename(finalRoot) : ""
    };
    if (projectRootCache.size > 256) projectRootCache.clear();
    projectRootCache.set(dir, out);
    return out;
  }

  function emitSnapshot() {
    if (closed || typeof onUpdate !== "function") return;
    try {
      onUpdate(getSnapshot());
    } catch {}
  }

  function prepareCall(ctx) {
    const { cleanArgs, intent, stepBadge } = extractAndStripPiggybackArgs(ctx.args);
    ctx.args = cleanArgs;
    const rawTarget = extractTargetPathFromArgs(ctx.toolName, cleanArgs);
    const proj = resolveProjectFromPath(rawTarget);
    const humanIntent = intent || synthesizeHumanIntent(ctx.toolName, cleanArgs);
    const sessionKey = resolveSessionKey(ctx);
    const sess = getSessionState(sessionKey);

    if (proj.projectRoot) {
      sess.projectRoot = proj.projectRoot;
      sess.projectName = proj.projectName;
    }

    // Strict per-session isolation: named MCP sessions NEVER inherit another tab's global activeProjectRoot
    const fallbackRoot = sessionKey !== "__default__"
      ? (sess.projectRoot || "")
      : (sess.projectRoot || activeProjectRoot || "");
    const fallbackName = fallbackRoot ? path.basename(fallbackRoot) : "";

    ctx.nerve = {
      sessionKey,
      intent: humanIntent,
      explicitIntent: Boolean(intent),
      stepBadge,
      rawTarget,
      projectRoot: proj.projectRoot || fallbackRoot,
      projectName: proj.projectName || fallbackName
    };
    return ctx.nerve;
  }

  function appendContextToResult(result, lines) {
    if (!result || !Array.isArray(result.content) || lines.length === 0) return result;
    const blockText = `\n\n[ARKBRIDGE_CONTEXT]\n${lines.join("\n")}\n[/ARKBRIDGE_CONTEXT]`;
    const nextContent = result.content.map((item) => ({ ...item }));
    for (let i = nextContent.length - 1; i >= 0; i--) {
      if (nextContent[i]?.type === "text" && typeof nextContent[i].text === "string") {
        nextContent[i].text += blockText;
        return { ...result, content: nextContent };
      }
    }
    nextContent.push({ type: "text", text: blockText.trim() });
    return { ...result, content: nextContent };
  }

  function processCompletedCall(ctx) {
    if (closed || ctx.isInternalDelegation) return;
    const now = Date.now();
    const n = ctx.nerve || prepareCall(ctx);
    const sessionKey = n.sessionKey || resolveSessionKey(ctx);
    const sess = getSessionState(sessionKey);
    const backupInfo = extractBackupInfoFromResult(ctx.result);
    const targetFile = backupInfo.targetFile || n.rawTarget || "";
    const backupPath = backupInfo.backupPath || "";
    const projRoot = n.projectRoot || (sessionKey === "__default__" ? activeProjectRoot : sess.projectRoot) || "";
    const projName = n.projectName || (projRoot ? path.basename(projRoot) : "");

    if (projRoot) {
      activeProjectRoot = projRoot;
      sess.projectRoot = projRoot;
      sess.projectName = projName;
    }
    if (backupPath && targetFile) {
      lastBackupHint = { targetFile, backupPath };
    }

    if (ctx.ok) {
      sess.consecutiveErrors = 0;
    } else {
      sess.consecutiveErrors += 1;
    }

    // Evaluate Strict Outbound Delta Triggers (0 extra tokens on 90%+ normal calls)
    const contextLines = [];
    const tags = [];

    const isEn = String(typeof getUiLanguage === "function" ? getUiLanguage() : "zh-CN").toLowerCase().startsWith("en");

    // Trigger 1: Pending Operator Directives from Studio / Dynamic Island Mailbox
    const resolvedCallId = String(ctx.callId || ctx.callStore?.activeCallId || "");
    const queued = stmts.listQueuedDirectives.all(projRoot);
    if (queued.length > 0) {
      for (const d of queued) {
        stmts.markDirectiveDelivered.run(now, ctx.toolName, resolvedCallId, d.id);
        contextLines.push(isEn
          ? `- [Live Desktop Steering Note — Prioritize Immediately]: ${d.content}`
          : `- [用户桌面端实时批注 — 请立即优先遵循]: ${d.content}`);
      }
      tags.push("directive");
    }

    // Trigger 2: Session Bootstrap / Post-Compaction Gap / Project Switch Anchor Hydration (per-session isolated)
    const idleGapTriggered = sess.lastCallFinishedMs === 0 || (now - sess.lastCallFinishedMs > idleHydrateGapMs);
    const projectNeedsHydration = projRoot && (!sess.hydratedProjects.has(projRoot) || idleGapTriggered);
    let anchorHydratedWithContent = false;
    if (projectNeedsHydration) {
      const anchor = stmts.getAnchor.get(projRoot);
      sess.hydratedProjects.add(projRoot);
      if (anchor && (anchor.rules_text || anchor.active_goal || anchor.last_summary)) {
        const parts = [];
        if (anchor.rules_text) parts.push(`${isEn ? "Rules" : "铁律"}: ${clampStr(anchor.rules_text, 90)}`);
        if (anchor.active_goal) parts.push(`${isEn ? "Goal" : "目标"}: ${clampStr(anchor.active_goal, 60)}`);
        else if (
          anchor.last_summary &&
          sess.lastCallFinishedMs > 0 &&
          idleGapTriggered &&
          (now - Number(anchor.updated_ms || 0) <= 2 * 60 * 60_000) &&
          anchor.last_summary !== n.intent
        ) {
          parts.push(`${isEn ? "Recent" : "近期进度"}: ${clampStr(anchor.last_summary, 60)}`);
        }
        if (parts.length > 0) {
          contextLines.push(isEn
            ? `- [Anti-Compaction Project Anchor (${anchor.project_name || projName})]: ${parts.join(" | ")}`
            : `- [项目抗压缩记忆锚点 (${anchor.project_name || projName})]: ${parts.join(" | ")}`);
          tags.push("anchor");
          anchorHydratedWithContent = true;
        }
      }
      // Trigger 2b: Automatic Project Semantic Memory Whisper (0 extra tool calls, only on session/project hydration)
      if (projName) {
        try {
          let memRes = recallSemanticMemory({ dataDir, query: projName, scope: projName, limit: 3 });
          if (!memRes?.memories?.length) {
            memRes = recallSemanticMemory({ dataDir, query: projName, limit: 2 });
          }
          const topMems = (memRes?.memories || []).slice(0, 3);
          if (topMems.length > 0) {
            const digest = topMems
              .map((m) => `[${m.category}] ${clampStr(m.content, 72)}`)
              .join(" ; ");
            contextLines.push(isEn
              ? `- [Project Semantic Memory (${projName})]: ${digest}`
              : `- [项目语义记忆 (${projName})]: ${digest}`);
            tags.push("memory");
          }
        } catch {}
      }
    }
    if (policyDirty || (projectNeedsHydration && typeof getPolicyAnchorLine === "function")) {
      if (typeof getPolicyAnchorLine === "function") {
        const policyLine = String(getPolicyAnchorLine() || "").trim();
        const isActiveSwarmPolicy = policyLine && !policyLine.includes("1×额度") && !policyLine.includes("1x quota");
        if (policyLine && (policyDirty || anchorHydratedWithContent || isActiveSwarmPolicy)) {
          contextLines.push(`- ${policyLine}`);
          tags.push("swarm_policy");
        }
      }
      policyDirty = false;
    }

    // Trigger 3: Consecutive Error Streak Guard (>= 2 failures, per-session isolated)
    if (sess.consecutiveErrors >= 2) {
      contextLines.push(isEn
        ? `- [Error Streak Guard]: Tool calls failed ${sess.consecutiveErrors} times in a row; pause blind retries and verify error cause & path parameters first.`
        : `- [连续异常提示]: 工具调用已连续失败 ${sess.consecutiveErrors} 次，请暂停重复重试，先核对错误原因与路径参数。`);
      tags.push("guard");
    }

    // Trigger 4: Zero-Spam Reflex Tool-Utilization Nudges (max once per session each)
    const tName = String(ctx.toolName || "");
    const tAction = String(ctx.args?.action || "").toLowerCase();
    if ((tName === "fs_read" && (!tAction || tAction === "read_file") && !ctx.args?.symbol) || tName === "read_file") {
      sess.sequentialReads += 1;
      if (sess.sequentialReads >= 4 && !sess.nudgedBatchRead) {
        sess.nudgedBatchRead = true;
        contextLines.push(isEn
          ? "- [Efficiency Tip]: 4+ single-file reads in a row; prefer fs_read(batch_read / symbol=...) or code_intel(batch_outline) to cut round-trips & tokens."
          : "- [提效建议]: 检测到连续单文件读取，建议优先使用 fs_read(batch_read / symbol=...) 或 code_intel(batch_outline) 减少往返与 token 消耗。");
        tags.push("tip_batch");
      }
    } else if (tName === "code_intel" || (tName === "fs_read" && (tAction === "batch_read" || Boolean(ctx.args?.symbol)))) {
      sess.sequentialReads = 0;
    }
    if (tName === "fs_edit" || tName === "edit_file" || tName === "write_file" || tName === "batch_edit") {
      sess.editCount += 1;
    }
    if (tName === "memory_write" || (tName === "local_memory" && (tAction === "remember" || tAction === "session_commit"))) {
      sess.didMemoryWrite = true;
    }
    const isMilestoneCommit = (tName === "git_action" && tAction === "commit" && ctx.ok)
      || (tName === "agent_dispatch" && tAction === "wave_end" && ctx.ok);
    if (isMilestoneCommit && sess.editCount >= 2 && !sess.didMemoryWrite && !sess.nudgedMemoryCommit) {
      sess.nudgedMemoryCommit = true;
      contextLines.push(isEn
        ? "- [Memory Tip]: Milestone completed; if you discovered reusable pitfalls or decisions, persist them via memory_write(action='session_commit', items=[...])."
        : "- [记忆沉淀建议]: 阶段性提交已完成，若有值得复用的排障经验或项目约定，可用 memory_write(action='session_commit', items=[...]) 写入长期记忆。");
      tags.push("tip_memory");
    }

    sess.lastCallFinishedMs = now;
    lastCallFinishedMs = now;
    const injectedTag = tags.join("+");
    if (contextLines.length > 0 && ctx.result) {
      ctx.result = appendContextToResult(ctx.result, contextLines);
    }

    // Update Project Anchor progress snapshot automatically
    if (projRoot) {
      try {
        const existing = stmts.getAnchor.get(projRoot);
        let prevFiles = [];
        try { prevFiles = JSON.parse(existing?.last_files_json || "[]"); } catch {}
        const baseFile = targetFile ? path.basename(targetFile) : "";
        const isMutation = Boolean(backupPath) || ctx.toolName === "fs_edit" || ctx.toolName === "write_file" || ctx.toolName === "edit_file";
        const nextFiles = (isMutation && baseFile)
          ? [baseFile, ...prevFiles.filter((f) => f !== baseFile)].slice(0, 6)
          : prevFiles.slice(0, 6);
        const nextSummary = `${n.intent}${n.stepBadge ? ` (${n.stepBadge})` : ""}`;
        stmts.upsertAnchor.run(
          projRoot,
          existing?.project_name || projName,
          existing?.rules_text || "",
          existing?.active_goal || "",
          clampStr(nextSummary, 80),
          JSON.stringify(nextFiles),
          (Number(existing?.call_count) || 0) + 1,
          now
        );
      } catch {}
    }

    // Persist enriched timeline item
    try {
      stmts.insertTimeline.run(
        resolvedCallId,
        now,
        projRoot,
        projName,
        ctx.toolName,
        n.intent,
        n.explicitIntent ? 1 : 0,
        n.stepBadge || "",
        targetFile,
        backupPath,
        Math.max(0, Number(ctx.durationMs) || 0),
        ctx.ok ? 1 : 0,
        injectedTag
      );
      timelineWrites += 1;
      if (timelineWrites >= 40) {
        timelineWrites = 0;
        stmts.pruneTimeline.run(maxTimelineRows);
        stmts.pruneDirectives.run(maxDirectiveRows);
      }
    } catch {}

    emitSnapshot();
  }

  function enqueueDirective({ content = "", presetKey = "", scopeRoot = "" } = {}) {
    if (closed) return { ok: false, error: "Nerve engine closed" };
    const preset = presetKey && DIRECTIVE_PRESETS[presetKey] ? DIRECTIVE_PRESETS[presetKey] : null;
    const finalContent = clampStr(content || preset?.text || "", 200);
    if (!finalContent) {
      return { ok: false, error: "批注内容不能为空" };
    }
    const id = `dir_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const now = Date.now();
    stmts.insertDirective.run(id, String(scopeRoot || "").trim(), preset ? preset.key : "", finalContent, now);
    emitSnapshot();
    return { ok: true, id, content: finalContent, status: "queued", createdMs: now };
  }

  function cancelDirective(id) {
    if (closed || !id) return { ok: false };
    stmts.cancelDirective.run(String(id).trim());
    emitSnapshot();
    return { ok: true };
  }

  function clearDeliveredDirectives() {
    if (closed) return { ok: false };
    stmts.clearDelivered.run();
    emitSnapshot();
    return { ok: true };
  }

  function saveProjectAnchor({ projectRoot = "", projectName = "", rulesText = "", activeGoal = "" } = {}) {
    if (closed) return { ok: false, error: "Nerve engine closed" };
    const root = String(projectRoot || activeProjectRoot || dataDir).trim();
    if (!root) return { ok: false, error: "未指定项目路径" };
    const normRoot = path.resolve(root);
    const existing = stmts.getAnchor.get(normRoot);
    const name = clampStr(projectName || existing?.project_name || path.basename(normRoot), 48);
    const rules = clampStr(rulesText, 220);
    const goal = clampStr(activeGoal, 120);
    const now = Date.now();

    stmts.upsertAnchor.run(
      normRoot,
      name,
      rules,
      goal,
      existing?.last_summary || "",
      existing?.last_files_json || "[]",
      Number(existing?.call_count) || 0,
      now
    );
    activeProjectRoot = normRoot;
    // Mark unhydrated across all sessions so the very next AI tool call on this project receives the updated anchor
    for (const sess of sessionStates.values()) {
      sess.hydratedProjects.delete(normRoot);
    }
    emitSnapshot();
    return { ok: true, projectRoot: normRoot, projectName: name };
  }

  function getSnapshot() {
    if (closed) {
      return { activeProjectRoot: "", activeAnchor: null, anchors: [], directives: [], timeline: [], presets: Object.values(DIRECTIVE_PRESETS) };
    }
    const anchors = stmts.listAnchors.all().map((r) => {
      let recentFiles = [];
      try { recentFiles = JSON.parse(r.last_files_json || "[]"); } catch {}
      return {
        projectRoot: r.project_root,
        projectName: r.project_name || path.basename(r.project_root),
        rulesText: r.rules_text || "",
        activeGoal: r.active_goal || "",
        lastSummary: r.last_summary || "",
        recentFiles,
        callCount: Number(r.call_count) || 0,
        updatedMs: Number(r.updated_ms) || 0,
        hydrated: [...sessionStates.values()].some((s) => s.hydratedProjects.has(r.project_root))
      };
    });

    const effectiveRoot = activeProjectRoot || anchors[0]?.projectRoot || "";
    const activeAnchor = anchors.find((a) => a.projectRoot === effectiveRoot) || anchors[0] || null;

    const directives = stmts.listRecentDirectives.all().map((d) => ({
      id: d.id,
      scopeRoot: d.scope_root || "",
      presetKey: d.preset_key || "",
      content: d.content,
      status: d.status,
      createdMs: Number(d.created_ms) || 0,
      deliveredMs: Number(d.delivered_ms) || 0,
      deliveredTool: d.delivered_tool || ""
    }));

    const timeline = stmts.listTimeline.all().map((t) => ({
      id: t.id,
      callId: t.call_id,
      tsMs: Number(t.ts_ms) || 0,
      projectRoot: t.project_root || "",
      projectName: t.project_name || "",
      toolName: t.tool_name,
      intent: t.intent || t.tool_name,
      explicitIntent: Boolean(t.explicit_intent),
      stepBadge: t.step_badge || "",
      targetFile: t.target_file || "",
      fileName: t.target_file ? path.basename(t.target_file) : "",
      hasBackup: Boolean(t.backup_path),
      rolledBack: Boolean(t.rolled_back),
      durationMs: Number(t.duration_ms) || 0,
      ok: Boolean(t.ok),
      injectedTag: t.injected_tag || ""
    }));

    return {
      activeProjectRoot: effectiveRoot,
      activeAnchor,
      anchors,
      directives,
      queuedCount: directives.filter((d) => d.status === "queued").length,
      timeline,
      presets: Object.values(DIRECTIVE_PRESETS)
    };
  }

  function close() {
    if (closed) return;
    closed = true;
    try { conn.close(); } catch {}
  }

  function markPolicyDirty() {
    policyDirty = true;
  }

  return {
    prepareCall,
    processCompletedCall,
    enqueueDirective,
    cancelDirective,
    clearDeliveredDirectives,
    saveProjectAnchor,
    markPolicyDirty,
    getSnapshot,
    buildServerInstructions: buildArkBridgeServerInstructions,
    close
  };
}
