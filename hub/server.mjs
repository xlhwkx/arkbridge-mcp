#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import util from "node:util";
import crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { configureDevtoolsBridge, callDevtoolsTool, getDevtoolsStatus, closeDevtoolsBridge, reconnectDevtoolsBridge } from "./devtools-bridge.mjs";
import {
  visionInspectGemini, detectProxyUrl, compactLogSafe, localMemorySafe,
  fsManageSafe, pruneHubStorage, buildPowershellInvocation, buildShellInvocation,
  prepareTempScriptFile, configureEditBackupDir, resolveRipgrepPath,
  createSharedMemorySync, systemInspectSafe, createCheckpointStore, notifyDesktop
} from "./local-tools.mjs";
import { createMcpHubManager, scanLocalMcpConfigs } from "./mcp-hub.mjs";
import {
  redactSecrets, redactMcpToolResult, evaluateToolPolicy, mergeSecurityProfile,
  createAuditLogger, createFileReceiptLedger, resolveResourceLockSlot, createClientResourceLocker
} from "./security-core.mjs";
import { createOAuth2Manager } from "./oauth2.mjs";
import { startAdminConsole } from "./admin-console.mjs";
import {
  ALL_TOOL_GROUP_NAMES,
  PROGRESSIVE_CORE_TOOLS,
  CQRS_FACADE_TOOLS,
  CQRS_WRAPPER_ONLY_TOOLS,
  registerDynamicPluginTool,
  unregisterDynamicPluginTool,
  normalizeToolGroups,
  isToolEnabledForGroups,
  getToolGroup
} from "./tools/tool-groups.mjs";
import { registerCoreFsGitTools, readTailLinesSafe } from "./tools/core-fs-git-tools.mjs";
import { registerDesktopTools } from "./tools/desktop-tools.mjs";
import { registerBrowserTools } from "./tools/browser-tools.mjs";
import { registerSystemTools } from "./tools/system-tools.mjs";
import { registerAgentTaskTools } from "./tools/agent-task-tools.mjs";
import { registerPipelineTools } from "./tools/pipeline-tools.mjs";
import { registerTerminalTools } from "./tools/terminal-tools.mjs";
import { registerPowerTools } from "./tools/power-tools.mjs";
import { registerCqrsFacadeTools } from "./tools/cqrs-facades.mjs";
import { execFileAsync, execPowershellAsync, killProcessTreeBestEffort } from "./lib/exec-utils.mjs";
import { createTerminalSessionManager } from "./lib/terminal-sessions.mjs";
import { suggestClosestTools, applyCorsHeaders } from "./core/policy-utils.mjs";
import { createMcpServerPool } from "./core/mcp-server-pool.mjs";
import { attachDomainServices } from "./core/service-container.mjs";
import { createSqliteAuditStore } from "./core/sqlite-audit-store.mjs";
import { createHotPluginRegistry, registerLoadedPlugins, sanitizeMcpInputSchema } from "./core/plugin-loader.mjs";
import { registerDynamicToolPolicy, unregisterDynamicToolPolicy } from "./core/security/policy-engine.mjs";
import {
  IS_WIN, DEVTOOLS_CONFIG_KEYS, maskSecretPath, resolveEffectiveAuthMode,
  timingSafeEqualStr, deriveOAuthClientBucketId, createAuthRateLimiter,
  sendCompressedJson, attachMcpResponseCompression, readJsonBody,
  collapseTextBlocks, injectSharedMemoryNote, createConfigStore
} from "./core/config-store.mjs";
import { createWin32WorkerClient, IDEMPOTENT_WIN32_ACTIONS } from "./core/win32-worker-client.mjs";
import { createWarmShellPool } from "./core/shell-pool.mjs";
import { createWarmPythonPool } from "./core/python-pool.mjs";
import { createTaskEngine, createLiveTelemetry, isPidAlive, estimateTextTokens, estimateMcpCallTokens } from "./core/task-engine.mjs";
import { createTunnelSupervisor } from "./core/tunnel-supervisor.mjs";

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
let HUB_VERSION = "6.2.0";
try {
  const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8").replace(/^\uFEFF/, ""));
  if (pkgJson?.version) HUB_VERSION = String(pkgJson.version);
} catch {}

const IS_STDIO_MODE = process.argv.includes("--stdio") || process.env.MCP_TRANSPORT === "stdio";
const WITH_TUNNEL = !IS_STDIO_MODE && (process.argv.includes("--with-tunnel") || process.env.GEMINI_HUB_WITH_TUNNEL === "1");
const USER_HOME = process.env.USERPROFILE || process.env.HOME || os.homedir() || "";
const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(USER_HOME, "AppData", "Local");
const IS_NPM_PKG = ROOT_DIR.split(path.sep).includes("node_modules");
const DATA_DIR = path.resolve(
  process.env.GEMINI_HUB_DATA_DIR ||
  (IS_NPM_PKG && USER_HOME ? path.join(USER_HOME, ".gemini-local-master-hub") : ROOT_DIR)
);
const CONFIG_PATH = path.join(DATA_DIR, "config.json");
const TASKS_DIR = path.join(DATA_DIR, "tasks");
const TMP_CAPTURES_DIR = path.join(DATA_DIR, "tmp_captures");
const TRASH_DIR = path.join(DATA_DIR, "trash");
const AUDIT_LOG = path.join(DATA_DIR, "audit.log");
const AUDIT_JSONL_PATH = path.join(DATA_DIR, "audit.jsonl");
const BRAIN_DIR = path.join(USER_HOME, ".gemini", "antigravity", "brain");
const SPILL_DIR = path.join(TMP_CAPTURES_DIR, "spills");
const DAEMON_LOCK_FILE = path.join(DATA_DIR, "hub-daemon.lock");
const EADDRINUSE_EXIT_CODE = 42;
const WIN32_DESKTOP_SCRIPT = path.join(ROOT_DIR, "win32-desktop.ps1");

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(TASKS_DIR, { recursive: true });
fs.mkdirSync(TMP_CAPTURES_DIR, { recursive: true });
configureEditBackupDir(path.join(DATA_DIR, "edit_backups"));

// ---- Optional 5MB x 3 internal rotating log writer (--log-file=<path> or GEMINI_HUB_LOG_FILE) ----
function resolveLogFileArg() {
  const eq = process.argv.find((a) => typeof a === "string" && a.startsWith("--log-file="));
  if (eq) return eq.slice("--log-file=".length).trim();
  const idx = process.argv.indexOf("--log-file");
  if (idx !== -1 && idx + 1 < process.argv.length) return String(process.argv[idx + 1] || "").trim();
  return String(process.env.GEMINI_HUB_LOG_FILE || "").trim();
}

function createRotatingLogWriter(filePath, maxBytes = 5 * 1024 * 1024, maxBackups = 3) {
  if (!filePath) return null;
  const resolved = path.resolve(filePath);
  try { fs.mkdirSync(path.dirname(resolved), { recursive: true }); } catch {}
  let approxBytes = 0;
  try { approxBytes = fs.statSync(resolved).size; } catch { approxBytes = 0; }
  return (text) => {
    if (!text) return;
    const chunk = String(text);
    const bytes = Buffer.byteLength(chunk, "utf8");
    if (approxBytes + bytes > maxBytes) {
      try {
        for (let i = maxBackups; i >= 1; i--) {
          const src = i === 1 ? resolved : `${resolved}.${i - 1}`;
          const dst = `${resolved}.${i}`;
          if (fs.existsSync(src)) {
            try { fs.rmSync(dst, { force: true }); } catch {}
            try { fs.renameSync(src, dst); } catch {}
          }
        }
      } catch {}
      approxBytes = 0;
    }
    try {
      fs.appendFileSync(resolved, chunk, "utf8");
      approxBytes += bytes;
    } catch {}
  };
}

const appendRotatedLog = IS_STDIO_MODE ? null : createRotatingLogWriter(resolveLogFileArg());
if (appendRotatedLog) {
  const origLog = console.log.bind(console);
  const origErr = console.error.bind(console);
  const tsNow = () => {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    return `[${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}]`;
  };
  console.log = (...args) => {
    const ts = tsNow();
    origLog(ts, ...args);
    appendRotatedLog(`${ts} ${util.format(...args)}\n`);
  };
  console.error = (...args) => {
    const ts = tsNow();
    origErr(ts, ...args);
    appendRotatedLog(`${ts} ${util.format(...args)}\n`);
  };
}

function canUseWin32DesktopFallback() {
  return IS_WIN && fs.existsSync(WIN32_DESKTOP_SCRIPT);
}

const {
  runWin32DesktopFallback, runWin32WorkerAction, prewarmWin32Worker,
  captureToTempPng, clickWithFallback, closeWin32DesktopWorker
} = createWin32WorkerClient({
  win32Script: WIN32_DESKTOP_SCRIPT,
  tmpCapturesDir: TMP_CAPTURES_DIR,
  dataDir: DATA_DIR,
  canUseWin32DesktopFallback
});

const toolsListCache = new Map();
const MAX_TOOLS_LIST_CACHE = 64;
let mcpHub = null;
let adminConsoleHandle = null;
let telemetry = null;
let daemonLockOwned = false;

function reconfigureBridgesFromConfig(cfg, prevCfg = null) {
  if (!prevCfg || DEVTOOLS_CONFIG_KEYS.some((k) => prevCfg[k] !== cfg[k])) {
    configureDevtoolsBridge({
      scriptPath: cfg.chromeDevtoolsScript || "",
      browserUrl: cfg.chromeDevtoolsBrowserUrl ?? "auto",
      wsEndpoint: cfg.chromeDevtoolsWsEndpoint || "",
      autoConnect: Boolean(cfg.chromeDevtoolsAutoConnect),
      channel: cfg.chromeDevtoolsChannel || "",
      executablePath: cfg.chromeDevtoolsExecutablePath || "",
      fallbackToLaunch: cfg.chromeDevtoolsFallbackToLaunch !== false,
      userDataDir: cfg.chromeDevtoolsUserDataDir || "",
      isolated: Boolean(cfg.chromeDevtoolsIsolated),
      pageIdRouting: Boolean(cfg.chromeDevtoolsPageIdRouting)
    });
  }
  if (mcpHub && (!prevCfg || JSON.stringify(prevCfg.externalMcpServers || {}) !== JSON.stringify(cfg.externalMcpServers || {}))) {
    mcpHub.syncConfig();
    if (prevCfg) mcpHub.warmDirectServers().catch(() => {});
  }
}

const configStore = createConfigStore({
  dataDir: DATA_DIR,
  configPath: CONFIG_PATH,
  userHome: USER_HOME,
  localAppData: LOCAL_APPDATA,
  onConfigChanged: (nextCfg, prevCfg) => {
    toolsListCache.clear();
    mcpServerPool?.invalidateAll?.();
    reconfigureBridgesFromConfig(nextCfg, prevCfg);
  },
  onPolicyUpdated: (cfg) => {
    telemetry?.emitLiveEvent("policy_update", {
      pauseWrites: Boolean(cfg.pauseWrites),
      securityProfile: cfg.securityProfile || "power",
      allowAllPaths: Boolean(cfg.allowAllPaths),
      allowedRoots: Array.isArray(cfg.allowedRoots) ? cfg.allowedRoots : [],
      authMode: resolveEffectiveAuthMode(cfg),
      tunnelMode: cfg.tunnelMode || ""
    });
  },
  onPauseWritesEnabled: (cfg) => {
    if (!IS_STDIO_MODE && cfg.desktopNotifications !== false) {
      notifyDesktop("Gemini Hub — Writes Paused (423)", "Emergency pauseWrites enabled; remote mutations are blocked.");
    }
  }
});
const config = new Proxy({}, {
  get: (_, prop) => configStore.getConfig()?.[prop],
  has: (_, prop) => prop in (configStore.getConfig() || {}),
  ownKeys: () => Object.keys(configStore.getConfig() || {}),
  getOwnPropertyDescriptor: (_, prop) => Object.getOwnPropertyDescriptor(configStore.getConfig() || {}, prop)
});
const {
  readFreshConfigSafe, syncConfigFromDiskIfChanged, updateConfigLive,
  getMemoryPaths, getDefaultWorkspace, getDefaultCwd,
  assertPathNotSensitiveSafe, isSensitivePathSafe, checkSensitiveParentSafe
} = configStore;

const mcpServerPool = createMcpServerPool({ maxBuckets: 16, maxIdlePerBucket: 4 });
const sqliteAuditStore = createSqliteAuditStore({ dataDir: DATA_DIR });
const rawAuditLogger = createAuditLogger({ dataDir: DATA_DIR, getSecretShieldEnabled: () => config.secretShield !== false });
const auditLogger = {
  ...rawAuditLogger,
  log: (tool, detail, meta) => {
    const res = rawAuditLogger.log(tool, detail, meta);
    try {
      const shield = config.secretShield !== false;
      const safeDetail = redactSecrets(typeof detail === "string" ? detail : JSON.stringify(detail ?? {}), { enabled: shield }).text;
      sqliteAuditStore.record(tool, safeDetail, meta);
    } catch {}
    return res;
  }
};
const fileReceipts = createFileReceiptLedger({ dataDir: DATA_DIR });
const checkpointStore = createCheckpointStore({ dataDir: DATA_DIR });
mcpHub = createMcpHubManager({
  dataDir: DATA_DIR,
  getServersConfig: () => config.externalMcpServers || {},
  redactText: (s) => redactSecrets(s, { enabled: config.secretShield !== false }).text
});
const terminalSessions = createTerminalSessionManager({
  redactText: (s) => redactSecrets(s, { enabled: config.secretShield !== false }).text
});
const mcpCallContext = new AsyncLocalStorage();
const resourceLocker = createClientResourceLocker({ defaultStickyMs: Number(config.resourceLockStickyMs) || 15000 });
const memorySync = createSharedMemorySync({
  dataDir: DATA_DIR,
  getMemoryPaths,
  sanitize: (s) => redactSecrets(s, { enabled: config.secretShield !== false }).text
});
const oauth2 = createOAuth2Manager({
  dataDir: DATA_DIR,
  getConfig: () => configStore.getConfig(),
  onAudit: (tool, detail, meta) => {
    auditLogger.log(tool, detail, meta);
    if (!IS_STDIO_MODE && config.desktopNotifications !== false && (tool === "oauth_authorize_page" || tool === "oauth_token_issued")) {
      notifyDesktop("Gemini Hub OAuth 2.1", `OAuth event: ${tool}`);
    }
  }
});
const tunnelSupervisor = createTunnelSupervisor({
  dataDir: DATA_DIR,
  rootDir: ROOT_DIR,
  getConfig: () => configStore.getConfig(),
  argv: process.argv,
  onStatusChange: (status) => telemetry?.emitLiveEvent("tunnel_status", status),
  onLog: (level, text) => {
    if (level === "raw-out") {
      if (appendRotatedLog) appendRotatedLog(text);
      else process.stdout.write(text);
    } else if (level === "raw-err") {
      if (appendRotatedLog) appendRotatedLog(text);
      else process.stderr.write(text);
    } else if (level === "error") {
      console.error(text);
    } else {
      console.log(text);
    }
  }
});

reconfigureBridgesFromConfig(configStore.getConfig(), null);
const DEFAULT_CWD = getDefaultCwd();
const shellPool = createWarmShellPool({ defaultCwd: DEFAULT_CWD });
const runWarmShell = (opts) => shellPool.run(opts);
const pythonPool = createWarmPythonPool({
  getPythonPath: () => config.pythonPath,
  defaultCwd: DEFAULT_CWD
});
const runWarmPython = (opts) => pythonPool.run(opts);

const resolvePathSafe = (p) => configStore.resolvePathSafe(p, mcpCallContext.getStore());
const getEffectiveDefaultWorkspace = () => configStore.getEffectiveDefaultWorkspace(mcpCallContext.getStore());
const getEffectiveDefaultCwd = () => configStore.getEffectiveDefaultCwd(mcpCallContext.getStore());

function hasRestrictedClientRoots({ sensitiveScan = false, workspacePath = false } = {}) {
  syncConfigFromDiskIfChanged();
  const cs = mcpCallContext.getStore();
  if (Array.isArray(cs?.allowedRoots)) return true;
  if (config.allowAllPaths) return false;
  if (workspacePath || config.strictBuiltInPaths === true) return true;
  const cid = String(cs?.clientId || "");
  const princ = String(cs?.principal || "");
  if (cid.startsWith("oauth_") || princ.startsWith("oauth:")) return true;
  if (cid && cid !== "legacy" && cid !== "local" && cid !== "stdio") return true;
  if (sensitiveScan) return config.allowBuiltInMcpScan !== true;
  return false;
}

function formatReadFileRangeOutput(res) {
  const maxOut = Number(config.maxOutputChars) > 0 ? Number(config.maxOutputChars) : 32000;
  const outLines = [];
  let accLen = 0;
  let actualEndLine = res.startLine - 1;
  let truncated = false;
  for (let i = 0; i < res.lines.length; i++) {
    const lineNum = res.startLine + i;
    const formatted = `${lineNum}: ${res.lines[i]}`;
    const sepLen = outLines.length > 0 ? 1 : 0;
    if (accLen + sepLen + formatted.length > maxOut) {
      truncated = true;
      if (outLines.length === 0) { outLines.push(formatted.slice(0, maxOut)); actualEndLine = lineNum; }
      break;
    }
    outLines.push(formatted);
    accLen += sepLen + formatted.length;
    actualEndLine = lineNum;
  }
  const effectiveEnd = res.lines.length === 0 ? res.endLine : actualEndLine;
  const rawNextLine = effectiveEnd + 1;
  const nextLine = typeof res.totalLines === "number" ? Math.min(res.totalLines, rawNextLine) : rawNextLine;
  const out = truncated
    ? `${outLines.join("\n")}\n...[truncated at ${maxOut} chars; next startLine=${nextLine}]`
    : outLines.join("\n");
  const rangeNote = truncated
    ? `lines ${res.startLine}-${effectiveEnd}/${res.totalLines} [truncated; requested up to ${res.endLine}]`
    : `lines ${res.startLine}-${res.endLine}/${res.totalLines}`;
  return { rangeNote, out };
}

function audit(tool, detail, meta = {}) {
  const activeCall = mcpCallContext.getStore();
  if (activeCall && activeCall.toolName === tool) { activeCall.detail = detail; return null; }
  return auditLogger.log(tool, detail, meta);
}

const taskEngine = createTaskEngine({
  tasksDir: TASKS_DIR,
  spillDir: SPILL_DIR,
  userHome: USER_HOME,
  localAppData: LOCAL_APPDATA,
  getConfig: () => configStore.getConfig(),
  readFreshConfigSafe,
  getEffectiveDefaultWorkspace,
  resolvePathSafe,
  isSensitivePathSafe,
  getCallStore: () => mcpCallContext.getStore(),
  emitLiveEvent: (t, p) => telemetry?.emitLiveEvent(t, p),
  onCallProgress: (callId, tail) => telemetry?.recordCallProgress(callId, tail),
  detectProxyUrl,
  execFileAsync
});
const {
  tasks, taskProcesses, activeTaskCancels, isValidTaskId, killProcessTree,
  supportsWindowsSandbox, sliceIncremental, resolveCmdShimTarget, expandAgentArgs,
  mergeFreshPath, loadTask, reconcileTaskIfDead, reconcileOrphanedTasks, pruneOldTaskFiles,
  listLiveTasks, cancelLiveTask, spawnAsyncJob, runManagedSyncProcess,
  buildAgentRegistry, collectLocalSkills, launchAntigravityTask, launchGeminiCliTask
} = taskEngine;

const onClientActivity = (id, ev, tn) => adminConsoleHandle?.notifyClientActivity?.(id, ev, tn);

telemetry = createLiveTelemetry({
  dataDir: DATA_DIR,
  getConfig: () => configStore.getConfig(),
  resourceLocker,
  listLiveTasks,
  buildAgentRegistry,
  getDevtoolsStatus,
  canUseWin32DesktopFallback,
  idempotentWin32Count: IDEMPOTENT_WIN32_ACTIONS.size,
  resolveRipgrepPath,
  mcpHub,
  getTunnelStatus: () => tunnelSupervisor.getStatus(),
  onClientActivity
});

reconcileOrphanedTasks();
pruneOldTaskFiles();
pruneHubStorage({ auditLog: AUDIT_LOG, auditJsonl: AUDIT_JSONL_PATH, tasksDir: TASKS_DIR, trashDir: TRASH_DIR, spillDir: SPILL_DIR, tmpCapturesDir: TMP_CAPTURES_DIR });
if (!IS_STDIO_MODE) {
  setInterval(() => {
    try {
      pruneOldTaskFiles();
      pruneHubStorage({ auditLog: AUDIT_LOG, auditJsonl: AUDIT_JSONL_PATH, tasksDir: TASKS_DIR, trashDir: TRASH_DIR, spillDir: SPILL_DIR, tmpCapturesDir: TMP_CAPTURES_DIR });
    } catch {}
  }, 6 * 60 * 60 * 1000).unref();
}

const READ_ONLY_ANNOTATION_TOOLS = new Set([
  "list_dir", "read_file", "find_files", "grep_search", "code_outline",
  "batch_read", "batch_outline", "batch_search", "project_bootstrap", "git_inspect",
  "system_inspect", "list_antigravity_conversations", "read_conversation_transcript",
  "get_task_status", "list_tasks",
  "desktop_list_windows", "desktop_get_window_state", "desktop_get_desktop_state",
  "everything_search", "repo_pack", "media_transcribe",
  "local_skills", "read_document", "data_query", "code_graph", "doc_search",
  "fs_read", "fs_search", "code_intel", "desktop_observe", "task_query", "memory_recall"
]);
const BASE_READ_ONLY_ANNOTATION_TOOLS = new Set(READ_ONLY_ANNOTATION_TOOLS);

const pluginRegistry = createHotPluginRegistry({
  dirs: [path.join(ROOT_DIR, "plugins"), path.join(DATA_DIR, "plugins")],
  minCheckIntervalMs: 1200,
  registerToolGroup: registerDynamicPluginTool,
  unregisterToolGroup: unregisterDynamicPluginTool,
  registerToolPolicy: registerDynamicToolPolicy,
  unregisterToolPolicy: unregisterDynamicToolPolicy,
  markReadOnlyAnnotation: (toolName) => READ_ONLY_ANNOTATION_TOOLS.add(toolName),
  unmarkReadOnlyAnnotation: (toolName) => {
    if (!BASE_READ_ONLY_ANNOTATION_TOOLS.has(toolName)) {
      READ_ONLY_ANNOTATION_TOOLS.delete(toolName);
    }
  },
  onReload: (nextState, nextEpoch) => {
    toolsListCache.clear();
    mcpServerPool?.invalidateAll?.();
    try {
      auditLogger.log("plugin_hot_reload", {
        epoch: nextEpoch,
        pluginCount: nextState.summary.pluginCount,
        toolCount: nextState.summary.toolCount
      });
      telemetry?.recordPulse({
        source: "mcp",
        phase: "flash",
        scene: "sync",
        label: "插件热重载",
        detail: `${nextState.summary.pluginCount} 插件 / ${nextState.summary.toolCount} 工具`,
        ttlMs: 1400
      });
    } catch {}
  }
});
await pluginRegistry.syncIfChanged({ force: true });
const NON_DESTRUCTIVE_MIXED_TOOLS = new Set([
  "run_checks", "project_diagnostics", "local_memory", "mcp_hub", "web_fetch",
  "run_pipeline", "terminal_session", "browser_ask_user",
  "desktop_bring_to_front", "desktop_clipboard",
  "wait_task", "desktop_ocr_find", "desktop_find_image", "vision_inspect"
]);

function getExtToolsSignature() {
  try {
    const direct = mcpHub.getDirectTools();
    if (!Array.isArray(direct) || !direct.length) return "0";
    return direct.map((t) => `${t.server || ""}:${t.mcpName || t.tool || ""}:${t.description?.length || 0}`).join(";");
  } catch {
    return "0";
  }
}

function summarizeToolHandoff(toolName, args = {}) {
  const action = String(args?.action || "").toLowerCase();
  if (toolName === "edit_file" || toolName === "write_file") return args?.filePath ? String(args.filePath) : null;
  if (toolName === "batch_edit") {
    const files = Array.isArray(args?.edits) ? args.edits.map((e) => e?.filePath || e?.path).filter(Boolean) : [];
    return files.length ? `${files.slice(0, 4).join(", ")}${files.length > 4 ? ` (+${files.length - 4})` : ""}` : "multi-file edit";
  }
  if (toolName === "fs_manage" && ["mkdir", "copy", "move", "delete", "restore_backup", "restore_checkpoint"].includes(action)) {
    const srcPart = args?.checkpointId || args?.targetPath || args?.sourcePath || args?.path || "";
    const dstPart = (action === "copy" || action === "move") && args?.destPath ? ` -> ${args.destPath}` : "";
    return `${action} ${srcPart}${dstPart}`.trim();
  }
  if (toolName === "git_action") return `${action || "op"} in ${args?.repoDir || args?.cwd || DEFAULT_CWD}${args?.message ? ` ("${String(args.message).slice(0, 60)}")` : ""}`;
  if (toolName === "dispatch_agent" && action === "run") return `agent=${args?.agent || "auto"} cwd=${args?.workspaceDir || args?.cwd || DEFAULT_CWD}`;
  if (toolName === "dispatch_antigravity" || toolName === "dispatch_gemini_cli") return `cwd=${args?.workspaceDir || args?.cwd || DEFAULT_CWD} prompt="${String(args?.prompt || "").slice(0, 70)}"`;
  if (toolName === "local_memory" && action === "append") return `appended shared note (${String(args?.entry || "").slice(0, 80)})`;
  return null;
}

export function extractFirstNonEmptyLine(result, maxLen = 160) {
  if (!Array.isArray(result?.content)) return "";
  const clip = (s) => (s.length > maxLen ? s.slice(0, maxLen - 1) + "…" : s);
  const SUMMARY_KEYS = ["summary", "message", "action", "status", "ok", "files", "symbols", "matches", "count", "total", "rows", "cached", "exitCode"];
  for (const block of result.content) {
    if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
      const trimmed = block.text.trim();
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        try {
          const parsed = JSON.parse(trimmed);
          if (Array.isArray(parsed)) {
            const head = parsed.length > 0 && typeof parsed[0] === "object" && parsed[0] !== null
              ? Object.entries(parsed[0]).filter(([, v]) => ["string", "number", "boolean"].includes(typeof v)).slice(0, 3).map(([k, v]) => `${k}=${v}`).join(" · ")
              : "";
            return clip(head ? `[${parsed.length} items] ${head}` : `[${parsed.length} items]`);
          }
          if (parsed && typeof parsed === "object") {
            const parts = [];
            for (const k of SUMMARY_KEYS) {
              const v = parsed[k];
              if (v !== undefined && v !== null && ["string", "number", "boolean"].includes(typeof v)) {
                const sv = String(v).replace(/\s+/g, " ").trim();
                if (sv) parts.push(`${k}=${sv.length > 48 ? sv.slice(0, 47) + "…" : sv}`);
                if (parts.length >= 5) break;
              }
            }
            if (parts.length > 0) return clip(parts.join(" · "));
            const flat = trimmed.replace(/\s+/g, " ");
            return clip(flat);
          }
        } catch {}
      }
      const line = block.text.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || "";
      if (line) return clip(line);
    }
  }
  return "";
}

function createMcpServer(requestContext = {}) {
  const requestPrincipal = requestContext.principal || (IS_STDIO_MODE ? "stdio" : "http");
  const requestClientId = requestContext.clientId || (IS_STDIO_MODE ? "stdio" : "legacy");
  const requestPolicyOverrides = requestContext.policyOverrides || {};
  const globalGroups = normalizeToolGroups(config.enabledToolGroups);
  let effectiveToolGroups = globalGroups;
  let emptyToolGroupsIntersection = Array.isArray(globalGroups) && globalGroups.length === 0;
  if (requestPolicyOverrides.enabledToolGroups !== undefined) {
    const baseGroups = globalGroups !== null ? globalGroups : ALL_TOOL_GROUP_NAMES;
    const overrideGroups = normalizeToolGroups(requestPolicyOverrides.enabledToolGroups);
    const inter = overrideGroups ? overrideGroups.filter((g) => baseGroups.includes(g)) : [];
    effectiveToolGroups = inter;
    emptyToolGroupsIntersection = inter.length === 0;
  }
  const explicitEnabledToolsSet = Array.isArray(requestPolicyOverrides.enabledTools)
    ? new Set(requestPolicyOverrides.enabledTools.map((t) => String(t || "").trim()).filter(Boolean))
    : null;
  const isToolAllowedForRequest = (name) => {
    if (emptyToolGroupsIntersection || !isToolEnabledForGroups(name, effectiveToolGroups)) return false;
    if (explicitEnabledToolsSet && !explicitEnabledToolsSet.has(name)) return false;
    return true;
  };
  const canClientAccessSharedMemory = () => {
    if (!isToolAllowedForRequest("local_memory")) return false;
    const { memoryPath, sidecarPath, handoffPath } = getMemoryPaths();
    try {
      const checkFn = hasRestrictedClientRoots() ? resolvePathSafe : assertPathNotSensitiveSafe;
      checkFn(memoryPath); checkFn(sidecarPath); checkFn(handoffPath);
    } catch { return false; }
    return !(isSensitivePathSafe(memoryPath) || isSensitivePathSafe(sidecarPath) || isSensitivePathSafe(handoffPath));
  };

  const server = new McpServer(
    { name: "gemini-local-master-hub", version: HUB_VERSION },
    {
      instructions:
        "Prefer dedicated local tools (system_inspect, find_files, grep_search, ast_grep, code_graph, doc_search, batch_search, read_file(symbol), read_document, data_query, web_fetch, batch_read, code_outline, write_file, edit_file(verifyCommand), batch_edit, fs_manage, run_script, run_checks, git_inspect, git_action, local_skills, mcp_hub(list_namespaces/search/call), code_mode, run_pipeline) over run_shell to save round-trips. Use code_mode to loop/filter/compose multiple Hub tools in 1 turn, code_graph for call chains/impact analysis, ast_grep for syntax-aware search/refactor, doc_search for BM25 Markdown docs search, read_document for PDF (incl. scanned PDF OCR)/Office->Markdown, data_query for DuckDB SQL on CSV/JSONL/Parquet, web_fetch for localhost APIs & clean webpage Markdown, local_skills for SKILL.md SOPs, and mcp_hub for external MCPs (e.g. Magpie). Keep wait_task maxWaitSec within 10-15s over remote MCP."
    }
  );
  const _origRegisterTool = server.tool.bind(server);
  const registeredToolNames = [];
  const toolCatalog = [];
  server.tool = (name, ...rest) => {
    if (!isToolAllowedForRequest(name)) return;
    registeredToolNames.push(name);
    const desc = typeof rest[0] === "string" ? rest[0] : "";
    const schemaObj = (rest[1] && typeof rest[1] === "object" && !Array.isArray(rest[1]) && typeof rest[1] !== "function")
      ? rest[1]
      : ((rest[0] && typeof rest[0] === "object" && typeof rest[0] !== "function") ? rest[0] : null);
    const params = schemaObj ? Object.keys(schemaObj) : [];
    const paramDetails = schemaObj
      ? Object.entries(schemaObj).map(([k, v]) => ({
        name: k,
        description: typeof v?.description === "string" ? v.description : (typeof v?._def?.description === "string" ? v._def.description : "")
      }))
      : [];
    toolCatalog.push({ name, group: getToolGroup(name) || "other", description: desc, params, paramDetails });
    return _origRegisterTool(name, ...rest);
  };

  const toolCtx = {
    IS_WIN,
    IS_STDIO_MODE,
    ROOT_DIR,
    DATA_DIR,
    USER_HOME,
    BRAIN_DIR,
    TASKS_DIR,
    TRASH_DIR,
    TMP_CAPTURES_DIR,
    DEFAULT_CWD: getDefaultCwd(),
    DEFAULT_WORKSPACE: getDefaultWorkspace(),
    requestClientId,
    requestPrincipal,
    getConfig: () => configStore.getConfig(),
    getMemoryPaths,
    audit,
    resolvePathSafe,
    isSensitivePathSafe,
    assertPathNotSensitiveSafe,
    checkSensitiveParentSafe,
    canClientAccessSharedMemory,
    hasRestrictedClientRoots,
    redactText: (s) => redactSecrets(s, { enabled: config.secretShield !== false }).text,
    getEffectiveDefaultCwd,
    getEffectiveDefaultWorkspace,
    notifyDesktop,
    execFileAsync,
    execPowershellAsync,
    killProcessTree,
    buildPowershellInvocation,
    buildShellInvocation,
    prepareTempScriptFile,
    readTailLinesSafe,
    readFreshConfigSafe,
    mergeFreshPath,
    resolveCmdShimTarget,
    supportsWindowsSandbox,
    isValidTaskId,
    detectProxyUrl,
    canUseWin32DesktopFallback,
    runWin32DesktopFallback,
    runWin32WorkerAction,
    callDevtoolsTool,
    getDevtoolsStatus,
    reconnectDevtoolsBridge,
    captureToTempPng,
    clickWithFallback,
    visionInspectGemini,
    fsManageSafe: (opts) => fsManageSafe({ ...opts, assertNotSensitiveParent: checkSensitiveParentSafe }),
    fileReceipts,
    checkpointStore,
    mcpHub,
    onMcpStatusChange: () => telemetry?.emitLiveEvent("mcp_status", { externalMcp: mcpHub.listServers() }),
    terminalSessions,
    scanLocalMcpConfigs,
    systemInspectSafe,
    resolveRipgrepPath,
    formatReadFileRangeOutput,
    launchAntigravityTask,
    launchGeminiCliTask,
    buildAgentRegistry,
    collectLocalSkills,
    expandAgentArgs,
    spawnAsyncJob,
    runManagedSyncProcess,
    runWarmShell,
    runWarmPython,
    recordCallProgress: (tail) => {
      const cid = mcpCallContext.getStore()?.callId;
      if (cid) telemetry?.recordCallProgress(cid, tail);
    },
    loadTask,
    reconcileTaskIfDead,
    sliceIncremental,
    compactLogSafe,
    taskProcesses,
    activeTaskCancels,
    tasks,
    localMemorySafe,
    memorySync,
    getRegisteredToolNames: () => [...registeredToolNames],
    getToolCatalog: () => [...toolCatalog],
    getHubRuntimeDiagnostics: () => ({
      version: HUB_VERSION,
      mcpPool: mcpServerPool.getStats(),
      sqliteAudit: sqliteAuditStore.getStats(),
      plugins: pluginRegistry.getSummary(),
      tunnel: tunnelSupervisor.getStatus()
    }),
    invokeInternalTool: async (name, args, extra) => {
      const h = server.server?._requestHandlers?.get("tools/call");
      if (typeof h !== "function") throw new Error("Internal tools/call handler unavailable");
      return await h({ method: "tools/call", params: { name, arguments: args || {} } }, { ...(extra || {}), __hubInternal: true });
    }
  };

  attachDomainServices(toolCtx);

  registerCoreFsGitTools(server, toolCtx);
  registerDesktopTools(server, toolCtx);
  registerBrowserTools(server, toolCtx);
  registerSystemTools(server, toolCtx);
  registerAgentTaskTools(server, toolCtx);
  registerPipelineTools(server, toolCtx);
  registerTerminalTools(server, toolCtx);
  registerPowerTools(server, toolCtx);
  registerCqrsFacadeTools(server, toolCtx);
  registerLoadedPlugins(server, pluginRegistry.getPlugins(), toolCtx, {
    registerToolGroup: registerDynamicPluginTool,
    registerToolPolicy: registerDynamicToolPolicy,
    markReadOnlyAnnotation: (toolName) => READ_ONLY_ANNOTATION_TOOLS.add(toolName)
  });

  const handlers = server.server?._requestHandlers;
  if (!(handlers instanceof Map)) {
    throw new Error("Fatal security error: MCP SDK internal _requestHandlers Map is unavailable; refusing to start without security middleware (fail-closed).");
  }

  const groupsKey = emptyToolGroupsIntersection ? "__empty__" : (effectiveToolGroups ? [...effectiveToolGroups].sort().join(",") : "__all__");
  const explicitToolsKey = explicitEnabledToolsSet ? [...explicitEnabledToolsSet].sort().join(",") : "__all__";
  const origList = handlers.get("tools/list");
  if (typeof origList === "function") {
    handlers.set("tools/list", async (request, extra) => {
      const rawExp = String(requestPolicyOverrides.exposureMode || config.exposureMode || "").trim().toLowerCase();
      const exposureMode = (rawExp === "cqrs" || rawExp === "progressive" || rawExp === "full")
        ? rawExp
        : (IS_STDIO_MODE ? "full" : "cqrs");
      await pluginRegistry.syncIfChanged();
      const cacheKey = `${configStore.getPolicyEpoch()}|${groupsKey}|${explicitToolsKey}|${exposureMode}|${getExtToolsSignature()}|p${pluginRegistry.getEpoch()}`;
      const cached = toolsListCache.get(cacheKey);
      if (cached) {
        toolsListCache.delete(cacheKey);
        toolsListCache.set(cacheKey, cached);
        try {
          const cnt = Array.isArray(cached?.tools) ? cached.tools.length : 0;
          telemetry.recordPulse({ source: "mcp", phase: "flash", scene: "sync", label: "能力同步", detail: `${cnt} 工具`, ttlMs: 1200 });
        } catch {}
        return cached;
      }
      const rawRes = await origList(request, extra);
      const allTools = rawRes?.tools || [];
      let filteredTools;
      if (exposureMode === "cqrs") {
        filteredTools = allTools.filter((t) => CQRS_FACADE_TOOLS.has(t?.name) || String(t?.name || "").startsWith("mcp_ext_"));
      } else if (exposureMode === "progressive") {
        filteredTools = allTools.filter((t) => PROGRESSIVE_CORE_TOOLS.has(t?.name) || String(t?.name || "").startsWith("mcp_ext_"));
      } else {
        filteredTools = allTools.filter((t) => !CQRS_WRAPPER_ONLY_TOOLS.has(t?.name));
      }
      const res = { ...rawRes, tools: filteredTools };
      for (const t of res?.tools || []) {
        if (t?.inputSchema && typeof t.inputSchema === "object") {
          t.inputSchema = sanitizeMcpInputSchema(t.inputSchema);
        }
        if (t?.name && !t.annotations) {
          t.annotations = READ_ONLY_ANNOTATION_TOOLS.has(t.name)
            ? { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
            : (NON_DESTRUCTIVE_MIXED_TOOLS.has(t.name)
              ? { readOnlyHint: false, destructiveHint: false, openWorldHint: false }
              : { readOnlyHint: false, destructiveHint: true, openWorldHint: false });
        }
      }
      if (toolsListCache.size >= MAX_TOOLS_LIST_CACHE) {
        const oldest = toolsListCache.keys().next().value;
        if (oldest !== undefined) toolsListCache.delete(oldest);
      }
      toolsListCache.set(cacheKey, res);
      try {
        const listArr = Array.isArray(res?.tools) ? res.tools : [];
        const scTok = estimateTextTokens(JSON.stringify(listArr));
        telemetry.recordSchemaSnapshot({ toolCount: listArr.length, schemaTokens: scTok });
        telemetry.recordPulse({ source: "mcp", phase: "flash", scene: "sync", label: "能力同步", detail: `${listArr.length} 工具`, ttlMs: 1200 });
      } catch {}
      return res;
    });
  } else {
    try { server.server?.registerCapabilities?.({ tools: {} }); } catch {}
    handlers.set("tools/list", async () => ({ tools: [] }));
  }

  const origCall = handlers.get("tools/call");
  handlers.set("tools/call", async (request, extra) => {
    syncConfigFromDiskIfChanged();
    const toolName = String(request?.params?.name || "");
    const toolArgs = (request?.params?.arguments && typeof request.params.arguments === "object" && !Array.isArray(request.params.arguments))
      ? request.params.arguments
      : {};
    const t0 = Date.now();

    if (!registeredToolNames.includes(toolName)) {
      const isKnownHubTool = Boolean(getToolGroup(toolName));
      if (isKnownHubTool && !isToolAllowedForRequest(toolName)) {
        const msg = `[Permission denied] Tool "${toolName}" is not enabled in current toolGroups.`;
        auditLogger.log(toolName, { blocked: msg, clientId: requestClientId }, { ok: false, durationMs: Date.now() - t0, blockedBy: "client_permission", principal: requestPrincipal });
        return { content: [{ type: "text", text: msg }], isError: true };
      }
      const suggestions = suggestClosestTools(toolName, registeredToolNames, 3);
      const msg = `Unknown tool "${toolName}".${suggestions.length ? ` Did you mean: ${suggestions.join(", ")}?` : ""}`;
      auditLogger.log(toolName || "(empty)", { unknownTool: true, suggestions }, { ok: false, durationMs: Date.now() - t0, principal: requestPrincipal });
      return { content: [{ type: "text", text: msg }], isError: true };
    }
    if (!isToolAllowedForRequest(toolName)) {
      const msg = `[Permission denied] Tool "${toolName}" is not enabled in current toolGroups.`;
      auditLogger.log(toolName, { blocked: msg, clientId: requestClientId }, { ok: false, durationMs: Date.now() - t0, blockedBy: "client_permission", principal: requestPrincipal });
      return { content: [{ type: "text", text: msg }], isError: true };
    }

    const policyCheck = evaluateToolPolicy(toolName, toolArgs, {
      readOnlyMode: Boolean(config.readOnlyMode || requestPolicyOverrides.readOnlyMode),
      disableShell: Boolean(config.disableShell || requestPolicyOverrides.disableShell),
      securityProfile: mergeSecurityProfile(config.securityProfile, requestPolicyOverrides.securityProfile),
      pauseWrites: Boolean(config.pauseWrites || requestPolicyOverrides.pauseWrites)
    });
    if (!policyCheck.allowed) {
      auditLogger.log(toolName, { blocked: policyCheck.reason }, { ok: false, durationMs: Date.now() - t0, blockedBy: "policy", principal: requestPrincipal });
      return { content: [{ type: "text", text: policyCheck.reason }], isError: true };
    }

    const lockSlot = config.disableResourceLock ? null : resolveResourceLockSlot(toolName, toolArgs);
    const lockLease = resourceLocker.acquire(lockSlot, requestClientId, toolName, { stickyMs: Number(config.resourceLockStickyMs) || 15000 });
    if (!lockLease.acquired) {
      auditLogger.log(toolName, { lockSlot, owner: lockLease.owner, ownerTool: lockLease.ownerTool }, { ok: false, durationMs: Date.now() - t0, blockedBy: "resource_lock", principal: requestPrincipal });
      return { content: [{ type: "text", text: lockLease.message }], isError: true };
    }
    if (lockSlot) telemetry.emitLiveEvent("locks_update", { activeLocks: resourceLocker.getLocks() });

    const callId = `c_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const isInternalFacadeDelegation = Boolean(extra?.__hubInternal && !extra?.__hubCodeMode);
    const argsSummary = isInternalFacadeDelegation ? "" : telemetry.summarizeLiveArgs(toolName, toolArgs);
    const callCtx = {
      toolName, detail: null, clientId: requestClientId, principal: requestPrincipal, callId,
      allowedRoots: Array.isArray(requestPolicyOverrides.allowedRoots) ? requestPolicyOverrides.allowedRoots : null
    };
    if (!isInternalFacadeDelegation) {
      telemetry.recordCallStart({ callId, clientId: requestClientId, principal: requestPrincipal, toolName, argsSummary, startedMs: t0 });
    }
    let rawRes;
    try {
      rawRes = typeof origCall !== "function"
        ? { content: [{ type: "text", text: `[Permission denied] No tools are enabled for client "${requestClientId}".` }], isError: true }
        : await mcpCallContext.run(callCtx, () => origCall(request, extra));
    } catch (err) {
      const durationMs = Date.now() - t0;
      if (!isInternalFacadeDelegation) {
        const errMsg = String(err?.message || err).slice(0, 160);
        const errTok = estimateMcpCallTokens(toolName, toolArgs, null);
        telemetry.recordCallEnd({ callId, clientId: requestClientId, principal: requestPrincipal, toolName, argsSummary, ok: false, durationMs, errorSummary: errMsg, resultSummary: "", inTokens: errTok.inTokens, outTokens: 0, savedTokens: 0, imageCount: 0 });
        auditLogger.log(toolName, callCtx.detail ?? { argKeys: Object.keys(toolArgs).slice(0, 12), error: String(err?.message || err).slice(0, 300) }, { ok: false, durationMs, redactedCount: 0, principal: requestPrincipal });
      }
      throw err;
    } finally {
      lockLease.release();
      if (lockSlot) telemetry.emitLiveEvent("locks_update", { activeLocks: resourceLocker.getLocks() });
    }

    const shieldOn = config.secretShield !== false;
    const { result, redactedCount } = redactMcpToolResult(rawRes, { enabled: shieldOn });
    const durationMs = Date.now() - t0;
    const callOk = !result?.isError;
    if (!isInternalFacadeDelegation) {
      const firstLine = extractFirstNonEmptyLine(result, 160);
      const tok = estimateMcpCallTokens(toolName, toolArgs, result);
      telemetry.recordCallEnd({
        callId,
        clientId: requestClientId,
        principal: requestPrincipal,
        toolName,
        argsSummary,
        ok: callOk,
        durationMs,
        redactedCount,
        errorSummary: callOk ? "" : firstLine,
        resultSummary: callOk ? firstLine : "",
        inTokens: tok.inTokens,
        outTokens: tok.outTokens,
        savedTokens: tok.savedTokens,
        imageCount: tok.imageCount
      });
      auditLogger.log(toolName, callCtx.detail ?? { argKeys: Object.keys(toolArgs).slice(0, 12) }, { ok: callOk, durationMs, redactedCount, principal: requestPrincipal });
    }

    collapseTextBlocks(result);

    if (config.sharedMemorySync !== false && mcpCallContext.run(callCtx, () => canClientAccessSharedMemory())) {
      try {
        const actionLower = String(toolArgs?.action || "").toLowerCase();
        if (!result?.isError) {
          if (toolName === "local_memory" && actionLower === "read") memorySync.markClientSynced(requestClientId);
          else {
            const handoffSummary = summarizeToolHandoff(toolName, toolArgs);
            if (handoffSummary) memorySync.recordHandoff({ clientId: requestClientId, toolName, summary: handoffSummary });
          }
        }
        const isReadOnlyClient = Boolean(
          config.readOnlyMode || requestPolicyOverrides.readOnlyMode ||
          mergeSecurityProfile(config.securityProfile, requestPolicyOverrides.securityProfile) === "readonly"
        );
        if (!extra?.__hubInternal && !isReadOnlyClient && !(toolName === "local_memory" && actionLower === "read")) {
          const rawSyncNote = memorySync.consumeDeltaForClient(requestClientId);
          if (rawSyncNote) {
            injectSharedMemoryNote(result, redactSecrets(rawSyncNote, { enabled: shieldOn }).text);
          }
        }
      } catch {}
    }

    return result;
  });

  return server;
}

const authRateLimiter = createAuthRateLimiter();

function resolveAuthorizedClient(req, pathname) {
  const authHeader = req.headers["authorization"] || "";
  if (timingSafeEqualStr(pathname, config.secretPath)) {
    if (!config.requireBearerHeader || timingSafeEqualStr(authHeader, `Bearer ${config.bearerToken}`)) {
      return { authorized: true, clientId: "legacy", principal: "legacy:secretPath", policyOverrides: {} };
    }
  }
  return { authorized: false, clientId: null, principal: null, policyOverrides: {} };
}

function getEndpoints() {
  const cfg = configStore.getConfig();
  const listenPort = cfg.port || 28790;
  const tStatus = tunnelSupervisor.getStatus();
  let baseOrigin = `http://127.0.0.1:${listenPort}`;
  if (tStatus.mode !== "local" && tStatus.mode !== "none") {
    if (tStatus.publicDomain) {
      baseOrigin = `https://${tStatus.publicDomain}`;
    } else {
      const urlFile = path.join(DATA_DIR, "current-public-url.txt");
      if (fs.existsSync(urlFile)) {
        try {
          const raw = fs.readFileSync(urlFile, "utf8").trim();
          if (raw) baseOrigin = new URL(raw).origin;
        } catch {}
      }
    }
  }
  return {
    baseOrigin,
    oauthUrl: `${baseOrigin}/mcp`,
    legacyMasked: `${baseOrigin}${maskSecretPath(cfg.secretPath)}`,
    legacyFull: `${baseOrigin}${cfg.secretPath || ""}`,
    localUrl: `http://127.0.0.1:${listenPort}${cfg.secretPath || ""}`
  };
}

const httpServer = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Invalid request URL or Host header" }));
    return;
  }
  syncConfigFromDiskIfChanged();
  const authMode = resolveEffectiveAuthMode(config);

  const corsApplied = applyCorsHeaders(req, res, config.allowedOrigins || []);
  if (req.method === "OPTIONS") {
    res.writeHead(corsApplied ? 204 : 403, corsApplied ? undefined : { "Content-Type": "application/json" });
    res.end(corsApplied ? undefined : JSON.stringify({ error: "Origin not allowed" }));
    return;
  }

  if (url.pathname === "/health" && req.method === "GET") {
    const remote = req.socket?.remoteAddress || "";
    const isLoopbackRemote = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
    const rawHost = String(req.headers.host || "").split(",")[0].trim();
    const hasProxyHeaders = Boolean(req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || req.headers["x-forwarded-host"]);
    if (!(isLoopbackRemote && !hasProxyHeaders && /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(rawHost))) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, status: "healthy" }));
      return;
    }
    await pluginRegistry.syncIfChanged();
    const mcpPort = config.port || 28790;
    sendCompressedJson(req, res, 200, JSON.stringify({
      ok: true, service: "gemini-local-master-hub", version: HUB_VERSION, platform: process.platform,
      authMode, secretShield: config.secretShield !== false, sensitivePathGuard: config.sensitivePathGuard !== false,
      readOnlyMode: Boolean(config.readOnlyMode), disableShell: Boolean(config.disableShell),
      securityProfile: config.securityProfile || "power", pauseWrites: Boolean(config.pauseWrites),
      enabledToolGroups: normalizeToolGroups(config.enabledToolGroups) || ALL_TOOL_GROUP_NAMES,
      win32DesktopFallback: canUseWin32DesktopFallback(),
      exposureMode: String(config.exposureMode || "cqrs").trim().toLowerCase() || "cqrs",
      mcpPool: mcpServerPool.getStats(),
      sqliteAudit: sqliteAuditStore.getStats(),
      plugins: pluginRegistry.getSummary(),
      tunnel: tunnelSupervisor.getStatus(),
      sharedMemorySync: config.sharedMemorySync !== false, activeLocks: resourceLocker.getLocks(),
      adminPort: config.disableAdminConsole ? null : (config.adminPort || (mcpPort + 1))
    }));
    return;
  }

  const clientIp = authRateLimiter.getClientIp(req, configStore.getConfig());
  if (authRateLimiter.isLimited(clientIp)) {
    res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "60" });
    res.end(JSON.stringify({ error: "Too Many Requests" }));
    return;
  }

  if (authMode === "oauth2" || authMode === "dual") {
    if (url.pathname === "/oauth/register" && req.method === "POST" && authRateLimiter.recordFailure(clientIp)) {
      res.writeHead(429, { "Content-Type": "application/json", "Retry-After": "60" });
      res.end(JSON.stringify({ error: "Too Many Requests" }));
      return;
    }
    try {
      const handled = await oauth2.handleOAuthHttp(req, res, url);
      if (handled) {
        if (req.method === "POST" && (url.pathname === "/oauth/authorize" || url.pathname === "/oauth/token") && (res.statusCode === 400 || res.statusCode === 401 || res.statusCode === 403)) {
          authRateLimiter.recordFailure(clientIp);
        }
        return;
      }
    } catch (err) {
      audit("oauth_http_error", err?.message || String(err), { ok: false });
      if (!res.headersSent) { res.writeHead(500, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "server_error" })); }
      return;
    }
  }

  let requestPrincipal = null;
  let requestClientId = "legacy";
  let requestPolicyOverrides = {};
  if (authMode === "oauth2" || (authMode === "dual" && url.pathname === "/mcp")) {
    if (url.pathname === "/mcp") {
      const oauthCheck = oauth2.verifyBearerToken(req.headers["authorization"]);
      if (!oauthCheck.ok) {
        authRateLimiter.recordFailure(clientIp);
        oauth2.sendWwwAuthenticate401(req, res, oauthCheck.expired ? "Access token expired" : "Bearer access token required");
        return;
      }
      requestClientId = `oauth_${deriveOAuthClientBucketId(oauthCheck.client_id)}`;
      requestPrincipal = `oauth:${oauthCheck.client_name || oauthCheck.client_id}`;
      if (config.oauthReadOnly) requestPolicyOverrides = { readOnlyMode: true, disableShell: true };
    } else {
      const limited = authRateLimiter.recordFailure(clientIp);
      res.writeHead(limited ? 429 : 403, limited ? { "Content-Type": "application/json", "Retry-After": "60" } : { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: limited ? "Too Many Requests" : "Forbidden" }));
      return;
    }
  } else {
    const authRes = resolveAuthorizedClient(req, url.pathname);
    if (!authRes.authorized) {
      const limited = authRateLimiter.recordFailure(clientIp);
      res.writeHead(limited ? 429 : 403, limited ? { "Content-Type": "application/json", "Retry-After": "60" } : { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: limited ? "Too Many Requests" : "Forbidden" }));
      return;
    }
    requestPrincipal = authRes.principal;
    requestClientId = authRes.clientId;
    requestPolicyOverrides = authRes.policyOverrides;
  }

  if (req.method === "POST") {
    const parsed = await readJsonBody(req, res, { allowEmpty: false });
    if (!parsed.ok) return;
    const mcpMethod = String(parsed.body?.method || "");
    telemetry.recordClientPresence(requestClientId, requestPrincipal, mcpMethod === "initialize" ? "connect" : (mcpMethod || "connect"));
    if (mcpMethod && mcpMethod !== "tools/call" && mcpMethod !== "tools/list") {
      telemetry.recordPulse({
        source: "mcp",
        phase: "flash",
        scene: "sync",
        label: mcpMethod === "initialize" ? "云端已连接" : (mcpMethod === "ping" ? "心跳同步" : "MCP 协议"),
        detail: mcpMethod,
        ttlMs: 1100
      });
    }
    attachMcpResponseCompression(req, res);

    await pluginRegistry.syncIfChanged();
    const lease = mcpServerPool.acquire({
      epochKey: `${configStore.getPolicyEpoch()}|${getExtToolsSignature()}|p${pluginRegistry.getEpoch()}`,
      poolKey: `${requestClientId}|${requestPrincipal}|${JSON.stringify(requestPolicyOverrides)}`,
      createServer: () => createMcpServer({ principal: requestPrincipal, clientId: requestClientId, policyOverrides: requestPolicyOverrides })
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    let leaseCleaned = false;
    const cleanupLease = (discard = false) => {
      if (leaseCleaned) return;
      leaseCleaned = true;
      Promise.resolve()
        .then(() => transport.close())
        .catch(() => {})
        .finally(() => lease.release({ discard }));
    };
    res.on("close", () => cleanupLease(false));
    try {
      await lease.server.connect(transport);
      await transport.handleRequest(req, res, parsed.body);
    } catch (err) {
      cleanupLease(true);
      audit("http_error", err?.message || String(err), { ok: false });
      if (!res.headersSent) { res.writeHead(500, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "Internal MCP transport error" })); }
    }
    return;
  }

  if (req.method === "HEAD") {
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end();
    return;
  }

  if (req.method === "DELETE") {
    res.writeHead(204, { "Cache-Control": "no-store" });
    res.end();
    return;
  }

  res.writeHead(405, { "Content-Type": "application/json", "Allow": "POST, HEAD, DELETE, OPTIONS" });
  res.end(JSON.stringify({ error: "Method Not Allowed (stateless Streamable HTTP MCP)" }));
});

httpServer.keepAliveTimeout = 65_000;
httpServer.headersTimeout = 66_000;
httpServer.requestTimeout = 620_000;

function acquireDaemonLock(listenPort, adminPort) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(DAEMON_LOCK_FILE, JSON.stringify({
        pid: process.pid,
        execPath: process.execPath,
        port: listenPort,
        adminPort,
        startedAt: new Date().toISOString()
      }), { encoding: "utf8", flag: "wx" });
      daemonLockOwned = true;
      return true;
    } catch (err) {
      if (err?.code !== "EEXIST") {
        console.error(`[gemini-local-master-hub] Failed to acquire daemon lock (${DAEMON_LOCK_FILE}): ${err?.message || err}`);
        return false;
      }
      let existingPid = 0;
      try { existingPid = Number(JSON.parse(fs.readFileSync(DAEMON_LOCK_FILE, "utf8"))?.pid || 0); } catch {}
      if (existingPid && existingPid !== process.pid && isPidAlive(existingPid)) {
        console.log(`[gemini-local-master-hub] Another daemon instance is already running (pid=${existingPid}). Exiting cleanly.`);
        return false;
      }
      try { fs.rmSync(DAEMON_LOCK_FILE, { force: true }); } catch {}
    }
  }
  return false;
}

function releaseDaemonLock() {
  if (!daemonLockOwned) return;
  daemonLockOwned = false;
  try {
    if (fs.existsSync(DAEMON_LOCK_FILE)) {
      const raw = JSON.parse(fs.readFileSync(DAEMON_LOCK_FILE, "utf8"));
      if (!raw?.pid || Number(raw.pid) === process.pid) fs.rmSync(DAEMON_LOCK_FILE, { force: true });
    }
  } catch {
    try { fs.rmSync(DAEMON_LOCK_FILE, { force: true }); } catch {}
  }
}

async function isHubAlreadyHealthy(portNum) {
  try {
    const res = await fetch(`http://127.0.0.1:${portNum}/health`, { signal: AbortSignal.timeout(1200) });
    if (!res.ok) return false;
    const data = await res.json();
    return Boolean(data?.ok && data?.service === "gemini-local-master-hub");
  } catch {
    return false;
  }
}

let fatalExiting = false;
process.on("uncaughtException", (err) => {
  console.error("[gemini-local-master-hub] Uncaught exception:", err?.stack || err);
  try { audit("uncaught_exception", err?.message || String(err)); } catch {}
  if (fatalExiting) return;
  fatalExiting = true;
  try { tunnelSupervisor.stop(); } catch {}
  releaseDaemonLock();
  for (const [taskId, child] of taskProcesses.entries()) {
    try { killProcessTreeBestEffort(child?.pid, child); } catch {}
    taskProcesses.delete(taskId);
  }
  const cleanup = Promise.allSettled([
    Promise.resolve().then(() => mcpHub.closeAll()),
    Promise.resolve().then(() => terminalSessions.closeAll()),
    Promise.resolve().then(() => shellPool.close()),
    Promise.resolve().then(() => pythonPool.close()),
    Promise.resolve().then(() => closeWin32DesktopWorker()),
    Promise.resolve().then(() => closeDevtoolsBridge()),
    Promise.resolve().then(() => sqliteAuditStore.close())
  ]);
  const exitTimer = setTimeout(() => process.exit(1), 450);
  if (typeof exitTimer.unref === "function") exitTimer.unref();
  cleanup.finally(() => { clearTimeout(exitTimer); process.exit(1); });
});

process.on("unhandledRejection", (reason) => {
  const msg = reason instanceof Error ? (reason.stack || reason.message) : String(reason);
  console.error("[gemini-local-master-hub] Unhandled rejection:", msg);
  try { audit("unhandled_rejection", msg.slice(0, 500)); } catch {}
});
process.on("exit", () => {
  try { shellPool.close(); } catch {}
  try { pythonPool.close(); } catch {}
  releaseDaemonLock();
});

if (IS_STDIO_MODE) {
  process.stdin.once("end", () => {
    try { shellPool.close(); } catch {}
    try { pythonPool.close(); } catch {}
    try { closeWin32DesktopWorker({ immediate: true }); } catch {}
  });
  (async () => {
    await mcpHub.warmDirectServers().catch(() => {});
    const stdioServer = createMcpServer({ principal: "stdio" });
    await stdioServer.connect(new StdioServerTransport());
    console.error(`[gemini-local-master-hub] Running in stdio MCP mode (v${HUB_VERSION}, ${process.platform})`);
  })().catch((err) => {
    console.error("[gemini-local-master-hub] Failed to start stdio MCP transport:", err?.stack || err);
    process.exit(1);
  });
} else {
  const listenHost = config.host || "127.0.0.1";
  const listenPort = config.port || 28790;
  const adminPort = config.adminPort || (listenPort + 1);

  if (WITH_TUNNEL) {
    if (await isHubAlreadyHealthy(listenPort)) {
      console.log(`[gemini-local-master-hub] Healthy hub is already listening on 127.0.0.1:${listenPort}. Exiting cleanly.`);
      process.exit(0);
    }
    if (!acquireDaemonLock(listenPort, adminPort)) {
      process.exit(0);
    }
  }

  httpServer.on("error", (err) => {
    try { audit("http_server_error", { code: err?.code, message: err?.message }); } catch {}
    releaseDaemonLock();
    if (err?.code === "EADDRINUSE") {
      console.error(`[gemini-local-master-hub] Port ${listenHost}:${listenPort} is already in use. Exiting with code ${EADDRINUSE_EXIT_CODE}.`);
      process.exit(EADDRINUSE_EXIT_CODE);
    }
    console.error(`[gemini-local-master-hub] HTTP server error (${err?.code || "UNKNOWN"}): ${err?.message || err}`);
    process.exit(1);
  });

  httpServer.listen(listenPort, listenHost, () => {
    const mode = resolveEffectiveAuthMode(config);
    if (mode === "oauth2") {
      console.log(`[gemini-local-master-hub] Listening on http://${listenHost}:${listenPort}/mcp (OAuth 2.1 + PIN)`);
      console.log(`[gemini-local-master-hub] OAuth 2.1 One-Time Approval PIN: ${oauth2.getPin()}`);
    } else if (mode === "dual") {
      console.log(`[gemini-local-master-hub] Listening on http://${listenHost}:${listenPort}${maskSecretPath(config.secretPath)} (SecretPath) & /mcp (OAuth 2.1 + PIN)`);
      console.log(`[gemini-local-master-hub] OAuth 2.1 One-Time Approval PIN: ${oauth2.getPin()}`);
    } else {
      console.log(`[gemini-local-master-hub] Listening on http://${listenHost}:${listenPort}${maskSecretPath(config.secretPath)} (SecretPath direct mode)`);
    }
    console.log(`[gemini-local-master-hub] Health check: http://${listenHost}:${listenPort}/health`);
    mcpHub.warmDirectServers().catch(() => {});
    if (WITH_TUNNEL) tunnelSupervisor.start();
    if (!IS_STDIO_MODE && process.env.NODE_ENV !== "test") {
      setTimeout(() => {
        try { Promise.resolve(prewarmWin32Worker?.()).catch(() => {}); } catch {}
        try { Promise.resolve(shellPool.prewarm()).catch(() => {}); } catch {}
        try { Promise.resolve(pythonPool.prewarm()).catch(() => {}); } catch {}
        try { Promise.resolve(mcpHub.warmCatalogServers?.()).then(() => telemetry?.emitLiveEvent("mcp_status", { externalMcp: mcpHub.listServers() })).catch(() => {}); } catch {}
      }, 150).unref();
    }
  });

  if (!config.disableAdminConsole) {
    adminConsoleHandle = startAdminConsole({
      port: adminPort,
      mcpPort: listenPort,
      version: HUB_VERSION,
      dataDir: DATA_DIR,
      getConfig: () => configStore.getConfig(),
      updateConfigLive,
      getEndpoints,
      getLiveSnapshot: () => telemetry.getLiveSnapshot(),
      subscribeLiveEvents: (fn) => telemetry.subscribeLive(fn),
      recordPulse: (p) => telemetry.recordPulse(p),
      cancelLiveTask,
      getLocks: () => resourceLocker.getLocks(),
      releaseLock: (slot) => {
        const res = resourceLocker.forceRelease(slot);
        telemetry.emitLiveEvent("locks_update", { activeLocks: resourceLocker.getLocks() });
        return res;
      },
      mcpHub,
      getTunnelStatus: () => tunnelSupervisor.getStatus(),
      oauth2,
      onClientActivity
    });
  }
}

let shuttingDown = false;
function gracefulShutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  try { tunnelSupervisor.stop(); } catch {}
  try { adminConsoleHandle?.close(); } catch {}
  try { httpServer?.close(); } catch {}
  releaseDaemonLock();
  for (const [taskId, child] of taskProcesses.entries()) {
    try { killProcessTreeBestEffort(child?.pid, child); } catch {}
    taskProcesses.delete(taskId);
  }
  const cleanup = Promise.allSettled([
    Promise.resolve().then(() => mcpHub.closeAll()),
    Promise.resolve().then(() => terminalSessions.closeAll()),
    Promise.resolve().then(() => shellPool.close()),
    Promise.resolve().then(() => pythonPool.close()),
    Promise.resolve().then(() => closeWin32DesktopWorker()),
    Promise.resolve().then(() => closeDevtoolsBridge()),
    Promise.resolve().then(() => sqliteAuditStore.close())
  ]);
  const timer = setTimeout(() => process.exit(exitCode), 2000);
  if (typeof timer.unref === "function") timer.unref();
  cleanup.finally(() => { clearTimeout(timer); process.exit(exitCode); });
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => gracefulShutdown(0));
}
