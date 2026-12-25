import { z } from "zod";
import { isLoopbackHttpUrl, validateToolPathArgs } from "../security-core.mjs";

export function assertSafeBrowserNavigationUrl(rawUrl, cfg = {}) {
  if (rawUrl === undefined || rawUrl === null) return;
  const trimmed = String(rawUrl).trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid navigation URL "${trimmed.slice(0, 120)}".`);
  }
  const proto = parsed.protocol.toLowerCase();
  if (proto !== "http:" && proto !== "https:") {
    throw new Error(`Refused browser navigation to disallowed scheme "${proto}" (only http:// and https:// are permitted).`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (
    host === "169.254.169.254" ||
    host === "169.254.170.2" ||
    host === "metadata.google.internal" ||
    host === "metadata.goog" ||
    host === "fd00:ec2::254" ||
    host === "::ffff:169.254.169.254" ||
    host === "::ffff:a9fe:a9fe" ||
    host === "::ffff:169.254.170.2" ||
    host === "::ffff:a9fe:aa02"
  ) {
    throw new Error(`Refused browser navigation to cloud metadata host "${host}".`);
  }
  const isLoopback =
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "::1" ||
    host === "0:0:0:0:0:0:0:1" ||
    host === "0.0.0.0" ||
    host === "::" ||
    /^127\./.test(host) ||
    /^::ffff:(?:127\.|7f[0-9a-f]{2}:|0\.0\.0\.0$|0:0$)/i.test(host);
  if (isLoopback) {
    const effectivePort = parsed.port ? Number(parsed.port) : (proto === "https:" ? 443 : 80);
    const hubPort = Number(cfg?.port) || 28790;
    const adminPort = Number(cfg?.adminPort) || (hubPort + 1);
    if (effectivePort === hubPort || effectivePort === adminPort) {
      throw new Error(`Refused browser navigation to local Hub/Admin Console endpoint (${parsed.origin}).`);
    }
  }
}

const BROWSER_DEVTOOLS_SCHEMA = {
  action: z.enum([
    "list_pages",
    "new_page",
    "select_page",
    "close_page",
    "navigate_page",
    "take_snapshot",
    "take_screenshot",
    "click",
    "hover",
    "drag",
    "fill",
    "fill_form",
    "type_text",
    "press_key",
    "upload_file",
    "evaluate_script",
    "list_console_messages",
    "get_console_message",
    "list_network_requests",
    "get_network_request",
    "wait_for",
    "handle_dialog",
    "emulate",
    "resize_page",
    "get_css_styles",
    "lighthouse_audit",
    "performance_start_trace",
    "performance_stop_trace",
    "performance_analyze_insight",
    "take_heapsnapshot",
    "set_logpoints",
    "screencast_start",
    "screencast_stop",
    "ask_user"
  ]).describe("chrome-devtools-mcp action (or ask_user for human 2FA/login handoff)"),
  args: z.record(z.any()).optional().default({}).describe("Action arguments"),
  reconnect: z.boolean().optional().default(false).describe("Re-probe/re-attach DevTools bridge first"),
  browserUrl: z.string().optional().describe("Loopback Chrome remote debugging URL override when reconnect=true")
};

const BROWSER_ASK_USER_SCHEMA = {
  reason: z.string().describe("Why human action is needed (e.g. 2FA, CAPTCHA, manual login)"),
  instructions: z.string().optional().default("").describe("Steps for the user"),
  url: z.string().optional().default("").describe("Current page URL"),
  waitSec: z.number().int().min(0).max(45).optional().default(0).describe("Optional short wait (0-45s, default 0)")
};

export function registerBrowserTools(server, ctx) {
  const {
    IS_STDIO_MODE,
    requestClientId,
    getConfig,
    audit,
    resolvePathSafe,
    notifyDesktop,
    callDevtoolsTool,
    getDevtoolsStatus
  } = ctx;

  // Chrome DevTools MCP Bridge (33-tool parity; auto-attaches to 9222 / browserUrl / autoConnect)
  server.tool(
    "browser_devtools",
    "Chrome DevTools automation (33 actions). Auto-attaches to local Chrome CDP (9222) or launches isolated profile.",
    BROWSER_DEVTOOLS_SCHEMA,
    async ({ action, args, reconnect, browserUrl }, extra) => {
      if (action === "ask_user") {
        return await ctx.invokeInternalTool("browser_ask_user", {
          reason: String(args?.reason || args?.message || "Manual browser action required"),
          instructions: String(args?.instructions || ""),
          url: String(args?.url || ""),
          waitSec: typeof args?.waitSec === "number" ? args.waitSec : 0
        }, extra);
      }
      audit("browser_devtools", { action, reconnect, ...(browserUrl ? { browserUrl } : {}) });
      if (browserUrl && !isLoopbackHttpUrl(browserUrl)) {
        return {
          content: [{ type: "text", text: `[browser_devtools security] Refused non-loopback browserUrl "${browserUrl}". Only http(s)://127.0.0.1, localhost, or [::1] are permitted.` }],
          isError: true
        };
      }
      try {
        if ((action === "new_page" || action === "navigate_page") && args?.url !== undefined) {
          assertSafeBrowserNavigationUrl(args.url, getConfig?.() || {});
        }
        validateToolPathArgs(
          args,
          ["filePath", "filePaths", "path", "outputPath", "outputDirPath", "savePath", "files", "requestFilePath", "responseFilePath"],
          resolvePathSafe
        );
      } catch (err) {
        return { content: [{ type: "text", text: `[browser_devtools security] ${err?.message || err}` }], isError: true };
      }
      const effectiveArgs = { ...(args || {}) };
      if (action === "take_screenshot" && !effectiveArgs.format) {
        const outPathCandidate = String(
          effectiveArgs.filePath || effectiveArgs.path || effectiveArgs.outputPath || effectiveArgs.savePath || ""
        ).trim();
        if (!/\.png$/i.test(outPathCandidate)) {
          effectiveArgs.format = "jpeg";
          if (effectiveArgs.quality === undefined) {
            effectiveArgs.quality = 78;
          }
        }
      }
      return await callDevtoolsTool(action, effectiveArgs, 60000, {
        clientId: requestClientId,
        reconnect: Boolean(reconnect || browserUrl),
        browserUrl: browserUrl || "",
        persistBrowserUrl: Boolean(reconnect)
      });
    }
  );

  // Human-in-the-loop browser handoff alert (2FA, CAPTCHA, manual login/approval)
  server.tool(
    "browser_ask_user",
    "Pause browser automation and notify the local user for manual steps (login, 2FA, CAPTCHA, approval).",
    BROWSER_ASK_USER_SCHEMA,
    async ({ reason, instructions, url, waitSec }) => {
      audit("browser_ask_user", { reason: reason.slice(0, 120), url: url.slice(0, 120), waitSec });
      const cfg = getConfig?.() || {};
      const msg = [reason, instructions, url].filter(Boolean).join(" — ");
      const notified = (!IS_STDIO_MODE && cfg.desktopNotifications !== false)
        ? Boolean(notifyDesktop("Gemini Hub — Browser Action Needed", msg, { minIntervalMs: 1000 }))
        : false;
      if (waitSec > 0) {
        await new Promise((r) => setTimeout(r, waitSec * 1000));
      }
      return {
        content: [{
          type: "text",
          text: JSON.stringify({
            ok: true,
            handoffRequired: true,
            notified,
            clientId: requestClientId,
            reason,
            instructions: instructions || null,
            url: url || null,
            devtoolsStatus: getDevtoolsStatus(),
            nextStep: "Ask the user to confirm once the manual browser step is complete, then resume in the same tab."
          }, null, 2)
        }]
      };
    }
  );
}
