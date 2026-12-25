import path from "node:path";
import { registerCodeModeTool } from "./power/code-mode.mjs";
import { registerAstAndGraphTools } from "./power/ast-and-graph.mjs";
import { registerDocAndDataTools } from "./power/doc-and-data.mjs";
import { registerWebFetchTool } from "./power/web-fetch.mjs";

export function registerPowerTools(server, ctx) {
  const {
    DATA_DIR,
    TRASH_DIR,
    TMP_CAPTURES_DIR,
    DEFAULT_CWD,
    getConfig,
    audit,
    resolvePathSafe,
    isSensitivePathSafe,
    redactText,
    runWarmPython,
    runWin32WorkerAction,
    recordCallProgress,
    execFileAsync,
    checkpointStore,
    invokeInternalTool,
    getRegisteredToolNames
  } = ctx;

  const redact = typeof redactText === "function" ? redactText : (s) => s;
  const backupDir = path.join(DATA_DIR || path.dirname(TRASH_DIR || process.cwd()), "edit_backups");

  const deps = {
    DATA_DIR,
    TRASH_DIR,
    TMP_CAPTURES_DIR,
    DEFAULT_CWD,
    backupDir,
    getConfig,
    audit,
    resolvePathSafe,
    isSensitivePathSafe,
    redact,
    runWarmPython,
    runWin32WorkerAction,
    recordCallProgress,
    execFileAsync,
    checkpointStore,
    invokeInternalTool,
    getRegisteredToolNames
  };

  registerCodeModeTool(server, deps);
  registerAstAndGraphTools(server, deps);
  registerDocAndDataTools(server, deps);
  registerWebFetchTool(server, deps);
}
