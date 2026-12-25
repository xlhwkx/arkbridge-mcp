import { z } from "zod";
import { TOOL_GROUPS, getToolGroup } from "../tool-groups.mjs";

export const TOOL_ROUTER_SCHEMA = {
  action: z.enum(["list_groups", "search", "describe", "call"]).default("search"),
  query: z.string().optional().describe("Keyword(s) to search tools when action='search'"),
  group: z.string().optional().describe("Optional tool group filter (core, git, exec, agents, memory, desktop, browser, mcp_hub)"),
  tool: z.string().optional().describe("Exact tool name for action='describe' or action='call'"),
  args: z.record(z.string(), z.unknown()).optional().describe("Arguments object when action='call'"),
  limit: z.number().int().min(1).max(60).default(15)
};

export function registerMetaRouterTool(server, { audit, getRegisteredToolNames, getToolCatalog, invokeInternalTool }) {
  server.tool(
    "tool_router",
    "Progressive tool discovery & invocation meta-router (list_groups, search, describe, call) across all Hub tools without loading full schemas upfront.",
    TOOL_ROUTER_SCHEMA,
    async ({ action = "search", query = "", group = "", tool = "", args = {}, limit = 15 }, extra) => {
      audit("tool_router", { action, query: String(query || "").slice(0, 80), group, tool });
      const catalog = typeof getToolCatalog === "function" ? getToolCatalog() : [];
      const registered = new Set(typeof getRegisteredToolNames === "function" ? getRegisteredToolNames() : catalog.map((c) => c.name));

      if (action === "list_groups") {
        const groups = Object.entries(TOOL_GROUPS).map(([g, names]) => {
          const active = names.filter((n) => registered.has(n));
          return { group: g, activeCount: active.length, totalCount: names.length, sampleTools: active.slice(0, 6) };
        });
        return {
          content: [{
            type: "text",
            text: JSON.stringify({ ok: true, action, totalRegistered: registered.size, groups }, null, 2)
          }]
        };
      }

      if (action === "search") {
        const qTokens = String(query || "").trim().toLowerCase().split(/\s+/).filter(Boolean);
        const gFilter = String(group || "").trim().toLowerCase();
        const scored = [];
        for (const item of catalog) {
          if (!registered.has(item.name)) continue;
          const itemGroup = item.group || getToolGroup(item.name) || "other";
          if (gFilter && itemGroup !== gFilter) continue;
          if (!qTokens.length) {
            scored.push({ item, itemGroup, score: 1 });
            continue;
          }
          const hay = `${item.name} ${itemGroup} ${item.description} ${(item.params || []).join(" ")}`.toLowerCase();
          let score = 0;
          for (const tok of qTokens) {
            if (item.name.toLowerCase().includes(tok)) score += 4;
            else if (hay.includes(tok)) score += 1;
          }
          if (score > 0) scored.push({ item, itemGroup, score });
        }
        scored.sort((a, b) => (b.score - a.score) || a.item.name.localeCompare(b.item.name));
        const matches = scored.slice(0, limit).map(({ item, itemGroup }) => ({
          tool: item.name,
          group: itemGroup,
          description: item.description,
          params: item.params || []
        }));
        return {
          content: [{
            type: "text",
            text: JSON.stringify({ ok: true, action, count: matches.length, totalRegistered: registered.size, matches }, null, 2)
          }]
        };
      }

      if (action === "describe") {
        const name = String(tool || "").trim();
        if (!name) return { content: [{ type: "text", text: "tool is required for tool_router(action='describe')" }], isError: true };
        const entry = catalog.find((c) => c.name === name);
        if (!entry || !registered.has(name)) {
          return { content: [{ type: "text", text: `Tool "${name}" not found or not enabled in current profile.` }], isError: true };
        }
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              ok: true,
              action,
              tool: entry.name,
              group: entry.group || getToolGroup(entry.name) || "other",
              description: entry.description,
              params: entry.paramDetails || entry.params || []
            }, null, 2)
          }]
        };
      }

      if (action === "call") {
        const name = String(tool || "").trim();
        if (!name) return { content: [{ type: "text", text: "tool is required for tool_router(action='call')" }], isError: true };
        if (name === "tool_router") {
          return { content: [{ type: "text", text: "Recursive tool_router call is not allowed." }], isError: true };
        }
        if (!registered.has(name)) {
          return { content: [{ type: "text", text: `Tool "${name}" is not enabled in current profile.` }], isError: true };
        }
        if (typeof invokeInternalTool !== "function") {
          return { content: [{ type: "text", text: "Internal tool invocation is unavailable." }], isError: true };
        }
        return await invokeInternalTool(name, args && typeof args === "object" ? args : {}, {
          signal: extra?.signal,
          __hubRouter: true
        });
      }

      return { content: [{ type: "text", text: `Unsupported action: ${action}` }], isError: true };
    }
  );
}
