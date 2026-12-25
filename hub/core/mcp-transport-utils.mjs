import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { killProcessTreeBestEffort } from "../lib/exec-utils.mjs";
import { sanitizeChildEnv } from "../security-core.mjs";

export { sanitizeChildEnv };

const DEFAULT_MAX_BINARY_BASE64_CHARS = 2 * 1024 * 1024;
const DEFAULT_CIRCUIT_OPEN_MS = 60_000;
const CRASH_WINDOW_MS = 300_000;
const MAX_WARM_RETRY_ATTEMPTS = 6;
const WARM_RETRY_BASE_MS = 5_000;
const WARM_RETRY_MAX_MS = 60_000;
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

export function isSelfRecursiveCommand(command, args = []) {
  const joined = `${String(command || "")} ${(args || []).join(" ")}`.toLowerCase();
  return /arkbridge-mcp|gemini-local-master-hub|gemini-hub[\\/](?:server|run-all)\.mjs/i.test(joined);
}

export function parseValidatedHttpUrl(rawUrl) {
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

export function sanitizeUrlForLog(rawUrl) {
  const u = rawUrl instanceof URL ? rawUrl : parseValidatedHttpUrl(rawUrl);
  if (!u) return "[invalid-url]";
  return `${u.protocol}//${u.host}${u.pathname}`;
}

export function isLoopbackHostname(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return false;
  if (h === "localhost" || h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
  if (h.endsWith(".localhost")) return true;
  if (/^127(?:\.\d{1,3}){3}$/.test(h)) return true;
  return false;
}

export function normalizePlainHeaders(headersInit) {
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

export function sortRecordKeys(obj) {
  if (!obj || typeof obj !== "object") return {};
  const sorted = {};
  for (const k of Object.keys(obj).sort()) {
    sorted[k] = obj[k];
  }
  return sorted;
}

export function sanitizeCacheSegment(id) {
  return String(id || "").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "server";
}

export function createLoopbackBypassFetch({ httpAgent, httpsAgent }) {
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
        if (/arkbridge-mcp|gemini-local-master-hub|gemini-hub/i.test(name)) continue;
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

export function isRpcBusinessTimeout(err) {
  if (!err) return false;
  if (err.code === -32001) return true;
  const msg = String(err?.message || err);
  if (/closed|EPIPE|EOF|not connected|ECONNRESET|ECONNREFUSED|fetch failed|socket hang up|ERR_STREAM_DESTROYED|broken pipe/i.test(msg)) {
    return false;
  }
  return /request timed?\s*out|mcp error -32001|timed?\s*out/i.test(msg);
}

export function isSessionExpiredError(err) {
  if (!err) return false;
  if (err.code === 404) return true;
  const msg = String(err?.message || err);
  return /\b404\b|session not found|invalid session|session expired|mcp-session-id/i.test(msg);
}

export function isTransportDisconnectError(err) {
  if (!err || isRpcBusinessTimeout(err)) return false;
  const msg = String(err?.message || err);
  const causeCode = String(err?.cause?.code || err?.code || "");
  return /closed|EPIPE|EOF|not connected|transport|ECONNRESET|ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|fetch failed|socket hang up|ERR_STREAM_DESTROYED|broken pipe|terminated/i.test(`${msg} ${causeCode}`);
}


export function sanitizeExternalToolResultContent(res, { maxOutputChars = 48_000, binaryLimit = 2 * 1024 * 1024, redactText = (s) => s } = {}) {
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
