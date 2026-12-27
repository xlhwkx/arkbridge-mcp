// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0

export const TOOL_GROUPS = Object.freeze({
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
    "read_symbol",
    "edit_symbol",
    "lsp_query",
    "rename_symbol",
    "payload_spill_query",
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
    "desktop_ui_ground",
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
});

export const ALL_TOOL_GROUP_NAMES = Object.freeze(Object.keys(TOOL_GROUPS));

export const CAPABILITY_MODULE_IDS = Object.freeze([
  "fs",
  "search",
  "git",
  "code",
  "exec",
  "data",
  "desktop",
  "browser",
  "agents",
  "memory",
  "system",
  "security"
]);

export function classifyCapabilityModule(toolName, action = "") {
  const t = String(toolName || "").trim();
  const act = String(action || "").trim().toLowerCase();
  if (!t) return "fs";
  if (/^exec_run$/i.test(t)) {
    if (act === "web_fetch") return "browser";
    if (act === "render_artifact") return "data";
  }
  if (/^(fs_search|grep_search|find_files|find_by_name|everything_search|batch_search|doc_search)$/i.test(t)) return "search";
  if (/^(fs_read|fs_edit|fs_manage|read_file|write_file|edit_file|batch_read|batch_edit|list_dir|read_document|payload_spill_query)$/i.test(t)) return "fs";
  if (/^(git_|project_bootstrap)/i.test(t)) return "git";
  if (/^(code_intel|repo_pack|code_outline|batch_outline|read_symbol|edit_symbol|lsp_query|rename_symbol|code_graph|ast_)/i.test(t)) return "code";
  if (/^(data_query|render_artifact)$/i.test(t)) return "data";
  if (/^(exec_run|code_mode|run_shell|run_script|run_checks|project_diagnostics|terminal_|manage_process|run_pipeline)/i.test(t)) return "exec";
  if (/^(desktop_|vision_|android_)/i.test(t)) return "desktop";
  if (/^(browser_|web_fetch)/i.test(t)) return "browser";
  if (/^(agent_dispatch|task_query|local_scheduler|dispatch_|list_tasks|get_task_status|wait_task|cancel_task)/i.test(t)) return "agents";
  if (/^(memory_|local_memory|local_skills|list_antigravity_conversations|read_conversation_transcript)/i.test(t)) return "memory";
  if (/^(system_inspect|devops_doctor|media_transcribe)/i.test(t)) return "system";
  if (/^(vault_|mcp_hub|mcp_ext_|tool_router)/i.test(t)) return "security";
  return "security";
}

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

export const CQRS_FACADE_TOOLS = new Set([
  "fs_read",
  "fs_search",
  "code_intel",
  "repo_pack",
  "data_query",
  "fs_edit",
  "fs_manage",
  "git_inspect",
  "git_action",
  "system_inspect",
  "exec_run",
  "code_mode",
  "desktop_observe",
  "desktop_act",
  "browser_devtools",
  "task_query",
  "agent_dispatch",
  "memory_recall",
  "memory_write",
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

const BASE_CQRS_SET = new Set(CQRS_FACADE_TOOLS);
const STATIC_TOOL_GROUP_INDEX = new Map();
for (const [grp, tools] of Object.entries(TOOL_GROUPS)) {
  for (const toolName of tools) STATIC_TOOL_GROUP_INDEX.set(toolName, grp);
}

const dynamicPluginGroups = new Map();

export function registerDynamicPluginTool({ name, group = "mcp_hub", exposeInCqrs = true } = {}) {
  const key = String(name || "").trim();
  if (!key) return;
  const resolvedGroup = ALL_TOOL_GROUP_NAMES.includes(group) ? group : "mcp_hub";
  dynamicPluginGroups.set(key, resolvedGroup);
  if (exposeInCqrs !== false) CQRS_FACADE_TOOLS.add(key);
}

export function unregisterDynamicPluginTool(name) {
  const key = String(name || "").trim();
  if (!key) return;
  dynamicPluginGroups.delete(key);
  if (!BASE_CQRS_SET.has(key)) CQRS_FACADE_TOOLS.delete(key);
}

export function normalizeToolGroups(input) {
  if (!Array.isArray(input) || input.length === 0) return null;
  const matched = [];
  for (const raw of input) {
    const g = String(raw || "").trim().toLowerCase();
    if (ALL_TOOL_GROUP_NAMES.includes(g) && !matched.includes(g)) matched.push(g);
  }
  return matched;
}

export function getToolGroup(toolName) {
  const key = String(toolName || "");
  if (!key) return null;
  if (key.startsWith("mcp_ext_")) return "mcp_hub";
  if (Object.hasOwn(CQRS_WRAPPER_TO_GROUP, key)) return CQRS_WRAPPER_TO_GROUP[key];
  if (dynamicPluginGroups.has(key)) return dynamicPluginGroups.get(key);
  return STATIC_TOOL_GROUP_INDEX.get(key) || null;
}

export function isToolEnabledForGroups(toolName, enabledGroups) {
  const normalized = normalizeToolGroups(enabledGroups);
  if (normalized === null) return true;
  const group = getToolGroup(toolName);
  return group !== null && normalized.includes(group);
}
