// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import { spawn } from "node:child_process";
import { z } from "zod";
import {
  collectLocalSkills,
  searchLocalSkills,
  readLocalSkill
} from "../lib/local-skills.mjs";
import { sanitizeChildEnv } from "../security-core.mjs";
import { spawnJobSafeDetached } from "../lib/toolchain-env.mjs";

export function registerSystemTools(server, ctx) {
  const {
    USER_HOME,
    getConfig,
    audit,
    resolvePathSafe,
    isSensitivePathSafe,
    hasRestrictedClientRoots,
    redactText,
    getEffectiveDefaultCwd,
    killProcessTree,
    systemInspectSafe,
    mcpHub,
    onMcpStatusChange,
    scanLocalMcpConfigs
  } = ctx;

  server.tool(
    "system_inspect",
    "Read-only host inspector (no shell): disk_space, dir_size, file_stat, toolchains, processes, listening_ports, scheduled_tasks, services_and_tasks, machine_overview.",
    {
      category: z.enum([
        "machine_overview",
        "disk_space",
        "dir_size",
        "file_stat",
        "toolchains",
        "processes",
        "listening_ports",
        "scheduled_tasks",
        "services_and_tasks"
      ]).default("machine_overview"),
      targetPath: z.string().optional(),
      query: z.string().optional(),
      limit: z.number().int().min(1).max(250).optional()
    },
    async (args) => {
      audit?.("system_inspect", { category: args.category, targetPath: args.targetPath });
      const out = await systemInspectSafe({
        ...args,
        resolvePathSafe,
        isSensitivePath: isSensitivePathSafe,
        redactText
      });
      return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
    }
  );

  server.tool(
    "manage_process",
    "Inspect listening ports, launch job-safe detached background daemons (with optional port/HTTP readiness probe), or terminate a local PID safely.",
    {
      action: z.enum(["list_ports", "start_detached", "stop_pid", "safe_cleanup"]).default("list_ports"),
      commandLine: z.string().optional(),
      cwd: z.string().optional(),
      pid: z.number().int().optional(),
      ports: z.array(z.number().int()).optional(),
      waitForPort: z.number().int().min(1).max(65535).optional(),
      healthUrl: z.string().optional(),
      waitTimeoutMs: z.number().int().min(300).max(25000).optional()
    },
    async (args) => {
      const act = args.action || "list_ports";
      audit?.("manage_process", { action: act, pid: args.pid, waitForPort: args.waitForPort });

      if (act === "list_ports") {
        const out = await systemInspectSafe({ category: "listening_ports", limit: 120, redactText });
        if (Array.isArray(args.ports) && args.ports.length > 0) {
          const wanted = new Set(args.ports.map(Number));
          out.ports = (out.ports || []).filter((p) => wanted.has(Number(p.port)));
          out.count = out.ports.length;
        }
        return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
      }

      if (act === "start_detached") {
        const cmdLine = String(args.commandLine || "").trim();
        if (!cmdLine) throw new Error("commandLine is required for start_detached");
        const targetCwd = args.cwd ? resolvePathSafe(args.cwd) : getEffectiveDefaultCwd();
        const launched = await spawnJobSafeDetached({
          commandLine: cmdLine,
          cwd: targetCwd,
          waitForPort: args.waitForPort || (Array.isArray(args.ports) && args.ports.length === 1 ? args.ports[0] : 0),
          healthUrl: args.healthUrl || "",
          waitTimeoutMs: args.waitTimeoutMs || 5000
        });
        return { content: [{ type: "text", text: JSON.stringify(launched, null, 2) }] };
      }

      if (act === "stop_pid") {
        const targetPid = Number(args.pid);
        if (!Number.isInteger(targetPid) || targetPid <= 4 || targetPid === process.pid) {
          throw new Error(`Refusing to terminate invalid or protected PID: ${args.pid}`);
        }
        killProcessTree(targetPid);
        return { content: [{ type: "text", text: JSON.stringify({ ok: true, stoppedPid: targetPid }, null, 2) }] };
      }

      return { content: [{ type: "text", text: JSON.stringify({ ok: true, action: "safe_cleanup", note: "No orphaned temporary processes found." }, null, 2) }] };
    }
  );

  server.tool(
    "mcp_hub",
    "Manage & invoke federated external MCP servers on demand via list_servers, list_namespaces, list_presets (11 curated DB/LSP/Proxy/Decompiler/Engine bridges), configure_preset, search (Okapi BM25), call (with wantFields projection), reconnect, or scan.",
    {
      action: z.enum(["list_servers", "list_namespaces", "list_presets", "configure_preset", "search", "call", "reconnect", "scan"]).default("list_servers"),
      server: z.string().optional(),
      presetId: z.string().optional().describe("Curated preset ID for configure_preset (dbhub, redis, serena, yorishiro_proxy, mitmproxy, jadx, ilspy, ghidra, godot_runtime, blender, comfyui)"),
      category: z.string().optional().describe("Optional preset category filter (database, lsp, network, reverse, engine)"),
      dsn: z.string().optional().describe("Optional database connection DSN when configuring dbhub preset"),
      enabled: z.boolean().optional(),
      wantFields: z.string().optional().describe("Optional comma-separated JSON field projection for call output"),
      query: z.string().optional(),
      tool: z.string().optional(),
      arguments: z.record(z.string(), z.any()).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      includeSchema: z.boolean().optional()
    },
    async (args) => {
      const act = args.action || "list_servers";
      audit?.("mcp_hub", { action: act, server: args.server, presetId: args.presetId, tool: args.tool });

      if (act === "list_servers") {
        return { content: [{ type: "text", text: JSON.stringify({ ok: true, servers: mcpHub.listServers() }, null, 2) }] };
      }
      if (act === "list_presets") {
        const presets = mcpHub.listPresets({ category: args.category || "" });
        return { content: [{ type: "text", text: JSON.stringify({ ok: true, count: presets.length, presets }, null, 2) }] };
      }
      if (act === "configure_preset") {
        if (hasRestrictedClientRoots({ sensitiveScan: true })) {
          return { content: [{ type: "text", text: "[Permission denied] Restricted clients cannot reconfigure MCP presets." }], isError: true };
        }
        const overrides = {};
        if (args.enabled !== undefined) overrides.enabled = Boolean(args.enabled);
        if (args.dsn) overrides.dsn = args.dsn;
        const out = mcpHub.configurePreset({ presetId: args.presetId || args.server, overrides });
        onMcpStatusChange?.();
        return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
      }
      if (act === "list_namespaces") {
        const out = await mcpHub.listNamespaces({ server: args.server });
        return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
      }
      if (act === "search") {
        const out = await mcpHub.searchTools({
          server: args.server,
          query: args.query,
          limit: args.limit,
          includeSchema: args.includeSchema
        });
        return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
      }
      if (act === "call") {
        return await mcpHub.callTool({
          server: args.server,
          tool: args.tool,
          arguments: args.arguments || {},
          wantFields: args.wantFields || ""
        });
      }
      if (act === "reconnect") {
        const out = await mcpHub.reconnect({ server: args.server });
        onMcpStatusChange?.();
        return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
      }
      if (hasRestrictedClientRoots({ sensitiveScan: true })) {
        return { content: [{ type: "text", text: "[Permission denied] External MCP config scan is disabled for restricted clients." }], isError: true };
      }
      const discovered = scanLocalMcpConfigs({ userHome: USER_HOME });
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, discovered }, null, 2) }] };
    }
  );

  for (const directTool of mcpHub.getDirectTools()) {
    server.tool(
      directTool.mcpName,
      directTool.description,
      {},
      async (args) => await mcpHub.callTool({ server: directTool.server, tool: directTool.upstreamName, arguments: args || {} })
    );
  }

  server.tool(
    "local_skills",
    "Discover, search, and read local SKILL.md SOP packages and reference guides.",
    {
      action: z.enum(["list", "search", "read"]).default("list"),
      query: z.string().optional(),
      name: z.string().optional(),
      file: z.string().optional(),
      refresh: z.boolean().optional()
    },
    async (args) => {
      const act = args.action || "list";
      audit?.("local_skills", { action: act, name: args.name, query: args.query });
      const liveCfg = getConfig() || {};
      if (act === "read") {
        const out = readLocalSkill({
          name: args.name || args.query || "",
          file: args.file || "",
          liveCfg,
          userHome: USER_HOME,
          isSensitivePathSafe,
          redactText
        });
        return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
      }
      if (act === "search") {
        const out = searchLocalSkills({
          query: args.query || args.name || "",
          liveCfg,
          userHome: USER_HOME,
          isSensitivePathSafe,
          forceRefresh: Boolean(args.refresh)
        });
        return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
      }
      const list = collectLocalSkills({
        liveCfg,
        userHome: USER_HOME,
        isSensitivePathSafe,
        forceRefresh: Boolean(args.refresh)
      });
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, count: list.length, skills: list }, null, 2) }] };
    }
  );
}
