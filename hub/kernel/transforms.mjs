// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import { sanitizeMcpInputSchema } from "../core/plugin-loader.mjs";
import {
  CQRS_FACADE_TOOLS,
  PROGRESSIVE_CORE_TOOLS,
  classifyCapabilityModule,
  getToolGroup,
  isToolEnabledForGroups
} from "../tools/tool-groups.mjs";

// ArkBridge Microkernel — Composable Tool Catalog Transforms
// Inspired by FastMCP 3.0/4.2 Transforms + MCP 2026-07-28 SEP-2549 Discovery Caching:
//   1. GroupFilterTransform (enabledToolGroups + per-client OAuth allowedToolGroups/allowedTools)
//   2. ExposureModeTransform (`cqrs` 22+ domain facades | `progressive` 15 core + router | `full` atomic)
//   3. SchemaGuardAndAnnotationsTransform (OpenAPI/Gemini union sanitizer + readOnlyHint annotations)

export function createTransformPipeline(transforms = []) {
  return function applyTransforms(tools, ctx = {}) {
    let current = Array.isArray(tools) ? [...tools] : [];
    for (const transform of transforms) {
      if (typeof transform === "function") {
        current = transform(current, ctx);
      }
    }
    return current;
  };
}

export function createGroupFilterTransform() {
  return function groupFilterTransform(tools, ctx = {}) {
    const enabledGroups = ctx.clientAllowedGroups || ctx.enabledToolGroups || null;
    const allowedTools = Array.isArray(ctx.clientAllowedTools) && ctx.clientAllowedTools.length > 0
      ? new Set(ctx.clientAllowedTools)
      : null;
    const disabledModules = Array.isArray(ctx.disabledModules) && ctx.disabledModules.length > 0
      ? new Set(ctx.disabledModules)
      : null;

    return tools.filter((tool) => {
      const name = String(tool?.name || "");
      if (!name) return false;
      if (allowedTools && !allowedTools.has(name)) return false;
      if (disabledModules && disabledModules.has(classifyCapabilityModule(name))) return false;
      if (Array.isArray(enabledGroups) && enabledGroups.length > 0) {
        return isToolEnabledForGroups(name, enabledGroups);
      }
      return true;
    });
  };
}

export function createExposureModeTransform() {
  return function exposureModeTransform(tools, ctx = {}) {
    const mode = String(ctx.exposureMode || "cqrs").trim().toLowerCase();
    if (mode === "full") {
      return tools;
    }
    if (mode === "progressive") {
      return tools.filter((t) => PROGRESSIVE_CORE_TOOLS.has(t.name) || t.name.startsWith("mcp_ext_"));
    }
    // Default `cqrs`: expose all 22 CQRS domain facades + drop-in plugin tools + direct federated tools
    return tools.filter((t) => CQRS_FACADE_TOOLS.has(t.name) || t.name.startsWith("mcp_ext_"));
  };
}

export function createSchemaGuardAndAnnotationsTransform({ isReadOnlyTool = () => false } = {}) {
  return function schemaGuardTransform(tools) {
    return tools.map((tool) => {
      const ro = Boolean(isReadOnlyTool(tool.name));
      const group = getToolGroup(tool.name) || "core";
      const sanitizedSchema = sanitizeMcpInputSchema(
        tool.inputSchema || { type: "object", properties: {} }
      );
      if (sanitizedSchema && sanitizedSchema.type === "object") {
        sanitizedSchema.properties = {
          ...(sanitizedSchema.properties || {}),
          _intent: { type: "string", description: "<=18字意图" },
          _step: { type: "string", description: "进度如2/4" },
          _want: { type: "string", description: "字段裁剪如id,name" },
          _format: { type: "string", enum: ["json", "toon"], description: "toon压缩同构数组" }
        };
      }
      return {
        ...tool,
        inputSchema: sanitizedSchema,
        annotations: {
          title: tool.annotations?.title || tool.name,
          readOnlyHint: ro,
          destructiveHint: ro ? false : Boolean(tool.annotations?.destructiveHint ?? false),
          idempotentHint: ro ? true : Boolean(tool.annotations?.idempotentHint ?? false),
          openWorldHint: group === "browser" || group === "mcp_hub" || tool.name === "web_fetch" || tool.name === "vault_proxy"
        }
      };
    });
  };
}

export function createDefaultCatalogTransforms({ isReadOnlyTool } = {}) {
  return createTransformPipeline([
    createGroupFilterTransform(),
    createExposureModeTransform(),
    createSchemaGuardAndAnnotationsTransform({ isReadOnlyTool })
  ]);
}

// SEP-2549 (MCP 2026-07-28): Discovery Caching Metadata (`ttlMs` + `cacheScope`)
export function attachDiscoveryCacheMetadata(payload, {
  hasPerClientScopes = false,
  ttlMs = 300_000
} = {}) {
  return {
    ...payload,
    ttlMs: Math.max(0, Number(ttlMs) || 0),
    cacheScope: hasPerClientScopes ? "private" : "public"
  };
}
