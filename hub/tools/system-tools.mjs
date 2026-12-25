import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { z } from "zod";
import { sanitizeChildEnv } from "../mcp-hub.mjs";
import { collectLocalSkills as collectLocalSkillsCore, searchLocalSkills, readLocalSkill } from "../lib/local-skills.mjs";

function jsonSchemaToZod(propDef, depth = 0) {
  if (!propDef || typeof propDef !== "object" || depth > 4) return z.any();
  let schema;
  if (Array.isArray(propDef.enum) && propDef.enum.length > 0 && propDef.enum.every((v) => typeof v === "string")) {
    schema = propDef.enum.length === 1 ? z.literal(propDef.enum[0]) : z.enum(propDef.enum);
  } else {
    const rawType = Array.isArray(propDef.type)
      ? (propDef.type.find((t) => t !== "null") || "any")
      : propDef.type;
    switch (rawType) {
      case "string":
        schema = z.string();
        break;
      case "integer":
        schema = z.number().int();
        break;
      case "number":
        schema = z.number();
        break;
      case "boolean":
        schema = z.boolean();
        break;
      case "array":
        schema = z.array(propDef.items ? jsonSchemaToZod(propDef.items, depth + 1) : z.any());
        break;
      case "object": {
        const subProps = propDef.properties && typeof propDef.properties === "object" ? propDef.properties : null;
        if (subProps && Object.keys(subProps).length > 0) {
          const req = new Set(Array.isArray(propDef.required) ? propDef.required : []);
          const shape = {};
          for (const [k, v] of Object.entries(subProps)) {
            let f = jsonSchemaToZod(v, depth + 1);
            if (!req.has(k)) f = f.optional();
            shape[k] = f;
          }
          schema = propDef.additionalProperties === false ? z.object(shape) : z.object(shape).passthrough();
        } else {
          schema = z.record(z.string(), z.any());
        }
        break;
      }
      default:
        schema = z.any();
    }
  }
  if (Array.isArray(propDef.type) && propDef.type.includes("null")) {
    schema = schema.nullable();
  }
  return schema;
}

const EXT_ZOD_SCHEMA_CACHE = new Map();
const MAX_EXT_ZOD_CACHE = 256;

function compileExternalToolZodShape(mcpName, inputSchema) {
  let cacheKey;
  try {
    cacheKey = `${mcpName}:${JSON.stringify(inputSchema || {})}`;
  } catch {
    cacheKey = null;
  }
  if (cacheKey && EXT_ZOD_SCHEMA_CACHE.has(cacheKey)) {
    const hit = EXT_ZOD_SCHEMA_CACHE.get(cacheKey);
    EXT_ZOD_SCHEMA_CACHE.delete(cacheKey);
    EXT_ZOD_SCHEMA_CACHE.set(cacheKey, hit);
    return hit;
  }
  const props = (inputSchema && typeof inputSchema.properties === "object") ? inputSchema.properties : {};
  const requiredSet = new Set(Array.isArray(inputSchema?.required) ? inputSchema.required : []);
  const zodShape = {};
  for (const [k, propDef] of Object.entries(props)) {
    const desc = propDef && typeof propDef.description === "string" ? propDef.description.slice(0, 200) : undefined;
    let field = jsonSchemaToZod(propDef, 0);
    if (desc) field = field.describe(desc);
    if (!requiredSet.has(k)) field = field.optional();
    zodShape[k] = field;
  }
  if (cacheKey) {
    if (EXT_ZOD_SCHEMA_CACHE.size >= MAX_EXT_ZOD_CACHE) {
      const oldest = EXT_ZOD_SCHEMA_CACHE.keys().next().value;
      if (oldest !== undefined) EXT_ZOD_SCHEMA_CACHE.delete(oldest);
    }
    EXT_ZOD_SCHEMA_CACHE.set(cacheKey, zodShape);
  }
  return zodShape;
}

const MANAGE_PROCESS_SCHEMA = {
  action: z.enum(["list_ports", "start_detached", "stop_pid", "safe_cleanup"]),
  ports: z.array(z.number().int()).optional().describe("Port filter for list_ports"),
  commandLine: z.string().optional().describe("Command line for start_detached"),
  cwd: z.string().optional().describe("Working directory for start_detached"),
  pid: z.number().int().optional().describe("PID to terminate for stop_pid")
};

const FS_MANAGE_SCHEMA = {
  action: z.enum(["move", "copy", "delete", "mkdir", "restore_backup", "list_checkpoints", "restore_checkpoint"]),
  sourcePath: z.string().optional().describe("Source path (or backupPath for restore_backup)"),
  destPath: z.string().optional().describe("Destination path (move/copy/restore_backup)"),
  checkpointId: z.string().optional().describe("Checkpoint ID for restore_checkpoint"),
  overwrite: z.boolean().optional().default(false),
  backupOnDelete: z.boolean().optional().default(true).describe("Move to hub trash on delete (default true)")
};

const MCP_HUB_SCHEMA = {
  action: z.enum(["list_servers", "list_namespaces", "scan", "search", "call", "reconnect", "hub_tools"]).default("list_servers"),
  query: z.string().optional().describe("Keywords to search tools for action='search'"),
  server: z.string().optional().describe("External MCP server ID"),
  tool: z.string().optional().describe("Tool name for action='call'"),
  arguments: z.record(z.string(), z.any()).optional().describe("Arguments for action='call'"),
  includeSchema: z.boolean().optional().describe("Include full inputSchema in search results (auto-included when <=8 hits)"),
  limit: z.number().int().min(1).max(50).optional().default(20)
};

const LOCAL_SKILLS_SCHEMA = {
  action: z.enum(["list", "search", "read"]).default("search"),
  query: z.string().optional().describe("Keywords to search skill names & descriptions"),
  name: z.string().optional().describe("Skill name or id (e.g. 'xg88' or 'magpie/BT-Go-Project-Deploy') for action='read'"),
  file: z.string().optional().describe("Optional relative companion file inside the skill folder (e.g. 'references/guide.md')"),
  source: z.string().optional().describe("Optional source filter (e.g. 'magpie', 'gemini-personal', 'agents')"),
  limit: z.number().int().min(1).max(60).optional().default(20)
};

const SYSTEM_INSPECT_SCHEMA = {
  action: z.enum([
    "disk_space",
    "dir_size",
    "file_stat",
    "toolchains",
    "processes",
    "listening_ports",
    "scheduled_tasks",
    "services_and_tasks",
    "machine_overview"
  ]).describe("Read-only inspection action"),
  dirPath: z.string().optional().describe("Absolute directory path for dir_size"),
  filePath: z.string().optional().describe("Absolute file path for file_stat"),
  filePaths: z.array(z.string()).max(30).optional().describe("Up to 30 file paths for file_stat"),
  query: z.string().optional().describe("Case-insensitive substring/OR filter ('a|b')"),
  maxResults: z.number().int().min(1).max(150).optional().default(50),
  includeSha256: z.boolean().optional().default(false).describe("Include SHA-256 for files <=20MB (file_stat)")
};

export function registerSystemTools(server, ctx) {
  const {
    IS_WIN,
    ROOT_DIR,
    TRASH_DIR,
    TMP_CAPTURES_DIR,
    DEFAULT_CWD,
    DEFAULT_WORKSPACE,
    getConfig,
    audit,
    resolvePathSafe,
    execFileAsync,
    execPowershellAsync,
    killProcessTree,
    buildPowershellInvocation,
    buildShellInvocation,
    loadTask,
    fsManageSafe,
    checkpointStore,
    mcpHub,
    scanLocalMcpConfigs,
    systemInspectSafe,
    resolveRipgrepPath
  } = ctx;
  const config = new Proxy({}, { get: (_, prop) => getConfig()?.[prop] });

  // 29. Persistent process & port manager
  server.tool(
    "manage_process",
    "List listening ports, launch detached background services (WMI), stop a PID tree, or run safe_cleanup.",
    MANAGE_PROCESS_SCHEMA,
    async ({ action, ports, commandLine, cwd, pid }) => {
      audit("manage_process", { action, ports, pid, commandLine: commandLine?.slice(0, 150) });
      try {
        if (action === "list_ports") {
          if (!IS_WIN) {
            let stdout = "";
            let hasHeader = true;
            if (process.platform === "darwin") {
              ({ stdout } = await execFileAsync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"], { timeout: 15000 }));
            } else {
              try {
                ({ stdout } = await execFileAsync("ss", ["-tlpnH"], { timeout: 15000 }));
                hasHeader = false;
              } catch {
                ({ stdout } = await execFileAsync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"], { timeout: 15000 }));
              }
            }
            let lines = stdout.split(/\r?\n/).filter((l) => l.trim());
            if (Array.isArray(ports) && ports.length > 0) {
              const portRes = ports.map((p) => new RegExp(`[:.]${Number(p)}(?:\\b|\\s|$)`));
              lines = lines.filter((l, idx) => (hasHeader && idx === 0) || portRes.some((re) => re.test(l)));
            }
            const out = lines.slice(0, 45).join("\n").trim();
            return { content: [{ type: "text", text: out || "[]" }] };
          }
          const portFilter = Array.isArray(ports) && ports.length > 0
            ? ports.map((p) => Number(p)).filter((p) => Number.isInteger(p) && p > 0)
            : [];
          const portFilterSet = portFilter.length > 0 ? new Set(portFilter) : null;

          // Tier 1: Native Win32 GetExtendedTcpTable via resident worker (<10ms)
          if (typeof ctx.runWin32WorkerAction === "function") {
            try {
              const nativeRes = await ctx.runWin32WorkerAction(
                { Action: "list-ports", ...(portFilter.length ? { Ports: portFilter } : {}) },
                8000
              );
              if (nativeRes && nativeRes.ok !== false && Array.isArray(nativeRes.ports)) {
                const seen = new Set();
                const rows = [];
                for (const item of nativeRes.ports) {
                  const localAddress = String(item?.localAddress ?? item?.LocalAddress ?? "");
                  const port = Number(item?.port ?? item?.Port ?? item?.localPort ?? 0);
                  const pidNum = Number(item?.pid ?? item?.Pid ?? item?.owningProcess ?? 0);
                  const name = String(item?.name ?? item?.processName ?? item?.Name ?? "");
                  if (!Number.isInteger(port) || port <= 0) continue;
                  if (portFilterSet && !portFilterSet.has(port)) continue;
                  const k = `${localAddress}:${port}:${pidNum}`;
                  if (seen.has(k)) continue;
                  seen.add(k);
                  rows.push({ localAddress, port, pid: pidNum, name });
                }
                rows.sort((a, b) => a.port - b.port || a.localAddress.localeCompare(b.localAddress));
                return { content: [{ type: "text", text: JSON.stringify(rows.slice(0, 40)) }] };
              }
            } catch {}
          }

          // Tier 2: Fast pure-Node netstat + tasklist (~35ms; zero PowerShell cold-start!)
          const [tcp4Res, tcp6Res, taskRes] = await Promise.all([
            execFileAsync("netstat.exe", ["-ano", "-p", "TCP"], { timeout: 8000 }),
            execFileAsync("netstat.exe", ["-ano", "-p", "TCPv6"], { timeout: 8000 }).catch(() => ({ stdout: "" })),
            execFileAsync("tasklist.exe", ["/FO", "CSV", "/NH"], { timeout: 8000 }).catch(() => ({ stdout: "" }))
          ]);
          const pidNames = new Map();
          for (const line of String(taskRes.stdout || "").split(/\r?\n/)) {
            const m = line.match(/^"([^"]*)","(\d+)"/);
            if (m) pidNames.set(Number(m[2]), m[1].replace(/\.exe$/i, ""));
          }
          const seen = new Set();
          const rows = [];
          const combinedNetstat = `${tcp4Res.stdout || ""}\n${tcp6Res.stdout || ""}`;
          for (const line of combinedNetstat.split(/\r?\n/)) {
            const m = line.match(/^\s*TCP\s+(\S+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i);
            if (!m) continue;
            const endpoint = m[1];
            const pidNum = Number(m[2]);
            const lastColon = endpoint.lastIndexOf(":");
            if (lastColon <= 0) continue;
            let localAddress = endpoint.slice(0, lastColon);
            if (localAddress.startsWith("[") && localAddress.endsWith("]")) {
              localAddress = localAddress.slice(1, -1);
            }
            const port = Number(endpoint.slice(lastColon + 1));
            if (!Number.isInteger(port) || port <= 0) continue;
            if (portFilterSet && !portFilterSet.has(port)) continue;
            const k = `${localAddress}:${port}:${pidNum}`;
            if (seen.has(k)) continue;
            seen.add(k);
            rows.push({ localAddress, port, pid: pidNum, name: pidNames.get(pidNum) || "" });
          }
          rows.sort((a, b) => a.port - b.port || a.localAddress.localeCompare(b.localAddress));
          return { content: [{ type: "text", text: JSON.stringify(rows.slice(0, 40)) }] };
        }
        if (action === "start_detached") {
          if (!commandLine) return { content: [{ type: "text", text: "commandLine is required for start_detached" }], isError: true };
          const fallbackCwd = typeof ctx.getEffectiveDefaultCwd === "function" ? ctx.getEffectiveDefaultCwd() : DEFAULT_CWD;
          const workDir = resolvePathSafe(cwd || fallbackCwd);
          if (!fs.existsSync(workDir) || !fs.statSync(workDir).isDirectory()) {
            return { content: [{ type: "text", text: `[manage_process] Working directory not found or not a directory: ${workDir}` }], isError: true };
          }
          if (!IS_WIN) {
            const shellExe = fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";
            const spawnResult = await new Promise((resolve) => {
              let settled = false;
              const child = spawn(shellExe, ["-c", commandLine], { cwd: workDir, env: sanitizeChildEnv(), detached: true, stdio: "ignore" });
              child.once("error", (err) => {
                if (settled) return;
                settled = true;
                resolve({ ok: false, error: err?.message || String(err) });
              });
              child.once("spawn", () => {
                if (settled) return;
                settled = true;
                child.unref();
                resolve({ ok: true, pid: child.pid });
              });
            });
            if (!spawnResult.ok) {
              return { content: [{ type: "text", text: `[manage_process start_detached error] ${spawnResult.error}` }], isError: true };
            }
            return { content: [{ type: "text", text: JSON.stringify({ returnValue: 0, processId: spawnResult.pid, cwd: workDir }) }] };
          }
          const ps = "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:HUB_DETACH_CMD; CurrentDirectory = $env:HUB_DETACH_CWD }; [ordered]@{ returnValue=$r.ReturnValue; processId=$r.ProcessId; cwd=$env:HUB_DETACH_CWD } | ConvertTo-Json -Compress";
          const inv = buildPowershellInvocation(ps, { tmpDir: TMP_CAPTURES_DIR, prefix: "mp_start" });
          try {
            const { stdout } = await execPowershellAsync(inv.args, {
              timeout: 15000,
              env: sanitizeChildEnv({ HUB_DETACH_CMD: commandLine, HUB_DETACH_CWD: workDir })
            });
            const rawText = stdout.trim();
            let parsed = null;
            try { parsed = JSON.parse(rawText); } catch {}
            if (parsed && parsed.returnValue !== 0) {
              const codeHints = { 2: "Access Denied", 3: "Insufficient Privilege", 8: "Unknown Failure", 9: "Path Not Found", 21: "Invalid Parameter" };
              return {
                content: [{ type: "text", text: JSON.stringify({ ...parsed, ok: false, error: codeHints[parsed.returnValue] || `Win32_Process.Create failed (returnValue=${parsed.returnValue})` }) }],
                isError: true
              };
            }
            return { content: [{ type: "text", text: rawText }] };
          } finally {
            inv.cleanup();
          }
        }
        if (action === "stop_pid") {
          if (!pid || pid <= 0) return { content: [{ type: "text", text: "Valid positive pid is required for stop_pid" }], isError: true };
          if (pid === process.pid || pid === process.ppid) {
            return { content: [{ type: "text", text: `Refusing to terminate hub server/daemon PID (${pid}).` }], isError: true };
          }
          const killed = await killProcessTree(pid);
          if (!killed) {
            return { content: [{ type: "text", text: JSON.stringify({ stoppedPid: pid, ok: false, error: `Failed to terminate process tree for PID ${pid} (not found or access denied).` }) }], isError: true };
          }
          return { content: [{ type: "text", text: JSON.stringify({ stoppedPid: pid, ok: true, treeKilled: true }) }] };
        }
        if (action === "safe_cleanup") {
          const cleanupScript = config.safeCleanupScript;
          if (!cleanupScript) {
            return { content: [{ type: "text", text: "safeCleanupScript is not configured in config.json." }], isError: true };
          }
          const resolvedCleanup = resolvePathSafe(cleanupScript);
          if (!fs.existsSync(resolvedCleanup)) {
            return { content: [{ type: "text", text: `Safe cleanup script not found: ${resolvedCleanup}` }], isError: true };
          }
          const runnerExe = IS_WIN ? "powershell.exe" : (fs.existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh");
          const runnerArgs = IS_WIN ? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", resolvedCleanup] : [resolvedCleanup];
          const { stdout, stderr } = await execFileAsync(runnerExe, runnerArgs, { timeout: 20000 });
          return { content: [{ type: "text", text: (stdout || stderr || "safe_cleanup completed").trim() }] };
        }
        return { content: [{ type: "text", text: `Unsupported action: ${action}` }], isError: true };
      } catch (err) {
        return { content: [{ type: "text", text: `[manage_process error] ${err?.stderr || err?.message || err}` }], isError: true };
      }
    }
  );

  // 39. Safe filesystem management
  server.tool(
    "fs_manage",
    "Move, copy, delete (to trash by default), mkdir, restore_backup, or list/restore checkpoints.",
    FS_MANAGE_SCHEMA,
    async ({ action, sourcePath, destPath, checkpointId, overwrite, backupOnDelete }) => {
      audit("fs_manage", { action, sourcePath, destPath, checkpointId, overwrite, backupOnDelete });
      try {
        if (action === "list_checkpoints") {
          const allCps = checkpointStore.listCheckpoints({ limit: 50 });
          const visible = allCps.filter((cp) => {
            const files = Array.isArray(cp?.files) ? cp.files : [];
            if (!files.length) return true;
            return files.every((f) => {
              const fp = f?.filePath || f?.path;
              if (!fp) return true;
              try {
                resolvePathSafe(fp);
                return true;
              } catch {
                return false;
              }
            });
          }).slice(0, 20);
          return { content: [{ type: "text", text: JSON.stringify({ checkpoints: visible }, null, 2) }] };
        }
        if (action === "restore_checkpoint") {
          const cpRes = checkpointStore.restoreCheckpoint(checkpointId, { resolvePathSafe });
          return { content: [{ type: "text", text: JSON.stringify(cpRes, null, 2) }] };
        }
        if (!sourcePath) throw new Error("sourcePath is required for this fs_manage action.");
        const res = fsManageSafe({
          action,
          sourcePath,
          destPath,
          overwrite,
          backupOnDelete,
          trashDir: TRASH_DIR,
          resolvePathSafe
        });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[fs_manage error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 40. External MCP Hub Aggregator
  server.tool(
    "mcp_hub",
    "Manage & invoke external MCP servers (e.g. Magpie 185+ tools) on demand via list_servers, list_namespaces, search, call, reconnect, scan.",
    MCP_HUB_SCHEMA,
    async ({ action, query, server: srvId, tool, arguments: toolArgs, includeSchema, limit }, extra) => {
      if (action === "hub_tools") {
        return await ctx.invokeInternalTool("tool_router", {
          action: tool ? "describe" : (query ? "search" : "list_groups"),
          tool,
          query,
          limit
        }, extra);
      }
      audit("mcp_hub", { action, server: srvId || null, tool: tool || null, query: query?.slice(0, 60) });
      try {
        if (action === "list_servers") {
          return { content: [{ type: "text", text: JSON.stringify({ servers: mcpHub.listServers() }, null, 2) }] };
        }
        if (action === "list_namespaces") {
          const res = await mcpHub.listNamespaces({ server: srvId });
          ctx.onMcpStatusChange?.();
          return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
        }
        if (action === "scan") {
          if (ctx.hasRestrictedClientRoots?.({ sensitiveScan: true })) {
            return {
              content: [{ type: "text", text: "[mcp_hub security] Refused action='scan' because allowedRoots sandbox is active (scanning local IDE configs reads files outside allowedRoots). Enable allowAllPaths or allowBuiltInMcpScan=true in config.json, or use the local Studio Admin Console scan button." }],
              isError: true
            };
          }
          const redact = typeof ctx.redactText === "function" ? ctx.redactText : (s) => s;
          const discovered = scanLocalMcpConfigs().map((entry) => ({
            ...entry,
            args: Array.isArray(entry.args) ? entry.args.map((a) => redact(String(a))) : []
          }));
          return { content: [{ type: "text", text: JSON.stringify({ discovered }, null, 2) }] };
        }
        if (action === "search") {
          const res = await mcpHub.searchTools({ query, server: srvId, limit, includeSchema });
          ctx.onMcpStatusChange?.();
          return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
        }
        if (action === "call") {
          const res = await mcpHub.callTool({ server: srvId, tool, arguments: toolArgs });
          ctx.onMcpStatusChange?.();
          return res;
        }
        if (action === "reconnect") {
          const res = await mcpHub.reconnect(srvId);
          ctx.onMcpStatusChange?.();
          return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
        }
        throw new Error(`Unsupported mcp_hub action: ${action}`);
      } catch (err) {
        return { content: [{ type: "text", text: `[mcp_hub error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 40b. Whitelisted Read-Only Local Skills Discovery & Reader
  server.tool(
    "local_skills",
    "Discover and read local SKILL.md SOPs (Magpie library, ~/.agents, ~/.gemini/config/skills, plugins) via read-only whitelist (list, search, read).",
    LOCAL_SKILLS_SCHEMA,
    async ({ action, query, name, file, source, limit }) => {
      audit("local_skills", { action, query: query?.slice(0, 60) || null, name: name || null, file: file || null, source: source || null });
      try {
        const liveCfg = typeof ctx.readFreshConfigSafe === "function" ? ctx.readFreshConfigSafe() : getConfig();
        if (liveCfg?.allowLocalSkillsRead === false) {
          return {
            content: [{ type: "text", text: "[local_skills] Disabled by config.json (allowLocalSkillsRead=false)." }],
            isError: true
          };
        }
        const skills = collectLocalSkillsCore({
          liveCfg,
          userHome: ctx.USER_HOME,
          isSensitivePathSafe: ctx.isSensitivePathSafe
        });
        if (action === "list" || action === "search") {
          const res = searchLocalSkills({
            skills,
            query: action === "list" ? "" : (query || ""),
            source: source || "",
            limit
          });
          return { content: [{ type: "text", text: JSON.stringify({ ok: true, ...res }, null, 2) }] };
        }
        if (action === "read") {
          const wantedName = name || query || "";
          const maxOut = Number(liveCfg?.maxOutputChars) > 0 ? Math.min(32000, Number(liveCfg.maxOutputChars)) : 16000;
          const res = readLocalSkill({
            skills,
            name: wantedName,
            file: file || "",
            maxChars: maxOut,
            isSensitivePathSafe: ctx.isSensitivePathSafe,
            redactText: typeof ctx.redactText === "function" ? ctx.redactText : (s) => s
          });
          if (!res.ok) {
            const sugg = res.suggestions?.length ? ` (suggestions: ${res.suggestions.join(", ")})` : "";
            return { content: [{ type: "text", text: `[local_skills] ${res.error}${sugg}` }], isError: true };
          }
          const headerLines = [
            `Skill: ${res.id} (file: ${res.file})`,
            ...(res.companionFiles?.length ? [`Companion files: ${res.companionFiles.join(", ")}`] : []),
            ...(res.otherSources?.length ? [`Other copies: ${res.otherSources.join(", ")}`] : [])
          ];
          return { content: [{ type: "text", text: `${headerLines.join("\n")}\n\n${res.content}` }] };
        }
        throw new Error(`Unsupported local_skills action: ${action}`);
      } catch (err) {
        return { content: [{ type: "text", text: `[local_skills error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 47. Read-only system inspector
  server.tool(
    "system_inspect",
    "Read-only system inspector (no shell): disk_space, dir_size, file_stat, toolchains, processes, listening_ports, scheduled_tasks, services_and_tasks, machine_overview.",
    SYSTEM_INSPECT_SCHEMA,
    async ({ action, dirPath, filePath, filePaths, query, maxResults, includeSha256 }) => {
      audit("system_inspect", { action, dirPath: dirPath || null, filePath: filePath || null, count: Array.isArray(filePaths) ? filePaths.length : 0, query: query || null });
      try {
        const res = await systemInspectSafe({
          action,
          dirPath,
          filePath,
          filePaths,
          query,
          maxResults,
          includeSha256,
          resolvePathSafe,
          isSensitivePath: ctx.isSensitivePathSafe || null,
          redactText: typeof ctx.redactText === "function" ? ctx.redactText : null,
          rgPath: resolveRipgrepPath(config.rgPath || ""),
          hubDir: ROOT_DIR
        });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[system_inspect error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // Register warmed direct-mode external MCP tools (mode: "direct", cached compiled Zod schemas)
  for (const dt of mcpHub.getDirectTools()) {
    const zodShape = compileExternalToolZodShape(dt.mcpName, dt.inputSchema);
    server.tool(
      dt.mcpName,
      dt.description,
      zodShape,
      async (toolArgs) => {
        audit(dt.mcpName, { server: dt.server, tool: dt.tool });
        try {
          return await mcpHub.callTool({ server: dt.server, tool: dt.tool, arguments: toolArgs || {} });
        } catch (err) {
          return { content: [{ type: "text", text: `[${dt.mcpName} error] ${err?.message || err}` }], isError: true };
        }
      }
    );
  }
}
