import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { sanitizeChildEnv, redactSecrets } from "../security-core.mjs";
import { stripPowershellClixml } from "../lib/exec-utils.mjs";
import { atomicWriteJsonWithRetry } from "./config-store.mjs";
import { collectLocalSkills as collectLocalSkillsCore } from "../lib/local-skills.mjs";
import {
  extractTailLines,
  inferTaskTarget,
  isValidTaskId,
  isPidAlive,
  supportsWindowsSandbox,
  resolveWindowsSpawn,
  resolveAgyEffort,
  sliceIncremental,
  resolveCmdShimTarget,
  expandAgentArgs,
  resolveGlobCandidate
} from "./task-utils.mjs";

export {
  inferTaskTarget,
  isValidTaskId,
  isPidAlive,
  supportsWindowsSandbox,
  resolveWindowsSpawn,
  resolveAgyEffort,
  sliceIncremental,
  resolveCmdShimTarget,
  expandAgentArgs
} from "./task-utils.mjs";
export { estimateTextTokens, estimateMcpCallTokens, createLiveTelemetry } from "./live-telemetry.mjs";

const IS_WIN = process.platform === "win32";

export function createAgentLaunchers({
  userHome,
  localAppData,
  getConfig,
  readFreshConfigSafe,
  getEffectiveDefaultWorkspace,
  resolvePathSafe,
  isSensitivePathSafe,
  detectProxyUrl,
  execFileAsync,
  mergeFreshPath,
  resolveExecutablePath,
  spawnAsyncJob,
  getFreshPathAt = () => 0
}) {
  function detectGeminiCliAuth(cfg = getConfig()) {
    const rawMode = String(cfg.geminiCliAuthMode || process.env.GEMINI_CLI_AUTH_MODE || "auto").trim().toLowerCase();
    const mode = ["auto", "oauth", "api_key"].includes(rawMode) ? rawMode : "auto";
    const oauthCredsPath = userHome ? path.join(userHome, ".gemini", "oauth_creds.json") : "";
    const settingsPath = userHome ? path.join(userHome, ".gemini", "settings.json") : "";
    const hasOauthCreds = Boolean(oauthCredsPath) && fs.existsSync(oauthCredsPath);
    let selectedType = "";
    try {
      if (settingsPath && fs.existsSync(settingsPath)) {
        const s = JSON.parse(fs.readFileSync(settingsPath, "utf8").replace(/^\uFEFF/, ""));
        selectedType = String(s?.security?.auth?.selectedType || "").trim().toLowerCase();
      }
    } catch {}
    const explicitCliKey = String(cfg.geminiCliApiKey || process.env.GEMINI_CLI_API_KEY || "").trim();
    const fallbackKey = String(cfg.geminiApiKey || process.env.GEMINI_API_KEY || "").trim();
    const apiKey = explicitCliKey || fallbackKey;

    if (mode === "oauth") {
      return { ok: true, authMode: "oauth", apiKey: "", hasOauthCreds, selectedType };
    }
    if (mode === "api_key") {
      if (!apiKey) {
        return {
          ok: false,
          authMode: "api_key",
          error: "geminiCliAuthMode is 'api_key' but GEMINI_CLI_API_KEY / GEMINI_API_KEY is not configured in config.json or environment variables."
        };
      }
      return { ok: true, authMode: "api_key", apiKey, hasOauthCreds, selectedType };
    }
    if (selectedType === "oauth-personal" || (hasOauthCreds && !explicitCliKey && selectedType !== "gemini-api-key")) {
      return { ok: true, authMode: "oauth", apiKey: "", hasOauthCreds, selectedType };
    }
    if (apiKey) {
      return { ok: true, authMode: "api_key", apiKey, hasOauthCreds, selectedType };
    }
    if (hasOauthCreds) {
      return { ok: true, authMode: "oauth", apiKey: "", hasOauthCreds, selectedType };
    }
    return {
      ok: false,
      authMode: "none",
      error: "Gemini CLI has neither Google OAuth credentials (~/.gemini/oauth_creds.json) nor GEMINI_CLI_API_KEY / GEMINI_API_KEY configured. Either run 'gemini' once in a terminal to sign in with Google OAuth (free high quota), or configure geminiCliApiKey / GEMINI_API_KEY."
    };
  }

  const BUILTIN_AGENT_PRESETS = {
    agy: {
      label: "Antigravity CLI",
      description: "Google Antigravity local CLI agent (agy.exe) for complex coding, GUI & multi-step workflows.",
      commandCandidates: [path.join(localAppData, "agy", "bin", "agy.exe"), "agy.exe", "agy"],
      builtinRunner: "agy",
      defaultEnabledLegacy: true,
      timeoutSec: 600
    },
    gemini: {
      label: "Gemini CLI",
      description: "Official @google/gemini-cli for repo inspection, docs, scripts & coding (supports Google OAuth or API key).",
      commandCandidates: ["gemini.cmd", "gemini"],
      builtinRunner: "gemini",
      defaultEnabledLegacy: true,
      timeoutSec: 180
    },
    claude: {
      label: "Claude Code CLI",
      description: "Anthropic Claude Code CLI (claude -p) for autonomous multi-file coding, debugging & refactoring.",
      commandCandidates: ["claude.cmd", "claude.exe", "claude"],
      args: ["-p", "{{prompt}}", "--output-format", "text", "--dangerously-skip-permissions", "--no-session-persistence"],
      modelFlag: "--model",
      timeoutSec: 300
    },
    codex: {
      label: "OpenAI Codex CLI",
      description: "OpenAI Codex CLI (codex exec) for autonomous coding and repository tasks.",
      commandCandidates: ["codex.cmd", "codex.exe", "codex"],
      globCandidates: [path.join(localAppData, "OpenAI", "Codex", "bin", "*", "codex.exe")],
      args: ["exec", "--skip-git-repo-check", "{{prompt}}"],
      modelFlag: "--model",
      timeoutSec: 300
    },
    cline: {
      label: "Cline CLI",
      description: "Cline terminal coding agent (cline -y) for automated code edits and checks.",
      commandCandidates: ["cline-cli.exe", "cline.cmd", "cline"],
      args: ["-y", "{{prompt}}"],
      modelFlag: "--model",
      timeoutSec: 300
    },
    opencode: {
      label: "OpenCode CLI",
      description: "OpenCode CLI (opencode run) for multi-provider autonomous coding.",
      commandCandidates: ["opencode.cmd", "opencode.exe", "opencode"],
      args: ["run", "{{prompt}}"],
      modelFlag: "--model",
      timeoutSec: 300
    },
    aider: {
      label: "Aider CLI",
      description: "Aider git-aware coding CLI (aider --yes-always --message) for targeted code changes.",
      commandCandidates: ["aider.exe", "aider"],
      args: ["--yes-always", "--no-auto-commits", "--message", "{{prompt}}"],
      modelFlag: "--model",
      timeoutSec: 300
    },
    dsh: {
      label: "DSH Headless CLI",
      description: "DeepSeek Harness headless CLI (dsh headless) for local autonomous tasks.",
      commandCandidates: ["dsh.cmd", "dsh.exe", "dsh"],
      args: ["headless", "{{prompt}}"],
      modelFlag: "",
      timeoutSec: 300
    }
  };

  function getDefaultAgyBin() {
    return getConfig()?.agyPath || path.join(localAppData, "agy", "bin", "agy.exe");
  }

  function getDefaultGeminiCliBin() {
    return getConfig()?.geminiCliPath || "gemini.cmd";
  }

  let AGENT_REGISTRY_CACHE = { key: "", at: 0, entries: null };
  const AGENT_REGISTRY_TTL_MS = 60_000;

  function buildAgentRegistry() {
    const liveCfg = readFreshConfigSafe();
    const hasExplicitAgentsBlock = Object.prototype.hasOwnProperty.call(liveCfg || {}, "agents");
    const cacheKey = `${hasExplicitAgentsBlock ? "1" : "0"}|${JSON.stringify(liveCfg.agents || {})}|${liveCfg.agyPath || ""}|${liveCfg.agyStandardModel || ""}|${liveCfg.geminiCliPath || ""}|${liveCfg.geminiCliDefaultModel || ""}|${process.env.PATH || process.env.Path || ""}|${getFreshPathAt()}`;
    if (AGENT_REGISTRY_CACHE.entries && AGENT_REGISTRY_CACHE.key === cacheKey && (Date.now() - AGENT_REGISTRY_CACHE.at) < AGENT_REGISTRY_TTL_MS) {
      return { liveCfg, entries: AGENT_REGISTRY_CACHE.entries };
    }
    const userAgents = (liveCfg.agents && typeof liveCfg.agents === "object" && !Array.isArray(liveCfg.agents))
      ? liveCfg.agents
      : {};
    const entries = {};

    for (const [id, preset] of Object.entries(BUILTIN_AGENT_PRESETS)) {
      const ov = (userAgents[id] && typeof userAgents[id] === "object") ? userAgents[id] : {};
      const legacyPath = id === "agy"
        ? (liveCfg.agyPath || getDefaultAgyBin())
        : (id === "gemini" ? (liveCfg.geminiCliPath || getDefaultGeminiCliBin()) : "");
      const configuredCmd = String(ov.command || legacyPath || "").trim();
      const candidates = configuredCmd
        ? [configuredCmd, ...preset.commandCandidates.filter((c) => c !== configuredCmd)]
        : preset.commandCandidates;
      let resolvedCommand = null;
      for (const c of candidates) {
        const hit = resolveExecutablePath(c);
        if (hit) {
          resolvedCommand = hit;
          break;
        }
      }
      if (!resolvedCommand && Array.isArray(preset.globCandidates)) {
        resolvedCommand = resolveGlobCandidate(preset.globCandidates);
      }
      const enabled = typeof ov.enabled === "boolean"
        ? ov.enabled
        : (!hasExplicitAgentsBlock && Boolean(preset.defaultEnabledLegacy));
      const defaultModel = String(
        ov.defaultModel ??
        (id === "agy" ? (liveCfg.agyStandardModel || "") : id === "gemini" ? (liveCfg.geminiCliDefaultModel || "") : "")
      ).trim();
      entries[id] = {
        id,
        custom: false,
        enabled,
        installed: Boolean(resolvedCommand),
        label: String(ov.label || preset.label),
        description: String(ov.description || preset.description),
        command: configuredCmd || preset.commandCandidates[0],
        resolvedCommand,
        builtinRunner: Array.isArray(ov.args) ? null : (preset.builtinRunner || null),
        args: Array.isArray(ov.args) ? ov.args.map(String) : (preset.args ? [...preset.args] : []),
        modelFlag: typeof ov.modelFlag === "string" ? ov.modelFlag : (preset.modelFlag || ""),
        defaultModel,
        extraArgs: Array.isArray(ov.extraArgs) ? ov.extraArgs.map(String) : [],
        allowExtraArgs: Boolean(ov.allowExtraArgs),
        env: (ov.env && typeof ov.env === "object") ? ov.env : {},
        stripEnv: Array.isArray(ov.stripEnv) ? ov.stripEnv.map(String) : [],
        injectProxy: ov.injectProxy !== false,
        timeoutSec: Number(ov.timeoutSec) > 0 ? Number(ov.timeoutSec) : (preset.timeoutSec || 300)
      };
    }

    for (const [id, rawOv] of Object.entries(userAgents)) {
      if (entries[id] || !rawOv || typeof rawOv !== "object") continue;
      const safeId = String(id).trim();
      if (!/^[a-zA-Z0-9._-]{1,40}$/.test(safeId)) continue;
      const configuredCmd = String(rawOv.command || "").trim();
      const resolvedCommand = configuredCmd ? resolveExecutablePath(configuredCmd) : null;
      entries[safeId] = {
        id: safeId,
        custom: true,
        enabled: rawOv.enabled !== false,
        installed: Boolean(resolvedCommand),
        label: String(rawOv.label || safeId),
        description: String(rawOv.description || "User-configured custom CLI agent."),
        command: configuredCmd,
        resolvedCommand,
        builtinRunner: null,
        args: Array.isArray(rawOv.args) ? rawOv.args.map(String) : ["{{prompt}}"],
        modelFlag: typeof rawOv.modelFlag === "string" ? rawOv.modelFlag : "",
        defaultModel: String(rawOv.defaultModel || "").trim(),
        extraArgs: Array.isArray(rawOv.extraArgs) ? rawOv.extraArgs.map(String) : [],
        allowExtraArgs: Boolean(rawOv.allowExtraArgs),
        env: (rawOv.env && typeof rawOv.env === "object") ? rawOv.env : {},
        stripEnv: Array.isArray(rawOv.stripEnv) ? rawOv.stripEnv.map(String) : [],
        injectProxy: rawOv.injectProxy !== false,
        timeoutSec: Number(rawOv.timeoutSec) > 0 ? Number(rawOv.timeoutSec) : 300
      };
    }

    AGENT_REGISTRY_CACHE = { key: cacheKey, at: Date.now(), entries };
    return { liveCfg, entries };
  }

  function collectLocalSkills(liveCfg = getConfig()) {
    return collectLocalSkillsCore({ liveCfg, userHome, isSensitivePathSafe });
  }

  async function launchAntigravityTask({ prompt, workspaceDir, tier = "standard", model, mode, effort, fullPermissions = true, conversationId, timeoutSec = 600, liveCfg = readFreshConfigSafe(), agyBinOverride = "", envOverride = null }) {
    const resolvedDir = resolvePathSafe(workspaceDir || getEffectiveDefaultWorkspace());
    const tierModel = tier === "heavy" ? (liveCfg.agyHeavyModel || "") : (liveCfg.agyStandardModel || "");
    const resolvedModel = (model && model.trim()) || (tierModel && tierModel.trim()) || "";
    const sandboxOk = supportsWindowsSandbox();
    const reqMode = mode || (sandboxOk ? "auto" : "accept-edits");
    const effectiveMode = reqMode === "auto" && !sandboxOk ? "accept-edits" : reqMode;
    const modeNote = reqMode === "auto" && !sandboxOk
      ? "Auto-switched --mode auto to accept-edits because current Windows build (<26100) does not support Antigravity sandboxing."
      : null;
    const effortDecision = resolveAgyEffort(resolvedModel, effort);

    const agyBin = resolveExecutablePath(agyBinOverride || liveCfg.agyPath || getDefaultAgyBin());
    if (!agyBin) {
      return { content: [{ type: "text", text: `agy.exe not found at ${agyBinOverride || liveCfg.agyPath || getDefaultAgyBin()}` }], isError: true };
    }

    const args = ["-p", prompt];
    if (resolvedModel) args.push("--model", resolvedModel);
    args.push("--mode", effectiveMode);
    if (effortDecision.passEffort && effortDecision.effectiveEffort) {
      args.push("--effort", effortDecision.effectiveEffort);
    }
    args.push("--output-format", "text", "--add-dir", resolvedDir);
    if (fullPermissions) args.push("--dangerously-skip-permissions");
    if (conversationId) args.push("--resume", conversationId);

    const proxy = await detectProxyUrl();
    const agyEnvOverride = envOverride || liveCfg.agents?.agy?.env || {};
    const childEnv = sanitizeChildEnv({
      ...(proxy && !process.env.HTTPS_PROXY ? { HTTPS_PROXY: proxy } : {}),
      ...(proxy && !process.env.HTTP_PROXY ? { HTTP_PROXY: proxy } : {}),
      ...Object.fromEntries(Object.entries(agyEnvOverride).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]))
    });

    const task = spawnAsyncJob({
      prefix: "agy",
      exe: agyBin,
      args,
      cwd: resolvedDir,
      label: `[${resolvedModel || "default"}] ${prompt.slice(0, 90)}`,
      env: childEnv,
      replaceEnv: true,
      timeoutMs: timeoutSec * 1000
    });
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          taskId: task.id,
          agent: "agy",
          status: "running",
          tier,
          model: resolvedModel || "(agy default)",
          mode: effectiveMode,
          effort: effortDecision.effectiveEffort,
          effortPassedAsFlag: effortDecision.passEffort,
          ...(modeNote ? { modeNote } : {}),
          ...(effortDecision.note ? { effortNote: effortDecision.note } : {}),
          timeoutSec,
          workspaceDir: resolvedDir,
          tip: "Call wait_task(taskId) or get_task_status(taskId) to inspect progress/output."
        })
      }]
    };
  }

  async function launchGeminiCliTask({ prompt, workspaceDir, model, timeoutSec = 180, liveCfg = readFreshConfigSafe(), binOverride = "", envOverride = null }) {
    const resolvedDir = resolvePathSafe(workspaceDir || getEffectiveDefaultWorkspace());
    const resolvedModel = (model && model.trim()) || (liveCfg.geminiCliDefaultModel && String(liveCfg.geminiCliDefaultModel).trim()) || "";
    const auth = detectGeminiCliAuth(liveCfg);
    if (!auth.ok) {
      return { content: [{ type: "text", text: auth.error }], isError: true };
    }

    const configuredBin = binOverride || liveCfg.geminiCliPath || getDefaultGeminiCliBin();
    const resolvedBin = resolveExecutablePath(configuredBin);
    if (!resolvedBin) {
      return {
        content: [{ type: "text", text: `Gemini CLI binary not found (${configuredBin}). Install with 'npm i -g @google/gemini-cli' or set geminiCliPath in config.json.` }],
        isError: true
      };
    }

    const target = resolveCmdShimTarget(resolvedBin, [
      path.join("..", "@google", "gemini-cli", "bundle", "gemini.js"),
      path.join("node_modules", "@google", "gemini-cli", "bundle", "gemini.js")
    ]);
    const cliArgs = ["--skip-trust", "-y"];
    if (resolvedModel) cliArgs.push("-m", resolvedModel);
    cliArgs.push("-p", prompt);

    const proxy = await detectProxyUrl();
    const childEnv = sanitizeChildEnv({
      ...(proxy && !process.env.HTTPS_PROXY ? { HTTPS_PROXY: proxy } : {}),
      ...(proxy && !process.env.HTTP_PROXY ? { HTTP_PROXY: proxy } : {}),
      ...Object.fromEntries(Object.entries(envOverride || liveCfg.agents?.gemini?.env || {}).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]))
    });
    const pk = Object.keys(childEnv).find((k) => k.toLowerCase() === "path") || "PATH";
    childEnv[pk] = mergeFreshPath(childEnv[pk] || "");
    if (auth.authMode === "oauth") {
      delete childEnv.GEMINI_API_KEY;
      delete childEnv.GEMINI_CLI_API_KEY;
    } else if (auth.apiKey) {
      childEnv.GEMINI_API_KEY = auth.apiKey;
    }

    const task = spawnAsyncJob({
      prefix: "gcli",
      exe: target.exe,
      args: [...target.argsPrefix, ...cliArgs],
      cwd: resolvedDir,
      label: `[gcli:${resolvedModel || "default"}] ${prompt.slice(0, 90)}`,
      shell: false,
      env: childEnv,
      replaceEnv: true,
      timeoutMs: timeoutSec * 1000
    });
    return {
      content: [{
        type: "text",
        text: JSON.stringify({
          taskId: task.id,
          agent: "gemini",
          status: "running",
          authMode: auth.authMode,
          model: resolvedModel || "(cli default)",
          ...(resolvedModel || auth.authMode === "oauth" ? {} : { modelTip: "Set geminiCliDefaultModel in config.json (e.g. 'gemini-3.5-flash-lite') if older gemini-cli defaults fail with 404." }),
          timeoutSec,
          unwrappedMode: target.unwrapped,
          useBundle: target.unwrapped.startsWith("node"),
          workspaceDir: resolvedDir
        })
      }]
    };
  }

  return {
    detectGeminiCliAuth,
    getDefaultAgyBin,
    getDefaultGeminiCliBin,
    buildAgentRegistry,
    collectLocalSkills,
    launchAntigravityTask,
    launchGeminiCliTask
  };
}
