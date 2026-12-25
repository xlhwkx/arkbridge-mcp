import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import {
  compileSensitivePathMatcher,
  checkContainsSensitivePath,
  resolvePathWithSecurity
} from "../security-core.mjs";
import { ALL_TOOL_GROUP_NAMES, TOOL_GROUPS, normalizeToolGroups } from "../tools/tool-groups.mjs";

export const IS_WIN = process.platform === "win32";

export const DEVTOOLS_CONFIG_KEYS = [
  "chromeDevtoolsScript",
  "chromeDevtoolsBrowserUrl",
  "chromeDevtoolsWsEndpoint",
  "chromeDevtoolsAutoConnect",
  "chromeDevtoolsChannel",
  "chromeDevtoolsExecutablePath",
  "chromeDevtoolsFallbackToLaunch",
  "chromeDevtoolsUserDataDir",
  "chromeDevtoolsIsolated",
  "chromeDevtoolsPageIdRouting"
];

export const BRIDGE_CONFIG_KEYS = [
  "cuaDriverPath",
  "cuaSocketPath",
  ...DEVTOOLS_CONFIG_KEYS,
  "externalMcpServers"
];

export function maskSecretPath(p) {
  if (!p || p.length <= 10) return "/***";
  return `${p.slice(0, 9)}****`;
}

export function resolveEffectiveAuthMode(cfg) {
  const m = String(cfg?.authMode || "").trim().toLowerCase();
  if (m === "oauth2" || m === "dual") return m;
  return "legacy";
}

export function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) {
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

const oauthClientIdHashCache = new Map();
export function deriveOAuthClientBucketId(clientId) {
  const key = String(clientId || "oauth");
  const cached = oauthClientIdHashCache.get(key);
  if (cached) return cached;
  const digest = crypto.scryptSync(key, "gemini-hub-oauth-client-id-v1", 6).toString("hex");
  if (oauthClientIdHashCache.size >= 512) {
    const firstKey = oauthClientIdHashCache.keys().next().value;
    if (firstKey !== undefined) oauthClientIdHashCache.delete(firstKey);
  }
  oauthClientIdHashCache.set(key, digest);
  return digest;
}

export function createAuthRateLimiter({ windowMs = 60_000, maxFails = 30, maxKeys = 500 } = {}) {
  const map = new Map();
  function getClientIp(req, cfg) {
    const remote = req.socket?.remoteAddress || "unknown";
    const isLoopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
    const tunnelModeLower = String(cfg?.tunnelMode || "").trim().toLowerCase();
    const behindCloudflare = cfg?.trustCloudflareHeaders === true || tunnelModeLower.startsWith("cloudflare");
    if (isLoopback && cfg?.trustProxyHeaders !== false && behindCloudflare) {
      const cfIp = req.headers["cf-connecting-ip"];
      if (typeof cfIp === "string" && cfIp.trim()) return `cf:${cfIp.trim().slice(0, 64)}`;
    }
    return remote;
  }
  function isLimited(ip) {
    const now = Date.now();
    const rec = map.get(ip);
    if (!rec) return false;
    if (now - rec.windowStart > windowMs) { map.delete(ip); return false; }
    return rec.count > maxFails;
  }
  function recordFailure(ip) {
    const now = Date.now();
    if (map.size >= maxKeys && !map.has(ip)) {
      for (const [k, rec] of map) {
        if (now - rec.windowStart > windowMs) map.delete(k);
      }
      if (map.size >= maxKeys) {
        const oldestKey = map.keys().next().value;
        if (oldestKey !== undefined) map.delete(oldestKey);
      }
    }
    let rec = map.get(ip);
    if (!rec || now - rec.windowStart > windowMs) rec = { count: 1, windowStart: now };
    else rec.count += 1;
    map.set(ip, rec);
    return rec.count > maxFails;
  }
  return { getClientIp, isLimited, recordFailure };
}

const COMPRESS_MIN_BYTES = 1024;
const MAX_COMPRESS_BUFFER_BYTES = 16 * 1024 * 1024;
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const BODY_TIMEOUT_MS = 15_000;

export function pickResponseEncoding(req) {
  const raw = String(req?.headers?.["accept-encoding"] || "").toLowerCase();
  if (!raw) return null;
  const parsed = new Map();
  for (const part of raw.split(",")) {
    const segs = part.trim().split(";").map((s) => s.trim());
    const name = segs[0];
    if (!name) continue;
    let q = 1;
    for (const s of segs.slice(1)) {
      if (s.startsWith("q=")) {
        const v = Number(s.slice(2));
        if (Number.isFinite(v)) q = v;
      }
    }
    parsed.set(name, q);
  }
  if ((parsed.get("br") || 0) > 0) return "br";
  if ((parsed.get("gzip") || 0) > 0) return "gzip";
  return null;
}

function compressBuffer(buf, enc) {
  if (enc === "br") {
    return zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } });
  }
  return zlib.gzipSync(buf, { level: 6 });
}

function appendVaryHeader(res, token) {
  const prev = res.getHeader("Vary");
  if (!prev) { res.setHeader("Vary", token); return; }
  const parts = String(prev).split(",").map((s) => s.trim()).filter(Boolean);
  if (!parts.some((p) => p.toLowerCase() === token.toLowerCase())) {
    res.setHeader("Vary", [...parts, token].join(", "));
  }
}

export function sendCompressedJson(req, res, statusCode, payload, extraHeaders = {}) {
  const rawBuf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  const enc = rawBuf.length > COMPRESS_MIN_BYTES ? pickResponseEncoding(req) : null;
  const headers = { "Content-Type": "application/json; charset=utf-8", ...extraHeaders };
  appendVaryHeader(res, "Accept-Encoding");
  if (enc) {
    const compressed = compressBuffer(rawBuf, enc);
    headers["Content-Encoding"] = enc;
    headers["Content-Length"] = compressed.length;
    res.writeHead(statusCode, headers);
    res.end(compressed);
  } else {
    headers["Content-Length"] = rawBuf.length;
    res.writeHead(statusCode, headers);
    res.end(rawBuf);
  }
}

function isCompressibleContentType(ct) {
  const s = String(ct || "").toLowerCase();
  return s.includes("application/json") || s.includes("+json") || s.includes("text/event-stream") || s.includes("text/plain");
}

function toChunkBuffer(chunk, encoding = "utf8") {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (ArrayBuffer.isView(chunk)) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  return Buffer.from(String(chunk), typeof encoding === "string" ? encoding : "utf8");
}

export function attachMcpResponseCompression(req, res) {
  const enc = pickResponseEncoding(req);
  if (!enc) return;
  const origWriteHead = res.writeHead.bind(res);
  const origFlushHeaders = res.flushHeaders.bind(res);
  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);
  let buffering = false;
  let bypassed = false;
  let savedStatus = 200;
  let savedStatusMsg;
  let savedHeaders = null;
  const chunks = [];
  let totalLen = 0;

  const restore = () => {
    res.writeHead = origWriteHead;
    res.flushHeaders = origFlushHeaders;
    res.write = origWrite;
    res.end = origEnd;
  };
  const normalizeHeaders = (hdrs) => {
    const out = {};
    if (!hdrs) return out;
    if (Array.isArray(hdrs)) {
      for (let i = 0; i + 1 < hdrs.length; i += 2) out[String(hdrs[i]).toLowerCase()] = hdrs[i + 1];
    } else if (typeof hdrs === "object") {
      for (const [k, v] of Object.entries(hdrs)) out[k.toLowerCase()] = v;
    }
    return out;
  };
  const flushUncompressed = () => {
    if (!buffering || bypassed) return;
    bypassed = true;
    buffering = false;
    restore();
    if (savedStatusMsg !== undefined) origWriteHead(savedStatus, savedStatusMsg, savedHeaders || undefined);
    else origWriteHead(savedStatus, savedHeaders || undefined);
    for (const c of chunks) origWrite(c);
    chunks.length = 0;
  };

  res.writeHead = (statusCode, statusMsgOrHeaders, maybeHeaders) => {
    const statusMsg = typeof statusMsgOrHeaders === "string" ? statusMsgOrHeaders : undefined;
    const hdrObj = typeof statusMsgOrHeaders === "string" ? maybeHeaders : statusMsgOrHeaders;
    const norm = normalizeHeaders(hdrObj);
    const ct = norm["content-type"] || res.getHeader("content-type") || "";
    const alreadyEncoded = Boolean(norm["content-encoding"] || res.getHeader("content-encoding"));
    if (!alreadyEncoded && statusCode !== 204 && statusCode !== 304 && isCompressibleContentType(ct)) {
      buffering = true;
      savedStatus = statusCode;
      savedStatusMsg = statusMsg;
      savedHeaders = norm;
      return res;
    }
    bypassed = true;
    restore();
    return statusMsg !== undefined ? origWriteHead(statusCode, statusMsg, hdrObj) : origWriteHead(statusCode, hdrObj);
  };
  res.flushHeaders = () => { if (!buffering) return origFlushHeaders(); };
  res.write = (chunk, encoding, cb) => {
    if (!buffering) return origWrite(chunk, encoding, cb);
    const buf = toChunkBuffer(chunk, typeof encoding === "string" ? encoding : "utf8");
    totalLen += buf.length;
    chunks.push(buf);
    if (totalLen > MAX_COMPRESS_BUFFER_BYTES) flushUncompressed();
    if (typeof encoding === "function") encoding();
    else if (typeof cb === "function") cb();
    return true;
  };
  res.end = (chunk, encoding, cb) => {
    let callback = cb;
    let strEnc = "utf8";
    if (typeof chunk === "function") { callback = chunk; chunk = null; }
    else if (typeof encoding === "function") { callback = encoding; }
    else if (typeof encoding === "string") { strEnc = encoding; }
    if (!buffering) {
      restore();
      return chunk !== null && chunk !== undefined ? origEnd(chunk, strEnc, callback) : origEnd(callback);
    }
    if (chunk !== null && chunk !== undefined) {
      const buf = toChunkBuffer(chunk, strEnc);
      chunks.push(buf);
      totalLen += buf.length;
    }
    buffering = false;
    restore();
    const fullBuf = Buffer.concat(chunks, totalLen);
    chunks.length = 0;
    const hdrs = { ...(savedHeaders || {}) };
    delete hdrs["content-length"];
    appendVaryHeader(res, "Accept-Encoding");
    if (fullBuf.length > COMPRESS_MIN_BYTES) {
      const compressed = compressBuffer(fullBuf, enc);
      hdrs["content-encoding"] = enc;
      hdrs["content-length"] = compressed.length;
      if (savedStatusMsg !== undefined) origWriteHead(savedStatus, savedStatusMsg, hdrs);
      else origWriteHead(savedStatus, hdrs);
      return origEnd(compressed, callback);
    }
    hdrs["content-length"] = fullBuf.length;
    if (savedStatusMsg !== undefined) origWriteHead(savedStatus, savedStatusMsg, hdrs);
    else origWriteHead(savedStatus, hdrs);
    return origEnd(fullBuf, callback);
  };
}

export async function readJsonBody(req, res, { allowEmpty = false } = {}) {
  const declaredLen = Number(req.headers["content-length"]);
  if (Number.isFinite(declaredLen) && declaredLen > MAX_BODY_BYTES) {
    res.writeHead(413, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Payload Too Large (max 10MB)" }));
    return { ok: false };
  }
  const chunks = [];
  let totalBytes = 0;
  let timedOut = false;
  const bodyTimer = setTimeout(() => {
    timedOut = true;
    try { req.destroy(); } catch {}
  }, BODY_TIMEOUT_MS);
  if (typeof bodyTimer.unref === "function") bodyTimer.unref();
  try {
    for await (const chunk of req) {
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        if (!res.headersSent) {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Payload Too Large (max 10MB)" }));
        }
        return { ok: false };
      }
      chunks.push(chunk);
    }
  } catch {
    if (!res.headersSent) {
      res.writeHead(timedOut ? 408 : 400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: timedOut ? "Request Body Timeout (15s)" : "Request stream error" }));
    }
    return { ok: false };
  } finally {
    clearTimeout(bodyTimer);
  }
  const rawStr = Buffer.concat(chunks, totalBytes).toString("utf8").trim();
  if (!rawStr) {
    if (allowEmpty) return { ok: true, body: {} };
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Invalid JSON" }));
    return { ok: false };
  }
  try {
    return { ok: true, body: JSON.parse(rawStr) };
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: false, error: "Invalid JSON" }));
    return { ok: false };
  }
}

export function atomicWriteJsonWithRetry(destPath, dataObj, mode = 0o600) {
  const content = JSON.stringify(dataObj, null, 2);
  const tmp = `${destPath}.tmp-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  try {
    fs.writeFileSync(tmp, content, { encoding: "utf8", mode });
    try {
      fs.renameSync(tmp, destPath);
      return;
    } catch (err) {
      if (err && (err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES")) {
        // Non-blocking fallback without CPU busy-wait spin loops
        try { fs.chmodSync(destPath, 0o666); } catch {}
        try {
          fs.renameSync(tmp, destPath);
          return;
        } catch {
          fs.copyFileSync(tmp, destPath);
          try { fs.chmodSync(destPath, mode); } catch {}
          try { fs.unlinkSync(tmp); } catch {}
          return;
        }
      }
      throw err;
    }
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

export function getUpdateStatus(version = "3.0.0", repoUrl = "https://github.com/xlhwkx/gemini-local-master-hub") {
  return {
    current: version, latest: version, updateAvailable: false, disabled: true,
    reason: "self_hosted_private_fork", releaseUrl: repoUrl, releaseNotes: "",
    publishedAt: null, source: "local", installType: "private-self-hosted",
    simulated: false, shouldPrompt: false, disableUpdateCheck: true, checkedAt: null
  };
}

export function collapseTextBlocks(result) {
  if (!Array.isArray(result?.content)) return;
  let textCount = 0;
  for (const b of result.content) if (b?.type === "text" && typeof b.text === "string") textCount++;
  if (textCount <= 1) return;
  const parts = [];
  const others = [];
  for (const b of result.content) {
    if (b?.type === "text" && typeof b.text === "string") { if (b.text.length > 0) parts.push(b.text); }
    else if (b) others.push(b);
  }
  result.content = [...(parts.length ? [{ type: "text", text: parts.join("\n\n") }] : []), ...others];
}

export function injectSharedMemoryNote(result, syncNote) {
  if (!syncNote || !Array.isArray(result?.content)) return;
  const firstIdx = result.content.findIndex((b) => b?.type === "text" && typeof b.text === "string");
  if (firstIdx < 0) {
    result.content = [...result.content, { type: "text", text: syncNote }];
    return;
  }
  const txt = result.content[firstIdx].text;
  const trimmed = txt.trim();
  let mergedText = `${txt}\n\n${syncNote}`;
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        mergedText = JSON.stringify({ ...obj, _sharedMemorySync: syncNote });
      }
    } catch {}
  } else if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    mergedText = null;
  }
  result.content = mergedText !== null
    ? result.content.map((b, idx) => (idx === firstIdx ? { ...b, text: mergedText } : b))
    : [...result.content, { type: "text", text: syncNote }];
}

export function resolveSpecToolGroups(cfg, requestPolicyOverrides, reqGroupsRaw) {
  const specOverrides = { ...requestPolicyOverrides };
  const globalSpecGroups = normalizeToolGroups(cfg?.enabledToolGroups);
  let baseAllowed = globalSpecGroups;
  if (requestPolicyOverrides.enabledToolGroups !== undefined) {
    const gBase = globalSpecGroups !== null ? globalSpecGroups : ALL_TOOL_GROUP_NAMES;
    const clientSpecGroups = normalizeToolGroups(requestPolicyOverrides.enabledToolGroups);
    baseAllowed = clientSpecGroups ? clientSpecGroups.filter((g) => gBase.includes(g)) : [];
  }
  let emptyIntersection = Array.isArray(baseAllowed) && baseAllowed.length === 0;
  if (!emptyIntersection && reqGroupsRaw && reqGroupsRaw.trim()) {
    const requested = normalizeToolGroups(reqGroupsRaw.split(","));
    if (!requested || requested.length === 0) emptyIntersection = true;
    else if (baseAllowed !== null) {
      const inter = requested.filter((g) => baseAllowed.includes(g));
      if (!inter.length) emptyIntersection = true;
      else specOverrides.enabledToolGroups = inter;
    } else specOverrides.enabledToolGroups = requested;
  }
  return { specOverrides, emptyIntersection };
}

export function getClientsStateFromConfig(cfg, resourceLocker) {
  const raw = (cfg?.clientPaths && typeof cfg.clientPaths === "object") ? cfg.clientPaths : {};
  return {
    clients: Object.entries(raw).map(([id, entry]) => ({
      id,
      readOnlyMode: Boolean(typeof entry === "object" && entry?.readOnlyMode),
      disableShell: Boolean(typeof entry === "object" && entry?.disableShell),
      securityProfile: (typeof entry === "object" && entry?.securityProfile) || null,
      pauseWrites: Boolean(typeof entry === "object" && entry?.pauseWrites),
      enabledToolGroups: (typeof entry === "object" && Array.isArray(entry?.enabledToolGroups)) ? entry.enabledToolGroups : null
    })),
    activeLocks: resourceLocker.getLocks()
  };
}

export function createConfigStore({
  dataDir,
  configPath = path.join(dataDir, "config.json"),
  userHome = process.env.USERPROFILE || process.env.HOME || os.homedir() || "",
  localAppData = process.env.LOCALAPPDATA || path.join(userHome, "AppData", "Local"),
  onConfigChanged = null,
  onPauseWritesEnabled = null
}) {
  function loadOrCreateConfig() {
    if (fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, "");
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("Root value must be a JSON object.");
        }
        return parsed;
      } catch (err) {
        console.error(`[hub] Failed to parse config file "${configPath}": ${err?.message || err}`);
        console.error(`[hub] Fix the JSON syntax error in "${configPath}" or restore a backup before restarting.`);
        process.exit(1);
      }
    }
    const cfg = {
      host: "127.0.0.1",
      port: 28790,
      adminPort: 28791,
      disableAdminConsole: false,
      secretPath: `/mcp-${crypto.randomBytes(16).toString("hex")}`,
      bearerToken: crypto.randomBytes(24).toString("hex"),
      requireBearerHeader: false,
      authMode: "legacy",
      secretShield: true,
      sensitivePathGuard: true,
      readOnlyMode: false,
      disableShell: false,
      allowAllPaths: false,
      allowedRoots: [userHome || process.cwd()],
      defaultWorkspaceDir: userHome || process.cwd(),
      defaultCwd: userHome || process.cwd(),
      tunnelMode: "",
      publicDomain: "",
      tunnelName: "gemini-hub",
      agyPath: path.join(localAppData, "agy", "bin", "agy.exe"),
      agyStandardModel: "",
      agyHeavyModel: "",
      geminiCliPath: "gemini.cmd",
      geminiCliAuthMode: "auto",
      geminiCliDefaultModel: "",
      agents: {},
      cuaDriverPath: path.join(localAppData, "Programs", "Cua", "cua-driver", "bin", "cua-driver.exe"),
      chromeDevtoolsBrowserUrl: "auto",
      safeCleanupScript: "",
      disableUpdateCheck: true,
      maxOutputChars: 32000
    };
    fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), { encoding: "utf8", mode: 0o600 });
    return cfg;
  }

  let config = loadOrCreateConfig();
  let lastConfigMtimeMs = 0;
  let lastConfigStatCheckMs = 0;
  let policyEpoch = 1;
  try { lastConfigMtimeMs = fs.statSync(configPath).mtimeMs; } catch {}

  let cachedSensitiveCfgRef = null;
  let cachedSensitiveMatcher = null;

  function readFreshConfigSafe() {
    try {
      if (fs.existsSync(configPath)) {
        return JSON.parse(fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, ""));
      }
    } catch {}
    return config;
  }

  function syncConfigFromDiskIfChanged() {
    const now = Date.now();
    if (now - lastConfigStatCheckMs < 2000) return config;
    lastConfigStatCheckMs = now;
    try {
      const st = fs.statSync(configPath);
      if (st.mtimeMs !== lastConfigMtimeMs) {
        const fresh = JSON.parse(fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, ""));
        if (!fresh || typeof fresh !== "object" || Array.isArray(fresh)) return config;
        const prevCfg = config;
        config = fresh;
        lastConfigMtimeMs = st.mtimeMs;
        policyEpoch += 1;
        if (typeof onConfigChanged === "function") {
          onConfigChanged(config, prevCfg);
        }
      }
    } catch {}
    return config;
  }

  function updateConfigLive(patch = {}) {
    const prevCfg = config;
    const prevPause = Boolean(config.pauseWrites);
    const currentOnDisk = readFreshConfigSafe();
    const merged = { ...currentOnDisk, ...patch };
    atomicWriteJsonWithRetry(configPath, merged, 0o600);
    config = merged;
    policyEpoch += 1;
    try { lastConfigMtimeMs = fs.statSync(configPath).mtimeMs; } catch {}
    if (!prevPause && Boolean(config.pauseWrites) && typeof onPauseWritesEnabled === "function") {
      onPauseWritesEnabled(config);
    }
    if (typeof onConfigChanged === "function" && BRIDGE_CONFIG_KEYS.some((k) => Object.prototype.hasOwnProperty.call(patch, k))) {
      onConfigChanged(config, prevCfg);
    }
    return config;
  }

  function getMemoryPaths() {
    const homeDir = process.env.USERPROFILE || process.env.HOME || userHome || "";
    const defaultMemDir = path.join(homeDir, ".gemini", "config", "plugins", "agy-memory", "memory");
    const memoryPath = config.memoryFilePath || path.join(defaultMemDir, "MEMORY.md");
    const sidecarPath = path.join(path.dirname(memoryPath), "MEMORY.gemini.md");
    const handoffPath = path.join(path.dirname(memoryPath), "MEMORY.handoff.md");
    return { memoryPath, sidecarPath, handoffPath };
  }

  function getDefaultWorkspace() {
    return config.defaultWorkspaceDir || (config.allowedRoots?.[0]) || userHome || process.cwd();
  }

  function getDefaultCwd() {
    return config.defaultCwd || getDefaultWorkspace();
  }

  function getEffectiveDefaultWorkspace(callStore = null) {
    syncConfigFromDiskIfChanged();
    if (Array.isArray(callStore?.allowedRoots)) {
      return callStore.allowedRoots.length > 0 ? callStore.allowedRoots[0] : "";
    }
    return getDefaultWorkspace();
  }

  function getEffectiveDefaultCwd(callStore = null) {
    syncConfigFromDiskIfChanged();
    if (Array.isArray(callStore?.allowedRoots)) {
      return callStore.allowedRoots.length > 0 ? callStore.allowedRoots[0] : "";
    }
    return getDefaultCwd();
  }

  function resolvePathSafe(targetPath, callStore = null) {
    syncConfigFromDiskIfChanged();
    const hasClientRoots = Array.isArray(callStore?.allowedRoots);
    return resolvePathWithSecurity(targetPath, {
      allowAllPaths: hasClientRoots ? false : Boolean(config.allowAllPaths),
      allowedRoots: hasClientRoots ? callStore.allowedRoots : (Array.isArray(config.allowedRoots) ? config.allowedRoots : []),
      sensitivePathGuard: config.sensitivePathGuard !== false,
      userHome,
      dataDir,
      blockedPaths: Array.isArray(config.blockedPaths) ? config.blockedPaths : [],
      allowedSensitivePaths: Array.isArray(config.allowedSensitivePaths) ? config.allowedSensitivePaths : []
    });
  }

  function assertPathNotSensitiveSafe(targetPath) {
    syncConfigFromDiskIfChanged();
    return resolvePathWithSecurity(targetPath, {
      allowAllPaths: true,
      allowedRoots: [],
      sensitivePathGuard: config.sensitivePathGuard !== false,
      userHome,
      dataDir,
      blockedPaths: Array.isArray(config.blockedPaths) ? config.blockedPaths : [],
      allowedSensitivePaths: Array.isArray(config.allowedSensitivePaths) ? config.allowedSensitivePaths : []
    });
  }

  function isSensitivePathSafe(targetPath) {
    if (config.sensitivePathGuard === false) return false;
    if (cachedSensitiveCfgRef !== config || !cachedSensitiveMatcher) {
      cachedSensitiveCfgRef = config;
      cachedSensitiveMatcher = compileSensitivePathMatcher({
        userHome,
        dataDir,
        blockedPaths: Array.isArray(config.blockedPaths) ? config.blockedPaths : [],
        allowedSensitivePaths: Array.isArray(config.allowedSensitivePaths) ? config.allowedSensitivePaths : []
      });
    }
    if (cachedSensitiveMatcher(targetPath).blocked) return true;
    const raw = String(targetPath || "");
    let needsDeepCheck = IS_WIN && (/~\d+(?:[\\/.]|$)/.test(raw) || /^[\\/]{2}[?.][\\/]/.test(raw));
    if (!needsDeepCheck && raw) {
      try {
        if (fs.lstatSync(raw).isSymbolicLink()) needsDeepCheck = true;
      } catch {}
    }
    if (needsDeepCheck) {
      try {
        assertPathNotSensitiveSafe(raw);
      } catch {
        return true;
      }
    }
    return false;
  }

  function checkSensitiveParentSafe(targetDir) {
    if (config.sensitivePathGuard === false) return { blocked: false, reason: null };
    return checkContainsSensitivePath(targetDir, {
      userHome,
      dataDir,
      blockedPaths: Array.isArray(config.blockedPaths) ? config.blockedPaths : [],
      allowedSensitivePaths: Array.isArray(config.allowedSensitivePaths) ? config.allowedSensitivePaths : []
    });
  }

  function validateAllowedRootsList(roots) {
    if (!Array.isArray(roots)) {
      return { ok: false, error: "allowedRoots must be an array of absolute paths or null" };
    }
    if (roots.length === 0) return { ok: true, cleaned: [] };
    const cleaned = [];
    for (const item of roots) {
      if (typeof item !== "string" || !item.trim()) {
        return { ok: false, error: "allowedRoots entries must be non-empty strings" };
      }
      const trimmed = item.trim();
      if (!path.isAbsolute(trimmed)) {
        return { ok: false, error: `allowedRoots entry must be an absolute path: "${trimmed}"` };
      }
      if (!cleaned.includes(trimmed)) cleaned.push(trimmed);
    }
    return { ok: true, cleaned };
  }

  function getClientPermissions() {
    syncConfigFromDiskIfChanged();
    const raw = (config.clientPaths && typeof config.clientPaths === "object") ? config.clientPaths : {};
    const now = Date.now();
    const clients = Object.entries(raw).map(([id, entry]) => {
      const isObj = typeof entry === "object" && entry !== null;
      const expMs = isObj && entry.expiresAt ? Date.parse(entry.expiresAt) : NaN;
      const expired = Number.isFinite(expMs) && expMs <= now;
      const inferredProfile = (isObj && entry.securityProfile)
        || (isObj && entry.readOnlyMode ? "readonly" : (isObj && entry.disableShell ? "standard" : "power"));
      return {
        id,
        securityProfile: inferredProfile,
        pauseWrites: Boolean(isObj && entry.pauseWrites),
        readOnlyMode: Boolean(isObj && entry.readOnlyMode),
        disableShell: Boolean(isObj && entry.disableShell),
        enabledToolGroups: (isObj && Array.isArray(entry.enabledToolGroups)) ? entry.enabledToolGroups : null,
        enabledTools: (isObj && Array.isArray(entry.enabledTools)) ? entry.enabledTools : null,
        allowedRoots: (isObj && Array.isArray(entry.allowedRoots)) ? entry.allowedRoots : null,
        expiresAt: (isObj && entry.expiresAt) || null,
        expired,
        policyEpoch: (isObj && Number(entry.policyEpoch)) || 1
      };
    });
    return {
      clients,
      toolGroups: TOOL_GROUPS,
      allToolsCount: Object.values(TOOL_GROUPS).reduce((a, b) => a + b.length, 0),
      globalDefaults: {
        securityProfile: config.securityProfile || "power",
        allowAllPaths: Boolean(config.allowAllPaths),
        allowedRoots: Array.isArray(config.allowedRoots) ? config.allowedRoots : [],
        pauseWrites: Boolean(config.pauseWrites),
        enabledToolGroups: normalizeToolGroups(config.enabledToolGroups) || ALL_TOOL_GROUP_NAMES
      }
    };
  }

  function saveClientPermission(clientId, patch = {}) {
    syncConfigFromDiskIfChanged();
    const id = String(clientId || "").trim();
    const raw = (config.clientPaths && typeof config.clientPaths === "object") ? { ...config.clientPaths } : {};
    if (!id || !Object.prototype.hasOwnProperty.call(raw, id)) {
      return { ok: false, error: `Unknown client "${id}"` };
    }
    const cur = raw[id];
    const baseObj = typeof cur === "string" ? { path: cur } : { ...(cur || {}) };
    const prevProfile = String(
      baseObj.securityProfile
        || (baseObj.readOnlyMode ? "readonly" : (baseObj.disableShell ? "standard" : "power"))
    ).trim().toLowerCase();
    const wasReadonly = prevProfile === "readonly";
    const wasStandard = prevProfile === "standard";
    if (patch.pauseWrites !== undefined) baseObj.pauseWrites = Boolean(patch.pauseWrites);
    if (patch.readOnlyMode !== undefined) baseObj.readOnlyMode = Boolean(patch.readOnlyMode);
    if (patch.disableShell !== undefined) baseObj.disableShell = Boolean(patch.disableShell);
    if (patch.securityProfile !== undefined) {
      const sp = String(patch.securityProfile || "power").trim().toLowerCase();
      if (!["power", "standard", "readonly"].includes(sp)) {
        return { ok: false, error: `Invalid securityProfile "${sp}"` };
      }
      baseObj.securityProfile = sp;
      if (sp === "readonly") {
        baseObj.readOnlyMode = true;
        baseObj.disableShell = true;
      } else if (sp === "standard") {
        if (wasReadonly && patch.readOnlyMode === undefined) baseObj.readOnlyMode = false;
        if ((!wasStandard || baseObj.disableShell === undefined) && patch.disableShell === undefined) baseObj.disableShell = true;
      } else {
        if (wasReadonly && patch.readOnlyMode === undefined) baseObj.readOnlyMode = false;
        if ((wasReadonly || wasStandard) && patch.disableShell === undefined) baseObj.disableShell = false;
      }
    }
    if (patch.enabledToolGroups !== undefined) {
      if (patch.enabledToolGroups === null) delete baseObj.enabledToolGroups;
      else if (Array.isArray(patch.enabledToolGroups)) {
        const valid = [...new Set(patch.enabledToolGroups.map((g) => String(g || "").trim().toLowerCase()).filter((g) => ALL_TOOL_GROUP_NAMES.includes(g)))];
        if (valid.length >= ALL_TOOL_GROUP_NAMES.length) delete baseObj.enabledToolGroups;
        else if (valid.length === 0) baseObj.enabledToolGroups = ["none"];
        else baseObj.enabledToolGroups = valid;
      }
    }
    if (patch.enabledTools !== undefined) {
      if (patch.enabledTools === null) delete baseObj.enabledTools;
      else if (Array.isArray(patch.enabledTools)) {
        const allValid = new Set(Object.values(TOOL_GROUPS).flat());
        const clean = [...new Set(patch.enabledTools.map((t) => String(t || "").trim()).filter((t) => allValid.has(t) || /^mcp_ext_[a-zA-Z0-9_-]+$/.test(t)))];
        const hasExt = clean.some((t) => t.startsWith("mcp_ext_"));
        if (!hasExt && clean.length >= allValid.size) delete baseObj.enabledTools;
        else baseObj.enabledTools = clean;
      }
    }
    if (patch.allowedRoots !== undefined) {
      if (patch.allowedRoots === null) {
        delete baseObj.allowedRoots;
      } else {
        const check = validateAllowedRootsList(patch.allowedRoots);
        if (!check.ok) return check;
        baseObj.allowedRoots = check.cleaned;
      }
    }
    if (patch.expiresAt !== undefined) {
      if (!patch.expiresAt) delete baseObj.expiresAt;
      else {
        const ms = Date.parse(String(patch.expiresAt));
        if (!Number.isFinite(ms)) return { ok: false, error: "Invalid expiresAt timestamp" };
        baseObj.expiresAt = new Date(ms).toISOString();
      }
    }
    baseObj.policyEpoch = (Number(baseObj.policyEpoch) || 1) + 1;
    raw[id] = baseObj;
    updateConfigLive({ clientPaths: raw });
    return {
      ok: true,
      clientId: id,
      securityProfile: baseObj.securityProfile || "power",
      pauseWrites: Boolean(baseObj.pauseWrites),
      policyEpoch: baseObj.policyEpoch
    };
  }

  function createClientPath(clientId, opts = {}) {
    syncConfigFromDiskIfChanged();
    const id = String(clientId || "").trim();
    const reserved = new Set(["__proto__", "prototype", "constructor", "local", "stdio", "legacy"]);
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(id) || reserved.has(id.toLowerCase())) {
      return { ok: false, error: "Invalid clientId (use 1-32 letters, digits, '-' or '_')" };
    }
    const raw = (config.clientPaths && typeof config.clientPaths === "object") ? { ...config.clientPaths } : {};
    if (Object.prototype.hasOwnProperty.call(raw, id)) {
      return { ok: false, error: `Client "${id}" already exists` };
    }
    const sp = String(opts.securityProfile || "standard").trim().toLowerCase();
    if (!["power", "standard", "readonly"].includes(sp)) {
      return { ok: false, error: `Invalid securityProfile "${sp}"` };
    }
    const secretPath = `/mcp-${id.toLowerCase()}-${crypto.randomBytes(12).toString("hex")}`;
    const entry = {
      path: secretPath,
      securityProfile: sp,
      readOnlyMode: sp === "readonly" ? true : Boolean(opts.readOnlyMode),
      disableShell: sp === "readonly" ? true : (sp === "standard" ? (opts.disableShell === undefined ? true : Boolean(opts.disableShell)) : Boolean(opts.disableShell)),
      pauseWrites: Boolean(opts.pauseWrites),
      policyEpoch: 1
    };
    if (opts.allowedRoots !== undefined && opts.allowedRoots !== null) {
      const check = validateAllowedRootsList(opts.allowedRoots);
      if (!check.ok) return check;
      entry.allowedRoots = check.cleaned;
    }
    raw[id] = entry;
    updateConfigLive({ clientPaths: raw });
    return { ok: true, clientId: id, securityProfile: sp, secretPath, masked: maskSecretPath(secretPath) };
  }

  function deleteClientPath(clientId) {
    syncConfigFromDiskIfChanged();
    const id = String(clientId || "").trim();
    const raw = (config.clientPaths && typeof config.clientPaths === "object") ? { ...config.clientPaths } : {};
    if (!id || !Object.prototype.hasOwnProperty.call(raw, id)) {
      return { ok: false, error: `Unknown client "${id}"` };
    }
    delete raw[id];
    updateConfigLive({ clientPaths: raw });
    return { ok: true, clientId: id };
  }

  function rotateSecretPath() {
    const prevSecretPath = config.secretPath;
    const nextSecretPath = `/mcp-${crypto.randomBytes(16).toString("hex")}`;
    const patch = { secretPath: nextSecretPath };
    if (config.clientPaths && typeof config.clientPaths === "object" && config.clientPaths.gemini) {
      const curGemini = config.clientPaths.gemini;
      const curGeminiPath = typeof curGemini === "string" ? curGemini : curGemini?.path;
      if (curGeminiPath === prevSecretPath) {
        patch.clientPaths = {
          ...config.clientPaths,
          gemini: typeof curGemini === "string" ? nextSecretPath : { ...curGemini, path: nextSecretPath }
        };
      }
    }
    updateConfigLive(patch);
    const urlFile = path.join(dataDir, "current-public-url.txt");
    if (fs.existsSync(urlFile)) {
      try {
        const oldUrl = fs.readFileSync(urlFile, "utf8").trim();
        if (oldUrl) {
          const origin = new URL(oldUrl).origin;
          fs.writeFileSync(urlFile, `${origin}${nextSecretPath}`, "utf8");
        }
      } catch {}
    }
    return { secretPath: nextSecretPath, masked: maskSecretPath(nextSecretPath) };
  }

  return {
    getConfig: () => config,
    getPolicyEpoch: () => policyEpoch,
    bumpPolicyEpoch: () => { policyEpoch += 1; return policyEpoch; },
    readFreshConfigSafe,
    syncConfigFromDiskIfChanged,
    updateConfigLive,
    getMemoryPaths,
    getDefaultWorkspace,
    getDefaultCwd,
    getEffectiveDefaultWorkspace,
    getEffectiveDefaultCwd,
    resolvePathSafe,
    assertPathNotSensitiveSafe,
    isSensitivePathSafe,
    checkSensitiveParentSafe,
    getClientPermissions,
    saveClientPermission,
    createClientPath,
    deleteClientPath,
    rotateSecretPath
  };
}
