// Layered Microkernel Service Container for Hub Tools.
// Groups flat tool dependencies into explicit, frozen domain namespaces (ctx.domains)
// while keeping flat property parity for backwards-compatible tool modules.

const REQUIRED_CORE_KEYS = [
  "DATA_DIR",
  "getConfig",
  "audit",
  "resolvePathSafe",
  "isSensitivePathSafe",
  "invokeInternalTool"
];

export function attachDomainServices(toolCtx) {
  if (!toolCtx || typeof toolCtx !== "object") {
    throw new Error("attachDomainServices requires a valid toolCtx object");
  }
  for (const key of REQUIRED_CORE_KEYS) {
    if (toolCtx[key] === undefined) {
      throw new Error(`ServiceContainer boot invariant failed: missing required dependency "${key}"`);
    }
  }

  const domains = Object.freeze({
    env: Object.freeze({
      IS_WIN: toolCtx.IS_WIN,
      IS_STDIO_MODE: toolCtx.IS_STDIO_MODE,
      ROOT_DIR: toolCtx.ROOT_DIR,
      DATA_DIR: toolCtx.DATA_DIR,
      USER_HOME: toolCtx.USER_HOME,
      BRAIN_DIR: toolCtx.BRAIN_DIR,
      TASKS_DIR: toolCtx.TASKS_DIR,
      TRASH_DIR: toolCtx.TRASH_DIR,
      TMP_CAPTURES_DIR: toolCtx.TMP_CAPTURES_DIR,
      DEFAULT_CWD: toolCtx.DEFAULT_CWD,
      DEFAULT_WORKSPACE: toolCtx.DEFAULT_WORKSPACE
    }),
    request: Object.freeze({
      requestClientId: toolCtx.requestClientId,
      requestPrincipal: toolCtx.requestPrincipal
    }),
    config: Object.freeze({
      getConfig: toolCtx.getConfig,
      readFreshConfigSafe: toolCtx.readFreshConfigSafe,
      getEffectiveDefaultCwd: toolCtx.getEffectiveDefaultCwd,
      getEffectiveDefaultWorkspace: toolCtx.getEffectiveDefaultWorkspace,
      detectProxyUrl: toolCtx.detectProxyUrl
    }),
    security: Object.freeze({
      audit: toolCtx.audit,
      resolvePathSafe: toolCtx.resolvePathSafe,
      isSensitivePathSafe: toolCtx.isSensitivePathSafe,
      assertPathNotSensitiveSafe: toolCtx.assertPathNotSensitiveSafe,
      checkSensitiveParentSafe: toolCtx.checkSensitiveParentSafe,
      hasRestrictedClientRoots: toolCtx.hasRestrictedClientRoots,
      redactText: toolCtx.redactText
    }),
    fs: Object.freeze({
      fsManageSafe: toolCtx.fsManageSafe,
      fileReceipts: toolCtx.fileReceipts,
      checkpointStore: toolCtx.checkpointStore,
      resolveRipgrepPath: toolCtx.resolveRipgrepPath,
      formatReadFileRangeOutput: toolCtx.formatReadFileRangeOutput,
      readTailLinesSafe: toolCtx.readTailLinesSafe
    }),
    exec: Object.freeze({
      execFileAsync: toolCtx.execFileAsync,
      execPowershellAsync: toolCtx.execPowershellAsync,
      killProcessTree: toolCtx.killProcessTree,
      buildPowershellInvocation: toolCtx.buildPowershellInvocation,
      buildShellInvocation: toolCtx.buildShellInvocation,
      prepareTempScriptFile: toolCtx.prepareTempScriptFile,
      mergeFreshPath: toolCtx.mergeFreshPath,
      resolveCmdShimTarget: toolCtx.resolveCmdShimTarget,
      supportsWindowsSandbox: toolCtx.supportsWindowsSandbox,
      runManagedSyncProcess: toolCtx.runManagedSyncProcess,
      runWarmShell: toolCtx.runWarmShell,
      runWarmPython: toolCtx.runWarmPython,
      terminalSessions: toolCtx.terminalSessions,
      systemInspectSafe: toolCtx.systemInspectSafe
    }),
    desktop: Object.freeze({
      notifyDesktop: toolCtx.notifyDesktop,
      canUseWin32DesktopFallback: toolCtx.canUseWin32DesktopFallback,
      runWin32DesktopFallback: toolCtx.runWin32DesktopFallback,
      runWin32WorkerAction: toolCtx.runWin32WorkerAction,
      captureToTempPng: toolCtx.captureToTempPng,
      clickWithFallback: toolCtx.clickWithFallback,
      visionInspectGemini: toolCtx.visionInspectGemini
    }),
    browser: Object.freeze({
      callDevtoolsTool: toolCtx.callDevtoolsTool,
      getDevtoolsStatus: toolCtx.getDevtoolsStatus,
      reconnectDevtoolsBridge: toolCtx.reconnectDevtoolsBridge
    }),
    agents: Object.freeze({
      isValidTaskId: toolCtx.isValidTaskId,
      launchAntigravityTask: toolCtx.launchAntigravityTask,
      launchGeminiCliTask: toolCtx.launchGeminiCliTask,
      buildAgentRegistry: toolCtx.buildAgentRegistry,
      expandAgentArgs: toolCtx.expandAgentArgs,
      spawnAsyncJob: toolCtx.spawnAsyncJob,
      loadTask: toolCtx.loadTask,
      reconcileTaskIfDead: toolCtx.reconcileTaskIfDead,
      sliceIncremental: toolCtx.sliceIncremental,
      compactLogSafe: toolCtx.compactLogSafe,
      taskProcesses: toolCtx.taskProcesses,
      activeTaskCancels: toolCtx.activeTaskCancels,
      tasks: toolCtx.tasks
    }),
    memory: Object.freeze({
      getMemoryPaths: toolCtx.getMemoryPaths,
      canClientAccessSharedMemory: toolCtx.canClientAccessSharedMemory,
      localMemorySafe: toolCtx.localMemorySafe,
      memorySync: toolCtx.memorySync
    }),
    mcp: Object.freeze({
      mcpHub: toolCtx.mcpHub,
      onMcpStatusChange: toolCtx.onMcpStatusChange,
      scanLocalMcpConfigs: toolCtx.scanLocalMcpConfigs,
      collectLocalSkills: toolCtx.collectLocalSkills,
      getRegisteredToolNames: toolCtx.getRegisteredToolNames,
      getToolCatalog: toolCtx.getToolCatalog,
      invokeInternalTool: toolCtx.invokeInternalTool,
      recordCallProgress: toolCtx.recordCallProgress
    })
  });

  Object.defineProperty(toolCtx, "domains", {
    value: domains,
    enumerable: false,
    configurable: false,
    writable: false
  });
  return toolCtx;
}
