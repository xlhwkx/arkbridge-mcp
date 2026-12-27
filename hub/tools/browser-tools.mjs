// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { runUiGeometryAudit, getWarmAuditBrowserStatus } from "../lib/ui-geometry-auditor.mjs";
import { distillBrowserSnapshotText } from "../lib/web-distiller.mjs";

const FORBIDDEN_SCHEMES = new Set(["file:", "javascript:", "vbscript:", "chrome:", "chrome-extension:", "edge:", "view-source:"]);

export function assertSafeBrowserNavigationUrl(rawUrl) {
  const s = String(rawUrl || "").trim();
  if (!s) throw new Error("Navigation URL is required.");
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new Error(`Invalid browser URL: "${rawUrl}"`);
  }
  const proto = parsed.protocol.toLowerCase();
  if (FORBIDDEN_SCHEMES.has(proto) || (!["http:", "https:", "about:"].includes(proto))) {
    throw new Error(`Disallowed browser URL protocol "${proto}". Only http: and https: navigation are permitted.`);
  }
  if (/^169\.254\./.test(parsed.hostname)) {
    throw new Error("Cloud metadata endpoint navigation is blocked by SSRF guard.");
  }
  return parsed.toString();
}

export function registerBrowserTools(server, ctx) {
  const {
    callDevtoolsTool,
    getDevtoolsStatus,
    reconnectDevtoolsBridge,
    notifyDesktop,
    resolvePathSafe,
    requestClientId,
    audit
  } = ctx;

  server.tool(
    "browser_devtools",
    "Automate and inspect Chrome/Edge via Chrome DevTools Protocol: ui_audit (1-call warm headless multi-viewport text/SVG overflow, Flexbox squash, alignment, ARIA boxes & console/network error bundle), status, reconnect, list_pages, navigate_page, take_snapshot, take_screenshot, click, fill, evaluate_script, list_console_messages, list_network_requests.",
    {
      action: z.string().default("status").describe("DevTools action (ui_audit, status, reconnect, list_pages, navigate_page, take_snapshot, take_screenshot, click, fill, evaluate_script, list_console_messages, list_network_requests)"),
      url: z.string().optional().describe("Target http/https URL for ui_audit or navigate_page"),
      viewports: z.string().optional().describe("Comma-separated viewports for ui_audit, e.g. '1920x1080,1280x800,384x54'"),
      includeAriaBoxes: z.boolean().optional().describe("Include Playwright-style [x,y,w,h] interactive ARIA bounding boxes in ui_audit"),
      pageId: z.number().int().optional(),
      uid: z.string().optional(),
      value: z.string().optional(),
      text: z.string().optional(),
      key: z.string().optional(),
      function: z.string().optional().describe("JavaScript function string for evaluate_script"),
      filePath: z.string().optional(),
      args: z.record(z.string(), z.string()).optional()
    },
    async (input) => {
      const act = String(input.action || "status").trim();
      audit?.("browser_devtools", { action: act, pageId: input.pageId, url: input.url });

      if (act === "status") {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              ok: true,
              ...getDevtoolsStatus(),
              warmUiAuditor: getWarmAuditBrowserStatus()
            }, null, 2)
          }]
        };
      }
      if (act === "reconnect") {
        const st = await reconnectDevtoolsBridge();
        return { content: [{ type: "text", text: JSON.stringify({ ok: true, ...st }, null, 2) }] };
      }
      if (act === "ui_audit") {
        const safeUrl = assertSafeBrowserNavigationUrl(input.url || input.args?.url || "");
        const clickSelectors = input.args?.clickSelectors
          ? String(input.args.clickSelectors).split(",").map((s) => s.trim()).filter(Boolean)
          : [];
        const report = await runUiGeometryAudit({
          url: safeUrl,
          viewports: input.viewports || input.args?.viewports || "",
          waitMs: input.args?.waitMs ? Number(input.args.waitMs) : 260,
          selectorScope: input.args?.selectorScope || "",
          includeAriaBoxes: Boolean(input.includeAriaBoxes || input.args?.includeAriaBoxes === "true"),
          clickSelectors
        });
        return { content: [{ type: "text", text: JSON.stringify(report, null, 2) }] };
      }

      const forward = { ...(input.args || {}) };
      for (const k of ["url", "pageId", "uid", "value", "text", "key", "function", "filePath"]) {
        if (input[k] !== undefined) forward[k] = input[k];
      }
      if ((act === "navigate_page" || act === "new_page") && forward.url) {
        forward.url = assertSafeBrowserNavigationUrl(forward.url);
      }
      if (act === "upload_file" && forward.filePath) {
        forward.filePath = resolvePathSafe(forward.filePath);
      }

      const rawSnapRes = await callDevtoolsTool({ tool: act, args: forward, clientId: requestClientId });
      if (act === "take_snapshot" && input.args?.raw !== "true" && Array.isArray(rawSnapRes?.content)) {
        return {
          ...rawSnapRes,
          content: rawSnapRes.content.map((b) =>
            b?.type === "text" && typeof b.text === "string"
              ? { ...b, text: distillBrowserSnapshotText(b.text).text }
              : b
          )
        };
      }
      return rawSnapRes;
    }
  );

  server.tool(
    "browser_ask_user",
    "Notify the local user on desktop when human intervention (e.g. login, 2FA, CAPTCHA) is needed in the browser.",
    {
      reason: z.string().describe("Concise explanation shown to the local user"),
      url: z.string().optional()
    },
    async ({ reason, url }) => {
      audit?.("browser_ask_user", { reason });
      notifyDesktop?.("ArkBridge Browser Handoff", String(reason || "Human action requested in browser."));
      return {
        content: [{
          type: "text",
          text: JSON.stringify({ ok: true, notified: true, reason, url: url || null }, null, 2)
        }]
      };
    }
  );
}
