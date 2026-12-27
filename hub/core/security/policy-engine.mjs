// ---- Child Process Environment Sanitizer (strips host secrets before spawning agents/MCP) ----

const STRIP_CHILD_ENV_PREFIXES = [
  "GEMINI_HUB_",
  "GEMINI_CLI_API_KEY",
  "VISION_GEMINI_API_KEY",
  "OPENAI_",
  "ANTHROPIC_",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "AWS_SECRET",
  "AWS_SESSION",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "NPM_TOKEN",
  "NPM_CONFIG_"
];

export function sanitizeChildEnv(extraEnv = {}) {
  const out = {};
  const isWin = process.platform === "win32";
  for (const [k, v] of Object.entries(process.env)) {
    const upper = k.toUpperCase();
    if (STRIP_CHILD_ENV_PREFIXES.some((p) => upper.startsWith(p))) continue;
    if (v !== undefined) out[k] = v;
  }
  for (const [k, v] of Object.entries(extraEnv || {})) {
    if (v === undefined || v === null) continue;
    if (isWin) {
      const targetUpper = k.toUpperCase();
      for (const existing of Object.keys(out)) {
        if (existing !== k && existing.toUpperCase() === targetUpper) {
          delete out[existing];
        }
      }
    }
    out[k] = String(v);
  }
  const nextDepth = (Number(process.env.GEMINI_HUB_DEPTH) || 0) + 1;
  out.GEMINI_HUB_DEPTH = String(nextDepth);
  return out;
}

// ---- Runtime Kill-Switch Policy Evaluator ----

const ALWAYS_WRITE_TOOLS = new Set([
  "write_file",
  "edit_file",
  "edit_symbol",
  "rename_symbol",
  "batch_edit",
  "git_action",
  "cancel_task",
  "desktop_bring_to_front",
  "desktop_click",
  "desktop_ui_invoke",
  "desktop_drag",
  "desktop_type_text",
  "desktop_hotkey",
  "desktop_scroll",
  "render_artifact",
  "fs_edit",
  "desktop_act",
  "memory_write"
]);

const ALWAYS_SHELL_TOOLS = new Set([
  "run_shell",
  "run_script",
  "run_checks",
  "code_mode",
  "dispatch_antigravity",
  "dispatch_gemini_cli",
  "project_diagnostics",
  "git_action",
  "exec_run",
  "agent_dispatch"
]);

const DYNAMIC_WRITE_TOOLS = new Set();
const DYNAMIC_POWER_TOOLS = new Set();

export function registerDynamicToolPolicy({ name, mutating = false, requiresPower = false } = {}) {
  const clean = String(name || "").trim();
  if (!clean) return;
  if (mutating) {
    ALWAYS_WRITE_TOOLS.add(clean);
    DYNAMIC_WRITE_TOOLS.add(clean);
  }
  if (requiresPower) {
    ALWAYS_SHELL_TOOLS.add(clean);
    DYNAMIC_POWER_TOOLS.add(clean);
  }
}

export function unregisterDynamicToolPolicy(name) {
  const clean = String(name || "").trim();
  if (!clean) return;
  if (DYNAMIC_WRITE_TOOLS.delete(clean)) ALWAYS_WRITE_TOOLS.delete(clean);
  if (DYNAMIC_POWER_TOOLS.delete(clean)) ALWAYS_SHELL_TOOLS.delete(clean);
}

const MUTATING_FS_ACTIONS = new Set(["mkdir", "move", "copy", "delete", "restore_backup", "restore_checkpoint"]);
const SPAWNING_MCP_HUB_ACTIONS = new Set(["call", "search", "list_namespaces", "reconnect", "configure_preset"]);
const MUTATING_TERMINAL_ACTIONS = new Set(["start", "send", "interrupt", "close"]);
const MUTATING_MEMORY_ACTIONS = new Set(["append", "replace_section", "write", "remember", "forget"]);
export const MUTATING_DEVTOOLS_ACTIONS = new Set([
  "click", "fill", "fill_form", "type_text", "press_key", "drag", "hover",
  "upload_file", "handle_dialog", "navigate_page", "new_page", "close_page", "select_page",
  "evaluate_script", "resize_page", "emulate", "set_logpoints",
  "take_heapsnapshot", "screencast_start", "screencast_stop",
  "performance_start_trace", "performance_stop_trace"
]);
const MUTATING_MANAGE_PROCESS_ACTIONS = new Set(["start_detached", "stop_pid", "safe_cleanup"]);
export const CLICK_CAPABLE_VISION_TOOLS = new Set(["desktop_ocr_find", "desktop_find_image", "vision_inspect"]);

const PROFILE_RANK = { readonly: 0, standard: 1, power: 2 };

export function mergeSecurityProfile(globalProfile, overrideProfile) {
  const norm = (p) => {
    if (p === undefined || p === null || String(p).trim() === "") return "power";
    const s = String(p).trim().toLowerCase();
    // Fail-closed on typo/unknown non-empty profile names
    return Object.prototype.hasOwnProperty.call(PROFILE_RANK, s) ? s : "readonly";
  };
  const g = norm(globalProfile);
  if (overrideProfile === undefined || overrideProfile === null || String(overrideProfile).trim() === "") return g;
  const o = norm(overrideProfile);
  return PROFILE_RANK[o] < PROFILE_RANK[g] ? o : g;
}

export function isLoopbackHttpUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || "").trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function validateToolPathArgs(args, keys, resolvePathSafe, maxDepth = 8) {
  if (!args || typeof args !== "object" || typeof resolvePathSafe !== "function") return;
  const keySet = new Set(Array.isArray(keys) ? keys : []);
  const seen = new WeakSet();
  const walk = (node, depth) => {
    if (!node || typeof node !== "object" || depth > maxDepth) return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) {
        if (item && typeof item === "object") walk(item, depth + 1);
      }
      return;
    }
    for (const [k, val] of Object.entries(node)) {
      if (keySet.has(k)) {
        if (typeof val === "string" && val.trim()) {
          resolvePathSafe(val);
        } else if (Array.isArray(val)) {
          for (const item of val) {
            if (typeof item === "string" && item.trim()) {
              resolvePathSafe(item);
            } else if (item && typeof item === "object") {
              walk(item, depth + 1);
            }
          }
        } else if (val && typeof val === "object") {
          walk(val, depth + 1);
        }
      } else if (val && typeof val === "object") {
        walk(val, depth + 1);
      }
    }
  };
  walk(args, 0);
}

export function evaluateToolPolicy(toolName, args = {}, policy = {}) {
  const name = String(toolName || "");
  const action = String(args?.action || "").trim().toLowerCase();
  const devtoolsInnerArgs = (args?.args && typeof args.args === "object") ? args.args : {};
  const isDevtoolsDiskWriteOrNav =
    action === "lighthouse_audit" ||
    ((action === "take_screenshot" || action === "take_snapshot") && Boolean(devtoolsInnerArgs.filePath || devtoolsInnerArgs.outputPath)) ||
    (action === "get_network_request" && Boolean(devtoolsInnerArgs.requestFilePath || devtoolsInnerArgs.responseFilePath));
  const webFetchMethod = String(args?.method || "GET").trim().toUpperCase();
  const isMutatingWebFetch = name === "web_fetch" && webFetchMethod !== "GET" && webFetchMethod !== "HEAD";
  const profileRaw = policy.securityProfile === undefined || policy.securityProfile === null || String(policy.securityProfile).trim() === ""
    ? "power"
    : String(policy.securityProfile).trim().toLowerCase();
  const effectiveProfile = policy.readOnlyMode
    ? "readonly"
    : (Object.prototype.hasOwnProperty.call(PROFILE_RANK, profileRaw) ? profileRaw : "readonly");

  const isWriteOrMutation =
    ALWAYS_WRITE_TOOLS.has(name) ||
    (name === "manage_process" && MUTATING_MANAGE_PROCESS_ACTIONS.has(action)) ||
    (name === "dispatch_agent" && action === "run") ||
    (CLICK_CAPABLE_VISION_TOOLS.has(name) && args?.click === true) ||
    (name === "wait_task" && args?.sendInput !== undefined && args?.sendInput !== "") ||
    (name === "fs_manage" && MUTATING_FS_ACTIONS.has(action)) ||
    (name === "local_memory" && MUTATING_MEMORY_ACTIONS.has(action)) ||
    (name === "desktop_clipboard" && (action === "write" || args?.text !== undefined || args?.image_path || args?.file_path)) ||
    (name === "browser_devtools" && (MUTATING_DEVTOOLS_ACTIONS.has(action) || isDevtoolsDiskWriteOrNav || Boolean(args?.reconnect) || Boolean(args?.browserUrl))) ||
    (name === "mcp_hub" && SPAWNING_MCP_HUB_ACTIONS.has(action)) ||
    (name === "terminal_session" && MUTATING_TERMINAL_ACTIONS.has(action)) ||
    (name === "ast_grep" && action === "rewrite" && args?.dryRun === false) ||
    isMutatingWebFetch ||
    name.startsWith("mcp_ext_");

  if (policy.pauseWrites && (isWriteOrMutation || ALWAYS_SHELL_TOOLS.has(name))) {
    return { allowed: false, reason: `Blocked by policy [423 Locked]: Writes and executions are currently paused (${name}).` };
  }

  if (effectiveProfile === "standard") {
    if (ALWAYS_SHELL_TOOLS.has(name) && name !== "git_action") {
      return { allowed: false, reason: `Blocked by policy (securityProfile=standard): arbitrary shell/agent execution (${name}) requires securityProfile=power.` };
    }
    const STANDARD_BLOCKED_SHELL = new Set([
      "run_shell",
      "run_script",
      "run_checks",
      "code_mode",
      "project_diagnostics",
      "dispatch_antigravity",
      "dispatch_gemini_cli"
    ]);
    if (STANDARD_BLOCKED_SHELL.has(name)) {
      return { allowed: false, reason: `Blocked by policy (securityProfile=standard): arbitrary shell/agent execution (${name}) requires securityProfile=power.` };
    }
    if (name === "batch_edit" && (args?.verify || args?.verifyCommand)) {
      return { allowed: false, reason: "Blocked by policy (securityProfile=standard): batch_edit(verify) executes shell commands and requires securityProfile=power." };
    }
    if (name === "edit_file" && Boolean(String(args?.verifyCommand || "").trim())) {
      return { allowed: false, reason: "Blocked by policy (securityProfile=standard): edit_file(verifyCommand) executes shell commands and requires securityProfile=power." };
    }
    if (name === "dispatch_agent" && action === "run") {
      return { allowed: false, reason: "Blocked by policy (securityProfile=standard): dispatch_agent(run) requires securityProfile=power." };
    }
    if (name === "wait_task" && args?.sendInput !== undefined && args?.sendInput !== "") {
      return { allowed: false, reason: "Blocked by policy (securityProfile=standard): wait_task(sendInput) requires securityProfile=power." };
    }
    if (name === "manage_process" && MUTATING_MANAGE_PROCESS_ACTIONS.has(action)) {
      return { allowed: false, reason: `Blocked by policy (securityProfile=standard): manage_process(${action}) requires securityProfile=power.` };
    }
    if ((name === "mcp_hub" && SPAWNING_MCP_HUB_ACTIONS.has(action)) || name.startsWith("mcp_ext_")) {
      return { allowed: false, reason: `Blocked by policy (securityProfile=standard): external stdio MCP execution (${name}) requires securityProfile=power.` };
    }
    if (name === "terminal_session" && MUTATING_TERMINAL_ACTIONS.has(action)) {
      return { allowed: false, reason: `Blocked by policy (securityProfile=standard): terminal_session(${action}) requires securityProfile=power.` };
    }
  }

  if (policy.disableShell) {
    if (ALWAYS_SHELL_TOOLS.has(name)) {
      return { allowed: false, reason: `Blocked by policy: shell/execution tools are currently disabled (${name}). Re-enable in Admin Console or config.json.` };
    }
    if (name === "dispatch_agent" && action === "run") {
      return { allowed: false, reason: "Blocked by policy: agent dispatch execution is disabled while disableShell=true." };
    }
    if (name === "batch_edit" && (args?.verify || args?.verifyCommand)) {
      return { allowed: false, reason: "Blocked by policy: batch_edit(verify) executes shell commands and is disabled while disableShell=true." };
    }
    if (name === "edit_file" && Boolean(String(args?.verifyCommand || "").trim())) {
      return { allowed: false, reason: "Blocked by policy: edit_file(verifyCommand) executes shell commands and is disabled while disableShell=true." };
    }
    if (name === "manage_process" && MUTATING_MANAGE_PROCESS_ACTIONS.has(action)) {
      return { allowed: false, reason: `Blocked by policy: manage_process(${action}) is disabled while disableShell=true.` };
    }
    if (name === "wait_task" && args?.sendInput !== undefined && args?.sendInput !== "") {
      return { allowed: false, reason: "Blocked by policy: wait_task(sendInput) is disabled while disableShell=true." };
    }
    if ((name === "mcp_hub" && SPAWNING_MCP_HUB_ACTIONS.has(action)) || name.startsWith("mcp_ext_")) {
      return { allowed: false, reason: `Blocked by policy: external stdio MCP execution (${name}) is disabled while disableShell=true.` };
    }
    if (name === "terminal_session" && MUTATING_TERMINAL_ACTIONS.has(action)) {
      return { allowed: false, reason: `Blocked by policy: terminal_session(${action}) is disabled while disableShell=true.` };
    }
  }

  if (effectiveProfile === "readonly") {
    if (ALWAYS_WRITE_TOOLS.has(name)) {
      return { allowed: false, reason: `Blocked by policy: Read-Only Mode is active (${name}).` };
    }
    if (ALWAYS_SHELL_TOOLS.has(name)) {
      return { allowed: false, reason: `Blocked by policy: Read-Only Mode blocks execution tool (${name}).` };
    }
    if (name === "manage_process" && MUTATING_MANAGE_PROCESS_ACTIONS.has(action)) {
      return { allowed: false, reason: `Blocked by policy: Read-Only Mode blocks manage_process(${action}).` };
    }
    if (name === "dispatch_agent" && action === "run") {
      return { allowed: false, reason: "Blocked by policy: Read-Only Mode blocks dispatch_agent(run)." };
    }
    if (CLICK_CAPABLE_VISION_TOOLS.has(name) && args?.click === true) {
      return { allowed: false, reason: `Blocked by policy: Read-Only Mode blocks ${name}(click=true).` };
    }
    if (name === "wait_task" && args?.sendInput !== undefined && args?.sendInput !== "") {
      return { allowed: false, reason: "Blocked by policy: Read-Only Mode blocks wait_task(sendInput)." };
    }
    if (name === "fs_manage" && MUTATING_FS_ACTIONS.has(action)) {
      return { allowed: false, reason: `Blocked by policy: Read-Only Mode blocks fs_manage(${action}).` };
    }
    if (name === "local_memory" && MUTATING_MEMORY_ACTIONS.has(action)) {
      return { allowed: false, reason: `Blocked by policy: Read-Only Mode blocks local_memory(${action}).` };
    }
    if (name === "desktop_clipboard" && (action === "write" || args?.text !== undefined || args?.image_path || args?.file_path)) {
      return { allowed: false, reason: "Blocked by policy: Read-Only Mode blocks desktop_clipboard write." };
    }
    if (name === "browser_devtools" && (MUTATING_DEVTOOLS_ACTIONS.has(action) || isDevtoolsDiskWriteOrNav || Boolean(args?.reconnect) || Boolean(args?.browserUrl))) {
      return { allowed: false, reason: `Blocked by policy: Read-Only Mode blocks browser_devtools(${action || "reconnect"}).` };
    }
    if ((name === "mcp_hub" && SPAWNING_MCP_HUB_ACTIONS.has(action)) || name.startsWith("mcp_ext_")) {
      return { allowed: false, reason: `Blocked by policy: Read-Only Mode blocks external MCP tool execution (${name}).` };
    }
    if (name === "terminal_session" && MUTATING_TERMINAL_ACTIONS.has(action)) {
      return { allowed: false, reason: `Blocked by policy: Read-Only Mode blocks terminal_session(${action}).` };
    }
    if (name === "ast_grep" && action === "rewrite" && args?.dryRun === false) {
      return { allowed: false, reason: "Blocked by policy: Read-Only Mode blocks ast_grep(rewrite, dryRun=false)." };
    }
    if (isMutatingWebFetch) {
      return { allowed: false, reason: `Blocked by policy: Read-Only Mode blocks web_fetch(${webFetchMethod}).` };
    }
  }

  return { allowed: true, reason: null };
}
