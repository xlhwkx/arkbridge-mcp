// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import {
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
  ListPromptsRequestSchema,
  GetPromptRequestSchema
} from "@modelcontextprotocol/sdk/types.js";
import { computeSkillCatalogManifest } from "./providers.mjs";
import { readLocalSkill } from "../lib/local-skills.mjs";

// ArkBridge Microkernel — Native MCP Resources & Prompts Provider
// Completes the full MCP Three-Primitive specification (`Tools` + `Resources` + `Prompts`):
//   - `resources/list` & `resources/read`: live runtime health, telemetry metrics, SQLite audit, and skill manifest
//   - `prompts/list` & `prompts/get`: turns discovered local `SKILL.md` guides into native MCP slash prompts

export const STATIC_ARKBRIDGE_RESOURCES = Object.freeze([
  {
    uri: "arkbridge://runtime/health",
    name: "ArkBridge Runtime Health",
    description: "Dual-Era protocol status, McpServerPool cache statistics, hot-plugin epoch, and tunnel state.",
    mimeType: "application/json"
  },
  {
    uri: "arkbridge://telemetry/metrics",
    name: "Live Telemetry & OTel Histogram",
    description: "Call throughput, latency quantiles, token consumption, RTK savings, and active calls.",
    mimeType: "application/json"
  },
  {
    uri: "arkbridge://audit/recent",
    name: "Recent NIST AU-3 Audit Trail",
    description: "Latest 30 structured audit events from hub-audit.sqlite (WAL).",
    mimeType: "application/json"
  },
  {
    uri: "arkbridge://skills/manifest",
    name: "Verifiable Local Skills SHA-256 Manifest",
    description: "Cryptographic SHA-256 content manifest of all discovered local SKILL.md files.",
    mimeType: "application/json"
  }
]);

export function mountMcpResourcesAndPrompts(mcpServer, {
  getDiagnostics = () => ({}),
  getLiveSnapshot = () => ({}),
  getRecentAudit = () => [],
  collectSkills = () => [],
  isSensitivePathSafe = () => false,
  redactText = (s) => s
} = {}) {
  const lowLevel = mcpServer?.server;
  if (!lowLevel || typeof lowLevel.setRequestHandler !== "function") return;

  lowLevel.setRequestHandler(ListResourcesRequestSchema, async () => {
    return { resources: [...STATIC_ARKBRIDGE_RESOURCES] };
  });

  lowLevel.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    const uri = String(req?.params?.uri || "").trim();
    let payload;
    if (uri === "arkbridge://runtime/health") {
      payload = getDiagnostics();
    } else if (uri === "arkbridge://telemetry/metrics") {
      payload = getLiveSnapshot();
    } else if (uri === "arkbridge://audit/recent") {
      payload = { entries: getRecentAudit(30) };
    } else if (uri === "arkbridge://skills/manifest") {
      const skills = collectSkills() || [];
      payload = computeSkillCatalogManifest(skills);
    } else {
      throw new Error(`Unknown ArkBridge resource URI: "${uri}"`);
    }

    return {
      contents: [
        {
          uri,
          mimeType: "application/json",
          text: redactText(JSON.stringify(payload, null, 2))
        }
      ]
    };
  });

  lowLevel.setRequestHandler(ListPromptsRequestSchema, async () => {
    const skills = collectSkills() || [];
    const prompts = [
      {
        name: "arkbridge-diagnose",
        description: "Run a 360-degree local ArkBridge health, security posture, and toolchain audit.",
        arguments: [
          { name: "focus", description: "Optional focus area (tunnel, security, containers, plugins)", required: false }
        ]
      },
      ...skills.slice(0, 60).map((sk) => ({
        name: `skill-${String(sk.name || sk.id || "guide").replace(/[^a-zA-Z0-9_-]/g, "-")}`,
        description: `[${sk.source || "local"}] ${sk.description || sk.name}`,
        arguments: [
          { name: "task", description: "Specific task or question to apply this skill to", required: false }
        ]
      }))
    ];
    return { prompts };
  });

  lowLevel.setRequestHandler(GetPromptRequestSchema, async (req) => {
    const promptName = String(req?.params?.name || "").trim();
    const promptArgs = req?.params?.arguments || {};

    if (promptName === "arkbridge-diagnose") {
      const focus = promptArgs.focus ? ` focusing on ${promptArgs.focus}` : "";
      return {
        description: "ArkBridge 360-degree diagnostics workflow",
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Call devops_doctor(action="doctor") and system_inspect(action="machine_overview")${focus}, then summarize any warnings and concrete remediation steps.`
            }
          }
        ]
      };
    }

    if (promptName.startsWith("skill-")) {
      const targetSlug = promptName.slice("skill-".length);
      const skills = collectSkills() || [];
      const matched = skills.find(
        (sk) => String(sk.name || sk.id || "").replace(/[^a-zA-Z0-9_-]/g, "-") === targetSlug
      );
      if (!matched) {
        throw new Error(`Skill prompt not found: "${promptName}"`);
      }
      const loaded = readLocalSkill({
        skills,
        name: matched.name || matched.id,
        isSensitivePathSafe,
        redactText
      });
      const taskSuffix = promptArgs.task ? `\n\n## Active User Task\n${promptArgs.task}` : "";
      return {
        description: matched.description || matched.name,
        messages: [
          {
            role: "user",
            content: {
              type: "text",
              text: `Follow this local skill specification:\n\n${loaded.ok ? loaded.content : matched.description}${taskSuffix}`
            }
          }
        ]
      };
    }

    throw new Error(`Unknown prompt: "${promptName}"`);
  });
}
