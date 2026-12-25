// Modular facade re-exporting all local tools while maintaining 100% backwards-compatible named exports

export {
  formatLocalTimestamp,
  buildPowershellInvocation,
  configureEditBackupDir,
  getEditBackupDir
} from "./lib/exec-utils.mjs";

export {
  detectProxyUrl,
  visionInspectGemini
} from "./lib/vision.mjs";

export {
  createCheckpointStore,
  notifyDesktop,
  localMemorySafe,
  pruneHubStorage,
  createSharedMemorySync
} from "./lib/storage-memory.mjs";

export {
  formatBytesHuman,
  detectFileEncoding,
  systemInspectSafe
} from "./lib/system-inspect.mjs";

export {
  editFileSafe,
  batchEditSafe,
  buildCompactUnifiedDiff
} from "./lib/file-edit.mjs";

export {
  findFilesSafe,
  findFilesSmartAsync,
  grepSearchSafe,
  grepSearchRipgrep,
  grepSearchRipgrepAsync,
  grepSearchSmart,
  looksLikeRegexPattern,
  batchSearchSafe,
  codeOutlineSafe,
  findSymbolRangeSafe,
  batchOutlineSafe,
  resolveRipgrepPath
} from "./lib/file-search.mjs";

export {
  fsManageSafe,
  batchReadSafe,
  compactLogSafe,
  runProjectDiagnostics,
  runChecksSafe,
  projectBootstrapSafe,
  buildShellInvocation,
  prepareTempScriptFile
} from "./lib/fs-ops.mjs";
