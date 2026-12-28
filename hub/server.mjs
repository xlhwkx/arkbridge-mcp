#!/usr/bin/env node
// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import {
  redactSecrets,
  redactMcpToolResult,
  validateToolPathArgs,
  evaluateToolPolicy,
  createAuditLogger,
  createFileReceiptLedger,
  resolveResourceLockSlot,
  createClientResourceLocker
} from "./security-core.mjs";
import {
  IS_WIN,
  maskSecretPath,
  resolveEffectiveAuthMode,
  timingSafeEqualStr,
  deriveOAuthClientBucketId,
  attachMcpResponseCompression,
  sendCompressedJson,
  createAuthRateLimiter,
  createConfigStore
} from "./core/config-store.mjs";
import { createMcpServerPool } from "./core/mcp-server-pool.mjs";
import { attachDomainServices } from "./core/service-container.mjs";
import { createSqliteAuditStore } from "./core/sqlite-audit-store.mjs";
import { createHotPluginRegistry, sanitizeMcpInputSchema } from "./core/plugin-loader.mjs";
import { applyCorsHeaders, computeToolMetrics } from "./core/policy-utils.mjs";
import { createWarmPythonPool } from "./core/python-pool.mjs";
import { createWarmShellPool } from "./core/shell-pool.mjs";
import { createTaskEngine, createLiveTelemetry, estimateMcpCallTokens } from "./core/task-engine.mjs";
import { createWin32WorkerClient, IDEMPOTENT_WIN32_ACTIONS } from "./core/win32-worker-client.mjs";

import { createOAuth2Manager } from "./oauth2.mjs";
import { buildSwarmNerveAnchor, getActiveSwarmWave, closeSwarmDbs } from "./lib/swarm-orchestrator.mjs";
import { createMcpHubManager, scanLocalMcpConfigs } from "./mcp-hub.mjs";
import { createDevtoolsBridge } from "./devtools-bridge.mjs";
import { startAdminConsole } from "./admin-console.mjs";
import * as localTools from "./local-tools.mjs";
import {
  execFileAsync,
  execPowershellAsync,
  buildPowershellInvocation,
  configureEditBackupDir
} from "./lib/exec-utils.mjs";
import { resolveRipgrepPath } from "./lib/ripgrep-search.mjs";

import {
  getToolGroup,
  isToolEnabledForGroups,
  registerDynamicPluginTool,
  unregisterDynamicPluginTool
} from "./tools/tool-groups.mjs";
import {
  registerDynamicToolPolicy,
  unregisterDynamicToolPolicy
} from "./core/security/policy-engine.mjs";
import { registerCoreFsGitTools, readTailLinesSafe, readFileLineRangeSafe } from "./tools/core-fs-git-tools.mjs";
import { registerPowerTools } from "./tools/power-tools.mjs";
import { registerSystemTools } from "./tools/system-tools.mjs";
import { registerPipelineTools } from "./tools/pipeline-tools.mjs";
import { registerTerminalTools } from "./tools/terminal-tools.mjs";
import { registerDesktopTools } from "./tools/desktop-tools.mjs";
import { registerBrowserTools } from "./tools/browser-tools.mjs";
import { registerAgentAndTaskTools } from "./tools/agent-task-tools.mjs";
import { registerCqrsFacadeTools } from "./tools/cqrs-facades.mjs";

import { createKernelExecutionPipeline } from "./kernel/middleware-pipeline.mjs";
import { createDefaultCatalogTransforms } from "./kernel/transforms.mjs";
import {
  createBuiltinDomainProvider,
  createHotPluginProvider,
  createFederatedMcpProvider
} from "./kernel/providers.mjs";
import {
  SUPPORTED_MCP_PROTOCOLS,
  handleDualEraStatelessRpc,
  verifyMcpRoutingHeaders,
  extractInboundTraceparent
} from "./kernel/kernel-host.mjs";
import { createPrivacyMasker } from "./kernel/privacy-masker.mjs";
import { createNerveEngine, buildArkBridgeServerInstructions } from "./kernel/nerve-engine.mjs";
import { mountMcpResourcesAndPrompts } from "./kernel/resources-and-prompts.mjs";
import { manageOsAutostartService } from "./lib/client-wiring.mjs";
import { createTunnelSupervisor } from "./core/tunnel-supervisor.mjs";

const __filename = fileURLToPath(import.meta.url);
const ROOT_DIR = path.dirname(__filename);

export const HUB_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"));
    if (pkg?.version && typeof pkg.version === "string") return pkg.version.trim();
  } catch {}
  return "1.0.0";
})();
export const SERVER_NAME = "arkbridge-mcp";

const READ_ONLY_ANNOTATION_TOOLS = new Set([
  "fs_read",
  "fs_search",
  "code_intel",
  "repo_pack",
  "data_query",
  "git_inspect",
  "system_inspect",
  "desktop_observe",
  "task_query",
  "memory_recall",
  "local_skills",
  "list_dir",
  "read_file",
  "batch_read",
  "find_files",
  "grep_search",
  "code_outline",
  "batch_outline",
  "read_symbol",
  "batch_search",
  "read_document",
  "code_graph",
  "doc_search",
  "everything_search",
  "list_tasks",
  "get_task_status",
  "list_antigravity_conversations",
  "read_conversation_transcript",
  "desktop_list_windows",
  "desktop_get_window_state",
  "desktop_get_desktop_state",
  "desktop_ui_tree",
  "desktop_ui_ground",
  "lsp_query",
  "payload_spill_query"
]);

const dynamicReadOnlyPluginTools = new Set();

export function isKnownHubTool(toolName) {
  return Boolean(getToolGroup(toolName));
}

export function isReadOnlyAnnotatedTool(toolName) {
  return READ_ONLY_ANNOTATION_TOOLS.has(toolName) || dynamicReadOnlyPluginTools.has(toolName);
}

export function extractFirstNonEmptyLine(result, maxLen = 160) {
  const blocks = Array.isArray(result?.content) ? result.content : [];
  let rawText = "";
  for (let i = 0; i < blocks.length; i++) {
    if (blocks[i]?.type === "text" && typeof blocks[i].text === "string" && blocks[i].text.trim()) {
      rawText = blocks[i].text;
      break;
    }
  }
  if (!rawText) return "";

  const trimmed = rawText.trim();
  const summarizeObjPairs = (obj) => {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return "";
    const pairs = [];
    for (const [k, v] of Object.entries(obj)) {
      if (v === null || v === undefined) continue;
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        const sv = String(v).replace(/\s+/g, " ").trim();
        if (sv) pairs.push(`${k}=${sv.length > 36 ? sv.slice(0, 35) + "…" : sv}`);
      }
      if (pairs.length >= 4) break;
    }
    return pairs.join(" · ");
  };

  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      const parsed = JSON.parse(trimmed);
      let summary = "";
      if (Array.isArray(parsed)) {
        const head = parsed.length > 0 && typeof parsed[0] === "object" ? summarizeObjPairs(parsed[0]) : "";
        summary = `[${parsed.length} items]${head ? " " + head : ""}`;
      } else if (parsed && typeof parsed === "object") {
        summary = summarizeObjPairs(parsed);
      }
      if (summary) {
        return summary.length > maxLen ? summary.slice(0, Math.max(1, maxLen - 1)) + "…" : summary;
      }
    } catch {}
  }

  const lines = rawText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line) {
      return line.length > maxLen ? line.slice(0, Math.max(1, maxLen - 1)) + "…" : line;
    }
  }
  return "";
}

function createMcpServer({
  providers,
  catalogTransforms,
  kernelPipeline,
  baseToolCtx,
  callContextAls,
  getConfig,
  resourcesOpts = {},
  onSchemaCompiled
}) {
  const mcpServer = new McpServer(
    { name: SERVER_NAME, version: HUB_VERSION },
    {
      capabilities: { tools: { listChanged: true }, resources: {}, prompts: {} },
      instructions: buildArkBridgeServerInstructions()
    }
  );

  const registeredMap = new Map(); // name -> { name, description, handler }
  const piggybackShape = {
    _intent: z.string().max(48).optional().describe("<=18字意图"),
    _step: z.string().max(16).optional().describe("进度如2/4")
  };

  // Intercept `mcpServer.tool(...)` to wrap every tool in the 7-stage Onion Middleware Pipeline
  const rawRegisterTool = mcpServer.tool.bind(mcpServer);
  mcpServer.tool = (name, description, schemaShape, handler) => {
    const wrappedHandler = async (args, extra) => {
      const callStore = callContextAls.getStore() || null;
      return await kernelPipeline.executeTool({
        toolName: name,
        args,
        extra,
        handler,
        callStore,
        principal: callStore?.principal || "local:stdio",
        isInternalDelegation: false
      });
    };
    const isPlainShape = schemaShape && typeof schemaShape === "object" && !Array.isArray(schemaShape);
    const enrichedShape = isPlainShape ? { ...schemaShape, ...piggybackShape } : schemaShape;
    let zodParser = null;
    if (isPlainShape) {
      try {
        zodParser = z.object(schemaShape);
      } catch {}
    }
    registeredMap.set(name, { name, description, schemaShape, zodParser, rawHandler: handler });
    return rawRegisterTool(name, description, enrichedShape, wrappedHandler);
  };

  const applyToolSchemaDefaults = (entry, rawArgs) => {
    const input = rawArgs && typeof rawArgs === "object" ? rawArgs : {};
    if (!entry?.zodParser) return input;
    const parsed = entry.zodParser.safeParse(input);
    return parsed.success ? parsed.data : input;
  };

  const invokeInternalTool = async (targetName, args = {}, extra = {}) => {
    const entry = registeredMap.get(targetName);
    if (!entry) {
      return {
        isError: true,
        content: [{ type: "text", text: `Unknown internal tool: "${targetName}"` }]
      };
    }
    const callStore = callContextAls.getStore() || null;
    const normalizedArgs = applyToolSchemaDefaults(entry, args);
    return await kernelPipeline.executeTool({
      toolName: targetName,
      args: normalizedArgs,
      extra,
      handler: entry.rawHandler,
      callStore,
      principal: callStore?.principal || "local:stdio",
      isInternalDelegation: true
    });
  };

  const toolCtx = attachDomainServices({
    ...baseToolCtx,
    invokeInternalTool,
    getRegisteredToolNames: () => [...registeredMap.keys()],
    getToolCatalog: () => [...registeredMap.values()].map((item) => ({
      name: item.name,
      group: getToolGroup(item.name) || "core",
      description: item.description,
      params: Object.keys(item.schemaShape || {})
    }))
  });

  for (const provider of providers) {
    provider.mount(mcpServer, toolCtx);
  }
  mountMcpResourcesAndPrompts(mcpServer, resourcesOpts);

  // Intercept `tools/list` handler to apply Composable Transforms + SEP-2549 Discovery Caching (`ttlMs` + `cacheScope`)
  const rawHandlers = mcpServer.server?._requestHandlers;
  const origListHandler = rawHandlers?.get("tools/list");
  let cachedTransformedTools = null;

  const computeTransformedTools = (callStore = null) => {
    return async (req) => {
      const baseRes = origListHandler
        ? await origListHandler(req || { method: "tools/list", params: {} }, {})
        : { tools: [] };
      const cfg = getConfig() || {};
      const transformed = catalogTransforms(baseRes?.tools || [], {
        exposureMode: cfg.exposureMode || "cqrs",
        enabledToolGroups: cfg.enabledToolGroups,
        disabledModules: cfg.disabledModules,
        clientAllowedGroups: callStore?.allowedToolGroups || null,
        clientAllowedTools: callStore?.allowedTools || null
      });
      cachedTransformedTools = transformed;
      if (typeof onSchemaCompiled === "function") {
        try { onSchemaCompiled(transformed); } catch {}
      }
      return { tools: transformed };
    };
  };

  if (origListHandler) {
    mcpServer.server.setRequestHandler(ListToolsRequestSchema, async (req) => {
      const callStore = callContextAls.getStore() || null;
      return await computeTransformedTools(callStore)(req);
    });
  }

  mcpServer.__getCatalogSnapshot = async (callStore = null) => {
    if (cachedTransformedTools && !callStore?.allowedTools && !callStore?.allowedToolGroups) {
      return cachedTransformedTools;
    }
    const out = await computeTransformedTools(callStore)({ method: "tools/list", params: {} });
    return out.tools || [];
  };

  return mcpServer;
}

function parseCliFlags(argv = process.argv.slice(2)) {
  const flags = {
    stdio: false,
    noAdmin: false,
    withTunnel: false,
    dumpTools: false,
    serviceAction: "",
    port: Number(process.env.ARKBRIDGE_PORT || process.env.HUB_PORT || 28790),
    adminPort: Number(process.env.ARKBRIDGE_ADMIN_PORT || process.env.HUB_ADMIN_PORT || 28791),
    dataDir: process.env.ARKBRIDGE_DATA_DIR || process.env.GEMINI_HUB_DATA_DIR || ROOT_DIR
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--stdio") flags.stdio = true;
    else if (a === "--no-admin") flags.noAdmin = true;
    else if (a === "--with-tunnel") flags.withTunnel = true;
    else if (a === "--dump-tools" || a === "tools") flags.dumpTools = true;
    else if (a === "service" && argv[i + 1]) flags.serviceAction = String(argv[++i]).toLowerCase();
    else if (a === "--port" && argv[i + 1]) flags.port = Number(argv[++i]);
    else if (a === "--admin-port" && argv[i + 1]) flags.adminPort = Number(argv[++i]);
    else if (a === "--data-dir" && argv[i + 1]) flags.dataDir = path.resolve(argv[++i]);
  }
  return flags;
}

async function readJsonRpcBody(req, maxBytes = 8 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    total += buf.length;
    if (total > maxBytes) {
      const err = new Error("JSON-RPC request payload exceeds 8MB limit");
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return null;
  return JSON.parse(raw);
}

export async function startArkBridgeServer(options = {}) {
  const flags = { ...parseCliFlags(), ...options };
  const DATA_DIR = path.resolve(flags.dataDir || ROOT_DIR);
  const USER_HOME = process.env.USERPROFILE || process.env.HOME || os.homedir() || "";
  const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(USER_HOME, "AppData", "Local");
  const TASKS_DIR = path.join(DATA_DIR, "tasks");
  const SPILL_DIR = path.join(DATA_DIR, "tmp_spill");
  const TRASH_DIR = path.join(DATA_DIR, "trash");
  const CHECKPOINTS_DIR = path.join(DATA_DIR, "checkpoints");
  const TMP_CAPTURES_DIR = path.join(DATA_DIR, "tmp_captures");
  const BRAIN_DIR = USER_HOME ? path.join(USER_HOME, ".gemini", "antigravity", "brain") : "";

  for (const dir of [DATA_DIR, TASKS_DIR, TRASH_DIR, CHECKPOINTS_DIR, TMP_CAPTURES_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  configureEditBackupDir(path.join(DATA_DIR, "edit_backups"));

  if (flags.serviceAction) {
    const svcResult = manageOsAutostartService({
      action: flags.serviceAction,
      rootDir: ROOT_DIR,
      dataDir: DATA_DIR
    });
    if (IS_DIRECT_CLI) {
      process.stdout.write(JSON.stringify(svcResult, null, 2) + "\n");
    }
    return { mode: "service", ...svcResult };
  }

  const callContextAls = new AsyncLocalStorage();
  const mcpServerPool = createMcpServerPool({ maxBuckets: 16, maxIdlePerBucket: 4 });
  const resourceLocker = createClientResourceLocker({ defaultStickyMs: 15_000 });
  const authLimiter = createAuthRateLimiter();

  let mcpHub = null;
  let devtoolsBridge = null;

  const configStore = createConfigStore({
    dataDir: DATA_DIR,
    userHome: USER_HOME,
    localAppData: LOCAL_APPDATA,
    onConfigChanged: () => {
      try { mcpHub?.syncConfig?.(); } catch {}
    },
    onPolicyUpdated: () => {
      mcpServerPool.invalidateAll();
    }
  });

  const {
    getConfig,
    getPolicyEpoch,
    bumpPolicyEpoch,
    readFreshConfigSafe,
    syncConfigFromDiskIfChanged,
    updateConfigLive,
    getMemoryPaths,
    getDefaultWorkspace,
    getDefaultCwd,
    getEffectiveDefaultWorkspace,
    getEffectiveDefaultCwd,
    resolvePathSafe,
    assertPathNotSensitiveSafe,
    isSensitivePathSafe,
    checkSensitiveParentSafe
  } = configStore;

  const redactText = (text) => redactSecrets(String(text ?? ""), {
    enabled: getConfig()?.secretShield !== false
  }).text;

  const sqliteAudit = createSqliteAuditStore({ dataDir: DATA_DIR });
  const jsonAuditLogger = createAuditLogger({
    dataDir: DATA_DIR,
    getSecretShieldEnabled: () => getConfig()?.secretShield !== false
  });
  const fileReceipts = createFileReceiptLedger({ dataDir: DATA_DIR });
  const checkpointStore = localTools.createCheckpointStore({ checkpointsDir: CHECKPOINTS_DIR });
  const memorySync = localTools.createSharedMemorySync({ dataDir: DATA_DIR, getMemoryPaths });
  const terminalSessions = localTools.createTerminalSessionManager({ redactText });

  const nativeWorkerExe = path.join(ROOT_DIR, "bin", "win32-fast-worker.exe");
  const canUseWin32DesktopFallback = () => IS_WIN && fs.existsSync(nativeWorkerExe);
  const win32Client = createWin32WorkerClient({
    win32Script: "",
    nativeWorkerExe,
    tmpCapturesDir: TMP_CAPTURES_DIR,
    dataDir: DATA_DIR,
    canUseWin32DesktopFallback
  });

  mcpHub = createMcpHubManager({
    dataDir: DATA_DIR,
    getServersConfig: () => getConfig()?.externalMcpServers || {},
    includeBuiltinEnhancements: true,
    redactText,
    onStatusChange: () => {
      bumpPolicyEpoch();
      mcpServerPool.invalidateAll();
    }
  });

  devtoolsBridge = createDevtoolsBridge({
    rootDir: ROOT_DIR,
    getConfig,
    redactText
  });

  let liveTelemetry = null;
  const taskEngine = createTaskEngine({
    tasksDir: TASKS_DIR,
    spillDir: SPILL_DIR,
    userHome: USER_HOME,
    localAppData: LOCAL_APPDATA,
    getConfig,
    readFreshConfigSafe,
    getEffectiveDefaultWorkspace: () => getEffectiveDefaultWorkspace(callContextAls.getStore()),
    resolvePathSafe: (p) => resolvePathSafe(p, callContextAls.getStore()),
    isSensitivePathSafe,
    getCallStore: () => callContextAls.getStore(),
    emitLiveEvent: (ev, data) => liveTelemetry?.emitLiveEvent?.(ev, data),
    onCallProgress: (callId, chunk) => liveTelemetry?.recordCallProgress?.(callId, chunk),
    detectProxyUrl: localTools.detectProxyUrl,
    execFileAsync
  });

  const warmShellPool = createWarmShellPool({ defaultCwd: getDefaultCwd() });
  const warmPythonPool = createWarmPythonPool({
    getPythonPath: () => taskEngine.resolveExecutablePath("python") || "python",
    defaultCwd: getDefaultCwd()
  });

  let externalTunnelStatusGetter = () => ({
    mode: getConfig()?.tunnelMode || "local",
    status: "local",
    readyConnections: 0,
    protocol: "http2",
    publicDomain: getConfig()?.publicOrigin || "",
    lastCheckedAt: null
  });

  liveTelemetry = createLiveTelemetry({
    dataDir: DATA_DIR,
    getConfig,
    resourceLocker,
    listLiveTasks: taskEngine.listLiveTasks,
    buildAgentRegistry: taskEngine.buildAgentRegistry,
    getDevtoolsStatus: devtoolsBridge.getStatus,
    canUseWin32DesktopFallback,
    idempotentWin32Count: IDEMPOTENT_WIN32_ACTIONS.size,
    resolveRipgrepPath,
    mcpHub,
    getTunnelStatus: () => externalTunnelStatusGetter()
  });

  const pluginDirs = [
    path.join(ROOT_DIR, "plugins"),
    path.join(DATA_DIR, "plugins")
  ];
  const pluginRegistry = createHotPluginRegistry({
    dirs: pluginDirs,
    minCheckIntervalMs: 1200,
    registerToolGroup: registerDynamicPluginTool,
    unregisterToolGroup: unregisterDynamicPluginTool,
    registerToolPolicy: registerDynamicToolPolicy,
    unregisterToolPolicy: unregisterDynamicToolPolicy,
    markReadOnlyAnnotation: (n) => dynamicReadOnlyPluginTools.add(n),
    unmarkReadOnlyAnnotation: (n) => dynamicReadOnlyPluginTools.delete(n),
    onReload: () => {
      bumpPolicyEpoch();
      mcpServerPool.invalidateAll();
    }
  });
  await pluginRegistry.syncIfChanged({ force: true });

  const privacyMasker = createPrivacyMasker();
  const nerveEngine = createNerveEngine({
    dataDir: DATA_DIR,
    getPolicyAnchorLine: () => buildSwarmNerveAnchor(getConfig() || {}),
    getUiLanguage: () => (getConfig() || {}).uiLanguage || "zh-CN",
    onUpdate: (nerveSnap) => {
      try { liveTelemetry?.emitLiveEvent?.("nerve_update", { nerve: nerveSnap }); } catch {}
    }
  });
  const kernelPipeline = createKernelExecutionPipeline({
    getConfig,
    evaluatePolicy: evaluateToolPolicy,
    validatePaths: validateToolPathArgs,
    resolvePathForGuard: resolvePathSafe,
    isSensitivePath: isSensitivePathSafe,
    getToolGroup,
    isToolEnabledForGroups,
    resolveLockSlot: resolveResourceLockSlot,
    resourceLocker,
    privacyMasker,
    nerveEngine,
    spillDir: SPILL_DIR,
    redactResult: redactMcpToolResult,
    sqliteAudit,
    jsonAudit: (tool, detail) => jsonAuditLogger.log(tool, detail, {
      ok: detail?.ok !== false,
      durationMs: detail?.durationMs,
      principal: detail?.principal,
      blockedBy: detail?.blockedBy
    }),
    onTelemetryStart: (ctx) => {
      if (ctx.isInternalDelegation) return null;
      const store = ctx.callStore;
      const callId = liveTelemetry.recordCallStart({
        toolName: ctx.toolName,
        args: ctx.args,
        intent: ctx.nerve?.intent || "",
        stepBadge: ctx.nerve?.stepBadge || "",
        projectName: ctx.nerve?.projectName || "",
        clientId: store?.clientId || "local",
        principal: store?.principal || ctx.principal || "local",
        startedMs: Date.now()
      });
      if (store && callId) store.activeCallId = callId;
      return callId;
    },
    onTelemetryFinish: (ctx, callId) => {
      if (!callId || ctx.isInternalDelegation) return;
      const tok = estimateMcpCallTokens(ctx.toolName, ctx.args, ctx.result);
      const summary = extractFirstNonEmptyLine(ctx.result, 160);
      liveTelemetry.recordCallEnd({
        callId,
        toolName: ctx.toolName,
        intent: ctx.nerve?.intent || "",
        stepBadge: ctx.nerve?.stepBadge || "",
        projectName: ctx.nerve?.projectName || "",
        ok: ctx.ok,
        durationMs: ctx.durationMs,
        errorSummary: ctx.ok ? "" : (ctx.errorMessage || summary),
        resultSummary: ctx.ok ? summary : "",
        redactedCount: ctx.redactedCount || 0,
        inTokens: tok.inTokens,
        outTokens: tok.outTokens,
        savedTokens: tok.savedTokens || 0,
        imageCount: tok.imageCount || 0,
        clientId: ctx.callStore?.clientId || "local",
        principal: ctx.principal || "local"
      });
    }
  });

  const formatReadFileRangeOutput = (res) => {
    const lines = Array.isArray(res?.lines) ? res.lines : [];
    const s = Number(res?.startLine) || 1;
    const e = Number(res?.endLine) || 0;
    const total = res?.totalLines ?? lines.length;
    const clampSuffix = res?.clampedFromStartLine
      ? `, auto-clamped from requested startLine=${res.clampedFromStartLine}`
      : "";
    const rangeNote = lines.length === 0 ? `empty, 0/${total}` : `lines ${s}-${e}/${total}${clampSuffix}`;
    const scopeHeader = res?.enclosingScope && res.enclosingScope.line < s
      ? `[Scope L${res.enclosingScope.line}: ${res.enclosingScope.signature}]\n`
      : "";
    const out = `${scopeHeader}${lines.map((ln, idx) => `${s + idx}: ${ln}`).join("\n")}`;
    return { rangeNote, out };
  };

  let prewarmWin32Timer = null;
  if (!flags.dumpTools && !flags.serviceAction) {
    if (IS_WIN) {
      warmShellPool.prewarm().catch(() => {});
      const isBlueGreenCliWorker = IS_DIRECT_CLI && process.env.ARKBRIDGE_BLUEGREEN_WORKER === "1";
      if (!flags.stdio && (flags.port !== 0 || isBlueGreenCliWorker)) {
        prewarmWin32Timer = setTimeout(() => {
          prewarmWin32Timer = null;
          win32Client.prewarmWin32Worker().catch(() => {});
        }, 180);
        if (typeof prewarmWin32Timer.unref === "function") prewarmWin32Timer.unref();
      }
    }
    warmPythonPool.prewarm().catch(() => {});
  }

  const baseToolCtx = {
    IS_WIN,
    IS_STDIO_MODE: flags.stdio,
    ROOT_DIR,
    DATA_DIR,
    USER_HOME,
    BRAIN_DIR,
    TASKS_DIR,
    TRASH_DIR,
    TMP_CAPTURES_DIR,
    DEFAULT_CWD: getDefaultCwd(),
    DEFAULT_WORKSPACE: getDefaultWorkspace(),
    get requestClientId() { return callContextAls.getStore()?.clientId || "local"; },
    get requestPrincipal() { return callContextAls.getStore()?.principal || "local"; },
    getConfig,
    readFreshConfigSafe,
    getEffectiveDefaultCwd: () => getEffectiveDefaultCwd(callContextAls.getStore()),
    getEffectiveDefaultWorkspace: () => getEffectiveDefaultWorkspace(callContextAls.getStore()),
    detectProxyUrl: localTools.detectProxyUrl,
    audit: (tool, detail) => {
      if (!callContextAls.getStore()?.activeCallId) {
        jsonAuditLogger.log(tool, detail);
      }
    },
    resolvePathSafe: (p) => resolvePathSafe(p, callContextAls.getStore()),
    isSensitivePathSafe,
    assertPathNotSensitiveSafe,
    checkSensitiveParentSafe,
    hasRestrictedClientRoots: () => Array.isArray(callContextAls.getStore()?.allowedRoots),
    redactText,
    fsManageSafe: (opts) => localTools.fsManageSafe({ ...opts, trashDir: TRASH_DIR, checkpointsDir: CHECKPOINTS_DIR }),
    fileReceipts,
    checkpointStore,
    resolveRipgrepPath,
    formatReadFileRangeOutput,
    readTailLinesSafe,
    execFileAsync,
    execPowershellAsync,
    killProcessTree: taskEngine.killProcessTree,
    buildPowershellInvocation,
    buildShellInvocation: (cmd, opts) => localTools.buildShellInvocation(cmd, { tmpDir: TMP_CAPTURES_DIR, ...opts }),
    prepareTempScriptFile: (opts) => localTools.prepareTempScriptFile({ tmpDir: TMP_CAPTURES_DIR, ...opts }),
    mergeFreshPath: taskEngine.mergeFreshPath,
    resolveCmdShimTarget: taskEngine.resolveCmdShimTarget,
    supportsWindowsSandbox: taskEngine.supportsWindowsSandbox,
    runManagedSyncProcess: taskEngine.runManagedSyncProcess,
    runWarmShell: (opts) => warmShellPool.run(opts),
    runWarmPython: (opts) => warmPythonPool.run(opts),
    terminalSessions,
    systemInspectSafe: (opts) => localTools.systemInspectSafe({ ...opts, runWarmShell: (o) => warmShellPool.run(o) }),
    notifyDesktop: localTools.notifyDesktop,
    canUseWin32DesktopFallback,
    runWin32DesktopFallback: win32Client.runWin32DesktopFallback,
    runWin32WorkerAction: win32Client.runWin32WorkerAction,
    captureToTempPng: win32Client.captureToTempPng,
    clickWithFallback: win32Client.runWin32DesktopFallback,
    visionInspectGemini: (opts) => localTools.visionInspectGemini({
      ...opts,
      config: getConfig(),
      apiKey: getConfig()?.visionGeminiApiKey || getConfig()?.geminiApiKey
    }),
    callDevtoolsTool: (toolOrOpts, maybeArgs, maybeExtra) => {
      if (typeof toolOrOpts === "string") {
        return devtoolsBridge.callTool({
          tool: toolOrOpts,
          args: maybeArgs || {},
          clientId: maybeExtra?.clientId || callContextAls.getStore()?.clientId || "local"
        });
      }
      return devtoolsBridge.callTool({
        ...(toolOrOpts || {}),
        clientId: toolOrOpts?.clientId || callContextAls.getStore()?.clientId || "local"
      });
    },
    getDevtoolsStatus: devtoolsBridge.getStatus,
    reconnectDevtoolsBridge: devtoolsBridge.reconnect,
    isValidTaskId: taskEngine.isValidTaskId,
    launchAntigravityTask: taskEngine.launchAntigravityTask,
    launchGeminiCliTask: taskEngine.launchGeminiCliTask,
    buildAgentRegistry: taskEngine.buildAgentRegistry,
    expandAgentArgs: taskEngine.expandAgentArgs,
    spawnAsyncJob: taskEngine.spawnAsyncJob,
    loadTask: taskEngine.loadTask,
    listLiveTasks: taskEngine.listLiveTasks,
    cancelLiveTask: taskEngine.cancelLiveTask,
    reconcileTaskIfDead: taskEngine.reconcileTaskIfDead,
    sliceIncremental: taskEngine.sliceIncremental,
    compactLogSafe: (s) => String(s || "").slice(-16000),
    taskProcesses: taskEngine.taskProcesses,
    activeTaskCancels: taskEngine.activeTaskCancels,
    tasks: taskEngine.tasks,
    getMemoryPaths,
    canClientAccessSharedMemory: () => callContextAls.getStore()?.allowSharedMemory !== false,
    localMemorySafe: localTools.localMemorySafe,
    memorySync,
    mcpHub,
    onMcpStatusChange: () => { bumpPolicyEpoch(); mcpServerPool.invalidateAll(); },
    scanLocalMcpConfigs: () => scanLocalMcpConfigs({ userHome: USER_HOME }),
    collectLocalSkills: taskEngine.collectLocalSkills,
    recordCallProgress: (chunk) => liveTelemetry.recordCallProgress(callContextAls.getStore()?.activeCallId, chunk),
    recordPulse: liveTelemetry.recordPulse,
    emitLiveEvent: liveTelemetry.emitLiveEvent,
    pruneHubStorage: () => localTools.pruneHubStorage({ dataDir: DATA_DIR }),
    getHubRuntimeDiagnostics: () => ({
      version: HUB_VERSION,
      protocolVersions: SUPPORTED_MCP_PROTOCOLS,
      mcpPool: mcpServerPool.getStats(),
      plugins: pluginRegistry.getSummary(),
      auditSqlite: sqliteAudit.getStats(),
      auditDiagnostics: sqliteAudit.summarizeDiagnostics(),
      latencyHistogram: kernelPipeline.getHistogramSnapshot(),
      tunnel: externalTunnelStatusGetter()
    })
  };

  const providers = [
    createBuiltinDomainProvider([
      registerCoreFsGitTools,
      registerPowerTools,
      registerSystemTools,
      registerPipelineTools,
      registerTerminalTools,
      registerDesktopTools,
      registerBrowserTools,
      registerAgentAndTaskTools,
      registerCqrsFacadeTools
    ]),
    createHotPluginProvider({
      pluginRegistry,
      markReadOnlyAnnotation: (n) => dynamicReadOnlyPluginTools.add(n)
    }),
    createFederatedMcpProvider({ mcpHub })
  ];

  const catalogTransforms = createDefaultCatalogTransforms({
    isReadOnlyTool: isReadOnlyAnnotatedTool
  });

  const resourcesOpts = {
    getDiagnostics: () => baseToolCtx.getHubRuntimeDiagnostics(),
    getLiveSnapshot: () => liveTelemetry.getLiveSnapshot(),
    getRecentAudit: (lim = 30) => sqliteAudit.queryRecent({ limit: lim }),
    collectSkills: () => taskEngine.collectLocalSkills() || [],
    isSensitivePathSafe,
    redactText
  };

  const buildScopedMcpServer = () => createMcpServer({
    providers,
    catalogTransforms,
    kernelPipeline,
    baseToolCtx,
    callContextAls,
    getConfig,
    resourcesOpts,
    onSchemaCompiled: (tools) => {
      const approxChars = JSON.stringify(tools).length;
      liveTelemetry.recordSchemaSnapshot?.({
        toolCount: tools.length,
        schemaTokens: Math.round(approxChars / 3.8)
      });
    }
  });

  // ---- Mode 0: Offline Tool Schema Snapshot (`--dump-tools`) ----
  if (flags.dumpTools) {
    const snapServer = buildScopedMcpServer();
    const tools = await snapServer.__getCatalogSnapshot();
    const payload = {
      ok: true,
      server: SERVER_NAME,
      version: HUB_VERSION,
      protocols: SUPPORTED_MCP_PROTOCOLS,
      exposureMode: getConfig()?.exposureMode || "cqrs",
      toolCount: tools.length,
      tools
    };
    if (IS_DIRECT_CLI) {
      process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    }
    try { warmShellPool.close?.(); } catch {}
    try { warmPythonPool.close?.(); } catch {}
    try { sqliteAudit.close(); } catch {}
    try { nerveEngine.close(); } catch {}
    try { closeSwarmDbs(); } catch {}
    return { mode: "dump-tools", ...payload };
  }

  // Warm external MCP servers asynchronously without blocking startup
  mcpHub.warmDirectServers().catch(() => {});
  mcpHub.warmCatalogServers().catch(() => {});

  // ---- Mode A: Stdio Transport (`--stdio`) ----
  if (flags.stdio) {
    const stdioServer = buildScopedMcpServer();
    const transport = new StdioServerTransport();
    await stdioServer.connect(transport);
    return { mode: "stdio", server: stdioServer };
  }

  // ---- Mode B: Dual-Era Streamable HTTP + OAuth 2.1 + Admin Console ----
  const oauth2 = createOAuth2Manager({
    dataDir: DATA_DIR,
    getPublicOrigin: () => getConfig()?.publicOrigin || getConfig()?.publicDomain || ""
  });

  function authenticateHttpMcpRequest(req, url) {
    syncConfigFromDiskIfChanged();
    const cfg = getConfig() || {};
    const authMode = resolveEffectiveAuthMode(cfg);
    const pathname = url.pathname;

    const clientIp = authLimiter.getClientIp(req, cfg);
    if (authLimiter.isLimited(clientIp)) {
      return { ok: false, status: 429, error: "Too many failed authentication attempts." };
    }

    const secretPath = String(cfg.secretPath || "");
    const matchesSecretPath = Boolean(secretPath && timingSafeEqualStr(pathname, secretPath));
    const isOauthMcpPath = pathname === "/mcp" || pathname === "/mcp/";

    // 1. OAuth 2.1 Bearer verification (`oauth2` or `dual`)
    const authHeader = String(req.headers.authorization || "");
    if ((authMode === "oauth2" || authMode === "dual") && (isOauthMcpPath || authHeader.toLowerCase().startsWith("bearer "))) {
      const verified = oauth2.verifyBearerHeader(authHeader);
      if (verified.ok) {
        const bucket = deriveOAuthClientBucketId(verified.clientId);
        return {
          ok: true,
          clientId: `oauth_${bucket}`,
          principal: `oauth2:${verified.clientId}`,
          scope: verified.scope
        };
      }
      if (isOauthMcpPath && !matchesSecretPath) {
        authLimiter.recordFailure(clientIp);
        return {
          ok: false,
          status: 401,
          wwwAuthenticate: oauth2.buildWwwAuthenticateHeader(req),
          error: verified.error || "invalid_token"
        };
      }
    }

    // 2. Secret-path capability URL verification (`legacy` or `dual`)
    if ((authMode === "legacy" || authMode === "dual") && matchesSecretPath) {
      return {
        ok: true,
        clientId: "secret_path_default",
        principal: "legacy:secretPath",
        scope: "mcp:tools"
      };
    }

    if (isOauthMcpPath) {
      return {
        ok: false,
        status: 401,
        wwwAuthenticate: oauth2.buildWwwAuthenticateHeader(req),
        error: "Bearer token required on /mcp"
      };
    }
    return { ok: false, status: 404, error: "Not Found" };
  }

  const httpServer = http.createServer(async (req, res) => {
    try {
      const cfg = getConfig() || {};
      const host = req.headers.host || `127.0.0.1:${flags.port}`;
      const url = new URL(req.url || "/", `${["http", "://"].join("")}${host}`);

      const corsState = applyCorsHeaders(req, res, cfg.corsAllowedOrigins || []);
      if (req.method === "OPTIONS") {
        res.writeHead(corsState.preflightAllowed || !req.headers.origin ? 204 : 403);
        res.end();
        return;
      }

      // 1. Health & Diagnostics Endpoint (`/health`)
      if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/health") {
        const pluginsDiag = pluginRegistry.getSummary();
        sendCompressedJson(req, res, 200, JSON.stringify({
          ok: true,
          name: SERVER_NAME,
          version: HUB_VERSION,
          protocols: SUPPORTED_MCP_PROTOCOLS,
          authMode: resolveEffectiveAuthMode(cfg),
          exposureMode: cfg.exposureMode || "cqrs",
          mcpPool: mcpServerPool.getStats(),
          plugins: { epoch: pluginRegistry.getEpoch(), count: pluginRegistry.getPlugins().length, ...pluginsDiag },
          tunnel: externalTunnelStatusGetter()
        }));
        return;
      }

      // 2. OAuth 2.1 Discovery, DCR, Consent & Token Endpoints
      if (await oauth2.handleOAuthHttp(req, res, url)) {
        return;
      }

      // 3. Hot-reload drop-in `*.plugin.mjs` packs before handling MCP RPC
      await pluginRegistry.syncIfChanged();

      // 4. Authenticate MCP Endpoint (`/mcp` or `/<secretPath>`)
      const auth = authenticateHttpMcpRequest(req, url);
      if (!auth.ok) {
        const hdrs = { "Content-Type": "application/json; charset=utf-8" };
        if (auth.wwwAuthenticate) hdrs["WWW-Authenticate"] = auth.wwwAuthenticate;
        res.writeHead(auth.status, hdrs);
        res.end(JSON.stringify({ error: auth.error }));
        return;
      }

      // Respond 200 OK to Cloudflare edge & MCP client HEAD keepalive probes
      if (req.method === "HEAD") {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store", Allow: "POST, HEAD, DELETE, OPTIONS" });
        res.end();
        return;
      }

      // Gracefully acknowledge Streamable HTTP session termination (204 No Content, prevents sticky-session drop)
      if (req.method === "DELETE") {
        res.writeHead(204, { "Cache-Control": "no-store" });
        res.end();
        return;
      }

      // Stateless Streamable HTTP: cleanly decline optional background GET SSE with 405
      if (req.method === "GET") {
        res.writeHead(405, { "Content-Type": "application/json", Allow: "POST, HEAD, DELETE, OPTIONS" });
        res.end(JSON.stringify({ error: "Method Not Allowed (stateless Streamable HTTP MCP)" }));
        return;
      }

      if (req.method !== "POST") {
        res.writeHead(405, { Allow: "POST, HEAD, DELETE, OPTIONS" });
        res.end();
        return;
      }

      const rpcBody = await readJsonRpcBody(req);
      const mcpMethod = !Array.isArray(rpcBody) ? String(rpcBody?.method || "") : "";
      if (mcpMethod && mcpMethod !== "tools/call" && mcpMethod !== "tools/list") {
        liveTelemetry.recordPulse?.({
          source: "mcp",
          phase: "flash",
          scene: "sync",
          label: mcpMethod === "initialize" ? "云端已连接" : (mcpMethod === "ping" ? "心跳同步" : "协议同步"),
          detail: mcpMethod,
          ttlMs: 1100
        });
      }
      const headerValidation = verifyMcpRoutingHeaders(req.headers, rpcBody);
      if (!headerValidation.ok) {
        res.writeHead(headerValidation.statusCode, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(headerValidation.error));
        return;
      }

      const callStore = {
        clientId: auth.clientId,
        principal: auth.principal,
        traceparent: extractInboundTraceparent(req.headers, rpcBody)
      };

      const epochKey = `${getPolicyEpoch()}:${pluginRegistry.getEpoch()}`;
      const lease = mcpServerPool.acquire({
        epochKey,
        poolKey: `${auth.clientId}:${cfg.exposureMode || "cqrs"}`,
        createServer: buildScopedMcpServer
      });

      try {
        // Dual-Era MCP 2026-07-28 Stateless `server/discover` single-round-trip fast-path
        if (rpcBody && !Array.isArray(rpcBody) && rpcBody.method === "server/discover") {
          const catalogTools = await callContextAls.run(
            callStore,
            () => lease.server.__getCatalogSnapshot(callStore)
          );
          const discoverOut = handleDualEraStatelessRpc({
            rpcBody,
            headers: req.headers,
            serverName: SERVER_NAME,
            serverVersion: HUB_VERSION,
            instructions: buildArkBridgeServerInstructions(),
            getCatalogTools: () => catalogTools,
            hasPerClientScopes: false,
            ttlMs: 300_000
          });
          if (discoverOut?.handled) {
            sendCompressedJson(req, res, discoverOut.statusCode, JSON.stringify(discoverOut.body), discoverOut.headers);
            lease.release();
            return;
          }
        }

        attachMcpResponseCompression(req, res);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined
        });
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

        await callContextAls.run(callStore, async () => {
          await lease.server.connect(transport);
          await transport.handleRequest(req, res, rpcBody);
        });
      } catch (rpcErr) {
        lease.release({ discard: true });
        throw rpcErr;
      }
    } catch (err) {
      if (!res.headersSent) {
        const code = Number(err?.statusCode) || (err instanceof SyntaxError ? 400 : 500);
        res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: code === 400 ? -32700 : -32603, message: String(err?.message || "Internal server error") }
        }));
      }
    }
  });

  // Match Cloudflare Tunnel (:7844 -> :28790) 60s pooled HTTP/1.1 idle timeout so Node never drops keep-alive sockets at 5s
  httpServer.keepAliveTimeout = 65_000;
  httpServer.headersTimeout = 66_000;
  httpServer.requestTimeout = 620_000;

  await new Promise((resolve, reject) => {
    httpServer.once("error", reject);
    httpServer.listen(flags.port, "127.0.0.1", resolve);
  });
  const boundPort = httpServer.address()?.port || flags.port;

  const publicMcpPort = Number(process.env.ARKBRIDGE_PUBLIC_MCP_PORT) || boundPort;
  let adminHandle = null;
  if (!flags.noAdmin) {
    adminHandle = startAdminConsole({
      port: flags.adminPort,
      mcpPort: publicMcpPort,
      dataDir: DATA_DIR,
      version: HUB_VERSION,
      getConfig,
      updateConfigLive,
      getOAuthStatus: () => oauth2.getStatus(),
      rotateOAuthPin: () => oauth2.rotateApprovalPin(),
      getLiveSnapshot: (range = "today") => ({
        ...liveTelemetry.getLiveSnapshot(range),
        activeSwarmWave: getActiveSwarmWave(),
        nerve: nerveEngine.getSnapshot(),
        auditRecent: sqliteAudit.queryRecent({ limit: 40 }),
        toolMetrics: computeToolMetrics(path.join(DATA_DIR, "audit.jsonl")),
        healthMatrix: liveTelemetry.buildHealthMatrix()
      }),
      subscribeLiveEvents: liveTelemetry.subscribeLive,
      recordPulse: liveTelemetry.recordPulse,
      reconnectExternalMcp: (srv) => mcpHub.reconnect({ server: srv }),
      cancelTask: (taskId) => taskEngine.cancelLiveTask(taskId),
      releaseLocks: (slot) => (slot ? resourceLocker.forceRelease(slot) : resourceLocker.releaseAll?.()),
      maskSecretPath,
      studioOptions: {
        getRuntimeDiagnostics: () => baseToolCtx.getHubRuntimeDiagnostics(),
        collectSkills: () => taskEngine.collectLocalSkills() || [],
        isSensitivePathSafe,
        redactText,
        mcpHub,
        privacyMasker,
        nerveEngine,
        buildAgentRegistry: taskEngine.buildAgentRegistry,
        reconfigureTunnel: () => {
          if (inlineTunnelSupervisor) {
            return inlineTunnelSupervisor.reconfigure();
          }
          if (typeof process.send === "function") {
            try { process.send({ type: "arkbridge:reconfigure-tunnel" }); } catch {}
          }
          return externalTunnelStatusGetter();
        }
      }
    });
    if (adminHandle?.server && !adminHandle.server.listening) {
      await new Promise((resolve, reject) => {
        adminHandle.server.once("error", reject);
        adminHandle.server.once("listening", resolve);
      });
    }
  }

  let inlineTunnelSupervisor = null;
  if (flags.withTunnel) {
    inlineTunnelSupervisor = createTunnelSupervisor({
      dataDir: DATA_DIR,
      rootDir: ROOT_DIR,
      getConfig,
      argv: process.argv,
      onStatusChange: () => liveTelemetry.emitLiveEvent("tunnel_status", { tunnel: externalTunnelStatusGetter() })
    });
    externalTunnelStatusGetter = () => inlineTunnelSupervisor.getStatus();
    inlineTunnelSupervisor.start();
  }

  let startupPruneTimer = null;
  let periodicPruneTimer = null;
  if (process.env.NODE_ENV !== "test") {
    startupPruneTimer = setTimeout(() => {
      try { baseToolCtx.pruneHubStorage(); } catch {}
    }, 12_000);
    startupPruneTimer.unref?.();
    periodicPruneTimer = setInterval(() => {
      try { baseToolCtx.pruneHubStorage(); } catch {}
    }, 6 * 3600 * 1000);
    periodicPruneTimer.unref?.();
  }

  console.log(`[ArkBridge MCP v${HUB_VERSION}] Listening on 127.0.0.1:${boundPort} (Dual-Era MCP 2026-07-28 + 2025-03-26)${adminHandle ? ` | Studio :${adminHandle.port}` : ""}`);

  const shutdown = async () => {
    if (prewarmWin32Timer) { clearTimeout(prewarmWin32Timer); prewarmWin32Timer = null; }
    if (startupPruneTimer) { clearTimeout(startupPruneTimer); startupPruneTimer = null; }
    if (periodicPruneTimer) { clearInterval(periodicPruneTimer); periodicPruneTimer = null; }
    try { inlineTunnelSupervisor?.stop?.({ preserveNamedTunnel: true }); } catch {}
    try { adminHandle?.server?.closeAllConnections?.(); } catch {}
    try { adminHandle?.close?.(); } catch {}
    try { httpServer.closeAllConnections?.(); } catch {}
    try { httpServer.close(); } catch {}
    try { await mcpHub.closeAll(); } catch {}
    try { await devtoolsBridge.close(); } catch {}
    try { await terminalSessions.closeAll(); } catch {}
    try { warmShellPool.close?.(); } catch {}
    try { warmPythonPool.close?.(); } catch {}
    try { win32Client.closeWin32DesktopWorker?.({ immediate: true, permanent: true }); } catch {}
    try { sqliteAudit.close(); } catch {}
    try { nerveEngine.close(); } catch {}
    try { closeSwarmDbs(); } catch {}
    try { oauth2.close(); } catch {}
    try { liveTelemetry.flushMetrics(); } catch {}
  };

  return {
    mode: "http",
    port: boundPort,
    adminPort: adminHandle?.port || null,
    httpServer,
    adminHandle,
    setTunnelStatusGetter: (fn) => { if (typeof fn === "function") externalTunnelStatusGetter = fn; },
    emitTunnelUpdate: () => liveTelemetry.emitLiveEvent("tunnel_status", { tunnel: externalTunnelStatusGetter() }),
    getConfig,
    dataDir: DATA_DIR,
    rootDir: ROOT_DIR,
    shutdown
  };
}

const IS_DIRECT_CLI = Boolean(
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)
);

if (IS_DIRECT_CLI) {
  startArkBridgeServer().then((runtime) => {
    if (typeof process.send === "function" && runtime?.mode === "http") {
      let ipcTunnelStatus = null;
      let lastIpcTunnelAt = 0;
      process.on("message", (msg) => {
        if (!msg || typeof msg !== "object") return;
        if (msg.type === "arkbridge:tunnel-status" && msg.status) {
          ipcTunnelStatus = msg.status;
          lastIpcTunnelAt = Date.now();
          runtime.setTunnelStatusGetter?.(() => ipcTunnelStatus);
          if (!msg.silent) runtime.emitTunnelUpdate?.();
        } else if (msg.type === "arkbridge:close-sse") {
          try { runtime.adminHandle?.closeSseClients?.(); } catch {}
        } else if (msg.type === "arkbridge:drain-shutdown") {
          clearInterval(fallbackHeartbeatTimer);
          runtime.shutdown().finally(() => process.exit(0));
        }
      });
      const fallbackHeartbeatTimer = setInterval(() => {
        if (!ipcTunnelStatus || ipcTunnelStatus.mode === "none" || ipcTunnelStatus.mode === "local") return;
        if (Date.now() - lastIpcTunnelAt < 35_000) return;
        const req = http.get({ host: "127.0.0.1", port: 7844, path: "/ready", timeout: 1200 }, (res) => {
          let raw = "";
          res.setEncoding("utf8");
          res.on("data", (c) => { if (raw.length < 4096) raw += c; });
          res.on("end", () => {
            try {
              const parsed = JSON.parse(raw);
              const conns = typeof parsed?.readyConnections === "number" ? parsed.readyConnections : (res.statusCode === 200 ? 1 : 0);
              if (ipcTunnelStatus && conns > 0) {
                ipcTunnelStatus = {
                  ...ipcTunnelStatus,
                  status: "online",
                  readyConnections: conns,
                  lastCheckedAt: new Date().toISOString()
                };
              }
            } catch {}
          });
        });
        req.on("error", () => {});
        req.on("timeout", () => { try { req.destroy(); } catch {} });
      }, 30_000);
      fallbackHeartbeatTimer.unref?.();
      process.send({
        type: "arkbridge:worker-ready",
        pid: process.pid,
        port: runtime.port,
        adminPort: runtime.adminPort || 0,
        version: HUB_VERSION
      });
    }
    if (runtime?.shutdown) {
      process.once("SIGINT", () => { runtime.shutdown().finally(() => process.exit(0)); });
      process.once("SIGTERM", () => { runtime.shutdown().finally(() => process.exit(0)); });
    }
  }).catch((err) => {
    console.error("[ArkBridge MCP] Fatal startup failure:", err);
    process.exit(1);
  });
}
