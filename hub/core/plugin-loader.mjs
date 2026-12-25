import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
export { z } from "zod";

// Zero-Core-Edit Drop-In Plugin Microkernel SDK (v6.1.0)
// Allows extending Gemini Local Master Hub by dropping `*.plugin.mjs` files into:
//   1. `<repo>/hub/plugins/*.plugin.mjs` (built-in modular plugins)
//   2. `<DATA_DIR>/plugins/*.plugin.mjs` (user/community runtime plugins — survives upgrades)
// Every plugin tool automatically inherits PolicyEngine, PathGuard, SecretShield, McpServerPool,
// and CQRS readOnlyHint / group routing without editing a single line of core code.

const VALID_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/i;
const VALID_TOOL_NAME_RE = /^[a-z][a-z0-9_]{1,63}$/;

export function defineHubPlugin(spec) {
  if (!spec || typeof spec !== "object") {
    throw new Error("defineHubPlugin requires a plugin specification object.");
  }
  const id = String(spec.id || "").trim();
  if (!VALID_ID_RE.test(id)) {
    throw new Error(`Invalid plugin id "${id}": must match ${VALID_ID_RE}`);
  }
  const tools = Array.isArray(spec.tools) ? spec.tools : [];
  const normalizedTools = tools.map((t, idx) => {
    const name = String(t?.name || "").trim();
    if (!VALID_TOOL_NAME_RE.test(name)) {
      throw new Error(`Plugin "${id}" tool[${idx}] has invalid name "${name}" (must be lowercase snake_case).`);
    }
    if (typeof t?.handler !== "function") {
      throw new Error(`Plugin "${id}" tool "${name}" is missing a handler(args, context) function.`);
    }
    const readOnly = Boolean(t.readOnly);
    return Object.freeze({
      name,
      group: String(t.group || "mcp_hub").trim().toLowerCase() || "mcp_hub",
      description: String(t.description || `Plugin tool ${name} (${id})`).trim(),
      schema: (t.schema && typeof t.schema === "object" && !Array.isArray(t.schema)) ? t.schema : {},
      readOnly,
      mutating: readOnly ? false : (t.mutating !== undefined ? Boolean(t.mutating) : true),
      requiresPower: readOnly ? false : Boolean(t.requiresPower),
      exposeInCqrs: t.exposeInCqrs !== false,
      handler: t.handler
    });
  });

  return Object.freeze({
    __hubPluginV1: true,
    id,
    name: String(spec.name || id).trim(),
    version: String(spec.version || "1.0.0").trim(),
    description: String(spec.description || "").trim(),
    tools: Object.freeze(normalizedTools)
  });
}

export async function discoverHubPlugins({ dirs = [], cacheBust = false } = {}) {
  const uniqueDirs = [...new Set(
    (Array.isArray(dirs) ? dirs : [])
      .filter((d) => typeof d === "string" && d.trim())
      .map((d) => path.resolve(d))
  )];

  const pluginMap = new Map(); // id -> loadedPlugin
  const errors = [];

  for (const dir of uniqueDirs) {
    if (!fs.existsSync(dir)) continue;
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith(".plugin.mjs"))
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch (err) {
      errors.push({ dir, error: String(err?.message || err) });
      continue;
    }

    for (const ent of entries) {
      const fullPath = path.join(dir, ent.name);
      try {
        const baseHref = pathToFileURL(fullPath).href;
        const href = cacheBust ? `${baseHref}?t=${Date.now()}` : baseHref;
        const mod = await import(href);
        const rawSpec = mod?.default || mod?.plugin;
        const normalized = rawSpec?.__hubPluginV1 ? rawSpec : defineHubPlugin(rawSpec);
        pluginMap.set(normalized.id, {
          ...normalized,
          sourcePath: fullPath
        });
      } catch (err) {
        errors.push({
          file: fullPath,
          error: String(err?.message || err).slice(0, 300)
        });
      }
    }
  }

  const plugins = [...pluginMap.values()];
  return {
    plugins,
    errors,
    summary: {
      pluginCount: plugins.length,
      toolCount: plugins.reduce((n, p) => n + p.tools.length, 0),
      plugins: plugins.map((p) => ({
        id: p.id,
        version: p.version,
        tools: p.tools.map((t) => t.name)
      })),
      errorCount: errors.length,
      errors
    }
  };
}

export function registerLoadedPlugins(server, plugins, toolCtx, {
  registerToolGroup = null,
  registerToolPolicy = null,
  markReadOnlyAnnotation = null
} = {}) {
  const registered = [];
  for (const plugin of (Array.isArray(plugins) ? plugins : [])) {
    for (const tool of plugin.tools) {
      if (typeof registerToolGroup === "function") {
        registerToolGroup({ name: tool.name, group: tool.group, exposeInCqrs: tool.exposeInCqrs });
      }
      if (typeof registerToolPolicy === "function") {
        registerToolPolicy({ name: tool.name, mutating: tool.mutating, requiresPower: tool.requiresPower });
      }
      if (tool.readOnly && typeof markReadOnlyAnnotation === "function") {
        markReadOnlyAnnotation(tool.name);
      }

      server.tool(
        tool.name,
        tool.description,
        tool.schema,
        async (args, extra) => {
          try {
            toolCtx.audit?.(tool.name, { plugin: plugin.id, argKeys: Object.keys(args || {}).slice(0, 10) });
            const out = await tool.handler(args || {}, {
              ctx: toolCtx,
              domains: toolCtx.domains,
              pluginId: plugin.id,
              extra
            });
            if (out && Array.isArray(out.content)) return out;
            return {
              content: [{
                type: "text",
                text: typeof out === "string" ? out : JSON.stringify(out ?? { ok: true }, null, 2)
              }]
            };
          } catch (err) {
            return {
              content: [{
                type: "text",
                text: `[plugin:${plugin.id}/${tool.name} error] ${err?.message || err}`
              }],
              isError: true
            };
          }
        }
      );
      registered.push(tool.name);
    }
  }
  return registered;
}
