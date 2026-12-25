#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { configureCuaBridge, callCuaTool, getCuaStatus, closeCuaBridge } from "./cua-bridge.mjs";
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
import { ALL_TOOL_GROUP_NAMES, TOOL_GROUPS, normalizeToolGroups, isToolEnabledForGroups, getToolGroup } from "./tools/tool-groups.mjs";
import { registerCoreFsGitTools, readTailLinesSafe } from "./tools/core-fs-git-tools.mjs";
import { registerDesktopTools } from "./tools/desktop-tools.mjs";
import { registerBrowserTools } from "./tools/browser-tools.mjs";
import { registerSystemTools } from "./tools/system-tools.mjs";
import { registerAgentTaskTools } from "./tools/agent-task-tools.mjs";
import { registerPipelineTools } from "./tools/pipeline-tools.mjs";
import { registerTerminalTools } from "./tools/terminal-tools.mjs";
import { execFileAsync, execPowershellAsync, killProcessTreeBestEffort } from "./lib/exec-utils.mjs";
import { createTerminalSessionManager } from "./lib/terminal-sessions.mjs";
import { suggestClosestTools, computeToolMetrics, validatePolicyPatch, applyCorsHeaders, buildOpenApiSpec } from "./lib/openapi-bridge.mjs";
import {
  IS_WIN, DEVTOOLS_CONFIG_KEYS, maskSecretPath, resolveEffectiveAuthMode,
  timingSafeEqualStr, deriveOAuthClientBucketId, createAuthRateLimiter,
  sendCompressedJson, attachMcpResponseCompression, readJsonBody,
  getUpdateStatus as buildUpdateStatus, collapseTextBlocks, injectSharedMemoryNote,
  resolveSpecToolGroups, getClientsStateFromConfig, createConfigStore
} from "./core/config-store.mjs";
import { createWin32WorkerClient, IDEMPOTENT_WIN32_ACTIONS } from "./core/win32-worker-client.mjs";
import { createTaskEngine, createLiveTelemetry } from "./core/task-engine.mjs";

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));
let HUB_VERSION = "3.0.0";
try {
  const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8").replace(/^\uFEFF/, ""));
  if (pkgJson?.version) HUB_VERSION = String(pkgJson.version);
} catch {}

const IS_STDIO_MODE = process.argv.includes("--stdio") || process.env.MCP_TRANSPORT === "stdio";
const PRIVATE_REPO_URL = "https://github.com/xlhwkx/gemini-local-master-hub";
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
const EADDRINUSE_EXIT_CODE = 42;
const WIN32_DESKTOP_SCRIPT = path.join(ROOT_DIR, "win32-desktop.ps1");

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(TASKS_DIR, { recursive: true });
fs.mkdirSync(TMP_CAPTURES_DIR, { recursive: true });
configureEditBackupDir(path.join(DATA_DIR, "edit_backups"));

function canUseWin32DesktopFallback() {
  return IS_WIN && fs.existsSync(WIN32_DESKTOP_SCRIPT);
}

const {
  runWin32DesktopFallback, runWin32WorkerAction,
  captureToTempPng, clickWithFallback, closeWin32DesktopWorker
} = createWin32WorkerClient({
  win32Script: WIN32_DESKTOP_SCRIPT,
  tmpCapturesDir: TMP_CAPTURES_DIR,
  getCuaStatus,
  callCuaTool,
  canUseWin32DesktopFallback
});

const toolsListCache = new Map();
const MAX_TOOLS_LIST_CACHE = 64;
let mcpHub = null;
let adminConsoleHandle = null;

function reconfigureBridgesFromConfig(cfg, prevCfg = null) {
  if (!prevCfg || prevCfg.cuaDriverPath !== cfg.cuaDriverPath || prevCfg.cuaSocketPath !== cfg.cuaSocketPath) {
    configureCuaBridge(cfg.cuaDriverPath, cfg.cuaSocketPath);
  }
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
    reconfigureBridgesFromConfig(nextCfg, prevCfg);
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

const auditLogger = createAuditLogger({ dataDir: DATA_DIR, getSecretShieldEnabled: () => config.secretShield !== false });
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

reconfigureBridgesFromConfig(configStore.getConfig(), null);
const DEFAULT_CWD = getDefaultCwd();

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

const getUpdateStatus = () => buildUpdateStatus(HUB_VERSION, PRIVATE_REPO_URL);

function audit(tool, detail, meta = {}) {
  const activeCall = mcpCallContext.getStore();
  if (activeCall && activeCall.toolName === tool) { activeCall.detail = detail; return null; }
  return auditLogger.log(tool, detail, meta);
}

let telemetry = null;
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

telemetry = createLiveTelemetry({
  dataDir: DATA_DIR,
  getConfig: () => configStore.getConfig(),
  resourceLocker,
  listLiveTasks,
  buildAgentRegistry,
  getCuaStatus,
  getDevtoolsStatus,
  canUseWin32DesktopFallback,
  idempotentWin32Count: IDEMPOTENT_WIN32_ACTIONS.size,
  resolveRipgrepPath,
  mcpHub,
  onClientActivity: (id, ev, tn) => adminConsoleHandle?.notifyClientActivity?.(id, ev, tn)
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
  "desktop_list_windows", "desktop_get_window_state", "desktop_get_desktop_state"
]);
const NON_DESTRUCTIVE_MIXED_TOOLS = new Set([
  "run_checks", "project_diagnostics", "local_memory", "mcp_hub",
  "run_pipeline", "terminal_session", "browser_ask_user",
  "desktop_bring_to_front", "desktop_clipboard",
  "wait_task", "desktop_ocr_find", "desktop_find_image", "vision_inspect"
]);

function getExtToolsSignature() {
  try {
    const direct = mcpHub.getDirectTools();
    if (!Array.isArray(direct) || !direct.length) return "0";
    return direct.map((t) => `${t.serverId || ""}:${t.name || ""}:${t.description?.length || 0}`).join(";");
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
        "Tool routing policy: Prefer dedicated local tools (system_inspect, find_files, grep_search, batch_search, read_file, batch_read, code_outline, write_file, edit_file, batch_edit, fs_manage, run_script, run_checks, git_inspect, git_action, mcp_hub, etc.) and single-call multi-step run_pipeline over run_shell. Remote MCP timeout guard: When waiting on long-running or CPU-heavy background tasks, keep wait_task maxWaitSec within 10-15s (avoid >=45s blocking calls over remote MCP), or poll with get_task_status."
    }
  );
  const _origRegisterTool = server.tool.bind(server);
  const registeredToolNames = [];
  server.tool = (name, ...rest) => {
    if (!isToolAllowedForRequest(name)) return;
    registeredToolNames.push(name);
    return _origRegisterTool(name, ...rest);
  };

  const toolCtx = {
    IS_WIN,
    IS_STDIO_MODE,
    ROOT_DIR,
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
    callCuaTool,
    getCuaStatus,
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
    loadTask,
    reconcileTaskIfDead,
    sliceIncremental,
    compactLogSafe,
    taskProcesses,
    activeTaskCancels,
    tasks,
    localMemorySafe,
    memorySync,
    invokeInternalTool: async (name, args, extra) => {
      const h = server.server?._requestHandlers?.get("tools/call");
      if (typeof h !== "function") throw new Error("Internal tools/call handler unavailable");
      return await h({ method: "tools/call", params: { name, arguments: args || {} } }, { ...(extra || {}), __hubInternal: true });
    }
  };

  registerCoreFsGitTools(server, toolCtx);
  registerDesktopTools(server, toolCtx);
  registerBrowserTools(server, toolCtx);
  registerSystemTools(server, toolCtx);
  registerAgentTaskTools(server, toolCtx);
  registerPipelineTools(server, toolCtx);
  registerTerminalTools(server, toolCtx);

  const handlers = server.server?._requestHandlers;
  if (!(handlers instanceof Map)) {
    throw new Error("Fatal security error: MCP SDK internal _requestHandlers Map is unavailable; refusing to start without security middleware (fail-closed).");
  }

  const groupsKey = emptyToolGroupsIntersection ? "__empty__" : (effectiveToolGroups ? [...effectiveToolGroups].sort().join(",") : "__all__");
  const explicitToolsKey = explicitEnabledToolsSet ? [...explicitEnabledToolsSet].sort().join(",") : "__all__";
  const origList = handlers.get("tools/list");
  if (typeof origList === "function") {
    handlers.set("tools/list", async (request, extra) => {
      const cacheKey = `${configStore.getPolicyEpoch()}|${groupsKey}|${explicitToolsKey}|${getExtToolsSignature()}`;
      const cached = toolsListCache.get(cacheKey);
      if (cached) {
        toolsListCache.delete(cacheKey);
        toolsListCache.set(cacheKey, cached);
        return cached;
      }
      const res = await origList(request, extra);
      for (const t of res?.tools || []) {
        if (t?.inputSchema && typeof t.inputSchema === "object") delete t.inputSchema.$schema;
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
        const msg = `[Permission denied] Tool "${toolName}" is not enabled for client "${requestClientId}". Enable it in the Permission Center to allow access.`;
        auditLogger.log(toolName, { blocked: msg, clientId: requestClientId }, { ok: false, durationMs: Date.now() - t0, blockedBy: "client_permission", principal: requestPrincipal });
        return { content: [{ type: "text", text: msg }], isError: true };
      }
      const suggestions = suggestClosestTools(toolName, registeredToolNames, 3);
      const msg = `Unknown tool "${toolName}".${suggestions.length ? ` Did you mean: ${suggestions.join(", ")}?` : ""}`;
      auditLogger.log(toolName || "(empty)", { unknownTool: true, suggestions }, { ok: false, durationMs: Date.now() - t0, principal: requestPrincipal });
      return { content: [{ type: "text", text: msg }], isError: true };
    }
    if (!isToolAllowedForRequest(toolName)) {
      const msg = `[Permission denied] Tool "${toolName}" is not enabled for client "${requestClientId}". Enable it in the Permission Center to allow access.`;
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

    const callId = `c_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
    const argsSummary = telemetry.summarizeLiveArgs(toolName, toolArgs);
    const callCtx = {
      toolName, detail: null, clientId: requestClientId, principal: requestPrincipal, callId,
      allowedRoots: Array.isArray(requestPolicyOverrides.allowedRoots) ? requestPolicyOverrides.allowedRoots : null
    };
    telemetry.recordCallStart({ callId, clientId: requestClientId, principal: requestPrincipal, toolName, argsSummary, startedMs: t0 });
    let rawRes;
    try {
      rawRes = typeof origCall !== "function"
        ? { content: [{ type: "text", text: `[Permission denied] No tools are enabled for client "${requestClientId}".` }], isError: true }
        : await mcpCallContext.run(callCtx, () => origCall(request, extra));
    } catch (err) {
      const durationMs = Date.now() - t0;
      telemetry.recordCallEnd({ callId, clientId: requestClientId, principal: requestPrincipal, toolName, argsSummary, ok: false, durationMs });
      auditLogger.log(toolName, callCtx.detail ?? { argKeys: Object.keys(toolArgs).slice(0, 12), error: String(err?.message || err).slice(0, 300) }, { ok: false, durationMs, redactedCount: 0, principal: requestPrincipal });
      throw err;
    } finally {
      lockLease.release();
    }

    const shieldOn = config.secretShield !== false;
    const { result, redactedCount } = redactMcpToolResult(rawRes, { enabled: shieldOn });
    const durationMs = Date.now() - t0;
    const callOk = !result?.isError;
    telemetry.recordCallEnd({ callId, clientId: requestClientId, principal: requestPrincipal, toolName, argsSummary, ok: callOk, durationMs, redactedCount });
    auditLogger.log(toolName, callCtx.detail ?? { argKeys: Object.keys(toolArgs).slice(0, 12) }, { ok: callOk, durationMs, redactedCount, principal: requestPrincipal });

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
  const clientPaths = (config.clientPaths && typeof config.clientPaths === "object") ? config.clientPaths : null;
  let matched = null;
  let pathMatchedAnyClient = false;

  if (clientPaths) {
    for (const [rawId, entry] of Object.entries(clientPaths)) {
      const clientId = String(rawId || "").trim();
      if (!clientId) continue;
      const clientPath = typeof entry === "string" ? entry : (entry && typeof entry.path === "string" ? entry.path : "");
      if (!clientPath) continue;
      const pathOk = timingSafeEqualStr(pathname, clientPath);
      if (pathOk) pathMatchedAnyClient = true;
      if (pathOk && !matched) {
        const expectedBearer = (typeof entry === "object" && entry?.bearerToken) ? entry.bearerToken : config.bearerToken;
        const needBearer = (typeof entry === "object" && typeof entry?.requireBearerHeader === "boolean")
          ? entry.requireBearerHeader
          : Boolean(config.requireBearerHeader);
        if (!needBearer || timingSafeEqualStr(authHeader, `Bearer ${expectedBearer}`)) {
          const isObj = typeof entry === "object" && entry !== null;
          const expMs = isObj && entry.expiresAt ? Date.parse(entry.expiresAt) : NaN;
          const isExpired = Number.isFinite(expMs) && expMs <= Date.now();
          if (isExpired) {
            matched = {
              authorized: false,
              clientId,
              principal: `client:${clientId}`,
              policyOverrides: {},
              expired: true
            };
          } else {
            matched = {
              authorized: true,
              clientId,
              principal: `client:${clientId}`,
              policyOverrides: isObj ? {
                readOnlyMode: Boolean(entry.readOnlyMode),
                disableShell: Boolean(entry.disableShell),
                ...(entry.securityProfile ? { securityProfile: String(entry.securityProfile) } : {}),
                ...(entry.pauseWrites !== undefined ? { pauseWrites: Boolean(entry.pauseWrites) } : {}),
                ...(Array.isArray(entry.enabledToolGroups) ? { enabledToolGroups: entry.enabledToolGroups } : {}),
                ...(Array.isArray(entry.enabledTools) ? { enabledTools: entry.enabledTools } : {}),
                ...(Array.isArray(entry.allowedRoots) ? { allowedRoots: entry.allowedRoots } : {})
              } : {}
            };
          }
        }
      }
    }
  }
  if (matched) return matched;
  if (pathMatchedAnyClient) return { authorized: false, clientId: null, principal: null, policyOverrides: {} };
  if (timingSafeEqualStr(pathname, config.secretPath)) {
    if (!config.requireBearerHeader || timingSafeEqualStr(authHeader, `Bearer ${config.bearerToken}`)) {
      return { authorized: true, clientId: "legacy", principal: "legacy:secretPath", policyOverrides: {} };
    }
  }
  return { authorized: false, clientId: null, principal: null, policyOverrides: {} };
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
    const mcpPort = config.port || 28790;
    sendCompressedJson(req, res, 200, JSON.stringify({
      ok: true, service: "gemini-local-master-hub", version: HUB_VERSION, platform: process.platform,
      authMode, secretShield: config.secretShield !== false, sensitivePathGuard: config.sensitivePathGuard !== false,
      readOnlyMode: Boolean(config.readOnlyMode), disableShell: Boolean(config.disableShell),
      securityProfile: config.securityProfile || "power", pauseWrites: Boolean(config.pauseWrites),
      enabledToolGroups: normalizeToolGroups(config.enabledToolGroups) || ALL_TOOL_GROUP_NAMES,
      cuaSocket: getCuaStatus().attachedSocket || null, win32DesktopFallback: canUseWin32DesktopFallback(),
      multiClientCount: (config.clientPaths && typeof config.clientPaths === "object") ? Object.keys(config.clientPaths).length : 0,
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

  let effectivePathname = url.pathname;
  let openApiSubRoute = null;
  if (effectivePathname.endsWith("/openapi.json") && effectivePathname.length > "/openapi.json".length) {
    effectivePathname = effectivePathname.slice(0, -"/openapi.json".length);
    openApiSubRoute = { kind: "spec" };
  } else {
    const restIdx = effectivePathname.lastIndexOf("/rest/");
    if (restIdx > 0) {
      let restTool = "";
      try { restTool = decodeURIComponent(effectivePathname.slice(restIdx + "/rest/".length).trim()); } catch {}
      if (restTool && /^[a-zA-Z0-9._-]{1,80}$/.test(restTool)) {
        effectivePathname = effectivePathname.slice(0, restIdx);
        openApiSubRoute = { kind: "call", toolName: restTool };
      }
    }
  }

  let requestPrincipal = null;
  let requestClientId = "legacy";
  let requestPolicyOverrides = {};
  if (authMode === "oauth2" || (authMode === "dual" && effectivePathname === "/mcp")) {
    if (effectivePathname === "/mcp") {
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
    const authRes = resolveAuthorizedClient(req, effectivePathname);
    if (!authRes.authorized) {
      if (authRes.expired) auditLogger.log("client_expired", { clientId: authRes.clientId }, { ok: false, blockedBy: "client_expired", principal: authRes.principal });
      const limited = authRateLimiter.recordFailure(clientIp);
      res.writeHead(limited ? 429 : 403, limited ? { "Content-Type": "application/json", "Retry-After": "60" } : { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: limited ? "Too Many Requests" : (authRes.expired ? "Client credential expired" : "Forbidden") }));
      return;
    }
    requestPrincipal = authRes.principal;
    requestClientId = authRes.clientId;
    requestPolicyOverrides = authRes.policyOverrides;
  }

  if (openApiSubRoute?.kind === "spec" && req.method === "GET") {
    const { specOverrides, emptyIntersection } = resolveSpecToolGroups(configStore.getConfig(), requestPolicyOverrides, url.searchParams.get("groups"));
    const server = createMcpServer({ principal: requestPrincipal, clientId: requestClientId, policyOverrides: specOverrides });
    try {
      const listHandler = server.server?._requestHandlers?.get("tools/list");
      const listRes = emptyIntersection ? { tools: [] } : (typeof listHandler === "function" ? await listHandler({ method: "tools/list", params: {} }, {}) : { tools: [] });
      const rawHost = String(req.headers.host || "").split(",")[0].trim();
      const configuredPublicDomain = String(config.publicDomain || "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
      const validPublicDomain = configuredPublicDomain && configuredPublicDomain.toLowerCase() !== "mcp.example.com" ? configuredPublicDomain : "";
      const isValidHostSyntax = rawHost && !/[\s/\\@]/.test(rawHost) && /^(?:\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::\d{1,5})?$/i.test(rawHost);
      const extraAllowedSpecHosts = Array.isArray(config.oauthAllowedPublicHosts)
        ? config.oauthAllowedPublicHosts.map((h) => String(h || "").trim().toLowerCase()).filter(Boolean)
        : [];
      const rawHostLower = rawHost.toLowerCase();
      const rawHostNoPort = rawHostLower.replace(/:\d+$/, "");
      const validDomainLower = validPublicDomain ? validPublicDomain.toLowerCase() : "";
      const isTrustedSpecHost = isValidHostSyntax && (
        /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(rawHost) ||
        (validDomainLower && (rawHostLower === validDomainLower || rawHostNoPort === validDomainLower)) ||
        extraAllowedSpecHosts.includes(rawHostLower) ||
        extraAllowedSpecHosts.includes(rawHostNoPort) ||
        /\.(?:trycloudflare\.com|ngrok-free\.app|ngrok-free\.dev|ngrok\.app|ngrok\.dev|ngrok\.io|ts\.net)(?::\d+)?$/i.test(rawHost)
      );
      const safeHost = isTrustedSpecHost ? rawHost : (validPublicDomain || `127.0.0.1:${config.port || 28790}`);
      const isLoopbackReq = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(safeHost);
      const trustedForwardedProto = (!isLoopbackReq && isTrustedSpecHost) ? req.headers["x-forwarded-proto"] : "";
      const rawProto = String(trustedForwardedProto || (isLoopbackReq ? "http" : "https")).split(",")[0].trim().toLowerCase();
      const proto = (rawProto === "https" || rawProto === "http") ? rawProto : "https";
      const clientEntryForSpec = config.clientPaths?.[requestClientId];
      const needBearerForSpec = (typeof clientEntryForSpec === "object" && typeof clientEntryForSpec?.requireBearerHeader === "boolean")
        ? clientEntryForSpec.requireBearerHeader
        : Boolean(config.requireBearerHeader);
      const spec = buildOpenApiSpec({
        tools: listRes?.tools || [],
        serverUrl: `${proto}://${safeHost}${effectivePathname}/rest`,
        version: HUB_VERSION,
        maxOps: Number(url.searchParams.get("maxOps") || 30),
        authMode,
        requireBearerHeader: needBearerForSpec
      });
      sendCompressedJson(req, res, 200, JSON.stringify(spec), { "Cache-Control": "no-store" });
    } finally {
      server.close().catch(() => {});
    }
    return;
  }

  if (openApiSubRoute?.kind === "call" && req.method === "POST") {
    const parsed = await readJsonBody(req, res, { allowEmpty: true });
    if (!parsed.ok) return;
    if (!parsed.body || typeof parsed.body !== "object" || Array.isArray(parsed.body)) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "JSON body must be an object" }));
      return;
    }
    const server = createMcpServer({ principal: requestPrincipal, clientId: requestClientId, policyOverrides: requestPolicyOverrides });
    const ac = new AbortController();
    res.on("close", () => { if (!res.writableEnded) ac.abort(); });
    try {
      const callHandler = server.server?._requestHandlers?.get("tools/call");
      const out = await callHandler({ method: "tools/call", params: { name: openApiSubRoute.toolName, arguments: parsed.body || {} } }, { signal: ac.signal });
      const text = (out?.content || []).filter((c) => c?.type === "text").map((c) => c.text).join("\n");
      const status = out?.isError ? (text.includes("423 Locked") ? 423 : 400) : 200;
      sendCompressedJson(req, res, status, JSON.stringify({ ok: !out?.isError, tool: openApiSubRoute.toolName, text, content: out?.content || [] }), { "Cache-Control": "no-store" });
    } catch (err) {
      audit("openapi_rest_error", err?.message || String(err), { ok: false });
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "Internal tool execution error" }));
    } finally {
      server.close().catch(() => {});
    }
    return;
  }

  if (openApiSubRoute) {
    res.writeHead(405, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Method Not Allowed for OpenAPI/REST route" }));
    return;
  }

  if (req.method === "POST") {
    const parsed = await readJsonBody(req, res, { allowEmpty: false });
    if (!parsed.ok) return;
    telemetry.recordClientPresence(requestClientId, requestPrincipal, parsed.body?.method === "initialize" ? "connect" : (parsed.body?.method || "connect"));
    attachMcpResponseCompression(req, res);

    const server = createMcpServer({ principal: requestPrincipal, clientId: requestClientId, policyOverrides: requestPolicyOverrides });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, parsed.body);
    } catch (err) {
      audit("http_error", err?.message || String(err), { ok: false });
      if (!res.headersSent) { res.writeHead(500, { "Content-Type": "application/json" }); res.end(JSON.stringify({ error: "Internal MCP transport error" })); }
    }
    return;
  }

  res.writeHead(405, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Method Not Allowed (stateless Streamable HTTP MCP)" }));
});

httpServer.keepAliveTimeout = 65_000;
httpServer.headersTimeout = 66_000;
httpServer.requestTimeout = 620_000;

let fatalExiting = false;
process.on("uncaughtException", (err) => {
  console.error("[gemini-local-master-hub] Uncaught exception:", err?.stack || err);
  try { audit("uncaught_exception", err?.message || String(err)); } catch {}
  if (fatalExiting) return;
  fatalExiting = true;
  for (const [taskId, child] of taskProcesses.entries()) {
    try { killProcessTreeBestEffort(child?.pid, child); } catch {}
    taskProcesses.delete(taskId);
  }
  const cleanup = Promise.allSettled([
    Promise.resolve().then(() => mcpHub.closeAll()),
    Promise.resolve().then(() => terminalSessions.closeAll()),
    Promise.resolve().then(() => closeWin32DesktopWorker()),
    Promise.resolve().then(() => closeCuaBridge()),
    Promise.resolve().then(() => closeDevtoolsBridge())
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

if (IS_STDIO_MODE) {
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
  httpServer.on("error", (err) => {
    try { audit("http_server_error", { code: err?.code, message: err?.message }); } catch {}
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
  });

  if (!config.disableAdminConsole) {
    const adminPort = config.adminPort || (listenPort + 1);
    adminConsoleHandle = startAdminConsole({
      port: adminPort,
      mcpPort: listenPort,
      version: HUB_VERSION,
      dataDir: DATA_DIR,
      getConfig: () => configStore.getConfig(),
      updateConfig: updateConfigLive,
      rotateSecretPath: () => {
        const rotated = configStore.rotateSecretPath();
        auditLogger.log("secret_path_rotated", { masked: rotated.masked });
        return rotated;
      },
      getOAuthStatus: () => oauth2.getStatus(),
      rotatePin: () => oauth2.rotatePin(),
      revokeAllTokens: () => oauth2.revokeAllTokens(),
      revokeToken: (id) => oauth2.revokeTokenByHash(id),
      getAgents: () => Object.values(buildAgentRegistry().entries),
      setAgentEnabled: (id, enabled) => {
        const curAgents = (config.agents && typeof config.agents === "object") ? { ...config.agents } : {};
        curAgents[id] = { ...(curAgents[id] || {}), enabled: Boolean(enabled) };
        updateConfigLive({ agents: curAgents });
      },
      readAuditRecent: (opts) => auditLogger.readRecent(opts),
      getMetrics: () => computeToolMetrics({ dataDir: DATA_DIR }),
      validatePolicyPatch: (patch, cur) => validatePolicyPatch(patch, cur),
      getCheckpoints: (limit) => checkpointStore.listCheckpoints({ limit }),
      restoreCheckpoint: (id) => checkpointStore.restoreCheckpoint(id, { resolvePathSafe }),
      getMcpHubStatus: () => mcpHub.listServers(),
      scanMcpHub: () => scanLocalMcpConfigs(),
      reconnectMcpHub: (id) => mcpHub.reconnect(id),
      toolGroupsCatalog: TOOL_GROUPS,
      getClientsState: () => getClientsStateFromConfig(configStore.getConfig(), resourceLocker),
      releaseLock: (slot) => resourceLocker.forceRelease(slot),
      getClientPermissions: () => configStore.getClientPermissions(),
      saveClientPermission: (clientId, patch = {}) => {
        const res = configStore.saveClientPermission(clientId, patch);
        if (res.ok) {
          auditLogger.log("client_permission_updated", { clientId: res.clientId, securityProfile: res.securityProfile, pauseWrites: res.pauseWrites, policyEpoch: res.policyEpoch });
          telemetry.emitLiveEvent("client_permission_updated", { clientId: res.clientId, policyEpoch: res.policyEpoch });
          return { ok: true, clientId: res.clientId, policyEpoch: res.policyEpoch };
        }
        return res;
      },
      createClientPath: (clientId, opts = {}) => {
        const res = configStore.createClientPath(clientId, opts);
        if (res.ok) {
          auditLogger.log("client_path_created", { clientId: res.clientId, securityProfile: res.securityProfile, masked: res.masked });
          telemetry.emitLiveEvent("client_permission_updated", { clientId: res.clientId, policyEpoch: 1 });
          return { ok: true, clientId: res.clientId, secretPath: res.secretPath, masked: res.masked };
        }
        return res;
      },
      deleteClientPath: (clientId) => {
        const res = configStore.deleteClientPath(clientId);
        if (res.ok) {
          auditLogger.log("client_path_deleted", { clientId: res.clientId });
          telemetry.emitLiveEvent("client_permission_updated", { clientId: res.clientId, deleted: true });
        }
        return res;
      },
      getLiveSnapshot: () => telemetry.getLiveSnapshot(),
      getHealthMatrix: () => telemetry.buildHealthMatrix(),
      getTasksList: (limit) => listLiveTasks(limit),
      cancelTask: (id) => cancelLiveTask(id),
      getUpdateStatus,
      checkUpdateNow: async () => getUpdateStatus(),
      snoozeUpdate: () => getUpdateStatus(),
      skipUpdate: () => getUpdateStatus(),
      simulateUpdate: () => getUpdateStatus(),
      runSelfUpdate: async () => ({ ok: false, error: "Remote self-update disabled in private self-hosted build" }),
      subscribeLive: (fn) => telemetry.subscribeLive(fn),
      tunnelModeOverride: String(process.env.GEMINI_HUB_TUNNEL_MODE_OVERRIDE || "").trim().toLowerCase()
        || (process.argv.includes("--local") || process.argv.includes("--no-tunnel") ? "none" : ""),
      maskSecretPath
    });
  }
}

let shuttingDown = false;
function gracefulShutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  try { adminConsoleHandle?.close(); } catch {}
  try { httpServer?.close(); } catch {}
  for (const [taskId, child] of taskProcesses.entries()) {
    try { killProcessTreeBestEffort(child?.pid, child); } catch {}
    taskProcesses.delete(taskId);
  }
  const cleanup = Promise.allSettled([
    Promise.resolve().then(() => mcpHub.closeAll()),
    Promise.resolve().then(() => terminalSessions.closeAll()),
    Promise.resolve().then(() => closeWin32DesktopWorker()),
    Promise.resolve().then(() => closeCuaBridge()),
    Promise.resolve().then(() => closeDevtoolsBridge())
  ]);
  const timer = setTimeout(() => process.exit(exitCode), 2000);
  if (typeof timer.unref === "function") timer.unref();
  cleanup.finally(() => { clearTimeout(timer); process.exit(exitCode); });
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => gracefulShutdown(0));
}
