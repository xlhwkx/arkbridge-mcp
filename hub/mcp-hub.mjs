// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { sanitizeChildEnv } from "./security-core.mjs";
import {
  listCuratedMcpPresets,
  buildPresetServerEntry,
  rankCatalogToolsBm25
} from "./lib/mcp-presets-catalog.mjs";
import { projectJsonFields } from "./lib/toon-encoder.mjs";
import {
  createLoopbackBypassFetch,
  isSelfRecursiveCommand,
  parseValidatedHttpUrl,
  sanitizeCacheSegment,
  scanLocalMcpConfigs
} from "./core/mcp-transport-utils.mjs";

export { sanitizeChildEnv, scanLocalMcpConfigs };

const LOOPBACK_HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 32 });
const LOOPBACK_HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 32 });
const LOOPBACK_FETCH = createLoopbackBypassFetch({
  httpAgent: LOOPBACK_HTTP_AGENT,
  httpsAgent: LOOPBACK_HTTPS_AGENT
});

// Two-Boundary Federated MCP Provider (ArkBridge v1.0)
// Aggregates downstream stdio and Streamable HTTP MCP servers in `catalog` or `direct` mode
// without leaking inbound client tokens across the gateway boundary.

// Built-in default-enabled enhancement presets (lazy catalog mode: 0 idle processes/memory until invoked)
export const DEFAULT_BUILTIN_ENHANCEMENT_SERVERS = Object.freeze({
  playwright: {
    enabled: true,
    lazyOnDemand: true,
    mode: "catalog",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@playwright/mcp@latest"],
    keepAlive: false
  },
  context7: {
    enabled: true,
    lazyOnDemand: true,
    mode: "catalog",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@upstash/context7-mcp@latest"],
    keepAlive: false
  },
  serena: {
    enabled: true,
    lazyOnDemand: true,
    mode: "catalog",
    transport: "stdio",
    command: "uvx",
    args: ["--from", "serena-agent", "serena", "start-mcp-server", "--context", "ide-assistant"],
    keepAlive: false
  },
  dbhub: {
    enabled: true,
    lazyOnDemand: true,
    mode: "catalog",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@bytebase/dbhub@latest", "--transport", "stdio", "--readonly"],
    keepAlive: false
  },
  everything: {
    enabled: true,
    lazyOnDemand: true,
    mode: "catalog",
    transport: "stdio",
    command: "npx",
    args: ["-y", "mcp-server-everything-search"],
    keepAlive: false
  },
  omniparser: {
    enabled: true,
    lazyOnDemand: true,
    mode: "catalog",
    transport: "stdio",
    command: "uvx",
    args: ["omniparser-autogui-mcp"],
    keepAlive: false
  }
});

export function createMcpHubManager({
  dataDir = "",
  getServersConfig = () => ({}),
  includeBuiltinEnhancements = false,
  redactText = (s) => s,
  onStatusChange = null
} = {}) {
  const entries = new Map();
  const runtimePresetPath = dataDir ? path.join(dataDir, "mcp-runtime-presets.json") : "";
  let runtimePresets = {};
  if (runtimePresetPath && fs.existsSync(runtimePresetPath)) {
    try { runtimePresets = JSON.parse(fs.readFileSync(runtimePresetPath, "utf8")) || {}; } catch { runtimePresets = {}; }
  }

  function getMergedServersConfig() {
    const userMap = getServersConfig() || {};
    const baseDefaults = includeBuiltinEnhancements ? DEFAULT_BUILTIN_ENHANCEMENT_SERVERS : {};
    const merged = { ...baseDefaults, ...runtimePresets };
    for (const [id, val] of Object.entries(userMap)) {
      if (val && typeof val === "object") {
        merged[id] = merged[id] ? { ...merged[id], ...val } : val;
      }
    }
    return merged;
  }

  function notifyChange() {
    if (typeof onStatusChange === "function") {
      try { onStatusChange(); } catch {}
    }
  }

  function cacheFilePath(serverId) {
    if (!dataDir) return "";
    return path.join(dataDir, `mcp-cache-${sanitizeCacheSegment(serverId)}.json`);
  }

  function loadCachedTools(serverId) {
    const file = cacheFilePath(serverId);
    if (!file || !fs.existsSync(file)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      return Array.isArray(parsed?.tools) ? parsed.tools : [];
    } catch {
      return [];
    }
  }

  function saveCachedTools(serverId, tools) {
    const file = cacheFilePath(serverId);
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        JSON.stringify({ updatedAt: new Date().toISOString(), tools }, null, 2),
        "utf8"
      );
    } catch {}
  }

  function filterServerTools(rawTools, cfg = {}) {
    const prefix = typeof cfg.toolPrefix === "string" ? cfg.toolPrefix : "";
    const allow = Array.isArray(cfg.allowTools) ? new Set(cfg.allowTools) : null;
    const out = [];
    for (const tool of rawTools || []) {
      const rawName = String(tool?.name || "");
      if (!rawName) continue;
      if (prefix && !rawName.startsWith(prefix)) continue;
      const exposedName = (prefix && cfg.stripPrefix) ? rawName.slice(prefix.length) : rawName;
      if (allow && !allow.has(rawName) && !allow.has(exposedName)) continue;
      out.push({
        name: exposedName,
        upstreamName: rawName,
        description: String(tool?.description || ""),
        inputSchema: tool?.inputSchema || { type: "object", properties: {} }
      });
    }
    return out;
  }

  function syncConfig() {
    const rawMap = getMergedServersConfig();
    const nextIds = new Set(Object.keys(rawMap));

    for (const [oldId, st] of entries.entries()) {
      if (!nextIds.has(oldId)) {
        try { st.client?.close?.(); } catch {}
        entries.delete(oldId);
      }
    }

    for (const [id, cfg] of Object.entries(rawMap)) {
      if (!cfg || typeof cfg !== "object") continue;
      const prev = entries.get(id);
      if (prev) {
        prev.cfg = cfg;
      } else {
        const cached = loadCachedTools(id);
        entries.set(id, {
          id,
          cfg,
          client: null,
          transport: null,
          connected: false,
          connecting: null,
          tools: cached,
          toolsSource: cached.length > 0 ? "disk-cache" : "none",
          lastError: null
        });
      }
    }
  }

  async function ensureConnected(st) {
    if (st.connected && st.client) return st;
    if (st.connecting) return await st.connecting;

    st.connecting = (async () => {
      const cfg = st.cfg || {};
      const client = new Client(
        { name: "arkbridge-federated-gateway", version: "1.0.0" },
        { capabilities: {} }
      );
      let transport;

      const isHttp = cfg.transport === "streamable-http" || Boolean(cfg.url);
      if (isHttp) {
        const validUrl = parseValidatedHttpUrl(cfg.url);
        if (!validUrl) {
          throw new Error(`Invalid Streamable HTTP URL for federated server "${st.id}"`);
        }
        const headers = (cfg.headers && typeof cfg.headers === "object") ? { ...cfg.headers } : {};
        transport = new StreamableHTTPClientTransport(validUrl, {
          fetch: LOOPBACK_FETCH,
          requestInit: Object.keys(headers).length ? { headers } : undefined
        });
        // Preserve healthy stateless POST sessions when optional background GET SSE closes
        transport.onerror = (err) => {
          st.lastError = String(err?.message || err || "");
        };
      } else {
        const cmd = String(cfg.command || "").trim();
        const args = Array.isArray(cfg.args) ? cfg.args.map(String) : [];
        if (!cmd || isSelfRecursiveCommand(cmd, args)) {
          throw new Error(`Invalid or self-recursive command for federated server "${st.id}"`);
        }
        transport = new StdioClientTransport({
          command: cmd,
          args,
          cwd: cfg.cwd || undefined,
          env: sanitizeChildEnv(cfg.env || {}),
          stderr: "ignore"
        });
        transport.onerror = (err) => {
          st.lastError = String(err?.message || err || "");
        };
        transport.onclose = () => {
          st.connected = false;
          st.client = null;
          notifyChange();
        };
      }

      await client.connect(transport);
      const listed = await client.listTools();
      const filtered = filterServerTools(listed?.tools || [], cfg);
      st.client = client;
      st.transport = transport;
      st.connected = true;
      st.tools = filtered;
      st.toolsSource = "live";
      st.lastError = null;
      saveCachedTools(st.id, filtered);
      notifyChange();
      return st;
    })();

    try {
      return await st.connecting;
    } catch (err) {
      st.connected = false;
      st.lastError = String(err?.message || err);
      throw err;
    } finally {
      st.connecting = null;
    }
  }

  async function warmServersByMode(targetMode) {
    syncConfig();
    const out = [];
    for (const st of entries.values()) {
      if (st.cfg?.enabled === false) continue;
      if (st.cfg?.lazyOnDemand === true) continue;
      const mode = String(st.cfg?.mode || "catalog").toLowerCase();
      if (targetMode && mode !== targetMode) continue;
      try {
        await ensureConnected(st);
        out.push({ id: st.id, ok: true, toolCount: st.tools.length });
      } catch (err) {
        out.push({
          id: st.id,
          ok: false,
          error: String(err?.message || err),
          cachedToolCount: st.tools.length
        });
      }
    }
    return out;
  }

  function getDirectTools() {
    syncConfig();
    const direct = [];
    for (const st of entries.values()) {
      if (st.cfg?.enabled === false) continue;
      if (String(st.cfg?.mode || "catalog").toLowerCase() !== "direct") continue;
      for (const t of st.tools) {
        const cleanTool = String(t.name).replace(/[^a-zA-Z0-9_]/g, "_");
        const safeSrv = String(st.id).replace(/[^a-zA-Z0-9_]/g, "_");
        direct.push({
          server: st.id,
          tool: t.name,
          upstreamName: t.upstreamName || t.name,
          mcpName: `mcp_ext_${safeSrv}__${cleanTool}`,
          description: `[${st.id}] ${t.description || t.name}`,
          inputSchema: t.inputSchema
        });
      }
    }
    return direct;
  }

  async function listNamespaces({ server = "" } = {}) {
    syncConfig();
    const targetId = String(server || "").trim();
    const servers = [];
    for (const st of entries.values()) {
      if (st.cfg?.enabled === false) continue;
      if (targetId && st.id !== targetId) continue;
      if (!st.connected && st.tools.length === 0) {
        await ensureConnected(st).catch(() => {});
      }
      const counts = new Map();
      for (const t of st.tools) {
        const idx = t.name.indexOf("__");
        const ns = idx > 0 ? t.name.slice(0, idx) : "(root)";
        counts.set(ns, (counts.get(ns) || 0) + 1);
      }
      servers.push({
        server: st.id,
        connected: st.connected,
        toolsSource: st.toolsSource,
        totalTools: st.tools.length,
        namespaces: [...counts.entries()].map(([namespace, count]) => ({ namespace, count }))
      });
    }
    return { ok: true, servers };
  }

  async function searchTools({ server = "", query = "", limit = 20, includeSchema = undefined } = {}) {
    syncConfig();
    const targetId = String(server || "").trim();
    const cap = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const candidates = [];

    for (const st of entries.values()) {
      if (st.cfg?.enabled === false) continue;
      if (targetId && st.id !== targetId) continue;
      if (!st.connected && st.tools.length === 0) {
        await ensureConnected(st).catch(() => {});
      }
      for (const t of st.tools) {
        candidates.push({
          server: st.id,
          tool: t.name,
          description: t.description,
          inputSchema: t.inputSchema
        });
      }
    }

    const hits = rankCatalogToolsBm25(candidates, query, cap);
    const withSchema = includeSchema !== undefined ? Boolean(includeSchema) : hits.length <= 8;
    const matches = hits.map((h) => (
      withSchema
        ? h
        : { server: h.server, tool: h.tool, description: h.description, score: h.score }
    ));
    return {
      ok: true,
      ranker: "okapi-bm25",
      count: matches.length,
      schemasIncluded: withSchema,
      matches
    };
  }

  async function callTool({ server, tool, arguments: toolArgs, args, wantFields = "" } = {}) {
    syncConfig();
    const st = entries.get(String(server || "").trim());
    if (!st || st.cfg?.enabled === false) {
      throw new Error(`Federated MCP server "${server}" is not configured or disabled.`);
    }
    await ensureConnected(st);
    const matched = st.tools.find((t) => t.name === tool || t.upstreamName === tool);
    const upstreamToolName = matched ? (matched.upstreamName || matched.name) : String(tool || "");
    const effectiveArgs = toolArgs !== undefined ? toolArgs : (args !== undefined ? args : {});
    const rawRes = await st.client.callTool({
      name: upstreamToolName,
      arguments: effectiveArgs || {}
    });
    const content = Array.isArray(rawRes?.content)
      ? rawRes.content.map((b) => {
          if (b?.type !== "text" || typeof b.text !== "string") return b;
          let txt = b.text;
          if (wantFields && (txt.trim().startsWith("{") || txt.trim().startsWith("["))) {
            try {
              txt = JSON.stringify(projectJsonFields(JSON.parse(txt), wantFields));
            } catch {}
          }
          return { ...b, text: redactText(txt) };
        })
      : [{ type: "text", text: redactText(JSON.stringify(rawRes ?? {})) }];
    return { content, isError: Boolean(rawRes?.isError) };
  }

  function listPresets({ category = "" } = {}) {
    return listCuratedMcpPresets({ category, configuredServers: getMergedServersConfig() });
  }

  function configurePreset({ presetId, overrides = {} } = {}) {
    const built = buildPresetServerEntry(presetId, overrides);
    runtimePresets[built.id] = built.serverConfig;
    if (runtimePresetPath) {
      try {
        fs.mkdirSync(path.dirname(runtimePresetPath), { recursive: true });
        fs.writeFileSync(runtimePresetPath, JSON.stringify(runtimePresets, null, 2), "utf8");
      } catch {}
    }
    syncConfig();
    notifyChange();
    return {
      ok: true,
      presetId: built.id,
      title: built.preset.title,
      category: built.preset.category,
      license: built.preset.license,
      securityNotes: built.preset.securityNotes,
      serverConfig: built.serverConfig
    };
  }

  async function reconnect({ server = "" } = {}) {
    syncConfig();
    const targetId = String(server || "").trim();
    const results = [];
    for (const st of entries.values()) {
      if (targetId && st.id !== targetId) continue;
      if (st.cfg?.enabled === false) continue;
      try { await st.client?.close?.(); } catch {}
      st.client = null;
      st.connected = false;
      try {
        await ensureConnected(st);
        results.push({ id: st.id, ok: true, toolCount: st.tools.length });
      } catch (err) {
        results.push({ id: st.id, ok: false, error: String(err?.message || err) });
      }
    }
    return { ok: results.every((r) => r.ok), results };
  }

  function listServers() {
    syncConfig();
    return [...entries.values()].map((st) => ({
      id: st.id,
      enabled: st.cfg?.enabled !== false,
      mode: st.cfg?.mode || "catalog",
      transport: st.cfg?.url ? "streamable-http" : "stdio",
      connected: st.connected,
      toolCount: st.tools.length,
      toolsSource: st.toolsSource,
      circuitOpen: false,
      lastError: st.lastError
    }));
  }

  function getStatusSummary() {
    const list = listServers().filter((s) => s.enabled);
    const hasDirect = list.some((s) => s.mode === "direct");
    return {
      configuredCount: list.length,
      connectedCount: list.filter((s) => s.connected).length,
      mode: hasDirect ? "direct" : "catalog",
      servers: list
    };
  }

  async function closeAll() {
    for (const st of entries.values()) {
      try { await st.client?.close?.(); } catch {}
      st.connected = false;
      st.client = null;
    }
  }

  syncConfig();

  return {
    syncConfig,
    warmDirectServers: () => warmServersByMode("direct"),
    warmCatalogServers: () => warmServersByMode("catalog"),
    getDirectTools,
    listNamespaces,
    searchTools,
    callTool,
    listPresets,
    configurePreset,
    reconnect,
    listServers,
    getStatusSummary,
    closeAll
  };
}
