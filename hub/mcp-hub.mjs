import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { killProcessTreeBestEffort } from "./lib/exec-utils.mjs";
import { sanitizeChildEnv } from "./security-core.mjs";

export { sanitizeChildEnv };

const DEFAULT_MAX_BINARY_BASE64_CHARS = 2 * 1024 * 1024;
const DEFAULT_CIRCUIT_OPEN_MS = 60_000;
const CRASH_WINDOW_MS = 300_000;
const MAX_WARM_RETRY_ATTEMPTS = 6;
const WARM_RETRY_BASE_MS = 5_000;
const WARM_RETRY_MAX_MS = 60_000;
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

function isSelfRecursiveCommand(command, args = []) {
  const joined = `${String(command || "")} ${(args || []).join(" ")}`.toLowerCase();
  return /gemini-local-master-hub|gemini-hub[\\/](?:server|run-all)\.mjs/i.test(joined);
}

function parseValidatedHttpUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (!u.hostname || u.hostname === "." || u.hostname.includes("..")) return null;
    return u;
  } catch {
    return null;
  }
}

function sanitizeUrlForLog(rawUrl) {
  const u = rawUrl instanceof URL ? rawUrl : parseValidatedHttpUrl(rawUrl);
  if (!u) return "[invalid-url]";
  return `${u.protocol}//${u.host}${u.pathname}`;
}

function isLoopbackHostname(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return false;
  if (h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
  if (h.endsWith(".localhost")) return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(h)) return true;
  return false;
}

function normalizePlainHeaders(headersInit) {
  const out = {};
  if (!headersInit) return out;
  if (headersInit instanceof Headers) {
    for (const [k, v] of headersInit.entries()) out[k] = v;
    return out;
  }
  if (Array.isArray(headersInit)) {
    for (const entry of headersInit) {
      if (Array.isArray(entry) && entry.length >= 2) {
        out[String(entry[0])] = String(entry[1]);
      }
    }
    return out;
  }
  if (typeof headersInit === "object") {
    for (const [k, v] of Object.entries(headersInit)) {
      if (v !== undefined && v !== null) out[k] = String(v);
    }
  }
  return out;
}

function sortRecordKeys(obj) {
  if (!obj || typeof obj !== "object") return {};
  const sorted = {};
  for (const k of Object.keys(obj).sort()) {
    sorted[k] = obj[k];
  }
  return sorted;
}

function sanitizeCacheSegment(id) {
  return String(id || "").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "server";
}

function createLoopbackBypassFetch({ httpAgent, httpsAgent }) {
  return async function loopbackFetch(input, init = {}) {
    const targetUrl = input instanceof URL
      ? input
      : new URL(typeof input === "string" ? input : input.url);

    if (!isLoopbackHostname(targetUrl.hostname)) {
      return globalThis.fetch(input, init);
    }

    const method = String(init?.method || (typeof input === "object" && input?.method) || "GET").toUpperCase();
    const headers = normalizePlainHeaders(init?.headers || (typeof input === "object" && input?.headers));
    const signal = init?.signal || (typeof input === "object" ? input?.signal : undefined);

    if (signal?.aborted) {
      const err = new Error("The operation was aborted.");
      err.name = "AbortError";
      throw err;
    }

    let bodyBuf = null;
    if (init?.body !== undefined && init?.body !== null) {
      if (typeof init.body === "string") {
        bodyBuf = Buffer.from(init.body, "utf8");
      } else if (Buffer.isBuffer(init.body)) {
        bodyBuf = init.body;
      } else if (init.body instanceof Uint8Array) {
        bodyBuf = Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength);
      } else if (init.body instanceof ArrayBuffer) {
        bodyBuf = Buffer.from(init.body);
      } else {
        bodyBuf = Buffer.from(String(init.body), "utf8");
      }
      const hasContentLen = Object.keys(headers).some((k) => k.toLowerCase() === "content-length");
      if (!hasContentLen) headers["content-length"] = String(bodyBuf.byteLength);
    }

    const mod = targetUrl.protocol === "https:" ? https : http;
    const agent = targetUrl.protocol === "https:" ? httpsAgent : httpAgent;

    return await new Promise((resolve, reject) => {
      let settled = false;
      const req = mod.request(targetUrl, { method, headers, agent }, (res) => {
        if (settled) return;
        settled = true;

        const respHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers || {})) {
          if (v === undefined) continue;
          if (Array.isArray(v)) {
            for (const item of v) respHeaders.append(k, String(item));
          } else {
            respHeaders.set(k, String(v));
          }
        }

        const status = res.statusCode || 200;
        const statusText = res.statusMessage || "";
        const cleanupAbort = () => {
          if (signal && onAbort) signal.removeEventListener("abort", onAbort);
        };
        res.once("end", cleanupAbort);
        res.once("close", cleanupAbort);

        if (NULL_BODY_STATUSES.has(status)) {
          res.resume();
          resolve(new Response(null, { status, statusText, headers: respHeaders }));
          return;
        }
        const webBody = Readable.toWeb(res);
        resolve(new Response(webBody, { status, statusText, headers: respHeaders }));
      });

      const onAbort = () => {
        const abortErr = new Error("The operation was aborted.");
        abortErr.name = "AbortError";
        req.destroy(abortErr);
        if (!settled) {
          settled = true;
          reject(abortErr);
        }
      };

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      req.on("error", (err) => {
        if (signal) signal.removeEventListener("abort", onAbort);
        if (!settled) {
          settled = true;
          reject(err);
        }
      });

      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });
  };
}

export function scanLocalMcpConfigs({ userHome = os.homedir() } = {}) {
  const candidates = [
    { source: "antigravity", file: path.join(userHome, ".gemini", "config", "mcp_config.json") },
    { source: "antigravity", file: path.join(userHome, ".gemini", "antigravity", "mcp_config.json") },
    { source: "claude", file: path.join(userHome, ".claude.json") },
    { source: "cursor", file: path.join(userHome, ".cursor", "mcp.json") },
    { source: "windsurf", file: path.join(userHome, ".codeium", "windsurf", "mcp_config.json") }
  ];

  const discovered = [];
  const seen = new Set();
  for (const { source, file } of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
      const servers = parsed?.mcpServers || parsed?.servers || {};
      for (const [name, cfg] of Object.entries(servers)) {
        if (!cfg || typeof cfg !== "object") continue;
        if (/gemini-local-master-hub|gemini-hub/i.test(name)) continue;
        const id = String(name).trim();
        if (!id || seen.has(id)) continue;

        const rawUrl = typeof cfg.url === "string"
          ? cfg.url
          : (typeof cfg.serverUrl === "string" ? cfg.serverUrl : (typeof cfg.endpoint === "string" ? cfg.endpoint : ""));

        if (cfg.command && typeof cfg.command === "string" && cfg.command.trim()) {
          if (isSelfRecursiveCommand(cfg.command, cfg.args)) continue;
          seen.add(id);
          discovered.push({
            id,
            source,
            transport: "stdio",
            command: String(cfg.command),
            args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
            envKeys: cfg.env && typeof cfg.env === "object" ? Object.keys(cfg.env) : [],
            cwd: cfg.cwd ? String(cfg.cwd) : null
          });
          continue;
        }

        const parsedUrl = parseValidatedHttpUrl(rawUrl);
        if (parsedUrl) {
          seen.add(id);
          discovered.push({
            id,
            source,
            transport: "streamable-http",
            url: sanitizeUrlForLog(parsedUrl),
            headerKeys: cfg.headers && typeof cfg.headers === "object" ? Object.keys(cfg.headers) : [],
            command: null,
            args: [],
            envKeys: [],
            cwd: null
          });
        }
      }
    } catch {}
  }
  return discovered;
}

function isRpcBusinessTimeout(err) {
  if (!err) return false;
  if (err.code === -32001) return true;
  const msg = String(err?.message || err);
  if (/closed|EPIPE|EOF|not connected|ECONNRESET|ECONNREFUSED|fetch failed|socket hang up|ERR_STREAM_DESTROYED|broken pipe/i.test(msg)) {
    return false;
  }
  return /request timed?\s*out|mcp error -32001|timed?\s*out/i.test(msg);
}

function isSessionExpiredError(err) {
  if (!err) return false;
  if (err.code === 404) return true;
  const msg = String(err?.message || err);
  return /\b404\b|session not found|invalid session|session expired|mcp-session-id/i.test(msg);
}

function isTransportDisconnectError(err) {
  if (!err || isRpcBusinessTimeout(err)) return false;
  const msg = String(err?.message || err);
  const causeCode = String(err?.cause?.code || err?.code || "");
  return /closed|EPIPE|EOF|not connected|transport|ECONNRESET|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|fetch failed|socket hang up|ERR_STREAM_DESTROYED|broken pipe|terminated/i.test(`${msg} ${causeCode}`);
}

export function createMcpHubManager({
  getServersConfig = () => ({}),
  redactText = (s) => s,
  dataDir = os.tmpdir(),
  idleTimeoutMs = 600_000,
  maxOutputChars = 48_000,
  maxBinaryBase64Chars = DEFAULT_MAX_BINARY_BASE64_CHARS,
  circuitOpenMs = DEFAULT_CIRCUIT_OPEN_MS
} = {}) {
  const runtimes = new Map();
  const recordedCrashTransports = new WeakSet();
  const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 16 });
  const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 16 });
  const loopbackAwareFetch = createLoopbackBypassFetch({ httpAgent, httpsAgent });
  const resolvedDataDir = dataDir ? path.resolve(String(dataDir)) : os.tmpdir();
  const binaryLimit = Math.max(1024, Number(maxBinaryBase64Chars) || DEFAULT_MAX_BINARY_BASE64_CHARS);
  const effectiveCircuitOpenMs = Math.max(100, Number(circuitOpenMs) || DEFAULT_CIRCUIT_OPEN_MS);

  function getNormalizedConfig() {
    const raw = getServersConfig() || {};
    const out = {};
    for (const [id, entry] of Object.entries(raw)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;

      const rawTransport = typeof entry.transport === "string" ? entry.transport.trim().toLowerCase() : "";
      const hasCommand = typeof entry.command === "string" && entry.command.trim().length > 0;
      const hasUrl = typeof entry.url === "string" && entry.url.trim().length > 0;

      let transport = "";
      if (rawTransport === "streamable-http" || rawTransport === "http") {
        transport = "streamable-http";
      } else if (rawTransport === "stdio") {
        transport = "stdio";
      } else if (hasUrl && !hasCommand) {
        transport = "streamable-http";
      } else if (hasCommand) {
        transport = "stdio";
      } else {
        continue;
      }

      if (transport === "streamable-http") {
        const parsedUrl = parseValidatedHttpUrl(entry.url);
        if (!parsedUrl) continue;
        const headers = {};
        if (entry.headers && typeof entry.headers === "object" && !Array.isArray(entry.headers)) {
          for (const [hk, hv] of Object.entries(entry.headers)) {
            if (hv !== undefined && hv !== null && !/[\r\n]/.test(hk) && !/[\r\n]/.test(String(hv))) {
              headers[hk] = String(hv);
            }
          }
        }
        out[id] = {
          id,
          enabled: entry.enabled !== false,
          mode: entry.mode === "direct" ? "direct" : "catalog",
          transport: "streamable-http",
          url: parsedUrl.href,
          urlSanitized: sanitizeUrlForLog(parsedUrl),
          headers,
          toolPrefix: typeof entry.toolPrefix === "string" && entry.toolPrefix ? entry.toolPrefix : "",
          stripPrefix: Boolean(entry.stripPrefix),
          toolAllowlist: Array.isArray(entry.toolAllowlist)
            ? entry.toolAllowlist.map(String).map((s) => s.trim()).filter(Boolean)
            : null,
          diskCachePath: typeof entry.diskCachePath === "string" && entry.diskCachePath.trim()
            ? entry.diskCachePath.trim()
            : "",
          command: null,
          args: [],
          cwd: undefined,
          env: {},
          keepAlive: Boolean(entry.keepAlive)
        };
      } else {
        if (!hasCommand) continue;
        out[id] = {
          id,
          enabled: entry.enabled !== false,
          mode: entry.mode === "direct" ? "direct" : "catalog",
          transport: "stdio",
          url: null,
          urlSanitized: null,
          headers: {},
          toolPrefix: typeof entry.toolPrefix === "string" && entry.toolPrefix ? entry.toolPrefix : "",
          stripPrefix: Boolean(entry.stripPrefix),
          toolAllowlist: Array.isArray(entry.toolAllowlist)
            ? entry.toolAllowlist.map(String).map((s) => s.trim()).filter(Boolean)
            : null,
          diskCachePath: typeof entry.diskCachePath === "string" && entry.diskCachePath.trim()
            ? entry.diskCachePath.trim()
            : "",
          command: String(entry.command),
          args: Array.isArray(entry.args) ? entry.args.map(String) : [],
          cwd: entry.cwd ? String(entry.cwd) : undefined,
          env: entry.env && typeof entry.env === "object" && !Array.isArray(entry.env) ? entry.env : {},
          keepAlive: Boolean(entry.keepAlive)
        };
      }
    }
    return out;
  }

  function computeFilterSignature(cfg) {
    return JSON.stringify({
      toolPrefix: cfg.toolPrefix || "",
      stripPrefix: Boolean(cfg.stripPrefix),
      toolAllowlist: Array.isArray(cfg.toolAllowlist) ? [...cfg.toolAllowlist].sort() : null
    });
  }

  function computeConfigHash(cfg) {
    return JSON.stringify({
      transport: cfg.transport,
      url: cfg.url || "",
      headers: sortRecordKeys(cfg.headers),
      command: cfg.command || "",
      args: cfg.args || [],
      cwd: cfg.cwd || "",
      env: sortRecordKeys(cfg.env),
      keepAlive: Boolean(cfg.keepAlive),
      toolPrefix: cfg.toolPrefix || "",
      stripPrefix: Boolean(cfg.stripPrefix),
      toolAllowlist: Array.isArray(cfg.toolAllowlist) ? [...cfg.toolAllowlist].sort() : null,
      diskCachePath: cfg.diskCachePath || ""
    });
  }

  function resolveDiskCachePath(id, cfg) {
    if (cfg?.diskCachePath) return path.resolve(cfg.diskCachePath);
    return path.join(resolvedDataDir, `mcp-cache-${sanitizeCacheSegment(id)}.json`);
  }

  function readDiskCacheTools(id, cfg) {
    const cachePath = resolveDiskCachePath(id, cfg);
    try {
      if (!fs.existsSync(cachePath)) return [];
      const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8").replace(/^\uFEFF/, ""));
      if (!parsed || !Array.isArray(parsed.tools) || !parsed.tools.length) return [];
      const expectedFilterSig = computeFilterSignature(cfg);
      if (parsed.filterSignature && parsed.filterSignature !== expectedFilterSig) {
        return [];
      }
      const allowSet = Array.isArray(cfg.toolAllowlist) && cfg.toolAllowlist.length
        ? new Set(cfg.toolAllowlist)
        : null;
      const out = [];
      for (const item of parsed.tools) {
        if (!item || typeof item !== "object" || typeof item.name !== "string" || !item.name) continue;
        const upstreamName = typeof item.upstreamName === "string" && item.upstreamName
          ? item.upstreamName
          : (cfg.toolPrefix && cfg.stripPrefix && !item.name.startsWith(cfg.toolPrefix)
            ? `${cfg.toolPrefix}${item.name}`
            : item.name);
        if (cfg.toolPrefix && !upstreamName.startsWith(cfg.toolPrefix)) continue;
        if (allowSet && !allowSet.has(item.name) && !allowSet.has(upstreamName)) continue;
        out.push({
          name: item.name,
          _upstreamName: upstreamName,
          description: typeof item.description === "string" ? item.description : item.name,
          inputSchema: item.inputSchema && typeof item.inputSchema === "object"
            ? item.inputSchema
            : { type: "object", properties: {} }
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  function writeDiskCacheTools(id, cfg, tools) {
    if (!Array.isArray(tools) || tools.length === 0) return;
    const cachePath = resolveDiskCachePath(id, cfg);
    try {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      const payload = JSON.stringify({
        version: 1,
        serverId: id,
        filterSignature: computeFilterSignature(cfg),
        updatedAt: new Date().toISOString(),
        tools: tools.map((t) => ({
          name: t.name,
          upstreamName: t._upstreamName || t.name,
          description: typeof t.description === "string" ? t.description : t.name,
          inputSchema: t.inputSchema && typeof t.inputSchema === "object"
            ? t.inputSchema
            : { type: "object", properties: {} }
        }))
      });
      const tmpPath = `${cachePath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpPath, payload, "utf8");
      try {
        fs.renameSync(tmpPath, cachePath);
      } catch {
        fs.writeFileSync(cachePath, payload, "utf8");
        try { fs.unlinkSync(tmpPath); } catch {}
      }
    } catch {}
  }

  function filterAndTransformTools(rawTools, cfg) {
    const list = Array.isArray(rawTools) ? rawTools : [];
    const allowSet = Array.isArray(cfg.toolAllowlist) && cfg.toolAllowlist.length > 0
      ? new Set(cfg.toolAllowlist)
      : null;
    const out = [];
    for (const t of list) {
      if (!t || typeof t.name !== "string" || !t.name) continue;
      const upstreamName = t.name;
      if (cfg.toolPrefix && !upstreamName.startsWith(cfg.toolPrefix)) continue;
      const exposedName = (cfg.toolPrefix && cfg.stripPrefix)
        ? upstreamName.slice(cfg.toolPrefix.length)
        : upstreamName;
      if (!exposedName) continue;
      if (allowSet && !allowSet.has(exposedName) && !allowSet.has(upstreamName)) continue;
      out.push({
        ...t,
        name: exposedName,
        _upstreamName: upstreamName,
        description: typeof t.description === "string" ? t.description : exposedName,
        inputSchema: t.inputSchema && typeof t.inputSchema === "object"
          ? t.inputSchema
          : { type: "object", properties: {} }
      });
    }
    return out;
  }

  function getOrCreateRuntime(id) {
    if (!runtimes.has(id)) {
      runtimes.set(id, {
        client: null,
        transport: null,
        tools: [],
        toolsSource: "none",
        connecting: null,
        connectingTransport: null,
        configHash: null,
        lastConfigHash: null,
        recentStderr: "",
        lastUsedAt: 0,
        crashes: [],
        circuitUntil: 0,
        circuitState: "closed",
        halfOpenProbing: false,
        idleTimer: null,
        warmRetryTimer: null,
        warmRetryAttempt: 0
      });
    }
    return runtimes.get(id);
  }

  function clearWarmRetryTimer(rt) {
    if (rt?.warmRetryTimer) {
      clearTimeout(rt.warmRetryTimer);
      rt.warmRetryTimer = null;
    }
  }

  function scheduleWarmRetry(id) {
    const all = getNormalizedConfig();
    const cfg = all[id];
    if (!cfg || !cfg.enabled || cfg.mode !== "direct") return;
    const rt = getOrCreateRuntime(id);
    if (rt.warmRetryTimer) return;
    if (rt.warmRetryAttempt >= MAX_WARM_RETRY_ATTEMPTS) return;

    const delayMs = Math.min(WARM_RETRY_MAX_MS, WARM_RETRY_BASE_MS * Math.pow(2, rt.warmRetryAttempt));
    rt.warmRetryAttempt += 1;
    rt.warmRetryTimer = setTimeout(() => {
      rt.warmRetryTimer = null;
      if (rt.client) return;
      const latest = getNormalizedConfig()[id];
      if (!latest || !latest.enabled || latest.mode !== "direct") return;
      ensureConnected(id)
        .then(() => {
          rt.warmRetryAttempt = 0;
        })
        .catch(() => {
          scheduleWarmRetry(id);
        });
    }, delayMs);
    if (typeof rt.warmRetryTimer.unref === "function") rt.warmRetryTimer.unref();
  }

  async function runWithConcurrency(items, concurrency, fn) {
    const out = new Array(items.length);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        out[idx] = await fn(items[idx], idx);
      }
    });
    await Promise.all(workers);
    return out;
  }

  function recordCrash(rt, transportRef = null) {
    if (transportRef) {
      if (recordedCrashTransports.has(transportRef)) return;
      recordedCrashTransports.add(transportRef);
    }
    const now = Date.now();
    rt.crashes = rt.crashes.filter((t) => now - t < CRASH_WINDOW_MS);
    rt.crashes.push(now);
    if (rt.circuitState === "half-open" || rt.crashes.length >= 3) {
      rt.circuitState = "open";
      rt.circuitUntil = now + effectiveCircuitOpenMs;
      rt.halfOpenProbing = false;
    }
  }

  function resetCircuit(rt) {
    if (!rt) return;
    rt.crashes = [];
    rt.circuitUntil = 0;
    rt.circuitState = "closed";
    rt.halfOpenProbing = false;
  }

  function closeRuntime(id, { preserveWarmRetry = true } = {}) {
    const rt = runtimes.get(id);
    if (!rt) return Promise.resolve([]);
    if (rt.idleTimer) {
      clearTimeout(rt.idleTimer);
      rt.idleTimer = null;
    }
    if (!preserveWarmRetry) {
      clearWarmRetryTimer(rt);
      rt.warmRetryAttempt = 0;
    }
    const tr = rt.transport;
    const inflightTr = rt.connectingTransport;
    rt.client = null;
    rt.transport = null;
    rt.connecting = null;
    rt.connectingTransport = null;
    rt.halfOpenProbing = false;
    const closePromises = [];
    for (const t of [tr, inflightTr]) {
      if (!t) continue;
      const proc = t?._process || null;
      const childPid = proc?.pid || t?.pid || null;
      closePromises.push(Promise.resolve(t.close()).catch(() => {}));
      if (childPid) {
        setTimeout(() => {
          if (proc && (proc.exitCode !== null || proc.signalCode !== null)) return;
          killProcessTreeBestEffort(childPid, proc);
        }, 350).unref();
      }
    }
    return Promise.allSettled(closePromises);
  }

  function syncConfig() {
    const all = getNormalizedConfig();
    for (const id of Array.from(runtimes.keys())) {
      const cfg = all[id];
      const rt = runtimes.get(id);
      if (!cfg || !cfg.enabled) {
        closeRuntime(id, { preserveWarmRetry: false });
        runtimes.delete(id);
        continue;
      }
      const nextHash = computeConfigHash(cfg);
      const prevHash = rt?.configHash || rt?.lastConfigHash;
      if (prevHash && prevHash !== nextHash) {
        closeRuntime(id, { preserveWarmRetry: false });
        resetCircuit(rt);
        rt.configHash = null;
        rt.lastConfigHash = nextHash;
        rt.tools = [];
        rt.toolsSource = "none";
        if (cfg.mode === "direct") {
          const cached = readDiskCacheTools(id, cfg);
          if (cached.length > 0) {
            rt.tools = cached;
            rt.toolsSource = "disk-cache";
          }
        }
      }
    }
  }

  function touchIdleTimer(id, cfg) {
    const rt = runtimes.get(id);
    if (!rt) return;
    rt.lastUsedAt = Date.now();
    if (rt.idleTimer) clearTimeout(rt.idleTimer);
    if (cfg.keepAlive || idleTimeoutMs <= 0) return;
    rt.idleTimer = setTimeout(() => {
      if (Date.now() - rt.lastUsedAt >= idleTimeoutMs - 500) {
        closeRuntime(id);
      }
    }, idleTimeoutMs);
    if (typeof rt.idleTimer.unref === "function") rt.idleTimer.unref();
  }

  async function ensureConnected(id) {
    const all = getNormalizedConfig();
    const cfg = all[id];
    if (!cfg) throw new Error(`External MCP server not configured: "${id}"`);
    if (!cfg.enabled) throw new Error(`External MCP server "${id}" is disabled`);
    if (cfg.transport === "stdio") {
      if ((Number(process.env.GEMINI_HUB_DEPTH) || 0) >= 1 || isSelfRecursiveCommand(cfg.command, cfg.args)) {
        throw new Error(`Blocked recursive external MCP launch for "${id}" (self-nesting guard).`);
      }
    }

    const rt = getOrCreateRuntime(id);
    const nextHash = computeConfigHash(cfg);
    if (rt.lastConfigHash && rt.lastConfigHash !== nextHash) {
      await closeRuntime(id, { preserveWarmRetry: false });
      resetCircuit(rt);
      rt.configHash = null;
      rt.tools = [];
      rt.toolsSource = "none";
    }
    rt.lastConfigHash = nextHash;

    if (rt.client) {
      touchIdleTimer(id, cfg);
      return rt;
    }
    if (rt.connecting) return rt.connecting;

    const now = Date.now();
    if (rt.circuitState === "open") {
      if (rt.circuitUntil > now) {
        const waitSec = Math.ceil((rt.circuitUntil - now) / 1000);
        throw new Error(`External MCP server "${id}" circuit breaker open after repeated crashes (retry in ${waitSec}s).`);
      }
      // Cooldown elapsed: transition to half-open single probe
      rt.circuitState = "half-open";
      rt.halfOpenProbing = true;
    } else if (rt.circuitState === "half-open" && rt.halfOpenProbing) {
      throw new Error(`External MCP server "${id}" circuit breaker open (half-open probe in progress).`);
    }

    const CONNECT_TIMEOUT_MS = 25_000;
    const withTimeout = (promise, label) => new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`${label} timed out after ${CONNECT_TIMEOUT_MS}ms`)), CONNECT_TIMEOUT_MS);
      if (typeof t.unref === "function") t.unref();
      promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
    });

    const connectPromise = (async () => {
      rt.recentStderr = "";
      let transport;
      if (cfg.transport === "streamable-http") {
        const parsedUrl = parseValidatedHttpUrl(cfg.url);
        if (!parsedUrl) {
          throw new Error(`Invalid streamable-http URL for "${id}"`);
        }
        const transportOpts = {
          fetch: loopbackAwareFetch
        };
        if (cfg.headers && Object.keys(cfg.headers).length > 0) {
          transportOpts.requestInit = { headers: { ...cfg.headers } };
        }
        transport = new StreamableHTTPClientTransport(parsedUrl, transportOpts);
        transport.onerror = (err) => {
          // Do NOT destroy a healthy HTTP POST session on idle GET SSE disconnect/error.
          const msg = redactText(String(err?.message || err || "transport error")).slice(0, 240);
          rt.recentStderr = (rt.recentStderr + `[http-sse] ${msg}\n`).slice(-2048);
        };
      } else {
        transport = new StdioClientTransport({
          command: cfg.command,
          args: cfg.args,
          cwd: cfg.cwd,
          env: sanitizeChildEnv(cfg.env),
          stderr: "pipe"
        });
        if (transport.stderr) {
          transport.stderr.on("data", (chunk) => {
            rt.recentStderr = (rt.recentStderr + chunk.toString("utf8")).slice(-2048);
          });
          if (typeof transport.stderr.resume === "function") transport.stderr.resume();
        }
        transport.onerror = (err) => {
          const msg = redactText(String(err?.message || err || "stdio error")).slice(0, 240);
          rt.recentStderr = (rt.recentStderr + `[stdio] ${msg}\n`).slice(-2048);
        };
      }

      rt.connectingTransport = transport;
      const client = new Client({ name: "gemini-hub-aggregator", version: "4.0.0" }, { capabilities: {} });

      transport.onclose = () => {
        if (rt.transport === transport) {
          rt.client = null;
          rt.transport = null;
          recordCrash(rt, transport);
        }
      };

      let superseded = false;
      try {
        await withTimeout(client.connect(transport), `connect("${id}")`);
        const listRes = await withTimeout(client.listTools(), `listTools("${id}")`);
        if (rt.connecting !== connectPromise) {
          superseded = true;
          const orphanProc = transport?._process || null;
          const orphanPid = orphanProc?.pid || transport?.pid || null;
          transport.close().catch(() => {});
          if (orphanPid) {
            setTimeout(() => {
              if (orphanProc && (orphanProc.exitCode !== null || orphanProc.signalCode !== null)) return;
              killProcessTreeBestEffort(orphanPid, orphanProc);
            }, 200).unref();
          }
          throw new Error(`External MCP "${id}" connection superseded by reconnect/close.`);
        }
        const filteredTools = filterAndTransformTools(listRes?.tools, cfg);
        rt.client = client;
        rt.transport = transport;
        rt.connectingTransport = null;
        rt.configHash = nextHash;
        rt.lastConfigHash = nextHash;
        resetCircuit(rt);
        clearWarmRetryTimer(rt);
        rt.warmRetryAttempt = 0;

        if (filteredTools.length > 0 || rt.toolsSource !== "disk-cache") {
          rt.tools = filteredTools;
          rt.toolsSource = "live";
        }
        if (filteredTools.length > 0) {
          writeDiskCacheTools(id, cfg, filteredTools);
        }
        touchIdleTimer(id, cfg);
        return rt;
      } catch (err) {
        if (rt.connectingTransport === transport) rt.connectingTransport = null;
        const failedProc = transport?._process || null;
        const failedPid = failedProc?.pid || transport?.pid || null;
        transport.close().catch(() => {});
        if (failedPid) {
          setTimeout(() => {
            if (failedProc && (failedProc.exitCode !== null || failedProc.signalCode !== null)) return;
            killProcessTreeBestEffort(failedPid, failedProc);
          }, 200).unref();
        }
        if (!superseded) {
          recordCrash(rt, transport);
        } else {
          rt.halfOpenProbing = false;
        }
        const stderrNote = rt.recentStderr.trim()
          ? ` | stderr: ${redactText(rt.recentStderr.trim().slice(-400))}`
          : "";
        const targetHint = cfg.transport === "streamable-http" ? ` (${cfg.urlSanitized})` : "";
        throw new Error(`Failed to connect external MCP "${id}"${targetHint}: ${redactText(err?.message || String(err))}${stderrNote}`);
      }
    })();
    rt.connecting = connectPromise;

    try {
      return await connectPromise;
    } finally {
      if (rt.connecting === connectPromise) rt.connecting = null;
    }
  }

  function getCachedOrLiveTools(id, cfg) {
    const rt = runtimes.get(id);
    if (rt && Array.isArray(rt.tools) && rt.tools.length > 0) {
      return { tools: rt.tools, toolsSource: rt.toolsSource || "live", connected: Boolean(rt.client) };
    }
    const cached = readDiskCacheTools(id, cfg);
    if (cached.length > 0) {
      const targetRt = getOrCreateRuntime(id);
      targetRt.tools = cached;
      targetRt.toolsSource = "disk-cache";
      return { tools: cached, toolsSource: "disk-cache", connected: Boolean(targetRt.client) };
    }
    return { tools: [], toolsSource: rt?.toolsSource || "none", connected: Boolean(rt?.client) };
  }

  async function resolveToolsForRead(id, cfg) {
    const cached = getCachedOrLiveTools(id, cfg);
    if (cached.tools.length > 0) {
      return cached;
    }
    const rt = await ensureConnected(id);
    return { tools: rt.tools || [], toolsSource: rt.toolsSource || "live", connected: Boolean(rt.client) };
  }

  async function listNamespaces({ server = "" } = {}) {
    const all = getNormalizedConfig();
    const targetIds = server
      ? (all[server] ? [server] : [])
      : Object.values(all).filter((s) => s.enabled).map((s) => s.id);

    const servers = [];
    const errors = [];

    const perServer = await runWithConcurrency(targetIds, 4, async (id) => {
      const cfg = all[id];
      try {
        const res = await resolveToolsForRead(id, cfg);
        return { id, cfg, ok: true, ...res };
      } catch (err) {
        return { id, cfg, ok: false, error: err?.message || String(err) };
      }
    });

    for (const item of perServer) {
      if (!item.ok) {
        errors.push({ server: item.id, error: item.error });
        continue;
      }
      const nsMap = new Map();
      for (const t of item.tools) {
        const name = String(t?.name || "");
        const sepIdx = name.indexOf("__");
        const ns = sepIdx > 0 ? name.slice(0, sepIdx) : "(root)";
        if (!nsMap.has(ns)) nsMap.set(ns, { namespace: ns, count: 0, sampleTools: [] });
        const bucket = nsMap.get(ns);
        bucket.count += 1;
        if (bucket.sampleTools.length < 4) bucket.sampleTools.push(name);
      }
      const namespaces = [...nsMap.values()].sort((a, b) => b.count - a.count || a.namespace.localeCompare(b.namespace));
      servers.push({
        server: item.id,
        mode: item.cfg.mode,
        connected: item.connected,
        toolsSource: item.toolsSource,
        totalTools: item.tools.length,
        namespaces
      });
    }

    return { servers, ...(errors.length ? { errors } : {}) };
  }

  async function searchTools({ query = "", server = "", limit = 20, includeSchema } = {}) {
    const all = getNormalizedConfig();
    const targetIds = server
      ? (all[server] ? [server] : [])
      : Object.values(all).filter((s) => s.enabled).map((s) => s.id);

    const cap = Math.max(1, Math.min(50, Number(limit) || 20));
    const q = String(query || "").trim().toLowerCase();
    const tokens = q ? q.split(/[\s/_-]+/).filter(Boolean) : [];
    const scored = [];
    const errors = [];

    const perServer = await runWithConcurrency(targetIds, 4, async (id) => {
      const cfg = all[id];
      try {
        const res = await resolveToolsForRead(id, cfg);
        return { id, cfg, ok: true, tools: res.tools };
      } catch (err) {
        return { id, cfg, ok: false, error: err?.message || String(err) };
      }
    });

    for (const item of perServer) {
      if (!item.ok) {
        errors.push({ server: item.id, error: item.error });
        continue;
      }
      for (const t of item.tools) {
        const nameLow = String(t.name || "").toLowerCase();
        const descLow = String(t.description || "").toLowerCase();
        const hay = `${item.id.toLowerCase()} ${nameLow} ${descLow}`;
        if (tokens.length > 0 && !tokens.every((tok) => hay.includes(tok))) continue;
        let score = 0;
        if (tokens.length > 0) {
          if (nameLow === q) score += 100;
          else if (nameLow.includes(q)) score += 50;
          for (const tok of tokens) {
            if (nameLow.includes(tok)) score += 20;
            if (descLow.includes(tok)) score += 5;
          }
        }
        scored.push({
          score,
          server: item.id,
          mode: item.cfg.mode,
          tool: t.name,
          description: String(t.description || "").slice(0, 300),
          inputSchema: t.inputSchema || { type: "object", properties: {} }
        });
      }
    }

    scored.sort((a, b) => b.score - a.score || a.server.localeCompare(b.server) || a.tool.localeCompare(b.tool));
    const totalMatched = scored.length;
    const sliced = scored.slice(0, cap);
    const wantSchema = typeof includeSchema === "boolean"
      ? includeSchema
      : (tokens.length > 0 && sliced.length <= 8);

    const matches = sliced.map((m) => ({
      server: m.server,
      mode: m.mode,
      tool: m.tool,
      description: m.description,
      ...(wantSchema ? { inputSchema: m.inputSchema } : {})
    }));

    return {
      count: matches.length,
      totalMatched,
      schemasIncluded: wantSchema,
      matches,
      ...(wantSchema ? {} : { hint: "Refine query (<=8 matches) or pass includeSchema=true to inspect parameter schemas." }),
      ...(errors.length ? { errors } : {})
    };
  }

  function resolveUpstreamToolName(cfg, rt, requestedTool) {
    const reqName = String(requestedTool || "").trim();
    if (!reqName) throw new Error("Tool name is required.");

    const matched = Array.isArray(rt?.tools)
      ? rt.tools.find((t) => t.name === reqName || t._upstreamName === reqName)
      : null;

    let exposedName = reqName;
    let upstreamName = reqName;
    if (matched) {
      exposedName = matched.name;
      upstreamName = matched._upstreamName || matched.name;
    } else if (cfg.toolPrefix && cfg.stripPrefix && !reqName.startsWith(cfg.toolPrefix)) {
      upstreamName = `${cfg.toolPrefix}${reqName}`;
      exposedName = reqName;
    } else if (cfg.toolPrefix && cfg.stripPrefix && reqName.startsWith(cfg.toolPrefix)) {
      upstreamName = reqName;
      exposedName = reqName.slice(cfg.toolPrefix.length);
    }

    if (cfg.toolPrefix && !upstreamName.startsWith(cfg.toolPrefix)) {
      throw new Error(`Tool "${reqName}" is outside allowed toolPrefix "${cfg.toolPrefix}" for server "${cfg.id}".`);
    }
    if (Array.isArray(cfg.toolAllowlist) && cfg.toolAllowlist.length > 0) {
      const allowSet = new Set(cfg.toolAllowlist);
      if (!allowSet.has(exposedName) && !allowSet.has(upstreamName)) {
        throw new Error(`Tool "${reqName}" is not in toolAllowlist for server "${cfg.id}".`);
      }
    }
    return upstreamName;
  }

  function sanitizeToolResultContent(res) {
    const content = Array.isArray(res?.content) ? res.content : [];
    let totalChars = 0;
    let truncatedBannerEmitted = false;
    const safeContent = [];

    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string") {
        const rem = Math.max(0, maxOutputChars - totalChars);
        if (rem === 0) {
          if (!truncatedBannerEmitted) {
            truncatedBannerEmitted = true;
            safeContent.push({ type: "text", text: `\n... [truncated at ${maxOutputChars} chars by mcp_hub]` });
          }
          continue;
        }
        let txt = redactText(block.text);
        if (txt.length > rem) {
          truncatedBannerEmitted = true;
          txt = txt.slice(0, rem) + `\n... [truncated at ${maxOutputChars} chars by mcp_hub]`;
          totalChars = maxOutputChars;
        } else {
          totalChars += txt.length;
        }
        safeContent.push({ ...block, text: txt });
        continue;
      }

      if ((block?.type === "image" || block?.type === "audio") && typeof block.data === "string") {
        if (block.data.length > binaryLimit) {
          const sizeKb = Math.round(block.data.length / 1024);
          const limitKb = Math.round(binaryLimit / 1024);
          safeContent.push({
            type: "text",
            text: `[mcp_hub binary guard] ${block.type} payload (${block.mimeType || `${block.type}/*`}, ${sizeKb}KB base64) exceeded ${limitKb}KB limit and was omitted to protect transport.`
          });
          continue;
        }
        safeContent.push(block);
        continue;
      }

      if (block?.type === "resource" && block.resource) {
        const safeResource = { ...block.resource };
        if (typeof safeResource.uri === "string") {
          safeResource.uri = redactText(safeResource.uri);
        }
        if (typeof safeResource.blob === "string" && safeResource.blob.length > binaryLimit) {
          const sizeKb = Math.round(safeResource.blob.length / 1024);
          const limitKb = Math.round(binaryLimit / 1024);
          delete safeResource.blob;
          safeContent.push({
            type: "text",
            text: `[mcp_hub binary guard] Resource blob (${safeResource.mimeType || "application/octet-stream"}, ${sizeKb}KB base64) exceeded ${limitKb}KB limit and was omitted to protect transport.`
          });
          continue;
        }
        if (typeof safeResource.text === "string") {
          const rem = Math.max(0, maxOutputChars - totalChars);
          if (rem === 0) {
            if (!truncatedBannerEmitted) {
              truncatedBannerEmitted = true;
              safeContent.push({ type: "text", text: `\n... [truncated at ${maxOutputChars} chars by mcp_hub]` });
            }
            continue;
          }
          let rTxt = redactText(safeResource.text);
          if (rTxt.length > rem) {
            truncatedBannerEmitted = true;
            rTxt = rTxt.slice(0, rem) + `\n... [truncated at ${maxOutputChars} chars by mcp_hub]`;
            totalChars = maxOutputChars;
          } else {
            totalChars += rTxt.length;
          }
          safeResource.text = rTxt;
        }
        safeContent.push({ ...block, resource: safeResource });
        continue;
      }

      safeContent.push(block);
    }

    if (!safeContent.length) {
      let fallbackTxt = redactText(JSON.stringify(res ?? {}));
      if (fallbackTxt.length > maxOutputChars) {
        fallbackTxt = fallbackTxt.slice(0, maxOutputChars) + `\n... [truncated at ${maxOutputChars} chars by mcp_hub]`;
      }
      safeContent.push({ type: "text", text: fallbackTxt });
    }

    return {
      content: safeContent,
      ...(res?.isError ? { isError: true } : {})
    };
  }

  async function callTool({ server, tool, arguments: toolArgs = {}, timeoutMs = 60_000 } = {}) {
    if (!server || !tool) throw new Error("Both server and tool are required.");
    const cfg = getNormalizedConfig()[server];
    if (!cfg) throw new Error(`External MCP server not configured: "${server}"`);
    if (!cfg.enabled) throw new Error(`External MCP server "${server}" is disabled`);

    let rt = await ensureConnected(server);
    let upstreamName = resolveUpstreamToolName(cfg, rt, tool);
    let usedTransport = rt.transport;

    let res;
    try {
      res = await rt.client.callTool(
        { name: upstreamName, arguments: toolArgs || {} },
        undefined,
        { timeout: timeoutMs }
      );
    } catch (err) {
      // RPC business timeout: preserve healthy transport/process and do NOT count as a crash.
      if (isRpcBusinessTimeout(err)) {
        throw err;
      }

      const isHttp = cfg.transport === "streamable-http";
      const transportWasClosed = !rt.transport || rt.transport !== usedTransport;
      const shouldRetryHttpOnce = isHttp && (isSessionExpiredError(err) || transportWasClosed);

      if (shouldRetryHttpOnce) {
        if (rt.transport === usedTransport) {
          await closeRuntime(server);
        }
        rt = await ensureConnected(server);
        upstreamName = resolveUpstreamToolName(cfg, rt, tool);
        const retryTransport = rt.transport;
        try {
          res = await rt.client.callTool(
            { name: upstreamName, arguments: toolArgs || {} },
            undefined,
            { timeout: timeoutMs }
          );
        } catch (retryErr) {
          if (!isRpcBusinessTimeout(retryErr) && (isTransportDisconnectError(retryErr) || isSessionExpiredError(retryErr))) {
            if (rt.transport === retryTransport) {
              await closeRuntime(server);
            }
            recordCrash(rt, retryTransport);
          }
          throw retryErr;
        }
      } else {
        if (isTransportDisconnectError(err)) {
          if (rt.transport === usedTransport) {
            await closeRuntime(server);
          }
          recordCrash(rt, usedTransport);
        }
        throw err;
      }
    }

    const latestCfg = getNormalizedConfig()[server];
    if (latestCfg) touchIdleTimer(server, latestCfg);

    return sanitizeToolResultContent(res);
  }

  function listServers() {
    const all = getNormalizedConfig();
    return Object.values(all).map((cfg) => {
      const cached = getCachedOrLiveTools(cfg.id, cfg);
      const rt = runtimes.get(cfg.id);
      const circuitOpen = Boolean(rt && rt.circuitState === "open" && rt.circuitUntil > Date.now());
      return {
        id: cfg.id,
        enabled: cfg.enabled,
        mode: cfg.mode,
        transport: cfg.transport,
        ...(cfg.transport === "streamable-http"
          ? { url: cfg.urlSanitized }
          : { command: cfg.command, args: cfg.args }),
        ...(cfg.toolPrefix ? { toolPrefix: cfg.toolPrefix, stripPrefix: cfg.stripPrefix } : {}),
        keepAlive: cfg.keepAlive,
        connected: Boolean(rt?.client),
        toolCount: cached.tools.length,
        toolsSource: cached.toolsSource,
        circuitOpen,
        circuitState: rt?.circuitState || "closed"
      };
    });
  }

  async function reconnect(server) {
    if (server) {
      await closeRuntime(server, { preserveWarmRetry: false });
      const rt = runtimes.get(server);
      if (rt) resetCircuit(rt);
      const r = await ensureConnected(server);
      return { id: server, connected: true, toolCount: r.tools.length };
    }
    await Promise.allSettled(
      [...runtimes.entries()].map(async ([id, rt]) => {
        await closeRuntime(id, { preserveWarmRetry: false });
        if (rt) resetCircuit(rt);
      })
    );
    const direct = await warmDirectServers();
    return { reconnected: true, direct };
  }

  function sanitizeToolSegment(s) {
    return String(s || "").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40) || "x";
  }

  function getDirectTools() {
    const all = getNormalizedConfig();
    const out = [];
    const seenNames = new Set();
    for (const cfg of Object.values(all)) {
      if (!cfg.enabled || cfg.mode !== "direct") continue;
      const rt = getOrCreateRuntime(cfg.id);
      if (!Array.isArray(rt.tools) || rt.tools.length === 0) {
        const cached = readDiskCacheTools(cfg.id, cfg);
        if (cached.length > 0) {
          rt.tools = cached;
          rt.toolsSource = "disk-cache";
        }
      }
      if (!Array.isArray(rt.tools) || !rt.tools.length) continue;
      for (const t of rt.tools) {
        if (!t?.name) continue;
        const baseName = `mcp_ext_${sanitizeToolSegment(cfg.id)}__${sanitizeToolSegment(t.name)}`;
        let mcpName = baseName;
        let suffix = 2;
        while (seenNames.has(mcpName)) {
          mcpName = `${baseName}_${suffix++}`;
        }
        seenNames.add(mcpName);
        out.push({
          mcpName,
          server: cfg.id,
          tool: t.name,
          description: `[External MCP: ${cfg.id}] ${String(t.description || t.name).slice(0, 260)}`,
          inputSchema: t.inputSchema || { type: "object", properties: {} }
        });
      }
    }
    return out;
  }

  async function warmDirectServers() {
    const all = getNormalizedConfig();
    const directIds = Object.values(all).filter((s) => s.enabled && s.mode === "direct").map((s) => s.id);
    return await runWithConcurrency(directIds, 4, async (id) => {
      const cfg = all[id];
      try {
        const rt = await ensureConnected(id);
        return { id, ok: true, toolCount: rt.tools.length, source: rt.toolsSource };
      } catch (err) {
        const rt = getOrCreateRuntime(id);
        let cachedFallback = false;
        if (!rt.tools.length) {
          const cached = readDiskCacheTools(id, cfg);
          if (cached.length > 0) {
            rt.tools = cached;
            rt.toolsSource = "disk-cache";
            cachedFallback = true;
          }
        } else if (rt.toolsSource === "disk-cache") {
          cachedFallback = true;
        }
        scheduleWarmRetry(id);
        return {
          id,
          ok: false,
          ...(cachedFallback ? { cachedFallback: true, toolCount: rt.tools.length } : {}),
          error: err?.message || String(err)
        };
      }
    });
  }

  async function warmCatalogServers() {
    const all = getNormalizedConfig();
    const catalogHttpIds = Object.values(all)
      .filter((s) => s.enabled && s.mode === "catalog" && s.transport === "streamable-http")
      .map((s) => s.id);
    return await runWithConcurrency(catalogHttpIds, 2, async (id) => {
      const cfg = all[id];
      try {
        const rt = await ensureConnected(id);
        return { id, ok: true, toolCount: rt.tools.length, source: rt.toolsSource };
      } catch (err) {
        const cached = getCachedOrLiveTools(id, cfg);
        return {
          id,
          ok: false,
          ...(cached.tools.length > 0 ? { cachedFallback: true, toolCount: cached.tools.length } : {}),
          error: err?.message || String(err)
        };
      }
    });
  }

  function closeAll() {
    const p = Promise.allSettled(
      [...runtimes.keys()].map((id) => Promise.resolve(closeRuntime(id, { preserveWarmRetry: false })).catch(() => {}))
    );
    try { httpAgent.destroy(); } catch {}
    try { httpsAgent.destroy(); } catch {}
    return p;
  }

  return {
    listServers,
    listNamespaces,
    searchTools,
    callTool,
    reconnect,
    syncConfig,
    closeAll,
    scanLocalMcpConfigs,
    getDirectTools,
    warmDirectServers,
    warmCatalogServers
  };
}
