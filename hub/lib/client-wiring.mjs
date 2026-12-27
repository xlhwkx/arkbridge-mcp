// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

// ArkBridge Microkernel — 24-Client 2026 MCP Ecosystem Wiring & Self-Healing OS Service Manager
// Atomically wires/unwires ArkBridge MCP into local AI IDEs, plugins, desktop apps & CLI agents
// with `.arkbridge.bak` backups, leaving 100% of existing servers and user settings untouched.

const HTTP = ["http", "://"].join("");
const HTTPS = ["https", "://"].join("");

export function buildClientCatalog({
  userHome = os.homedir(),
  appData = process.env.APPDATA || path.join(userHome, "AppData", "Roaming"),
  localAppData = process.env.LOCALAPPDATA || path.join(userHome, "AppData", "Local")
} = {}) {
  const isWin = process.platform === "win32";
  const isMac = process.platform === "darwin";

  const appSupportDir = (appName) =>
    isWin
      ? path.join(appData, appName)
      : isMac
        ? path.join(userHome, "Library", "Application Support", appName)
        : path.join(userHome, ".config", appName);

  const claudeDesktopPath = path.join(appSupportDir("Claude"), "claude_desktop_config.json");
  const vscodeMcpPath = path.join(appSupportDir("Code"), "User", "mcp.json");
  const traeMcpPath = path.join(appSupportDir("Trae"), "User", "mcp.json");
  const zedSettingsPath = isWin
    ? path.join(appData, "Zed", "settings.json")
    : path.join(userHome, ".config", "zed", "settings.json");
  const clineSettingsPath = path.join(
    appSupportDir("Code"),
    "User",
    "globalStorage",
    "saoudrizwan.claude-dev",
    "settings",
    "cline_mcp_settings.json"
  );
  const augmentSettingsPath = path.join(
    appSupportDir("Code"),
    "User",
    "globalStorage",
    "augment.vscode-augment",
    "mcp.json"
  );

  return [
    // ==================== 1. 智能代码编辑器 (AI IDE · 8 款) ====================
    {
      id: "cursor",
      name: "Cursor",
      vendor: "Anysphere",
      category: "AI IDE",
      wireType: "local",
      rootKey: "mcpServers",
      configPath: path.join(userHome, ".cursor", "mcp.json"),
      detectPath: path.join(userHome, ".cursor"),
      guideZh: "自动写入 ~/.cursor/mcp.json，Composer 智能体启动即生效"
    },
    {
      id: "windsurf",
      name: "Windsurf",
      vendor: "Cognition / Codeium",
      category: "AI IDE",
      wireType: "local",
      rootKey: "mcpServers",
      configPath: path.join(userHome, ".codeium", "windsurf", "mcp_config.json"),
      detectPath: path.join(userHome, ".codeium", "windsurf"),
      guideZh: "自动写入 Cascade / Devin Local 本地 MCP 配置文件"
    },
    {
      id: "vscode",
      name: "VS Code (Copilot)",
      vendor: "Microsoft / GitHub",
      category: "AI IDE",
      wireType: "local",
      rootKey: "servers",
      configPath: vscodeMcpPath,
      detectPath: path.dirname(vscodeMcpPath),
      guideZh: "自动注入 VS Code Agent 模式全局 User/mcp.json"
    },
    {
      id: "antigravity",
      name: "Google Antigravity",
      vendor: "Google",
      category: "AI IDE",
      wireType: "local",
      rootKey: "mcpServers",
      configPath: path.join(userHome, ".gemini", "antigravity", "mcp_config.json"),
      detectPath: path.join(userHome, ".gemini", "antigravity"),
      guideZh: "与 Antigravity IDE 及 agy 终端共享全局工具配置"
    },
    {
      id: "trae",
      name: "Trae",
      vendor: "字节跳动",
      category: "AI IDE",
      wireType: "local",
      rootKey: "mcpServers",
      configPath: traeMcpPath,
      detectPath: path.dirname(traeMcpPath),
      guideZh: "自动注入 Trae Builder 智能体全局 MCP 服务配置"
    },
    {
      id: "zed",
      name: "Zed",
      vendor: "Zed Industries",
      category: "AI IDE",
      wireType: "local",
      rootKey: "context_servers",
      configPath: zedSettingsPath,
      detectPath: path.dirname(zedSettingsPath),
      guideZh: "自动写入 Zed context_servers 上下文服务器配置"
    },
    {
      id: "jetbrains",
      name: "JetBrains (Junie)",
      vendor: "JetBrains",
      category: "AI IDE",
      wireType: "local",
      rootKey: "mcpServers",
      configPath: path.join(userHome, ".junie", "mcp.json"),
      detectPath: isWin ? path.join(appData, "JetBrains") : path.join(userHome, ".junie"),
      guideZh: "适配 IntelliJ / PyCharm / WebStorm Junie 智能体"
    },
    {
      id: "kiro",
      name: "Kiro IDE",
      vendor: "Amazon AWS",
      category: "AI IDE",
      wireType: "local",
      rootKey: "mcpServers",
      configPath: path.join(userHome, ".kiro", "settings", "mcp.json"),
      detectPath: path.join(userHome, ".kiro"),
      guideZh: "自动写入 ~/.kiro/settings/mcp.json 规约编程环境"
    },

    // ==================== 2. 编辑器智能插件 (IDE Plugin · 3 款) ====================
    {
      id: "cline",
      name: "Cline",
      vendor: "Cline Bot",
      category: "IDE Plugin",
      wireType: "local",
      rootKey: "mcpServers",
      configPath: clineSettingsPath,
      detectPath: path.dirname(clineSettingsPath),
      guideZh: "自动注入 VS Code Cline 扩展全局 MCP 设置文件"
    },
    {
      id: "continue",
      name: "Continue",
      vendor: "Continue.dev",
      category: "IDE Plugin",
      wireType: "local",
      rootKey: "mcpServers",
      configPath: path.join(userHome, ".continue", "config.json"),
      detectPath: path.join(userHome, ".continue"),
      guideZh: "自动注入 ~/.continue/config.json Agent 工具配置"
    },
    {
      id: "augment",
      name: "Augment Code",
      vendor: "Augment",
      category: "IDE Plugin",
      wireType: "local",
      rootKey: "mcpServers",
      configPath: augmentSettingsPath,
      detectPath: path.dirname(augmentSettingsPath),
      guideZh: "自动注入 Augment Code 扩展本地 MCP 桥接清单"
    },

    // ==================== 3. 桌面与云端助手 (Desktop App · 7 款) ====================
    {
      id: "gemini-web",
      name: "Google Gemini",
      vendor: "Google",
      category: "Desktop App",
      wireType: "remote",
      rootKey: "mcpServers",
      configPath: "",
      detectPath: path.join(localAppData, "Gemini"),
      guideZh: "设置 → 已连接的应用 → 自定义应用 → 粘贴远程连接地址"
    },
    {
      id: "claude-desktop",
      name: "Claude Desktop",
      vendor: "Anthropic",
      category: "Desktop App",
      wireType: "local",
      rootKey: "mcpServers",
      configPath: claudeDesktopPath,
      detectPath: path.dirname(claudeDesktopPath),
      guideZh: "一键写入桌面端本地配置，同时兼容云端自定义连接器"
    },
    {
      id: "chatgpt",
      name: "ChatGPT",
      vendor: "OpenAI",
      category: "Desktop App",
      wireType: "remote",
      rootKey: "mcpServers",
      configPath: "",
      detectPath: "",
      guideZh: "设置 → 连接器 → 添加自定义 MCP 服务 → 粘贴远程地址"
    },
    {
      id: "cherry-studio",
      name: "Cherry Studio",
      vendor: "CherryHQ",
      category: "Desktop App",
      wireType: "snippet",
      rootKey: "mcpServers",
      configPath: "",
      detectPath: path.join(appData, "CherryStudio"),
      guideZh: "设置 → MCP 服务器 → 从剪贴板 JSON 一键导入本地服务"
    },
    {
      id: "grok",
      name: "Grok",
      vendor: "xAI",
      category: "Desktop App",
      wireType: "remote",
      rootKey: "mcpServers",
      configPath: "",
      detectPath: "",
      guideZh: "打开 Grok Connectors → 新建自定义连接器 → 填入远程地址"
    },
    {
      id: "lm-studio",
      name: "LM Studio",
      vendor: "LM Studio",
      category: "Desktop App",
      wireType: "local",
      rootKey: "mcpServers",
      configPath: path.join(userHome, ".lmstudio", "mcp.json"),
      detectPath: path.join(userHome, ".lmstudio"),
      guideZh: "自动写入 ~/.lmstudio/mcp.json 供本地大模型直接调用"
    },
    {
      id: "perplexity",
      name: "Perplexity",
      vendor: "Perplexity AI",
      category: "Desktop App",
      wireType: "remote",
      rootKey: "mcpServers",
      configPath: "",
      detectPath: path.join(localAppData, "Programs", "Perplexity"),
      guideZh: "设置 → 连接器 → 添加远程 Streamable HTTP 连接器"
    },

    // ==================== 4. 命令行编程智能体 (CLI Agent · 6 款) ====================
    {
      id: "claude-code",
      name: "Claude Code",
      vendor: "Anthropic",
      category: "CLI Agent",
      wireType: "local",
      rootKey: "mcpServers",
      configPath: path.join(userHome, ".claude.json"),
      detectPath: path.join(userHome, ".claude"),
      guideZh: "自动写入用户级 ~/.claude.json，所有终端目录即开即用"
    },
    {
      id: "codex-cli",
      name: "OpenAI Codex CLI",
      vendor: "OpenAI",
      category: "CLI Agent",
      wireType: "cli",
      rootKey: "mcpServers",
      configPath: path.join(userHome, ".codex", "config.toml"),
      detectPath: path.join(userHome, ".codex"),
      guideZh: "复制 codex mcp add 一键终端注册命令写入 config.toml"
    },
    {
      id: "gemini-cli",
      name: "Gemini CLI",
      vendor: "Google",
      category: "CLI Agent",
      wireType: "local",
      rootKey: "mcpServers",
      configPath: path.join(userHome, ".gemini", "settings.json"),
      detectPath: path.join(userHome, ".gemini"),
      guideZh: "自动写入 ~/.gemini/settings.json 全局工具列表"
    },
    {
      id: "opencode",
      name: "OpenCode",
      vendor: "SST / OpenCode",
      category: "CLI Agent",
      wireType: "local",
      rootKey: "mcpServers",
      configPath: path.join(userHome, ".config", "opencode", "mcp.json"),
      detectPath: path.join(userHome, ".config", "opencode"),
      guideZh: "自动写入 ~/.config/opencode/mcp.json 终端多模型代理"
    },
    {
      id: "warp",
      name: "Warp Terminal",
      vendor: "Warp",
      category: "CLI Agent",
      wireType: "snippet",
      rootKey: "mcpServers",
      configPath: "",
      detectPath: path.join(localAppData, "Warp"),
      guideZh: "Settings → AI → MCP Servers → 粘贴标准 JSON 服务配置"
    },
    {
      id: "qwen-code",
      name: "Qwen Code",
      vendor: "通义千问",
      category: "CLI Agent",
      wireType: "local",
      rootKey: "mcpServers",
      configPath: path.join(userHome, ".qwen", "settings.json"),
      detectPath: path.join(userHome, ".qwen"),
      guideZh: "自动写入 ~/.qwen/settings.json 供终端编码智能体调用"
    }
  ];
}

export function buildArkBridgeServerEntry({
  mode = "stdio",
  rootKey = "mcpServers",
  hubRootDir,
  nodeExe = process.execPath,
  mcpPort = 28790,
  secretPath = ""
}) {
  const serverMjs = path.join(hubRootDir, "server.mjs");
  if (mode === "http") {
    const url = `${HTTP}127.0.0.1:${mcpPort}${secretPath || "/mcp"}`;
    if (rootKey === "servers") return { type: "http", url };
    if (rootKey === "context_servers") return { settings: {}, url };
    return { transport: "streamable-http", url };
  }
  if (rootKey === "servers") {
    return { type: "stdio", command: nodeExe, args: [serverMjs, "--stdio"] };
  }
  if (rootKey === "context_servers") {
    return { command: { path: nodeExe, args: [serverMjs, "--stdio"], env: {} } };
  }
  return { command: nodeExe, args: [serverMjs, "--stdio"] };
}

export function inspectClientsStatus(opts = {}) {
  const catalog = buildClientCatalog(opts);
  return catalog.map((item) => {
    const isLocalFile = item.wireType === "local" && Boolean(item.configPath);
    const configExists = Boolean(item.configPath && fs.existsSync(item.configPath));
    const detected = configExists || Boolean(item.detectPath && fs.existsSync(item.detectPath));
    const backupPath = isLocalFile ? `${item.configPath}.arkbridge.bak` : "";
    const hasBackup = Boolean(backupPath && fs.existsSync(backupPath));
    let wired = false;
    let wiredMode = null;
    let parseError = null;

    if (isLocalFile && configExists) {
      try {
        const parsed = JSON.parse(fs.readFileSync(item.configPath, "utf8").replace(/^\uFEFF/, "") || "{}");
        const entry = parsed?.[item.rootKey]?.arkbridge;
        if (entry && typeof entry === "object") {
          wired = true;
          wiredMode = entry.url ? "http" : "stdio";
        }
      } catch (err) {
        parseError = String(err?.message || "Invalid JSON");
      }
    }

    return {
      id: item.id,
      name: item.name,
      vendor: item.vendor || "",
      category: item.category,
      wireType: item.wireType || "local",
      rootKey: item.rootKey || "mcpServers",
      configPath: item.configPath || "",
      guideZh: item.guideZh || "",
      detected,
      configExists,
      wired,
      wiredMode,
      hasBackup,
      parseError
    };
  });
}

export function wireClientConfig({
  clientId,
  mode = "stdio",
  entryKey = "arkbridge",
  customConfigPath = "",
  customRootKey = "",
  hubRootDir,
  nodeExe = process.execPath,
  mcpPort = 28790,
  secretPath = ""
}) {
  const catalog = buildClientCatalog();
  const matched = catalog.find((c) => c.id === clientId || (clientId === "codex-mcp" && c.id === "opencode"));
  const targetSpec = customConfigPath
    ? { id: clientId || "custom", name: matched?.name || clientId || "Custom Client", wireType: "local", rootKey: customRootKey || matched?.rootKey || "mcpServers", configPath: path.resolve(customConfigPath) }
    : matched;

  if (!targetSpec || !targetSpec.configPath) {
    throw new Error(`Unknown or remote-only client "${clientId}"`);
  }

  const file = targetSpec.configPath;
  const backupPath = `${file}.arkbridge.bak`;
  fs.mkdirSync(path.dirname(file), { recursive: true });

  let doc = {};
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, "utf8");
    if (!fs.existsSync(backupPath)) {
      fs.writeFileSync(backupPath, raw, "utf8");
    }
    const trimmed = raw.replace(/^\uFEFF/, "").trim();
    if (trimmed) {
      doc = JSON.parse(trimmed);
      if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
        throw new Error(`Refusing to overwrite non-object JSON config at ${file}`);
      }
    }
  }

  const rk = targetSpec.rootKey || "mcpServers";
  if (!doc[rk] || typeof doc[rk] !== "object" || Array.isArray(doc[rk])) {
    doc[rk] = {};
  }
  doc[rk][entryKey] = buildArkBridgeServerEntry({
    mode,
    rootKey: rk,
    hubRootDir,
    nodeExe,
    mcpPort,
    secretPath
  });

  const tmpPath = `${file}.arktmp_${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(doc, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, file);

  return {
    ok: true,
    action: "wired",
    clientId: targetSpec.id,
    mode,
    configPath: file,
    backupCreated: fs.existsSync(backupPath)
  };
}

export function unwireClientConfig({
  clientId,
  entryKey = "arkbridge",
  restoreBackup = false,
  customConfigPath = "",
  customRootKey = ""
}) {
  const catalog = buildClientCatalog();
  const matched = catalog.find((c) => c.id === clientId || (clientId === "codex-mcp" && c.id === "opencode"));
  const targetSpec = customConfigPath
    ? { id: clientId || "custom", rootKey: customRootKey || matched?.rootKey || "mcpServers", configPath: path.resolve(customConfigPath) }
    : matched;

  if (!targetSpec || !targetSpec.configPath) throw new Error(`Unknown client "${clientId}"`);
  const file = targetSpec.configPath;
  const backupPath = `${file}.arkbridge.bak`;

  if (restoreBackup && fs.existsSync(backupPath)) {
    const bakRaw = fs.readFileSync(backupPath, "utf8");
    fs.writeFileSync(file, bakRaw, "utf8");
    return { ok: true, action: "restored_backup", clientId: targetSpec.id, configPath: file };
  }

  if (!fs.existsSync(file)) {
    return { ok: true, action: "noop_missing", clientId: targetSpec.id, configPath: file };
  }

  const doc = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "") || "{}");
  const rk = targetSpec.rootKey || "mcpServers";
  let removed = false;
  if (doc?.[rk] && typeof doc[rk] === "object" && Object.hasOwn(doc[rk], entryKey)) {
    delete doc[rk][entryKey];
    removed = true;
  }

  const tmpPath = `${file}.arktmp_${process.pid}`;
  fs.writeFileSync(tmpPath, JSON.stringify(doc, null, 2) + "\n", "utf8");
  fs.renameSync(tmpPath, file);

  return { ok: true, action: "unwired", removed, clientId: targetSpec.id, configPath: file };
}

export function buildGeminiWebPairingProfile({ mcpPort = 28790, publicOrigin = "", secretPath = "", oauthPin = "" } = {}) {
  const cleanPublic = String(publicOrigin || "").trim().replace(/\/+$/, "");
  const effectiveOrigin = cleanPublic
    ? (/^https?:\/\//i.test(cleanPublic) ? cleanPublic : `${HTTPS}${cleanPublic}`)
    : `${HTTP}127.0.0.1:${mcpPort}`;

  return {
    oauthEndpoint: `${effectiveOrigin}/mcp`,
    capabilityEndpoint: secretPath ? `${effectiveOrigin}${secretPath}` : null,
    localHttpEndpoint: `${HTTP}127.0.0.1:${mcpPort}${secretPath || "/mcp"}`,
    authorizationServerMetadata: `${effectiveOrigin}/.well-known/oauth-authorization-server`,
    protectedResourceMetadata: `${effectiveOrigin}/.well-known/oauth-protected-resource`,
    approvalPin: oauthPin || null
  };
}

export function manageOsAutostartService({
  action = "status",
  hubRootDir,
  rootDir,
  nodeExe = process.execPath,
  taskName = "ArkBridgeMcpDaemon"
} = {}) {
  const effectiveRoot = hubRootDir || rootDir;
  const runAllPath = path.join(effectiveRoot, "run-all.mjs");
  const nativePanelPath = path.join(effectiveRoot, "bin", "hub-panel.exe");
  if (process.platform === "win32") {
    if (action === "status") {
      try {
        const out = execFileSync("schtasks.exe", ["/Query", "/TN", taskName, "/FO", "CSV", "/NH"], {
          encoding: "utf8",
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"]
        }).trim();
        return { ok: true, platform: "win32", installed: Boolean(out), taskName, detail: out };
      } catch {
        return { ok: true, platform: "win32", installed: false, taskName };
      }
    }
    if (action === "install") {
      const cmdLine = fs.existsSync(nativePanelPath)
        ? `"${nativePanelPath}" --island`
        : `powershell.exe -NoProfile -WindowStyle Hidden -Command "Start-Process -WindowStyle Hidden -FilePath '${nodeExe.replace(/'/g, "''")}' -ArgumentList '\\"${runAllPath.replace(/'/g, "''")}\\"'"`;
      execFileSync("schtasks.exe", ["/Create", "/F", "/SC", "ONLOGON", "/TN", taskName, "/TR", cmdLine], {
        encoding: "utf8",
        windowsHide: true
      });
      return { ok: true, platform: "win32", installed: true, taskName, command: cmdLine };
    }
    if (action === "uninstall") {
      try {
        execFileSync("schtasks.exe", ["/Delete", "/F", "/TN", taskName], { encoding: "utf8", windowsHide: true });
      } catch {}
      return { ok: true, platform: "win32", installed: false, taskName };
    }
  }
  return { ok: false, platform: process.platform, error: `Unsupported service action "${action}" on ${process.platform}` };
}
