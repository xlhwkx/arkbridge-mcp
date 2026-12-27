// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import fs from "node:fs";
import { z } from "zod";
import { registerLoadedPlugins } from "../core/plugin-loader.mjs";
import { registerDynamicPluginTool } from "../tools/tool-groups.mjs";
import { registerDynamicToolPolicy } from "../core/security/policy-engine.mjs";

// ArkBridge Microkernel — Composable Tool & Skill Providers
// Inspired by FastMCP 3.0/4.2 Providers:
//   1. BuiltinDomainProvider  — Core FS/Git, Power, System, Pipeline, Terminal, Desktop, Browser, Agents, CQRS
//   2. HotPluginProvider      — Zero-restart drop-in `*.plugin.mjs` packs (`hub/plugins` + `<DATA_DIR>/plugins`)
//   3. FederatedMcpProvider   — Downstream `direct`-mode external stdio & Streamable HTTP MCP servers
//   4. SkillsCatalogProvider  — Deterministic SHA-256 verifiable manifest over discovered local SKILL.md files

export function createBuiltinDomainProvider(registrars = []) {
  return {
    id: "builtin-domains",
    mount(server, toolCtx) {
      for (const registerFn of registrars) {
        if (typeof registerFn === "function") {
          registerFn(server, toolCtx);
        }
      }
    }
  };
}

export function createHotPluginProvider({
  pluginRegistry,
  markReadOnlyAnnotation = () => {}
}) {
  return {
    id: "hot-plugins",
    mount(server, toolCtx) {
      if (!pluginRegistry) return;
      const plugins = pluginRegistry.getPlugins();
      if (!Array.isArray(plugins) || plugins.length === 0) return;
      registerLoadedPlugins(server, plugins, toolCtx, {
        registerToolGroup: registerDynamicPluginTool,
        registerToolPolicy: registerDynamicToolPolicy,
        markReadOnlyAnnotation
      });
    }
  };
}

function jsonPropertyToZod(prop = {}) {
  const t = String(prop?.type || "string").toLowerCase();
  let schema;
  if (t === "number" || t === "integer") schema = z.number();
  else if (t === "boolean") schema = z.boolean();
  else if (t === "array") schema = z.array(z.string());
  else if (t === "object") schema = z.record(z.string(), z.unknown());
  else schema = z.string();
  if (prop?.description) schema = schema.describe(String(prop.description));
  return schema;
}

function jsonSchemaToZodShape(inputSchema) {
  const props = inputSchema?.properties;
  if (!props || typeof props !== "object") return {};
  const reqSet = new Set(Array.isArray(inputSchema?.required) ? inputSchema.required : []);
  const shape = {};
  for (const [key, spec] of Object.entries(props)) {
    const field = jsonPropertyToZod(spec);
    shape[key] = reqSet.has(key) ? field : field.optional();
  }
  return shape;
}

export function createFederatedMcpProvider({ mcpHub }) {
  return {
    id: "federated-mcp",
    mount(server) {
      if (!mcpHub || typeof mcpHub.getDirectTools !== "function") return;
      const directTools = mcpHub.getDirectTools();
      for (const dt of directTools) {
        const zodShape = jsonSchemaToZodShape(dt.inputSchema);
        server.tool(
          dt.mcpName,
          dt.description,
          zodShape,
          async (args) => await mcpHub.callTool({
            server: dt.server,
            tool: dt.upstreamName || dt.tool,
            arguments: args || {}
          })
        );
      }
    }
  };
}

export function computeSkillCatalogManifest(skills = []) {
  const items = [];
  const aggregate = crypto.createHash("sha256");

  for (const skill of Array.isArray(skills) ? skills : []) {
    let sha256 = "";
    if (skill?.skillFile && fs.existsSync(skill.skillFile)) {
      try {
        const raw = fs.readFileSync(skill.skillFile);
        sha256 = crypto.createHash("sha256").update(raw).digest("hex");
      } catch {}
    }
    if (!sha256) {
      sha256 = crypto.createHash("sha256")
        .update(`${skill?.id || ""}:${skill?.name || ""}:${skill?.description || ""}`)
        .digest("hex");
    }
    aggregate.update(`${skill?.id || skill?.name}:${sha256}\n`);
    items.push({
      id: skill?.id || skill?.name || "unknown",
      name: skill?.name || "",
      source: skill?.source || "local",
      sha256
    });
  }

  return {
    version: "1.0.0",
    count: items.length,
    manifestSha256: aggregate.digest("hex"),
    skills: items
  };
}
