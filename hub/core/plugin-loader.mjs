import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
export { z } from "zod";

// Zero-Core-Edit Drop-In Plugin Microkernel SDK + Zero-Restart Hot-Reload Registry (v6.2.0)
// Allows extending the Hub by dropping `*.plugin.mjs` files into:
//   1. `<repo>/hub/plugins/*.plugin.mjs` (built-in modular plugins)
//   2. `<DATA_DIR>/plugins/*.plugin.mjs` (user/community runtime plugins — survives upgrades)
// Every plugin tool automatically inherits PolicyEngine, PathGuard, SecretShield, McpServerPool,
// CQRS readOnlyHint / group routing, and sub-millisecond mtime hot-reload without restarting the daemon.

const VALID_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/i;
const VALID_TOOL_NAME_RE = /^[a-z][a-z0-9_]{1,63}$/;
let hotBustCounter = 0;

function normalizePluginDirs(dirs = []) {
  return [...new Set(
    (Array.isArray(dirs) ? dirs : [])
      .filter((d) => typeof d === "string" && d.trim())
      .map((d) => path.resolve(d))
  )];
}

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

export function computePluginDirsSignature(dirs = []) {
  const uniqueDirs = normalizePluginDirs(dirs);
  const parts = [];
  for (const dir of uniqueDirs) {
    if (!fs.existsSync(dir)) {
      parts.push(`missing:${dir}`);
      continue;
    }
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith(".plugin.mjs"))
        .sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      parts.push(`err:${dir}`);
      continue;
    }
    if (entries.length === 0) {
      parts.push(`empty:${dir}`);
      continue;
    }
    for (const ent of entries) {
      const fullPath = path.join(dir, ent.name);
      try {
        const st = fs.statSync(fullPath);
        parts.push(`${fullPath}:${st.size}:${Math.trunc(st.mtimeMs)}`);
      } catch {
        parts.push(`${fullPath}:missing`);
      }
    }
  }
  return parts.join("|");
}

export async function discoverHubPlugins({ dirs = [], cacheBust = false } = {}) {
  const uniqueDirs = normalizePluginDirs(dirs);
  const pluginMap = new Map(); // id -> loadedPlugin
  const errors = [];
  const bustToken = cacheBust ? ++hotBustCounter : 0;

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
        let mtimeTag = 0;
        if (cacheBust) {
          try { mtimeTag = Math.trunc(fs.statSync(fullPath).mtimeMs); } catch { mtimeTag = Date.now(); }
        }
        const href = cacheBust ? `${baseHref}?v=${mtimeTag}_${bustToken}` : baseHref;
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

export function createHotPluginRegistry({
  dirs = [],
  minCheckIntervalMs = 1200,
  registerToolGroup = null,
  unregisterToolGroup = null,
  registerToolPolicy = null,
  unregisterToolPolicy = null,
  markReadOnlyAnnotation = null,
  unmarkReadOnlyAnnotation = null,
  onReload = null
} = {}) {
  const uniqueDirs = normalizePluginDirs(dirs);
  let epoch = 0;
  let lastCheckedAt = 0;
  let lastSignature = null;
  let activeToolNames = new Set();
  let activeReadOnlyNames = new Set();
  let inflightPromise = null;
  let currentState = {
    plugins: [],
    errors: [],
    summary: { pluginCount: 0, toolCount: 0, plugins: [], errorCount: 0, errors: [], epoch: 0, hotReload: true }
  };

  function applyGlobalRegistrations(plugins) {
    const nextToolNames = new Set();
    const nextReadOnlyNames = new Set();

    for (const plg of plugins) {
      for (const t of plg.tools) {
        nextToolNames.add(t.name);
        if (typeof registerToolGroup === "function") {
          registerToolGroup({ name: t.name, group: t.group, exposeInCqrs: t.exposeInCqrs });
        }
        if (typeof registerToolPolicy === "function") {
          registerToolPolicy({ name: t.name, mutating: t.mutating, requiresPower: t.requiresPower });
        }
        if (t.readOnly) {
          nextReadOnlyNames.add(t.name);
          if (typeof markReadOnlyAnnotation === "function") markReadOnlyAnnotation(t.name);
        } else if (activeReadOnlyNames.has(t.name) && typeof unmarkReadOnlyAnnotation === "function") {
          unmarkReadOnlyAnnotation(t.name);
        }
      }
    }

    for (const oldName of activeToolNames) {
      if (!nextToolNames.has(oldName)) {
        if (typeof unregisterToolGroup === "function") unregisterToolGroup(oldName);
        if (typeof unregisterToolPolicy === "function") unregisterToolPolicy(oldName);
        if (activeReadOnlyNames.has(oldName) && typeof unmarkReadOnlyAnnotation === "function") {
          unmarkReadOnlyAnnotation(oldName);
        }
      }
    }

    activeToolNames = nextToolNames;
    activeReadOnlyNames = nextReadOnlyNames;
  }

  async function syncIfChanged({ force = false } = {}) {
    const now = Date.now();
    if (!force && lastSignature !== null && (now - lastCheckedAt) < minCheckIntervalMs) {
      return { changed: false, epoch, state: currentState };
    }
    lastCheckedAt = now;
    const sig = computePluginDirsSignature(uniqueDirs);
    if (!force && lastSignature !== null && sig === lastSignature) {
      return { changed: false, epoch, state: currentState };
    }
    if (inflightPromise) return await inflightPromise;

    const isInitialLoad = lastSignature === null;
    inflightPromise = (async () => {
      try {
        const discovered = await discoverHubPlugins({
          dirs: uniqueDirs,
          cacheBust: !isInitialLoad || force
        });
        epoch += 1;
        lastSignature = sig;
        applyGlobalRegistrations(discovered.plugins);
        currentState = {
          plugins: discovered.plugins,
          errors: discovered.errors,
          summary: {
            ...discovered.summary,
            epoch,
            hotReload: true
          }
        };
        if (!isInitialLoad && typeof onReload === "function") {
          try { onReload(currentState, epoch); } catch {}
        }
        return { changed: true, epoch, state: currentState };
      } finally {
        inflightPromise = null;
      }
    })();

    return await inflightPromise;
  }

  return {
    syncIfChanged,
    getState: () => currentState,
    getPlugins: () => currentState.plugins,
    getSummary: () => currentState.summary,
    getEpoch: () => epoch
  };
}
