// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import { ALL_TOOL_GROUP_NAMES, CAPABILITY_MODULE_IDS } from "../tools/tool-groups.mjs";

export function levenshteinDistance(a = "", b = "") {
  const s = String(a);
  const t = String(b);
  if (s === t) return 0;
  if (!s.length) return t.length;
  if (!t.length) return s.length;
  const prev = new Array(t.length + 1);
  const curr = new Array(t.length + 1);
  for (let j = 0; j <= t.length; j++) prev[j] = j;
  for (let i = 1; i <= s.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= t.length; j++) prev[j] = curr[j];
  }
  return prev[t.length];
}

export function suggestClosestTools(unknownName, candidates = [], maxSuggestions = 3) {
  const needle = String(unknownName || "").trim().toLowerCase();
  if (!needle) return [];
  const scored = [];
  for (const cand of candidates) {
    const c = String(cand || "");
    const lower = c.toLowerCase();
    const dist = levenshteinDistance(needle, lower);
    const substrBonus = (lower.includes(needle) || needle.includes(lower)) ? -2 : 0;
    if (dist <= Math.max(4, Math.ceil(needle.length * 0.45)) || substrBonus < 0) {
      scored.push({ name: c, score: dist + substrBonus });
    }
  }
  scored.sort((x, y) => x.score - y.score || x.name.localeCompare(y.name));
  return scored.slice(0, maxSuggestions).map((x) => x.name);
}

export function matchAllowedCorsOrigin(originHeader, allowedOrigins = []) {
  const origin = String(originHeader || "").trim();
  if (!origin || !Array.isArray(allowedOrigins) || allowedOrigins.length === 0) return null;
  for (const rule of allowedOrigins) {
    const clean = String(rule || "").trim();
    if (!clean || clean === "*") continue;
    if (clean.toLowerCase() === origin.toLowerCase()) return origin;
  }
  return null;
}

export function applyCorsHeaders(req, res, configOrOrigins = {}) {
  const origins = Array.isArray(configOrOrigins) ? configOrOrigins : configOrOrigins?.corsAllowedOrigins;
  const matched = matchAllowedCorsOrigin(req?.headers?.origin, origins);
  if (!matched) return { preflightAllowed: false };
  res.setHeader("Access-Control-Allow-Origin", matched);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "POST, HEAD, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Mcp-Method, Mcp-Name, Mcp-Session-Id, traceparent");
  res.setHeader("Access-Control-Max-Age", "600");
  return { preflightAllowed: true };
}

const ALLOWED_PROFILES = new Set(["readonly", "standard", "power"]);
const ALLOWED_AUTH_MODES = new Set(["legacy", "oauth2", "dual"]);
const ALLOWED_EXPOSURE_MODES = new Set(["cqrs", "progressive", "full"]);
const ALLOWED_AUTO_OPEN = new Set(["off", "first-call", "on-start", "on-activity"]);

export function normalizeUiLanguage(value, fallback = "zh-CN") {
  if (value === undefined || value === null || value === "") return fallback;
  const s = String(value).trim().toLowerCase();
  if (s === "zh" || s.startsWith("zh-") || s.startsWith("zh_")) return "zh-CN";
  if (s === "en" || s.startsWith("en-") || s.startsWith("en_")) return "en";
  return fallback;
}

export function validatePolicyPatch(rawPatch, currentConfig = {}) {
  if (!rawPatch || typeof rawPatch !== "object" || Array.isArray(rawPatch)) {
    return { ok: false, errors: ["Policy patch must be a JSON object."] };
  }
  const errors = [];
  const patch = {};

  const boolKeys = [
    "pauseWrites",
    "readOnlyMode",
    "disableShell",
    "secretShield",
    "privacyMasking",
    "sensitivePathGuard",
    "allowAllPaths",
    "strictBuiltInPaths",
    "allowBuiltInMcpScan",
    "sharedMemorySync",
    "oauthReadOnly",
    "desktopNotifications",
    "onboardingCompleted",
    "swarmRequireVerifyGate"
  ];
  for (const k of boolKeys) {
    if (rawPatch[k] !== undefined) {
      if (typeof rawPatch[k] !== "boolean") errors.push(`${k} must be a boolean.`);
      else patch[k] = rawPatch[k];
    }
  }

  if (rawPatch.securityProfile !== undefined) {
    const v = String(rawPatch.securityProfile || "").toLowerCase();
    if (!ALLOWED_PROFILES.has(v)) errors.push(`Invalid securityProfile "${rawPatch.securityProfile}".`);
    else patch.securityProfile = v;
  }

  if (rawPatch.authMode !== undefined) {
    const v = String(rawPatch.authMode || "").toLowerCase();
    if (!ALLOWED_AUTH_MODES.has(v)) errors.push(`Invalid authMode "${rawPatch.authMode}".`);
    else if ((v === "legacy" || v === "dual") && !String(rawPatch.secretPath ?? currentConfig?.secretPath ?? "").startsWith("/mcp-")) {
      errors.push("secretPath starting with /mcp- is required for legacy or dual authMode.");
    } else {
      patch.authMode = v;
    }
  }

  if (rawPatch.exposureMode !== undefined) {
    const v = String(rawPatch.exposureMode || "").trim().toLowerCase();
    if (!ALLOWED_EXPOSURE_MODES.has(v)) errors.push(`Invalid exposureMode "${rawPatch.exposureMode}".`);
    else patch.exposureMode = v;
  }

  if (rawPatch.autoOpenStudio !== undefined) {
    const v = String(rawPatch.autoOpenStudio || "").toLowerCase();
    if (!ALLOWED_AUTO_OPEN.has(v)) errors.push(`Invalid autoOpenStudio "${rawPatch.autoOpenStudio}".`);
    else patch.autoOpenStudio = v;
  }

  if (rawPatch.uiLanguage !== undefined) {
    if (typeof rawPatch.uiLanguage !== "string") {
      errors.push("uiLanguage must be a string ('zh-CN' or 'en').");
    } else {
      const normLang = normalizeUiLanguage(rawPatch.uiLanguage, "");
      if (!normLang) errors.push(`Invalid uiLanguage "${rawPatch.uiLanguage}". Expected 'zh-CN' or 'en'.`);
      else patch.uiLanguage = normLang;
    }
  }

  if (rawPatch.multiAgentMode !== undefined) {
    const v = String(rawPatch.multiAgentMode || "").trim().toLowerCase();
    const allowedSwarm = new Set(["off", "web_native", "hybrid_swarm"]);
    if (!allowedSwarm.has(v)) errors.push(`Invalid multiAgentMode "${rawPatch.multiAgentMode}".`);
    else patch.multiAgentMode = v;
  }

  if (rawPatch.enabledLocalAgents !== undefined) {
    if (!Array.isArray(rawPatch.enabledLocalAgents)) {
      errors.push("enabledLocalAgents must be an array of agent IDs.");
    } else {
      const knownAgents = new Set(["claude", "codex", "agy", "gemini", "opencode", "aider", "cline", "dsh"]);
      const cleanedAgents = [];
      for (const item of rawPatch.enabledLocalAgents) {
        const id = String(item || "").trim().toLowerCase();
        if (!knownAgents.has(id)) {
          errors.push(`Unknown local agent ID "${item}" in enabledLocalAgents.`);
        } else if (!cleanedAgents.includes(id)) {
          cleanedAgents.push(id);
        }
      }
      if (!errors.length) patch.enabledLocalAgents = cleanedAgents;
    }
  }

  if (rawPatch.swarmMaxConcurrency !== undefined) {
    const n = Number(rawPatch.swarmMaxConcurrency);
    if (!Number.isInteger(n) || n < 1 || n > 6) {
      errors.push("swarmMaxConcurrency must be an integer between 1 and 6.");
    } else {
      patch.swarmMaxConcurrency = n;
    }
  }

  if (rawPatch.tunnelMode !== undefined) {
    const v = String(rawPatch.tunnelMode || "").trim().toLowerCase();
    const allowedTunnel = new Set(["cloudflare-quick", "cloudflare-named", "quick", "named", "none", "local", "off"]);
    if (!allowedTunnel.has(v)) errors.push(`Invalid tunnelMode "${rawPatch.tunnelMode}".`);
    else patch.tunnelMode = (v === "quick" ? "cloudflare-quick" : (v === "named" ? "cloudflare-named" : (v === "local" || v === "off" ? "none" : v)));
  }

  if (rawPatch.publicDomain !== undefined) {
    const cleanDom = String(rawPatch.publicDomain || "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    if (cleanDom && !/^[a-zA-Z0-9.-]{3,253}$/.test(cleanDom)) {
      errors.push(`Invalid publicDomain "${rawPatch.publicDomain}".`);
    } else {
      patch.publicDomain = cleanDom;
    }
  }

  if (rawPatch.tunnelName !== undefined) {
    const tn = String(rawPatch.tunnelName || "").trim();
    if (tn && !/^[a-zA-Z0-9._-]{1,64}$/.test(tn)) errors.push("Invalid tunnelName.");
    else patch.tunnelName = tn || "gemini-hub";
  }

  if (rawPatch.allowedRoots !== undefined) {
    if (!Array.isArray(rawPatch.allowedRoots) || rawPatch.allowedRoots.some((r) => typeof r !== "string" || !r.trim())) {
      errors.push("allowedRoots must be an array of non-empty directory paths.");
    } else {
      patch.allowedRoots = rawPatch.allowedRoots.map((r) => r.trim());
    }
  }

  if (rawPatch.enabledToolGroups !== undefined) {
    if (rawPatch.enabledToolGroups !== null && !Array.isArray(rawPatch.enabledToolGroups)) {
      errors.push("enabledToolGroups must be an array of group names or null.");
    } else if (Array.isArray(rawPatch.enabledToolGroups)) {
      for (const g of rawPatch.enabledToolGroups) {
        const clean = String(g || "").toLowerCase();
        if (clean !== "none" && !ALL_TOOL_GROUP_NAMES.includes(clean)) {
          errors.push(`Unknown tool group "${g}".`);
        }
      }
      if (!errors.length) patch.enabledToolGroups = rawPatch.enabledToolGroups;
    } else {
      patch.enabledToolGroups = null;
    }
  }

  if (rawPatch.disabledModules !== undefined) {
    if (rawPatch.disabledModules !== null && !Array.isArray(rawPatch.disabledModules)) {
      errors.push("disabledModules must be an array of module IDs or null.");
    } else if (Array.isArray(rawPatch.disabledModules)) {
      const cleaned = [];
      for (const m of rawPatch.disabledModules) {
        const clean = String(m || "").trim().toLowerCase();
        if (!CAPABILITY_MODULE_IDS.includes(clean)) {
          errors.push(`Unknown capability module "${m}".`);
        } else if (!cleaned.includes(clean)) {
          cleaned.push(clean);
        }
      }
      if (!errors.length) patch.disabledModules = cleaned;
    } else {
      patch.disabledModules = [];
    }
  }

  if (rawPatch.externalMcpServers !== undefined) {
    if (!rawPatch.externalMcpServers || typeof rawPatch.externalMcpServers !== "object" || Array.isArray(rawPatch.externalMcpServers)) {
      errors.push("externalMcpServers must be an object map.");
    } else {
      for (const [id, srv] of Object.entries(rawPatch.externalMcpServers)) {
        if (!srv || typeof srv !== "object" || Array.isArray(srv)) {
          errors.push(`Server "${id}" definition must be an object.`);
          continue;
        }
        if (srv.url !== undefined) {
          let parsedUrl = null;
          try { parsedUrl = new URL(String(srv.url)); } catch {}
          if (!parsedUrl || !["http:", "https:"].includes(parsedUrl.protocol)) {
            errors.push(`Server "${id}" url must use http: or https: protocol.`);
          }
        }
        if (srv.env && typeof srv.env === "object") {
          const seenUpper = new Set();
          for (const envKey of Object.keys(srv.env)) {
            const up = envKey.toUpperCase();
            if (seenUpper.has(up)) {
              errors.push(`Server "${id}" env has case-insensitive duplicate key "${envKey}".`);
            }
            seenUpper.add(up);
          }
        }
      }
      if (!errors.length) patch.externalMcpServers = rawPatch.externalMcpServers;
    }
  }

  return errors.length > 0 ? { ok: false, errors } : { ok: true, patch, errors: [] };
}

const metricsCache = new Map();

export function computeToolMetrics({ dataDir } = {}) {
  const auditPath = dataDir ? path.join(dataDir, "audit.jsonl") : "";
  if (!auditPath || !fs.existsSync(auditPath)) {
    return { totalEvents: 0, errorEvents: 0, byTool: {} };
  }
  const st = fs.statSync(auditPath);
  const sig = `${st.size}:${Math.trunc(st.mtimeMs)}`;
  const prev = metricsCache.get(auditPath);
  if (prev && prev.sig === sig) return prev.metrics;

  const byTool = {};
  let totalEvents = 0;
  let errorEvents = 0;
  const lines = fs.readFileSync(auditPath, "utf8").split(/\r?\n/).filter(Boolean);
  for (const line of lines) {
    try {
      const rec = JSON.parse(line);
      const t = String(rec.tool || "unknown");
      totalEvents += 1;
      const isErr = rec.ok === false;
      if (isErr) errorEvents += 1;
      if (!byTool[t]) byTool[t] = { calls: 0, errors: 0, totalMs: 0 };
      byTool[t].calls += 1;
      if (isErr) byTool[t].errors += 1;
      byTool[t].totalMs += Number(rec.durationMs) || 0;
    } catch {}
  }

  const metrics = Object.freeze({ totalEvents, errorEvents, byTool });
  metricsCache.set(auditPath, { sig, metrics });
  return metrics;
}
