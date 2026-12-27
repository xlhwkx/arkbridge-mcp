// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { sanitizeChildEnv } from "../security-core.mjs";

// Pure-original Chrome DevTools MCP Bridge with Per-Client Tab Ownership Isolation (ArkBridge v1.0)

const CHROME_CANDIDATES_WIN = [
  ["ProgramFiles", "Google\\Chrome\\Application\\chrome.exe"],
  ["ProgramFiles(x86)", "Google\\Chrome\\Application\\chrome.exe"],
  ["LOCALAPPDATA", "Google\\Chrome\\Application\\chrome.exe"],
  ["ProgramFiles(x86)", "Microsoft\\Edge\\Application\\msedge.exe"],
  ["ProgramFiles", "Microsoft\\Edge\\Application\\msedge.exe"]
];

export function findLocalChromeExecutable() {
  if (process.platform === "win32") {
    for (const [envKey, rel] of CHROME_CANDIDATES_WIN) {
      const root = process.env[envKey];
      if (!root) continue;
      const full = path.join(root, rel);
      if (fs.existsSync(full)) return full;
    }
    return "";
  }
  const unixPaths = [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser"
  ];
  return unixPaths.find((p) => fs.existsSync(p)) || "";
}

function normalizeChannel(raw = "") {
  const c = String(raw || "").trim().toLowerCase();
  if (["stable", "beta", "dev", "canary"].includes(c)) return c;
  return "";
}

const bridgeState = {
  options: {
    scriptPath: "",
    browserUrl: "auto",
    wsEndpoint: "",
    autoConnect: false,
    channel: "",
    executablePath: "",
    fallbackToLaunch: true,
    userDataDir: "",
    isolated: false,
    pageIdRouting: false
  },
  client: null,
  transport: null,
  connected: false,
  connecting: null,
  lastError: null,
  pageOwners: new Map() // pageId (number|string) -> clientId
};

export function configureDevtoolsBridge(opts = {}) {
  const prevJson = JSON.stringify(bridgeState.options);
  bridgeState.options = {
    ...bridgeState.options,
    ...opts,
    channel: normalizeChannel(opts.channel ?? bridgeState.options.channel),
    executablePath: String(opts.executablePath ?? bridgeState.options.executablePath ?? "").trim()
  };
  if (prevJson !== JSON.stringify(bridgeState.options) && bridgeState.connected) {
    closeDevtoolsBridge().catch(() => {});
  }
  return getDevtoolsStatus();
}

export function getDevtoolsStatus() {
  const exe = bridgeState.options.executablePath || findLocalChromeExecutable();
  return {
    connected: bridgeState.connected,
    autoConnect: Boolean(bridgeState.options.autoConnect),
    channel: bridgeState.options.channel || "stable",
    executablePath: exe || null,
    browserUrl: bridgeState.options.browserUrl || "auto",
    pageIdRouting: Boolean(bridgeState.options.pageIdRouting),
    trackedPages: bridgeState.pageOwners.size,
    lastError: bridgeState.lastError
  };
}

async function ensureBridgeClient() {
  if (bridgeState.connected && bridgeState.client) return bridgeState.client;
  if (bridgeState.connecting) return await bridgeState.connecting;

  bridgeState.connecting = (async () => {
    const o = bridgeState.options;
    const isWin = process.platform === "win32";
    let command = isWin ? "npx.cmd" : "npx";
    const args = [];

    if (o.scriptPath && fs.existsSync(o.scriptPath)) {
      command = process.execPath;
      args.push(o.scriptPath);
    } else {
      args.push("-y", "chrome-devtools-mcp@latest");
    }

    if (o.wsEndpoint) {
      args.push("--wsEndpoint", String(o.wsEndpoint));
    } else if (o.browserUrl && o.browserUrl !== "auto" && o.browserUrl !== "launch") {
      args.push("--browserUrl", String(o.browserUrl));
    } else {
      const exe = o.executablePath || findLocalChromeExecutable();
      if (exe) args.push("--executablePath", exe);
      else if (o.channel) args.push("--channel", o.channel);
      if (o.isolated) args.push("--isolated");
      else {
        const profileDir = o.userDataDir || path.join(os.homedir() || os.tmpdir(), ".arkbridge-mcp", "chrome-profile");
        fs.mkdirSync(profileDir, { recursive: true });
        args.push("--userDataDir", profileDir);
      }
    }

    const transport = new StdioClientTransport({
      command,
      args,
      env: sanitizeChildEnv(),
      stderr: "ignore"
    });
    const client = new Client({ name: "arkbridge-cdp-bridge", version: "1.0.0" }, { capabilities: {} });
    transport.onclose = () => {
      bridgeState.connected = false;
      bridgeState.client = null;
    };
    transport.onerror = (err) => {
      bridgeState.lastError = String(err?.message || err);
    };

    await client.connect(transport);
    bridgeState.client = client;
    bridgeState.transport = transport;
    bridgeState.connected = true;
    bridgeState.lastError = null;
    return client;
  })();

  try {
    return await bridgeState.connecting;
  } catch (err) {
    bridgeState.connected = false;
    bridgeState.lastError = String(err?.message || err);
    throw err;
  } finally {
    bridgeState.connecting = null;
  }
}

export async function callDevtoolsTool(toolName, rawArgs = {}, { clientId = "local" } = {}) {
  const args = { ...(rawArgs || {}) };
  const hasExplicitPageId = args.pageId !== undefined && args.pageId !== null;

  if (toolName === "close_page") {
    if (!hasExplicitPageId) {
      throw new Error("close_page requires an explicit pageId to prevent closing another user or agent tab.");
    }
    const owner = bridgeState.pageOwners.get(String(args.pageId));
    if (owner && owner !== clientId) {
      throw new Error(`Tab pageId=${args.pageId} is owned by another active client (${owner}).`);
    }
  }

  const client = await ensureBridgeClient();
  const res = await client.callTool({ name: toolName, arguments: args });

  if (toolName === "new_page" && !res?.isError) {
    const text = res?.content?.[0]?.text || "";
    const match = text.match(/\bpageId["':=\s]+(\d+)/i);
    if (match) bridgeState.pageOwners.set(String(match[1]), clientId);
  } else if (toolName === "close_page" && hasExplicitPageId && !res?.isError) {
    bridgeState.pageOwners.delete(String(args.pageId));
  } else if (hasExplicitPageId && bridgeState.options.pageIdRouting && !bridgeState.pageOwners.has(String(args.pageId))) {
    // Only record ownership on explicit pageId, never on pagination `pageIdx`
    bridgeState.pageOwners.set(String(args.pageId), clientId);
  }

  return res;
}

export async function closeDevtoolsBridge() {
  try { await bridgeState.client?.close?.(); } catch {}
  bridgeState.client = null;
  bridgeState.transport = null;
  bridgeState.connected = false;
  bridgeState.pageOwners.clear();
  return { ok: true };
}

export async function reconnectDevtoolsBridge() {
  await closeDevtoolsBridge();
  await ensureBridgeClient();
  return getDevtoolsStatus();
}

export function createDevtoolsBridge({ rootDir, getConfig = () => ({}), redactText = (s) => s } = {}) {
  configureDevtoolsBridge({ rootDir, ...(getConfig() || {}) });
  return {
    getStatus: () => getDevtoolsStatus(),
    reconnect: () => reconnectDevtoolsBridge(),
    close: () => closeDevtoolsBridge(),
    callTool: async ({ tool, args = {}, clientId = "local" } = {}) => {
      configureDevtoolsBridge({ rootDir, ...(getConfig() || {}) });
      const res = await callDevtoolsTool(tool, args, { clientId });
      if (Array.isArray(res?.content)) {
        return {
          ...res,
          content: res.content.map((b) => (
            b?.type === "text" && typeof b.text === "string"
              ? { ...b, text: redactText(b.text) }
              : b
          ))
        };
      }
      return res;
    }
  };
}
