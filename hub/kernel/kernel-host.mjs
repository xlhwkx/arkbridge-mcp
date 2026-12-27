// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import { attachDiscoveryCacheMetadata } from "./transforms.mjs";
import { createChildTraceContext } from "./middleware-pipeline.mjs";

// ArkBridge Microkernel — Dual-Era MCP Protocol Host (`2026-07-28` + `2025-11-25` + `2024-11-05`)
// Implements:
//   - SEP-2243: HTTP Routing Headers (`Mcp-Method` & `Mcp-Name`) mismatch validation
//   - Stateless Core (`server/discover` single-round-trip discovery without `initialize` / `Mcp-Session-Id`)
//   - SEP-2549: Discovery Caching (`ttlMs` + `cacheScope` on `server/discover` & `tools/list`)
//   - SEP-414: W3C Trace Context (`traceparent` header + `_meta.traceparent` propagation)
//   - Classic `initialize` + `StreamableHTTPServerTransport` compatibility for all existing MCP clients

export const SUPPORTED_MCP_PROTOCOLS = Object.freeze([
  "2026-07-28",
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05"
]);

export const LATEST_MCP_PROTOCOL = "2026-07-28";
export const DEFAULT_CLASSIC_PROTOCOL = "2025-03-26";

export function verifyMcpRoutingHeaders(headers = {}, rpcBody = null) {
  if (!rpcBody || typeof rpcBody !== "object" || Array.isArray(rpcBody)) {
    return { ok: true };
  }
  const rawMethodHdr = headers["mcp-method"];
  const rawNameHdr = headers["mcp-name"];

  if (rawMethodHdr !== undefined && rawMethodHdr !== "") {
    const hdrMethod = String(rawMethodHdr).trim();
    const bodyMethod = String(rpcBody.method || "").trim();
    if (bodyMethod && hdrMethod !== bodyMethod) {
      return {
        ok: false,
        statusCode: 400,
        error: {
          jsonrpc: "2.0",
          id: rpcBody.id ?? null,
          error: {
            code: -32600,
            message: `SEP-2243 Header Mismatch: Mcp-Method "${hdrMethod}" does not match JSON-RPC method "${bodyMethod}".`
          }
        }
      };
    }
  }

  if (rawNameHdr !== undefined && rawNameHdr !== "") {
    const hdrName = String(rawNameHdr).trim();
    const bodyName = String(rpcBody.params?.name ?? rpcBody.params?.uri ?? "").trim();
    if (bodyName && hdrName !== bodyName) {
      return {
        ok: false,
        statusCode: 400,
        error: {
          jsonrpc: "2.0",
          id: rpcBody.id ?? null,
          error: {
            code: -32600,
            message: `SEP-2243 Header Mismatch: Mcp-Name "${hdrName}" does not match JSON-RPC target "${bodyName}".`
          }
        }
      };
    }
  }

  return { ok: true };
}

export function negotiateProtocolVersion(requestedVersion = "") {
  const req = String(requestedVersion || "").trim();
  if (SUPPORTED_MCP_PROTOCOLS.includes(req)) return req;
  return DEFAULT_CLASSIC_PROTOCOL;
}

export function extractInboundTraceparent(headers = {}, rpcBody = null) {
  const metaTp = rpcBody?.params?._meta?.traceparent;
  if (typeof metaTp === "string" && metaTp.trim()) return metaTp.trim();
  const hdrTp = headers["traceparent"];
  if (typeof hdrTp === "string" && hdrTp.trim()) return hdrTp.trim();
  return "";
}

export function handleDualEraStatelessRpc({
  rpcBody,
  headers = {},
  serverName = "arkbridge-mcp",
  serverVersion = "1.0.0",
  instructions = "",
  getCatalogTools,
  hasPerClientScopes = false,
  ttlMs = 300_000
}) {
  if (!rpcBody || typeof rpcBody !== "object" || Array.isArray(rpcBody)) return null;

  const headerCheck = verifyMcpRoutingHeaders(headers, rpcBody);
  if (!headerCheck.ok) {
    return {
      handled: true,
      statusCode: headerCheck.statusCode,
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: headerCheck.error
    };
  }

  const method = String(rpcBody.method || "");
  if (method !== "server/discover") {
    return null;
  }

  const trace = createChildTraceContext(extractInboundTraceparent(headers, rpcBody));
  const tools = typeof getCatalogTools === "function" ? getCatalogTools() : [];
  const discoveryPayload = attachDiscoveryCacheMetadata(
    {
      protocolVersion: LATEST_MCP_PROTOCOL,
      serverInfo: {
        name: serverName,
        version: serverVersion
      },
      ...(instructions ? { instructions } : {}),
      capabilities: {
        tools: { listChanged: true },
        resources: { listChanged: false },
        prompts: { listChanged: false },
        stateless: true
      },
      tools
    },
    { hasPerClientScopes, ttlMs }
  );

  return {
    handled: true,
    statusCode: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Mcp-Protocol-Version": LATEST_MCP_PROTOCOL,
      traceparent: trace.traceparent
    },
    body: {
      jsonrpc: "2.0",
      id: rpcBody.id ?? null,
      result: discoveryPayload
    }
  };
}
