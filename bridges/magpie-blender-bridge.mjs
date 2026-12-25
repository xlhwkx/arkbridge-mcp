import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "../hub/node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js";
import { StdioServerTransport } from "../hub/node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js";
import { Client } from "../hub/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StreamableHTTPClientTransport } from "../hub/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema
} from "../hub/node_modules/@modelcontextprotocol/sdk/dist/esm/types.js";

// Ensure loopback HTTP requests never go through an inherited proxy.
for (const key of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"]) {
  delete process.env[key];
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPSTREAM_URL_RAW = process.env.MAGPIE_MCP_URL || "http://127.0.0.1:3425/mcp/magpie/hub/agy";
const TOOL_PREFIX = process.env.MAGPIE_TOOL_PREFIX || "blender__";
const CACHE_PATH = process.env.BLENDER_CACHE_PATH || path.join(__dirname, ".blender-tools-cache.json");
const LIST_TIMEOUT_MS = 18_000;
const CALL_TIMEOUT_MS = 55_000;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
let UPSTREAM_URL;
try {
  UPSTREAM_URL = new URL(UPSTREAM_URL_RAW);
  if (UPSTREAM_URL.protocol !== "http:" && UPSTREAM_URL.protocol !== "https:") {
    throw new Error(`Unsupported upstream protocol rejected: ${UPSTREAM_URL.protocol}`);
  }
  if (!LOOPBACK_HOSTS.has(UPSTREAM_URL.hostname.toLowerCase())) {
    throw new Error(`Non-loopback upstream host rejected: ${UPSTREAM_URL.hostname}`);
  }
} catch (err) {
  console.error(`[magpie-blender-bridge] Invalid MAGPIE_MCP_URL: ${err?.message || err}`);
  process.exit(1);
}

function withTimeout(promise, ms, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    if (typeof timer.unref === "function") timer.unref();
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function readCachedTools() {
  try {
    if (!fs.existsSync(CACHE_PATH)) return [];
    const parsed = JSON.parse(fs.readFileSync(CACHE_PATH, "utf8"));
    if (!Array.isArray(parsed?.tools)) return [];
    return parsed.tools.filter(
      (t) =>
        t &&
        typeof t.name === "string" &&
        /^[a-zA-Z0-9_-]+$/.test(t.name) &&
        !t.name.startsWith(TOOL_PREFIX)
    );
  } catch {
    return [];
  }
}

function writeCachedTools(tools) {
  try {
    const tmpPath = `${CACHE_PATH}.tmp.${process.pid}`;
    const payload = JSON.stringify({ updatedAt: new Date().toISOString(), tools }, null, 2);
    fs.writeFileSync(tmpPath, payload, "utf8");
    fs.renameSync(tmpPath, CACHE_PATH);
  } catch (err) {
    console.error(`[magpie-blender-bridge] Cache write warning: ${err?.message || err}`);
  }
}

const allowedShortNames = new Set();
for (const t of readCachedTools()) {
  allowedShortNames.add(t.name);
}

let upstreamClient = null;
let upstreamTransport = null;
let connectingPromise = null;

function resetUpstream() {
  const tr = upstreamTransport;
  upstreamClient = null;
  upstreamTransport = null;
  connectingPromise = null;
  if (tr) {
    tr.close().catch(() => {});
  }
}

async function ensureUpstream(timeoutMs = LIST_TIMEOUT_MS) {
  if (upstreamClient) return upstreamClient;
  if (connectingPromise) return connectingPromise;

  const p = (async () => {
    const transport = new StreamableHTTPClientTransport(UPSTREAM_URL);
    const client = new Client(
      { name: "magpie-blender-bridge", version: "1.0.0" },
      { capabilities: {} }
    );

    transport.onclose = () => {
      if (upstreamTransport === transport) {
        upstreamClient = null;
        upstreamTransport = null;
      }
    };
    transport.onerror = (err) => {
      // Do NOT discard a healthy HTTP POST session on idle GET SSE disconnect; only real POST 404/session-expired or onclose should reset
      console.error(`[magpie-blender-bridge] Upstream transport error (session preserved): ${err?.message || err}`);
    };

    try {
      await withTimeout(client.connect(transport), timeoutMs, "upstream connect");
      upstreamClient = client;
      upstreamTransport = transport;
      return client;
    } catch (err) {
      transport.close().catch(() => {});
      throw err;
    }
  })();

  connectingPromise = p;
  try {
    return await p;
  } finally {
    if (connectingPromise === p) connectingPromise = null;
  }
}

async function fetchLiveBlenderTools(timeoutMs = LIST_TIMEOUT_MS) {
  const startedAt = Date.now();
  const client = await ensureUpstream(timeoutMs);
  const remaining = Math.max(2_000, timeoutMs - (Date.now() - startedAt));
  const res = await withTimeout(client.listTools(), remaining, "upstream listTools");
  const rawTools = Array.isArray(res?.tools) ? res.tools : [];

  const filtered = [];
  for (const t of rawTools) {
    if (!t || typeof t.name !== "string" || !t.name.startsWith(TOOL_PREFIX)) continue;
    const shortName = t.name.slice(TOOL_PREFIX.length);
    if (!shortName || !/^[a-zA-Z0-9_-]+$/.test(shortName)) continue;
    filtered.push({
      name: shortName,
      description: typeof t.description === "string" ? t.description : shortName,
      inputSchema:
        t.inputSchema && typeof t.inputSchema === "object"
          ? t.inputSchema
          : { type: "object", properties: {} }
    });
  }

  if (filtered.length > 0) {
    allowedShortNames.clear();
    for (const t of filtered) allowedShortNames.add(t.name);
    writeCachedTools(filtered);
  }
  return filtered;
}

function isSessionExpiredError(err) {
  const msg = String(err?.message || err || "");
  return /\b404\b|session not found|invalid session|session expired|mcp-session-id/i.test(msg);
}

function isUnreachableError(err) {
  const msg = String(err?.message || err || "");
  const causeCode = String(err?.cause?.code || err?.code || "");
  return /ECONNREFUSED|fetch failed|ENOTFOUND|EHOSTUNREACH/i.test(`${msg} ${causeCode}`);
}

const server = new Server(
  { name: "magpie-blender-bridge", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  try {
    const tools = await fetchLiveBlenderTools(LIST_TIMEOUT_MS);
    if (tools.length > 0) {
      return { tools };
    }
    throw new Error("Upstream returned 0 matching blender tools");
  } catch (err) {
    resetUpstream();
    console.error(`[magpie-blender-bridge] Live listTools failed: ${err?.message || err}`);
    const cached = readCachedTools();
    if (cached.length > 0) {
      allowedShortNames.clear();
      for (const t of cached) allowedShortNames.add(t.name);
      console.error(`[magpie-blender-bridge] Returning ${cached.length} cached blender tools (cold-boot fallback)`);
      return { tools: cached };
    }
    throw err;
  }
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const rawName = String(request.params?.name || "").trim();
  if (!rawName || !/^[a-zA-Z0-9_-]+$/.test(rawName)) {
    return {
      isError: true,
      content: [{ type: "text", text: "Blocked: invalid tool name format." }]
    };
  }

  const shortName = rawName.startsWith(TOOL_PREFIX)
    ? rawName.slice(TOOL_PREFIX.length)
    : rawName;

  if (allowedShortNames.size === 0) {
    try {
      await fetchLiveBlenderTools(LIST_TIMEOUT_MS);
    } catch (err) {
      resetUpstream();
      const cached = readCachedTools();
      if (cached.length > 0) {
        for (const t of cached) allowedShortNames.add(t.name);
        console.error(`[magpie-blender-bridge] Live whitelist refresh failed; loaded ${cached.length} cached tools`);
      } else if (isUnreachableError(err)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Magpie local MCP (${UPSTREAM_URL.origin}) is unreachable. Please ensure Magpie is running.`
            }
          ]
        };
      } else {
        return {
          isError: true,
          content: [{ type: "text", text: `Failed to refresh blender tool whitelist: ${err?.message || err}` }]
        };
      }
    }
  }

  if (!shortName || !allowedShortNames.has(shortName)) {
    return {
      isError: true,
      content: [{ type: "text", text: `Blocked: tool "${rawName}" is not in the Magpie blender whitelist.` }]
    };
  }

  const upstreamName = `${TOOL_PREFIX}${shortName}`;
  const toolArgs =
    request.params?.arguments && typeof request.params.arguments === "object"
      ? request.params.arguments
      : {};

  const invokeOnce = async () => {
    const client = await ensureUpstream(LIST_TIMEOUT_MS);
    return await client.callTool(
      { name: upstreamName, arguments: toolArgs },
      undefined,
      { timeout: CALL_TIMEOUT_MS }
    );
  };

  try {
    const res = await invokeOnce();
    const content = Array.isArray(res?.content) ? res.content : [];
    return {
      content,
      ...(res?.isError ? { isError: true } : {})
    };
  } catch (err) {
    if (isSessionExpiredError(err)) {
      console.error(`[magpie-blender-bridge] Upstream MCP session expired; reconnecting once for ${upstreamName}`);
      resetUpstream();
      try {
        const res = await invokeOnce();
        const content = Array.isArray(res?.content) ? res.content : [];
        return {
          content,
          ...(res?.isError ? { isError: true } : {})
        };
      } catch (retryErr) {
        resetUpstream();
        return {
          isError: true,
          content: [{ type: "text", text: `Blender MCP retry failed: ${retryErr?.message || retryErr}` }]
        };
      }
    }

    if (isUnreachableError(err)) {
      resetUpstream();
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Magpie local MCP (${UPSTREAM_URL.origin}) is unreachable. Please ensure Magpie is running.`
          }
        ]
      };
    }

    return {
      isError: true,
      content: [{ type: "text", text: `Blender MCP call failed: ${err?.message || err}` }]
    };
  }
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  resetUpstream();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.stdin.on("end", shutdown);
process.stdin.on("close", shutdown);

const stdioTransport = new StdioServerTransport();
await server.connect(stdioTransport);
console.error(`[magpie-blender-bridge] Ready (upstream=${UPSTREAM_URL.origin}${UPSTREAM_URL.pathname}, prefix=${TOOL_PREFIX})`);
