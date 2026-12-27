import { z } from "zod";

export const LIST_DIR_SCHEMA = {
  dirPath: z.string().describe("Absolute directory path"),
  maxEntries: z.number().int().min(1).max(300).optional().default(100)
};

export const READ_FILE_SCHEMA = {
  filePath: z.string().describe("Absolute file path"),
  startLine: z.number().int().min(1).optional().default(1),
  endLine: z.number().int().min(1).optional().describe("Inclusive end line (default startLine+249)"),
  symbol: z.string().optional().describe("Function/class/method name to jump directly to its definition block"),
  force: z.boolean().optional().default(false).describe("Bypass session SHA-256 delta cache and return full text"),
  delta: z.boolean().optional().describe("Enable session SHA-256 UNCHANGED/diff delta caching for repeated reads"),
  hashline: z.boolean().optional().default(false).describe("Tag each line as <line>:<3-char-hash>| <text> for token-saving edit_hashline anchors")
};

export const WRITE_FILE_SCHEMA = {
  filePath: z.string().describe("Absolute file path"),
  content: z.string().describe("Full UTF-8 content"),
  append: z.boolean().optional().default(false),
  idempotencyKey: z.string().optional().describe("Optional deduplication key")
};

export const RUN_SHELL_SCHEMA = {
  command: z.string().describe("PowerShell command"),
  cwd: z.string().optional().describe("Working directory"),
  asyncMode: z.boolean().optional().default(false),
  timeoutSec: z.number().int().min(5).max(120).optional().default(30),
  asyncTimeoutSec: z.number().int().min(0).max(3600).optional().default(0),
  compact: z.boolean().optional().describe("RTK output compaction: strip ANSI & fold verbose passing lines (auto on >2.5KB noisy output)")
};

export const RUN_SCRIPT_SCHEMA = {
  runtime: z.enum(["node", "python"]),
  code: z.string().min(1).describe("UTF-8 script source"),
  args: z.array(z.string()).optional().default([]),
  cwd: z.string().optional(),
  esm: z.boolean().optional().default(false).describe("Node ES module (.mjs)"),
  asyncMode: z.boolean().optional().default(false),
  timeoutSec: z.number().int().min(5).max(120).optional().default(30),
  compact: z.boolean().optional().describe("RTK output compaction (auto on >2.5KB noisy output)")
};

export const EDIT_FILE_SCHEMA = {
  filePath: z.string().describe("Absolute file path"),
  target: z.string().describe("Text block to replace"),
  replacement: z.string().describe("Replacement text"),
  replaceAll: z.boolean().optional().default(false),
  dryRun: z.boolean().optional().default(false),
  fuzzyMatch: z.boolean().optional().default(true).describe("Allow unique trimmed-whitespace match"),
  returnDiff: z.boolean().optional().default(false),
  expectedSha256: z.string().optional(),
  idempotencyKey: z.string().optional(),
  verifyCommand: z.string().optional().describe("Optional post-edit check command (uses warm shell pool)"),
  verifyCwd: z.string().optional(),
  verifyTimeoutSec: z.number().int().min(5).max(55).optional().default(25),
  rollbackOnFail: z.boolean().optional().default(false)
};

export const FIND_FILES_SCHEMA = {
  rootDir: z.string().describe("Absolute root directory"),
  pattern: z.string().optional().default("*").describe("Wildcard pattern (* and ?)"),
  maxResults: z.number().int().min(1).max(300).optional().default(100),
  excludeDirs: z.array(z.string()).optional().default([]),
  includeIgnored: z.boolean().optional().default(false)
};

export const GREP_SEARCH_SCHEMA = {
  rootDir: z.string().describe("Absolute root directory"),
  query: z.string().describe("Text or regex pattern"),
  isRegex: z.boolean().optional(),
  caseSensitive: z.boolean().optional().default(false),
  fileGlob: z.string().optional().default("*"),
  maxResults: z.number().int().min(1).max(200).optional().default(80),
  excludeDirs: z.array(z.string()).optional().default([]),
  contextLines: z.number().int().min(0).max(5).optional().default(0),
  filesOnly: z.boolean().optional().default(false),
  includeIgnored: z.boolean().optional().default(false)
};

export const GIT_INSPECT_SCHEMA = {
  repoDir: z.string().describe("Absolute git repo path"),
  mode: z.enum(["status", "diff_stat", "diff", "log", "bootstrap"]).optional().default("status"),
  filePath: z.string().optional().describe("Relative file path for mode='diff'"),
  limit: z.number().int().min(1).max(50).optional().default(10)
};

export const CODE_OUTLINE_SCHEMA = {
  filePath: z.string().describe("Absolute file path"),
  maxItems: z.number().int().min(10).max(500).optional().default(200)
};

export const BATCH_READ_SCHEMA = {
  items: z.array(z.object({
    filePath: z.string().describe("Absolute file path"),
    startLine: z.number().int().min(1).optional().default(1),
    endLine: z.number().int().min(1).optional()
  })).min(1).max(10),
  maxTotalChars: z.number().int().min(1000).max(32000).optional().default(16000)
};

export const BATCH_EDIT_SCHEMA = {
  edits: z.array(z.object({
    filePath: z.string().describe("Absolute file path"),
    target: z.string().describe("Text block to replace"),
    replacement: z.string().describe("Replacement text"),
    replaceAll: z.boolean().optional().default(false),
    fuzzyMatch: z.boolean().optional().default(true),
    expectedSha256: z.string().optional()
  })).min(1).max(60),
  dryRun: z.boolean().optional().default(false),
  returnDiff: z.boolean().optional().default(false),
  rollbackOnFail: z.boolean().optional().default(false),
  verify: z.object({
    command: z.string().describe("Post-edit verification command"),
    cwd: z.string().optional(),
    timeoutSec: z.number().int().min(5).max(55).optional().default(30)
  }).optional()
};

export const GIT_ACTION_SCHEMA = {
  repoDir: z.string().describe("Absolute git repo path"),
  action: z.enum(["add", "commit", "push", "pull", "stash", "checkout", "branch"]),
  paths: z.array(z.string()).optional(),
  message: z.string().optional(),
  remote: z.string().optional().default("origin"),
  branchName: z.string().optional(),
  extraArgs: z.array(z.string()).optional().default([])
};

export const PROJECT_DIAGNOSTICS_SCHEMA = {
  projectDir: z.string().describe("Absolute project root"),
  kind: z.enum(["auto", "tsc", "eslint", "node_syntax"]).optional().default("auto"),
  timeoutSec: z.number().int().min(5).max(55).optional().default(45)
};

export const BATCH_OUTLINE_SCHEMA = {
  filePaths: z.array(z.string()).min(1).max(40),
  maxItemsPerFile: z.number().int().min(5).max(200).optional().default(60),
  maxTotalChars: z.number().int().min(1000).max(24000).optional().default(16000)
};

export const BATCH_SEARCH_SCHEMA = {
  queries: z.array(z.object({
    kind: z.enum(["grep", "find", "git"]),
    rootDir: z.string().describe("Absolute root directory"),
    query: z.string().optional(),
    pattern: z.string().optional(),
    fileGlob: z.string().optional(),
    isRegex: z.boolean().optional(),
    caseSensitive: z.boolean().optional(),
    contextLines: z.number().int().min(0).max(5).optional(),
    filesOnly: z.boolean().optional(),
    mode: z.enum(["status", "diff_stat", "log"]).optional(),
    maxResults: z.number().int().min(1).max(100).optional()
  })).min(1).max(10),
  maxTotalChars: z.number().int().min(1000).max(24000).optional().default(16000)
};

export const RUN_CHECKS_SCHEMA = {
  checks: z.array(z.object({
    name: z.string().optional(),
    command: z.string().describe("PowerShell command"),
    cwd: z.string().optional(),
    timeoutSec: z.number().int().min(5).max(55).optional()
  })).min(1).max(6),
  timeoutSec: z.number().int().min(5).max(55).optional().default(45)
};

export const PROJECT_BOOTSTRAP_SCHEMA = {
  projectDir: z.string().describe("Absolute project directory"),
  maxChars: z.number().int().min(2000).max(24000).optional().default(14000)
};
