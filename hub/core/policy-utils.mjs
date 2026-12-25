import fs from "node:fs";
import path from "node:path";

export function levenshteinDistance(a, b) {
  const s = String(a || "").toLowerCase();
  const t = String(b || "").toLowerCase();
  const m = s.length;
  const n = t.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  let cur = new Array(n + 1);
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}

export function suggestClosestTools(unknownName, validNames = [], limit = 3) {
  const target = String(unknownName || "").trim().toLowerCase();
  if (!target || target.length > 128 || !Array.isArray(validNames) || !validNames.length) return [];
  const scored = validNames.map((name) => {
    const low = name.toLowerCase();
    const dist = levenshteinDistance(target, low);
    const subBonus = low.includes(target) || target.includes(low) ? -2 : 0;
    return { name, score: dist + subBonus, dist };
  });
  const maxDist = Math.max(4, Math.ceil(target.length * 0.55));
  return scored
    .filter((x) => x.dist <= maxDist || x.score <= 2)
    .sort((a, b) => a.score - b.score || a.dist - b.dist)
    .slice(0, limit)
    .map((x) => x.name);
}

const TOOL_METRICS_CACHE = new Map();
const TOOL_METRICS_CACHE_MAX = 16;

export function computeToolMetrics({ dataDir, maxEntries = 2000 } = {}) {
  const cap = Number(maxEntries);
  if (!Number.isFinite(cap) || cap <= 0) {
    return { totalEvents: 0, tools: [] };
  }
  const jsonlPath = path.join(dataDir, "audit.jsonl");
  let st;
  try {
    st = fs.statSync(jsonlPath);
  } catch {
    return { totalEvents: 0, tools: [] };
  }

  const cacheKey = `${jsonlPath}|${Math.floor(cap)}`;
  const cached = TOOL_METRICS_CACHE.get(cacheKey);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    TOOL_METRICS_CACHE.delete(cacheKey);
    TOOL_METRICS_CACHE.set(cacheKey, cached);
    return cached.result;
  }

  let raw = "";
  try {
    const readBytes = Math.min(st.size, 2 * 1024 * 1024);
    const fd = fs.openSync(jsonlPath, "r");
    try {
      const buf = Buffer.alloc(readBytes);
      const bytesRead = fs.readSync(fd, buf, 0, readBytes, st.size - readBytes);
      raw = buf.subarray(0, bytesRead).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { totalEvents: 0, tools: [] };
  }

  const lines = raw.split(/\r?\n/).filter(Boolean).slice(-Math.floor(cap));
  const byTool = new Map();
  let totalEvents = 0;

  for (const line of lines) {
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (!rec?.tool) continue;
    totalEvents++;
    const name = String(rec.tool);
    if (!byTool.has(name)) {
      byTool.set(name, {
        tool: name,
        calls: 0,
        okCount: 0,
        errorCount: 0,
        blockedCount: 0,
        durations: [],
        lastCalledAt: null
      });
    }
    const stat = byTool.get(name);
    stat.calls++;
    if (rec.blockedBy) stat.blockedCount++;
    else if (rec.ok === false) stat.errorCount++;
    else stat.okCount++;
    if (typeof rec.durationMs === "number" && Number.isFinite(rec.durationMs) && rec.durationMs >= 0) {
      stat.durations.push(rec.durationMs);
    }
    if (rec.ts && (!stat.lastCalledAt || rec.ts > stat.lastCalledAt)) {
      stat.lastCalledAt = rec.ts;
    }
  }

  const tools = [...byTool.values()].map((s) => {
    const sorted = [...s.durations].sort((a, b) => a - b);
    const avgMs = sorted.length ? Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length) : 0;
    const p95Idx = sorted.length ? Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95)) : 0;
    const p95Ms = sorted.length ? sorted[p95Idx] : 0;
    const maxMs = sorted.length ? sorted[sorted.length - 1] : 0;
    const errorRate = s.calls > 0 ? Number((((s.errorCount + s.blockedCount) / s.calls) * 100).toFixed(1)) : 0;
    return {
      tool: s.tool,
      calls: s.calls,
      okCount: s.okCount,
      errorCount: s.errorCount,
      blockedCount: s.blockedCount,
      errorRate,
      avgMs,
      p95Ms,
      maxMs,
      lastCalledAt: s.lastCalledAt
    };
  }).sort((a, b) => b.calls - a.calls || b.p95Ms - a.p95Ms);

  const result = { totalEvents, tools };
  if (TOOL_METRICS_CACHE.size >= TOOL_METRICS_CACHE_MAX) {
    const oldest = TOOL_METRICS_CACHE.keys().next().value;
    if (oldest !== undefined) TOOL_METRICS_CACHE.delete(oldest);
  }
  TOOL_METRICS_CACHE.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, result });
  return result;
}

const RESTART_REQUIRED_KEYS = new Set([
  "port",
  "adminPort",
  "host",
  "tunnelMode",
  "disableAdminConsole"
]);

const VALID_ORIGIN_RE = /^(?:https?:\/\/(?:[a-z0-9.-]+|\[[0-9a-f:]+\])(?::\d+)?|(?:chrome|moz)-extension:\/\/[a-z0-9-]+)$/i;
const VALID_AUTH_MODES = new Set(["legacy", "oauth2", "dual"]);
const VALID_TUNNEL_MODES = new Set(["", "none", "local", "tailscale-funnel", "cloudflare-quick", "cloudflare-named", "ngrok"]);
const VALID_SECURITY_PROFILES = new Set(["power", "standard", "readonly"]);
const VALID_EXPOSURE_MODES = new Set(["", "cqrs", "progressive", "full"]);
const VALID_AUTO_OPEN_STUDIO = new Set(["", "on-client", "on-activity", "on-start", "off"]);
const VALID_STUDIO_WINDOW_MODE = new Set(["", "app", "browser"]);
const VALID_MCP_TRANSPORTS = new Set(["stdio", "streamable-http"]);
const VALID_MCP_MODES = new Set(["direct", "catalog"]);
const BOOLEAN_POLICY_KEYS = [
  "readOnlyMode",
  "disableShell",
  "pauseWrites",
  "secretShield",
  "sensitivePathGuard",
  "allowAllPaths",
  "strictBuiltInPaths",
  "allowBuiltInMcpScan",
  "requireBearerHeader",
  "disableUpdateCheck",
  "sharedMemorySync",
  "desktopNotifications"
];

function isValidCorsOriginString(raw) {
  const s = String(raw || "").trim();
  if (!s || s === "*" || !VALID_ORIGIN_RE.test(s)) return false;
  if (/^(?:chrome|moz)-extension:\/\//i.test(s)) return true;
  try {
    const u = new URL(s);
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (!u.hostname || u.hostname === "." || u.hostname.includes("..")) return false;
    return u.origin.toLowerCase() === s.toLowerCase();
  } catch {
    return false;
  }
}

function isValidHttpUrlString(raw) {
  if (typeof raw !== "string" || !raw.trim()) return false;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (!u.hostname || u.hostname === "." || u.hostname.includes("..")) return false;
    return true;
  } catch {
    return false;
  }
}

function validateCaseInsensitiveUniqueRecord(obj, label, errors, { checkHeaderChars = false } = {}) {
  const seenUpper = new Map();
  for (const [k, v] of Object.entries(obj)) {
    const upper = String(k).toUpperCase();
    if (seenUpper.has(upper)) {
      errors.push(`${label} contains case-insensitive duplicate keys: "${seenUpper.get(upper)}" and "${k}". Keep only one key.`);
    } else {
      seenUpper.set(upper, k);
    }
    if (checkHeaderChars) {
      if (!k || /[\r\n:]/.test(k)) {
        errors.push(`${label} contains invalid header name "${k}".`);
      } else if (v !== undefined && v !== null && (typeof v === "object" || /[\r\n]/.test(String(v)))) {
        errors.push(`${label}["${k}"] must be a single-line primitive header value.`);
      }
    }
  }
}

export function validatePolicyPatch(patch = {}, currentConfig = {}) {
  const errors = [];
  const restartRequired = [];

  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, errors: ["Policy patch must be a plain object."], restartRequired: [] };
  }

  if (Object.prototype.hasOwnProperty.call(patch, "secretPath")) {
    const rawSp = patch.secretPath;
    const sp = typeof rawSp === "string" ? rawSp.trim() : "";
    if (
      typeof rawSp !== "string" ||
      !sp.startsWith("/") ||
      sp.length < 10 ||
      sp === "/mcp" ||
      sp === "/health" ||
      !/^\/[a-zA-Z0-9._~/-]+$/.test(sp) ||
      sp.includes("..") ||
      /^\/+$/.test(sp)
    ) {
      errors.push("Unsafe secretPath: must be a clean URL path starting with '/', at least 10 characters, and without whitespace, '..', '?', or '#'.");
    }
  }

  if (Object.prototype.hasOwnProperty.call(patch, "authMode")) {
    const m = typeof patch.authMode === "string" ? patch.authMode.trim().toLowerCase() : "";
    if (!VALID_AUTH_MODES.has(m)) {
      errors.push(`Invalid authMode "${String(patch.authMode)}": must be one of legacy, oauth2, dual.`);
    }
  }

  if (Object.prototype.hasOwnProperty.call(patch, "tunnelMode")) {
    const tm = typeof patch.tunnelMode === "string" ? patch.tunnelMode.trim().toLowerCase() : "__invalid__";
    if (!VALID_TUNNEL_MODES.has(tm)) {
      errors.push(`Invalid tunnelMode "${String(patch.tunnelMode)}": must be one of "", none, local, tailscale-funnel, cloudflare-quick, cloudflare-named, ngrok.`);
    }
  }

  if (Object.prototype.hasOwnProperty.call(patch, "securityProfile")) {
    const sp = typeof patch.securityProfile === "string" ? patch.securityProfile.trim().toLowerCase() : "";
    if (!VALID_SECURITY_PROFILES.has(sp)) {
      errors.push(`Invalid securityProfile "${String(patch.securityProfile)}": must be one of power, standard, readonly.`);
    }
  }

  if (Object.prototype.hasOwnProperty.call(patch, "exposureMode")) {
    const em = typeof patch.exposureMode === "string" ? patch.exposureMode.trim().toLowerCase() : "__invalid__";
    if (!VALID_EXPOSURE_MODES.has(em)) {
      errors.push(`Invalid exposureMode "${String(patch.exposureMode)}": must be one of cqrs, progressive, full.`);
    }
  }

  if (Object.prototype.hasOwnProperty.call(patch, "autoOpenStudio")) {
    const v = typeof patch.autoOpenStudio === "string" ? patch.autoOpenStudio.trim().toLowerCase() : "__invalid__";
    if (!VALID_AUTO_OPEN_STUDIO.has(v)) {
      errors.push(`Invalid autoOpenStudio "${String(patch.autoOpenStudio)}": must be one of on-client, on-activity, on-start, off.`);
    }
  }

  if (Object.prototype.hasOwnProperty.call(patch, "studioWindowMode")) {
    const v = typeof patch.studioWindowMode === "string" ? patch.studioWindowMode.trim().toLowerCase() : "__invalid__";
    if (!VALID_STUDIO_WINDOW_MODE.has(v)) {
      errors.push(`Invalid studioWindowMode "${String(patch.studioWindowMode)}": must be "app" or "browser".`);
    }
  }

  if (Object.prototype.hasOwnProperty.call(patch, "visionProxyUrl")) {
    if (typeof patch.visionProxyUrl !== "string") {
      errors.push("visionProxyUrl must be a string.");
    } else if (patch.visionProxyUrl.trim() && !isValidHttpUrlString(patch.visionProxyUrl)) {
      errors.push("visionProxyUrl must be a valid http:// or https:// URL.");
    }
  }

  for (const bk of BOOLEAN_POLICY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(patch, bk) && typeof patch[bk] !== "boolean") {
      errors.push(`${bk} must be a boolean.`);
    }
  }

  const nextAuthMode = Object.prototype.hasOwnProperty.call(patch, "authMode")
    ? String(patch.authMode || "").trim().toLowerCase()
    : String(currentConfig.authMode || "legacy").trim().toLowerCase();
  const nextSecretPath = Object.prototype.hasOwnProperty.call(patch, "secretPath")
    ? String(patch.secretPath || "").trim()
    : String(currentConfig.secretPath || "").trim();
  if (nextAuthMode !== "oauth2" && (!nextSecretPath || nextSecretPath === "/" || nextSecretPath.length < 8)) {
    errors.push("Refusing reload: legacy authMode requires a non-trivial secretPath (>= 8 chars) to prevent unauthenticated exposure.");
  }

  if (Object.prototype.hasOwnProperty.call(patch, "allowedRoots")) {
    if (!Array.isArray(patch.allowedRoots)) {
      errors.push("allowedRoots must be an array of non-empty directory path strings.");
    } else {
      for (const root of patch.allowedRoots) {
        if (typeof root !== "string" || !root.trim()) {
          errors.push("allowedRoots entries must be non-empty strings.");
          break;
        }
      }
    }
  }

  if (Object.prototype.hasOwnProperty.call(patch, "enabledToolGroups") && patch.enabledToolGroups !== null) {
    if (!Array.isArray(patch.enabledToolGroups) || patch.enabledToolGroups.some((g) => typeof g !== "string" || !g.trim())) {
      errors.push("enabledToolGroups must be null or an array of non-empty group names.");
    }
  }

  if (Object.prototype.hasOwnProperty.call(patch, "externalMcpServers") && patch.externalMcpServers !== null) {
    if (typeof patch.externalMcpServers !== "object" || Array.isArray(patch.externalMcpServers)) {
      errors.push("externalMcpServers must be an object mapping server IDs to configurations.");
    } else {
      for (const [id, srv] of Object.entries(patch.externalMcpServers)) {
        if (!srv || typeof srv !== "object" || Array.isArray(srv)) {
          errors.push(`externalMcpServers["${id}"] must be an object with a non-empty string "command" (stdio) or valid http(s) "url" (streamable-http).`);
          continue;
        }
        const rawTransport = srv.transport !== undefined
          ? (typeof srv.transport === "string" ? srv.transport.trim().toLowerCase() : "__invalid__")
          : "";
        if (rawTransport && !VALID_MCP_TRANSPORTS.has(rawTransport)) {
          errors.push(`externalMcpServers["${id}"].transport must be "stdio" or "streamable-http".`);
          continue;
        }

        const hasCommand = typeof srv.command === "string" && srv.command.trim().length > 0;
        const hasUrl = typeof srv.url === "string" && srv.url.trim().length > 0;
        const effectiveTransport = rawTransport || (hasUrl && !hasCommand ? "streamable-http" : "stdio");

        if (effectiveTransport === "streamable-http") {
          if (!isValidHttpUrlString(srv.url)) {
            errors.push(`externalMcpServers["${id}"].url must be a valid http:// or https:// URL for streamable-http transport.`);
            continue;
          }
        } else if (!hasCommand) {
          errors.push(`externalMcpServers["${id}"] must be an object with a non-empty string "command" (stdio) or valid http(s) "url" (streamable-http).`);
          continue;
        }

        if (srv.args !== undefined && (!Array.isArray(srv.args) || srv.args.some((a) => typeof a !== "string"))) {
          errors.push(`externalMcpServers["${id}"].args must be an array of strings.`);
        }
        if (srv.env !== undefined && (!srv.env || typeof srv.env !== "object" || Array.isArray(srv.env))) {
          errors.push(`externalMcpServers["${id}"].env must be a plain key-value object.`);
        } else if (srv.env && typeof srv.env === "object") {
          validateCaseInsensitiveUniqueRecord(srv.env, `externalMcpServers["${id}"].env`, errors);
        }
        if (srv.headers !== undefined && (!srv.headers || typeof srv.headers !== "object" || Array.isArray(srv.headers))) {
          errors.push(`externalMcpServers["${id}"].headers must be a plain key-value object.`);
        } else if (srv.headers && typeof srv.headers === "object") {
          validateCaseInsensitiveUniqueRecord(srv.headers, `externalMcpServers["${id}"].headers`, errors, { checkHeaderChars: true });
        }
        if (srv.toolPrefix !== undefined && typeof srv.toolPrefix !== "string") {
          errors.push(`externalMcpServers["${id}"].toolPrefix must be a string.`);
        }
        if (srv.stripPrefix !== undefined && typeof srv.stripPrefix !== "boolean") {
          errors.push(`externalMcpServers["${id}"].stripPrefix must be a boolean.`);
        }
        if (srv.toolAllowlist !== undefined && (!Array.isArray(srv.toolAllowlist) || srv.toolAllowlist.some((x) => typeof x !== "string" || !x.trim()))) {
          errors.push(`externalMcpServers["${id}"].toolAllowlist must be an array of non-empty strings.`);
        }
        if (srv.diskCachePath !== undefined && typeof srv.diskCachePath !== "string") {
          errors.push(`externalMcpServers["${id}"].diskCachePath must be a string.`);
        }
        if (srv.mode !== undefined && (typeof srv.mode !== "string" || !VALID_MCP_MODES.has(srv.mode))) {
          errors.push(`externalMcpServers["${id}"].mode must be "direct" or "catalog".`);
        }
        if (srv.enabled !== undefined && typeof srv.enabled !== "boolean") {
          errors.push(`externalMcpServers["${id}"].enabled must be a boolean.`);
        }
        if (srv.keepAlive !== undefined && typeof srv.keepAlive !== "boolean") {
          errors.push(`externalMcpServers["${id}"].keepAlive must be a boolean.`);
        }
      }
    }
  }

  if (Object.prototype.hasOwnProperty.call(patch, "allowedOrigins")) {
    if (!Array.isArray(patch.allowedOrigins)) {
      errors.push("allowedOrigins must be an array of explicit origin strings.");
    } else {
      for (const orig of patch.allowedOrigins) {
        const s = String(orig || "").trim();
        if (!isValidCorsOriginString(s)) {
          errors.push(`Invalid or wildcard CORS origin rejected: "${s}". Specify explicit http(s)/chrome-extension/moz-extension origins.`);
        }
      }
    }
  }

  for (const k of Object.keys(patch)) {
    if (RESTART_REQUIRED_KEYS.has(k) && patch[k] !== currentConfig[k]) {
      restartRequired.push(k);
    }
  }

  return { ok: errors.length === 0, errors, restartRequired };
}

export function matchAllowedCorsOrigin(originHeader, allowedOrigins = []) {
  if (!originHeader || !Array.isArray(allowedOrigins) || !allowedOrigins.length) return null;
  const reqOrigin = String(originHeader).trim();
  if (!isValidCorsOriginString(reqOrigin)) return null;
  for (const allowed of allowedOrigins) {
    if (String(allowed || "").trim().toLowerCase() === reqOrigin.toLowerCase()) {
      return reqOrigin;
    }
  }
  return null;
}

function appendVaryOrigin(res) {
  if (typeof res?.getHeader !== "function" || typeof res?.setHeader !== "function") return;
  const prev = res.getHeader("Vary");
  if (!prev) {
    res.setHeader("Vary", "Origin");
    return;
  }
  const parts = String(prev).split(",").map((p) => p.trim()).filter(Boolean);
  if (!parts.some((p) => p.toLowerCase() === "origin")) {
    res.setHeader("Vary", [...parts, "Origin"].join(", "));
  }
}

export function applyCorsHeaders(req, res, allowedOrigins = []) {
  if (req?.headers?.origin) appendVaryOrigin(res);
  const matched = matchAllowedCorsOrigin(req.headers?.origin, allowedOrigins);
  if (!matched) return false;
  res.setHeader("Access-Control-Allow-Origin", matched);
  appendVaryOrigin(res);
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID");
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
  res.setHeader("Access-Control-Max-Age", "600");
  return true;
}
