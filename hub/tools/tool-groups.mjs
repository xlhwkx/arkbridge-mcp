export const TOOL_GROUPS = {
  core: [
    "list_dir",
    "read_file",
    "write_file",
    "edit_file",
    "batch_read",
    "batch_edit",
    "find_files",
    "grep_search",
    "code_outline",
    "batch_outline",
    "batch_search",
    "fs_manage",
    "system_inspect",
    "run_pipeline",
    "ast_grep",
    "read_document",
    "data_query",
    "code_graph",
    "web_fetch",
    "doc_search",
    "everything_search",
    "repo_pack",
    "media_transcribe",
    "render_artifact"
  ],
  git: [
    "git_inspect",
    "git_action",
    "project_bootstrap"
  ],
  exec: [
    "run_shell",
    "run_script",
    "run_checks",
    "project_diagnostics",
    "manage_process",
    "terminal_session",
    "code_mode"
  ],
  agents: [
    "dispatch_agent",
    "dispatch_antigravity",
    "dispatch_gemini_cli",
    "list_tasks",
    "get_task_status",
    "wait_task",
    "cancel_task"
  ],
  memory: [
    "local_memory",
    "list_antigravity_conversations",
    "read_conversation_transcript"
  ],
  desktop: [
    "desktop_list_windows",
    "desktop_get_window_state",
    "desktop_get_desktop_state",
    "desktop_bring_to_front",
    "desktop_click",
    "desktop_type_text",
    "desktop_hotkey",
    "desktop_scroll",
    "desktop_clipboard",
    "desktop_drag",
    "desktop_ocr_find",
    "desktop_find_image",
    "desktop_ui_tree",
    "desktop_ui_invoke",
    "desktop_annotate",
    "vision_inspect"
  ],
  browser: [
    "browser_devtools",
    "browser_ask_user"
  ],
  mcp_hub: [
    "mcp_hub",
    "local_skills",
    "tool_router"
  ]
};

export const PROGRESSIVE_CORE_TOOLS = new Set([
  "tool_router",
  "code_mode",
  "read_file",
  "edit_file",
  "write_file",
  "grep_search",
  "find_files",
  "everything_search",
  "repo_pack",
  "run_shell",
  "run_checks",
  "git_inspect",
  "git_action",
  "local_memory",
  "mcp_hub"
]);

// v6.0.0 CQRS 22-Tool Domain Facade Set (12 Read-Only + 1 Mixed + 9 Write/Exec)
export const CQRS_FACADE_TOOLS = new Set([
  // core (7)
  "fs_read",
  "fs_search",
  "code_intel",
  "repo_pack",
  "data_query",
  "fs_edit",
  "fs_manage",
  // git (2)
  "git_inspect",
  "git_action",
  // exec (3)
  "system_inspect",
  "exec_run",
  "code_mode",
  // desktop (2)
  "desktop_observe",
  "desktop_act",
  // browser (1)
  "browser_devtools",
  // agents (2)
  "task_query",
  "agent_dispatch",
  // memory (2)
  "memory_recall",
  "memory_write",
  // media & mcp_hub (3)
  "media_transcribe",
  "local_skills",
  "mcp_hub"
]);

export const CQRS_WRAPPER_TO_GROUP = Object.freeze({
  fs_read: "core",
  fs_search: "core",
  code_intel: "core",
  fs_edit: "core",
  exec_run: "exec",
  desktop_observe: "desktop",
  desktop_act: "desktop",
  task_query: "agents",
  agent_dispatch: "agents",
  memory_recall: "memory",
  memory_write: "memory"
});

export const CQRS_WRAPPER_ONLY_TOOLS = new Set(Object.keys(CQRS_WRAPPER_TO_GROUP));

const BASE_CQRS_FACADE_TOOLS = new Set(CQRS_FACADE_TOOLS);
const DYNAMIC_PLUGIN_TOOL_GROUPS = new Map();

export function registerDynamicPluginTool({ name, group = "mcp_hub", exposeInCqrs = true } = {}) {
  const cleanName = String(name || "").trim();
  if (!cleanName) return;
  const cleanGroup = ALL_TOOL_GROUP_NAMES.includes(group) ? group : "mcp_hub";
  DYNAMIC_PLUGIN_TOOL_GROUPS.set(cleanName, cleanGroup);
  if (exposeInCqrs !== false) CQRS_FACADE_TOOLS.add(cleanName);
}

export function unregisterDynamicPluginTool(name) {
  const cleanName = String(name || "").trim();
  if (!cleanName) return;
  DYNAMIC_PLUGIN_TOOL_GROUPS.delete(cleanName);
  if (!BASE_CQRS_FACADE_TOOLS.has(cleanName)) {
    CQRS_FACADE_TOOLS.delete(cleanName);
  }
}

export const ALL_TOOL_GROUP_NAMES = Object.keys(TOOL_GROUPS);

const TOOL_TO_GROUP = new Map();
for (const [group, names] of Object.entries(TOOL_GROUPS)) {
  for (const n of names) TOOL_TO_GROUP.set(n, group);
}

export function normalizeToolGroups(groups) {
  if (!Array.isArray(groups) || groups.length === 0) return null;
  const valid = [...new Set(groups.map((g) => String(g || "").trim().toLowerCase()).filter((g) => ALL_TOOL_GROUP_NAMES.includes(g)))];
  // Fail-closed: non-empty array with zero valid group names (e.g. ["none"] or typo) disables all tools instead of opening all
  return valid;
}

export function getToolGroup(toolName) {
  const name = String(toolName || "");
  if (name.startsWith("mcp_ext_")) return "mcp_hub";
  if (Object.prototype.hasOwnProperty.call(CQRS_WRAPPER_TO_GROUP, name)) return CQRS_WRAPPER_TO_GROUP[name];
  if (DYNAMIC_PLUGIN_TOOL_GROUPS.has(name)) return DYNAMIC_PLUGIN_TOOL_GROUPS.get(name);
  return TOOL_TO_GROUP.get(name) || null;
}

export function isToolEnabledForGroups(toolName, enabledGroups) {
  const norm = normalizeToolGroups(enabledGroups);
  if (!norm) return true;
  const g = getToolGroup(toolName);
  return g ? norm.includes(g) : false;
}
