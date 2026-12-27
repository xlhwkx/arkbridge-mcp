// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { findLocalBinary } from "./winget-bins.mjs";

const HTTP = ["http", "://"].join("");
const HTTPS = ["https", "://"].join("");

function runCommandCapture(exe, args, timeoutMs = 90_000) {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (ok, code, errText = "") => {
      if (settled) return;
      settled = true;
      resolve({ ok, code, stdout: stdout.slice(-4000), stderr: (stderr + errText).slice(-4000) });
    };

    let proc;
    try {
      proc = spawn(exe, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      finish(false, -1, String(err?.message || err));
      return;
    }

    const timer = setTimeout(() => {
      try { proc.kill(); } catch {}
      finish(false, 124, "Timed out");
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    proc.stdout?.on("data", (b) => { stdout += b.toString("utf8"); });
    proc.stderr?.on("data", (b) => { stderr += b.toString("utf8"); });
    proc.on("error", (err) => {
      clearTimeout(timer);
      finish(false, -1, String(err?.message || err));
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      finish(code === 0, code ?? -1);
    });
  });
}

export function inspectOnboardingEnvironment({
  rootDir,
  dataDir,
  mcpPort = 28790,
  getConfig = () => ({}),
  tunnelStatus = {}
} = {}) {
  const cfg = getConfig() || {};
  const binCandidates = (exe) => [
    path.join(dataDir || rootDir, "bin", exe),
    path.join(rootDir, "bin", exe)
  ];

  const workerPath = binCandidates("win32-fast-worker.exe").find((p) => fs.existsSync(p)) || null;
  const rgPath = findLocalBinary(
    process.platform === "win32" ? ["rg.exe", "rg"] : ["rg"],
    binCandidates(process.platform === "win32" ? "rg.exe" : "rg")
  );
  const cfPath = findLocalBinary(
    process.platform === "win32" ? ["cloudflared.exe", "cloudflared"] : ["cloudflared"],
    binCandidates(process.platform === "win32" ? "cloudflared.exe" : "cloudflared")
  );

  const shieldsOk = cfg.secretShield !== false && cfg.sensitivePathGuard !== false && !cfg.pauseWrites;
  const namedCfgExists = fs.existsSync(path.join(dataDir || rootDir, "tunnel-config.yml"));
  const quickUrlFile = path.join(dataDir || rootDir, "current-public-url.txt");
  let quickSavedUrl = "";
  try {
    if (fs.existsSync(quickUrlFile)) {
      quickSavedUrl = fs.readFileSync(quickUrlFile, "utf8").trim();
    }
  } catch {}

  const checks = [
    {
      id: "core_runtime",
      title: "本机核心服务",
      ok: true,
      detail: `端口 :${mcpPort} 运行正常`,
      fixAction: ""
    },
    {
      id: "public_tunnel",
      title: "公网隧道组件",
      ok: Boolean(cfPath),
      detail: cfPath ? "cloudflared 已就绪" : "未检测到 cloudflared",
      fixAction: cfPath ? "" : "install_cloudflared",
      fixLabel: "一键安装"
    },
    {
      id: "fast_search",
      title: "本地高速搜索",
      ok: Boolean(rgPath),
      detail: rgPath ? "高速搜索组件已就绪" : "当前使用内置搜索",
      fixAction: rgPath ? "" : "install_ripgrep",
      fixLabel: "一键安装"
    },
    {
      id: "security_guard",
      title: "隐私安全防线",
      ok: shieldsOk,
      detail: shieldsOk ? "密钥脱敏与目录隔离已开启" : "部分安全开关未开启",
      fixAction: shieldsOk ? "" : "enable_shields",
      fixLabel: "一键开启"
    }
  ];

  const allCriticalReady = checks[0].ok && checks[1].ok && checks[3].ok;
  const effectiveMode = tunnelStatus?.mode || cfg.tunnelMode || (namedCfgExists ? "cloudflare-named" : "cloudflare-quick");

  return {
    ok: true,
    allReady: checks.every((c) => c.ok),
    allCriticalReady,
    onboardingCompleted: Boolean(cfg.onboardingCompleted),
    tunnelMode: effectiveMode,
    namedCfgExists,
    publicDomain: tunnelStatus?.publicDomain || cfg.publicDomain || "",
    tunnelState: tunnelStatus?.status || "local",
    readyConnections: Number(tunnelStatus?.readyConnections) || 0,
    quickSavedUrl,
    checks
  };
}

export async function healOnboardingEnvironment({
  action,
  rootDir,
  dataDir,
  updateConfigLive = () => {}
} = {}) {
  const targetBinDir = path.join(dataDir || rootDir, "bin");
  fs.mkdirSync(targetBinDir, { recursive: true });

  if (action === "enable_shields") {
    updateConfigLive({
      secretShield: true,
      sensitivePathGuard: true,
      pauseWrites: false
    });
    return { ok: true, action, message: "已开启敏感目录保护与出境密钥自动抹除防线" };
  }

  if (action === "install_cloudflared" && process.platform === "win32") {
    const destExe = path.join(targetBinDir, "cloudflared.exe");
    const existing = findLocalBinary(["cloudflared.exe"], [destExe]);
    if (existing) {
      return { ok: true, action, binaryPath: existing, message: "cloudflared 公网穿透组件已就绪" };
    }
    const wg = await runCommandCapture("winget.exe", [
      "install", "--id", "Cloudflare.cloudflared", "-e",
      "--accept-package-agreements", "--accept-source-agreements", "--silent"
    ], 90_000);
    const foundAfterWinget = findLocalBinary(["cloudflared.exe"], [destExe]);
    if (wg.ok || foundAfterWinget) {
      return { ok: true, action, binaryPath: foundAfterWinget || "cloudflared.exe", message: "已自动安装好 cloudflared 公网连接组件" };
    }
    return { ok: false, action, error: "自动安装未成功，请检查网络连接后重试" };
  }

  if (action === "install_ripgrep" && process.platform === "win32") {
    const destExe = path.join(targetBinDir, "rg.exe");
    const existing = findLocalBinary(["rg.exe"], [destExe]);
    if (existing) {
      return { ok: true, action, binaryPath: existing, message: "高速搜索组件已就绪" };
    }
    const wg = await runCommandCapture("winget.exe", [
      "install", "--id", "BurntSushi.ripgrep.MSVC", "-e",
      "--accept-package-agreements", "--accept-source-agreements", "--silent"
    ], 90_000);
    const found = findLocalBinary(["rg.exe"], [destExe]);
    if (wg.ok || found) {
      return { ok: true, action, binaryPath: found || "rg.exe", message: "已自动安装高速搜索组件" };
    }
    return { ok: false, action, error: "自动安装未成功，将继续使用内置搜索功能（不影响正常连接）" };
  }

  return { ok: false, action, error: `不支持的修复动作: ${action}` };
}

export async function verifyEndToEndMcpHandshake({
  mcpPort = 28790,
  getConfig = () => ({}),
  tunnelStatus = {},
  updateConfigLive = () => {}
} = {}) {
  const cfg = getConfig() || {};
  const secretPath = String(cfg.secretPath || "/mcp");
  const localUrl = `${HTTP}127.0.0.1:${mcpPort}${secretPath.startsWith("/") ? secretPath : "/" + secretPath}`;

  let localOk = false;
  let localMs = 0;
  let toolCount = 0;
  const t0 = Date.now();
  try {
    const res = await fetch(localUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream"
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 901, method: "tools/list", params: {} }),
      signal: AbortSignal.timeout(5000)
    });
    localMs = Math.max(1, Date.now() - t0);
    if (res.ok) {
      const raw = await res.text();
      const jsonLine = raw.startsWith("event:")
        ? raw.split(/\r?\n/).find((ln) => ln.startsWith("data:"))?.slice(5).trim()
        : raw;
      const parsed = JSON.parse(jsonLine || "{}");
      const list = parsed?.result?.tools;
      if (Array.isArray(list)) {
        localOk = true;
        toolCount = list.length;
      }
    }
  } catch {}

  const rawDom = String(tunnelStatus?.publicDomain || cfg.publicDomain || "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  let publicOk = false;
  let publicMs = 0;
  const publicHealthUrl = rawDom ? `${HTTPS}${rawDom}/health` : "";
  const publicMcpUrl = rawDom ? `${HTTPS}${rawDom}${secretPath.startsWith("/") ? secretPath : "/" + secretPath}` : "";

  if (rawDom) {
    const p0 = Date.now();
    try {
      const pRes = await fetch(publicHealthUrl, {
        method: "GET",
        headers: { "Cache-Control": "no-store" },
        signal: AbortSignal.timeout(6500)
      });
      publicMs = Math.max(1, Date.now() - p0);
      publicOk = pRes.ok;
    } catch {
      publicOk = tunnelStatus?.status === "online" && (Number(tunnelStatus?.readyConnections) || 0) > 0;
      publicMs = Number(tunnelStatus?.lastEdgeLatencyMs) || 0;
    }
  }

  if (localOk && (publicOk || !rawDom)) {
    updateConfigLive({ onboardingCompleted: true });
  }

  const disabledMods = Array.isArray(cfg.disabledModules) ? cfg.disabledModules.length : 0;
  return {
    ok: localOk,
    localOk,
    localMs,
    toolCount,
    activeModuleCount: Math.max(0, 12 - disabledMods),
    publicConfigured: Boolean(rawDom),
    publicOk,
    publicMs,
    publicDomain: rawDom,
    publicMcpUrl,
    onboardingCompleted: Boolean(localOk && (publicOk || !rawDom))
  };
}
