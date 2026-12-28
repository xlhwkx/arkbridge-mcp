// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createSecretVault } from "./lib/secret-vault.mjs";
import { readLocalSkill } from "./lib/local-skills.mjs";
import { DEFAULT_BUILTIN_ENHANCEMENT_SERVERS } from "./mcp-hub.mjs";
import {
  inspectClientsStatus,
  wireClientConfig,
  unwireClientConfig,
  buildGeminiWebPairingProfile,
  manageOsAutostartService
} from "./lib/client-wiring.mjs";
import {
  inspectOnboardingEnvironment,
  healOnboardingEnvironment,
  verifyEndToEndMcpHandshake
} from "./lib/onboarding-doctor.mjs";
import { validatePolicyPatch } from "./core/policy-utils.mjs";
import {
  buildSwarmStudioPayload,
  verifyAndApplyWorktree,
  removeIsolatedWorktree,
  recordSwarmRun
} from "./lib/swarm-orchestrator.mjs";
import {
  checkGithubReleaseUpdate,
  applyGithubReleaseUpdate,
  DEFAULT_GITHUB_REPO
} from "./lib/auto-updater.mjs";

// ArkBridge Workbench Control-Plane API (`/studio` & `/api/studio/*`)
// Clean, minimal backend surface matching the 4 user-facing workspaces (Overview, Clients, Library, Privacy & Security).

export function createStudioApiHandler({
  uiDir,
  rootDir,
  dataDir,
  mcpPort = 28790,
  version = "1.0.0",
  csrfToken,
  getConfig = () => ({}),
  updateConfigLive = () => ({}),
  getOAuthStatus = () => ({}),
  rotateOAuthPin = () => "",
  getLiveSnapshot = () => ({}),
  getRuntimeDiagnostics = () => ({}),
  collectSkills = () => [],
  isSensitivePathSafe = () => false,
  redactText = (s) => s,
  mcpHub = null,
  privacyMasker = null,
  nerveEngine = null,
  buildAgentRegistry = () => ({}),
  reconfigureTunnel = () => ({}),
  launchDesktopStudio = () => ({ ok: false })
}) {
  const vault = createSecretVault({ dataDir });

  function readUiFile(name) {
    return fs.readFileSync(path.join(uiDir, name), "utf8");
  }

  function loadMcpPresets() {
    const presetsFile = path.join(rootDir, "mcp-presets.example.json");
    if (!fs.existsSync(presetsFile)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(presetsFile, "utf8"));
      return parsed?.externalMcpServers || {};
    } catch {
      return {};
    }
  }

  function sendJson(res, status, payload) {
    res.writeHead(status, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    });
    res.end(JSON.stringify(payload));
  }

  function renderStudioHtml(res) {
    const nonce = crypto.randomBytes(16).toString("base64");
    const tpl = readUiFile("studio.html");
    const css = [
      readUiFile(path.join("studio", "tokens.css")),
      readUiFile("studio.css"),
      readUiFile(path.join("studio", "vfx.css")),
      readUiFile(path.join("studio", "modals.css"))
    ].join("\n");
    const js = [
      `const CSRF = "${csrfToken}";`,
      readUiFile(path.join("studio", "i18n.js")),
      readUiFile("icons.js"),
      readUiFile("charts.js"),
      readUiFile(path.join("studio", "theme.js")),
      readUiFile(path.join("studio", "presets.js")),
      readUiFile(path.join("studio", "markdown.js")),
      readUiFile(path.join("studio", "stage.js")),
      readUiFile("studio.js")
    ].join("\n");
    const html = tpl
      .replace("<!--__STYLES__-->", `<style nonce="${nonce}">${css}</style>`)
      .replace("<!--__SCRIPT__-->", `<script nonce="${nonce}">${js}</script>`);
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Set-Cookie": `hub_admin_csrf=${csrfToken}; HttpOnly; SameSite=Strict; Path=/api`,
      "Content-Security-Policy": `default-src 'self'; img-src 'self' data:; connect-src 'self'; style-src 'nonce-${nonce}'; style-src-attr 'unsafe-inline'; script-src 'nonce-${nonce}'; frame-ancestors 'none'`
    });
    res.end(html);
  }

  async function handleStudioPage(req, res, url) {
    if (req.method === "GET" && (url.pathname === "/studio" || url.searchParams.get("mode") === "studio")) {
      renderStudioHtml(res);
      return true;
    }
    return false;
  }

  async function handleStudioApi(req, res, url, readBody) {
    const p = url.pathname;
    if (!p.startsWith("/api/studio/")) return false;

    if (req.method === "POST" && p === "/api/studio/popout") {
      const body = JSON.parse((await readBody()) || "{}");
      sendJson(res, 200, launchDesktopStudio(body.mode || "studio"));
      return true;
    }

    if (req.method === "GET" && p === "/api/studio/bootstrap") {
      const cfg = getConfig() || {};
      const oauth = getOAuthStatus() || {};
      const skills = collectSkills() || [];
      const diag = getRuntimeDiagnostics() || {};
      const publicHost = cfg.publicOrigin || cfg.publicDomain || diag.tunnel?.publicDomain || "";
      const pairing = buildGeminiWebPairingProfile({
        mcpPort,
        publicOrigin: publicHost,
        secretPath: cfg.secretPath || "",
        oauthPin: oauth.pin || ""
      });

      const uiHash = crypto
        .createHash("sha256")
        .update(readUiFile("studio.css"))
        .update(readUiFile(path.join("studio", "stage.js")))
        .update(readUiFile("studio.js"))
        .digest("hex")
        .slice(0, 12);

      sendJson(res, 200, {
        ok: true,
        version,
        uiHash,
        config: {
          securityProfile: cfg.securityProfile || "power",
          pauseWrites: Boolean(cfg.pauseWrites),
          disableShell: Boolean(cfg.disableShell),
          secretShield: cfg.secretShield !== false,
          privacyMasking: Boolean(cfg.privacyMasking),
          sensitivePathGuard: cfg.sensitivePathGuard !== false,
          enabledToolGroups: cfg.enabledToolGroups ?? null,
          disabledModules: Array.isArray(cfg.disabledModules) ? cfg.disabledModules : [],
          onboardingCompleted: Boolean(cfg.onboardingCompleted),
          tunnelMode: cfg.tunnelMode || "",
          publicDomain: cfg.publicDomain || "",
          multiAgentMode: cfg.multiAgentMode || "off",
          enabledLocalAgents: Array.isArray(cfg.enabledLocalAgents) ? cfg.enabledLocalAgents : ["claude", "codex"],
          swarmRequireVerifyGate: cfg.swarmRequireVerifyGate !== false,
          swarmMaxConcurrency: Number(cfg.swarmMaxConcurrency) || 3
        },
        swarm: buildSwarmStudioPayload({
          config: cfg,
          dataDir,
          registry: typeof buildAgentRegistry === "function" ? buildAgentRegistry() : {}
        }),
        tunnel: diag.tunnel || { status: "local" },
        live: getLiveSnapshot(url.searchParams.get("range") || "today"),
        oauth,
        pairing,
        clients: inspectClientsStatus(),
        service: manageOsAutostartService({ action: "status", hubRootDir: rootDir }),
        mcpServers: mcpHub ? mcpHub.listServers() : [],
        mcpServerConfigs: (() => {
          const merged = { ...DEFAULT_BUILTIN_ENHANCEMENT_SERVERS };
          for (const [k, v] of Object.entries(cfg.externalMcpServers || {})) {
            if (v && typeof v === "object") merged[k] = merged[k] ? { ...merged[k], ...v } : v;
          }
          return merged;
        })(),
        mcpPresets: loadMcpPresets(),
        skills: skills.map((s) => ({
          name: s.name,
          source: s.source,
          description: s.description || ""
        })),
        vault: vault.listEntries(),
        onboarding: inspectOnboardingEnvironment({
          rootDir,
          dataDir,
          mcpPort,
          getConfig,
          tunnelStatus: diag.tunnel || { status: "local" }
        }),
        privacy: privacyMasker
          ? privacyMasker.getStats()
          : { maskedTotal: 0, restoredTotal: 0, activePlaceholders: 0 },
        nerve: nerveEngine
          ? nerveEngine.getSnapshot()
          : { activeProjectRoot: "", activeAnchor: null, anchors: [], directives: [], queuedCount: 0, timeline: [], presets: [] }
      });
      return true;
    }

    if (p.startsWith("/api/studio/swarm/")) {
      const currentRegistry = () => (typeof buildAgentRegistry === "function" ? buildAgentRegistry() : {});
      if (req.method === "GET" && p === "/api/studio/swarm/state") {
        sendJson(res, 200, {
          ok: true,
          swarm: buildSwarmStudioPayload({
            config: getConfig() || {},
            dataDir,
            registry: currentRegistry()
          })
        });
        return true;
      }
      if (req.method === "POST" && p === "/api/studio/swarm/config") {
        const body = JSON.parse((await readBody()) || "{}");
        const allowedPatch = {};
        if (body.multiAgentMode !== undefined) allowedPatch.multiAgentMode = body.multiAgentMode;
        if (body.enabledLocalAgents !== undefined) allowedPatch.enabledLocalAgents = body.enabledLocalAgents;
        if (body.swarmRequireVerifyGate !== undefined) allowedPatch.swarmRequireVerifyGate = body.swarmRequireVerifyGate;
        if (body.swarmMaxConcurrency !== undefined) allowedPatch.swarmMaxConcurrency = body.swarmMaxConcurrency;

        const currentCfg = getConfig() || {};
        const check = validatePolicyPatch(allowedPatch, currentCfg);
        if (!check.ok) {
          sendJson(res, 400, { ok: false, error: check.errors.join("; "), errors: check.errors });
          return true;
        }
        const nextCfg = updateConfigLive(check.patch) || { ...currentCfg, ...check.patch };
        nerveEngine?.markPolicyDirty?.();
        sendJson(res, 200, {
          ok: true,
          swarm: buildSwarmStudioPayload({
            config: nextCfg,
            dataDir,
            registry: currentRegistry()
          })
        });
        return true;
      }
      if (req.method === "POST" && p === "/api/studio/swarm/worktree") {
        const body = JSON.parse((await readBody()) || "{}");
        const act = String(body.action || "verify").trim().toLowerCase();
        const cfg = getConfig() || {};
        try {
          let result;
          if (act === "discard") {
            result = removeIsolatedWorktree({ dataDir, worktreeId: body.worktreeId });
          } else {
            result = verifyAndApplyWorktree({
              dataDir,
              worktreeId: body.worktreeId,
              verifyCommand: body.verifyCommand || "",
              applyChanges: act === "apply",
              requireVerifyGate: cfg.swarmRequireVerifyGate !== false
            });
          }
          sendJson(res, result.ok === false ? 400 : 200, {
            ok: result.ok !== false,
            result,
            swarm: buildSwarmStudioPayload({
              config: cfg,
              dataDir,
              registry: currentRegistry()
            })
          });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err?.message || String(err) });
        }
        return true;
      }
      if (req.method === "POST" && p === "/api/studio/swarm/record") {
        const body = JSON.parse((await readBody()) || "{}");
        const cfg = getConfig() || {};
        const recorded = recordSwarmRun({
          dataDir,
          mode: body.mode || cfg.multiAgentMode || "web_native",
          role: body.role || "reviewer",
          engine: body.engine || "gemini_web_subagent",
          intentSummary: body.intentSummary || "",
          issuesCaught: Number(body.issuesCaught) || 0,
          verifyPassed: typeof body.verifyPassed === "boolean" ? body.verifyPassed : -1,
          notes: body.notes || ""
        });
        sendJson(res, 200, {
          ok: true,
          recorded,
          swarm: buildSwarmStudioPayload({
            config: cfg,
            dataDir,
            registry: currentRegistry()
          })
        });
        return true;
      }
    }

    if (p.startsWith("/api/studio/nerve/")) {
      if (!nerveEngine) {
        sendJson(res, 503, { ok: false, error: "协同引擎未初始化" });
        return true;
      }
      if (req.method === "GET" && p === "/api/studio/nerve/state") {
        sendJson(res, 200, { ok: true, nerve: nerveEngine.getSnapshot() });
        return true;
      }
      if (req.method === "POST" && p === "/api/studio/nerve/directive") {
        const body = JSON.parse((await readBody()) || "{}");
        const act = String(body.action || "enqueue").trim();
        let out;
        if (act === "cancel") {
          out = nerveEngine.cancelDirective(body.id);
        } else if (act === "clear") {
          out = nerveEngine.clearDeliveredDirectives();
        } else {
          out = nerveEngine.enqueueDirective({
            content: body.content || "",
            presetKey: body.presetKey || "",
            scopeRoot: body.scopeRoot || ""
          });
        }
        sendJson(res, out.ok ? 200 : 400, { ...out, nerve: nerveEngine.getSnapshot() });
        return true;
      }
      if (req.method === "POST" && p === "/api/studio/nerve/anchor") {
        const body = JSON.parse((await readBody()) || "{}");
        const out = nerveEngine.saveProjectAnchor({
          projectRoot: body.projectRoot || "",
          projectName: body.projectName || "",
          rulesText: body.rulesText ?? "",
          activeGoal: body.activeGoal ?? ""
        });
        sendJson(res, out.ok ? 200 : 400, { ...out, nerve: nerveEngine.getSnapshot() });
        return true;
      }

    }

    if (req.method === "POST" && p === "/api/studio/clients/wire") {
      const body = JSON.parse((await readBody()) || "{}");
      const cfg = getConfig() || {};
      const out = wireClientConfig({
        clientId: body.clientId,
        mode: body.mode || "stdio",
        customConfigPath: body.customConfigPath || "",
        customRootKey: body.customRootKey || "",
        hubRootDir: rootDir,
        mcpPort,
        secretPath: cfg.secretPath || ""
      });
      sendJson(res, 200, { ...out, clients: inspectClientsStatus() });
      return true;
    }

    if (req.method === "POST" && p === "/api/studio/clients/unwire") {
      const body = JSON.parse((await readBody()) || "{}");
      const out = unwireClientConfig({
        clientId: body.clientId,
        customConfigPath: body.customConfigPath || "",
        customRootKey: body.customRootKey || "",
        restoreBackup: Boolean(body.restoreBackup)
      });
      sendJson(res, 200, { ...out, clients: inspectClientsStatus() });
      return true;
    }

    if (req.method === "POST" && p === "/api/studio/service") {
      const body = JSON.parse((await readBody()) || "{}");
      const out = manageOsAutostartService({
        action: body.action || "status",
        hubRootDir: rootDir
      });
      sendJson(res, out.ok ? 200 : 400, out);
      return true;
    }

    if (req.method === "POST" && p === "/api/studio/mcp-servers/save") {
      const body = JSON.parse((await readBody()) || "{}");
      const id = String(body.id || "").trim();
      if (!/^[a-zA-Z0-9._-]{1,64}$/.test(id)) {
        return sendJson(res, 400, { ok: false, error: "服务标识只能包含字母、数字、点、下划线或连字符" });
      }
      const cfg = getConfig() || {};
      const nextMap = { ...(cfg.externalMcpServers || {}), [id]: body.serverConfig || {} };
      updateConfigLive({ externalMcpServers: nextMap });
      mcpHub?.syncConfig?.();
      sendJson(res, 200, { ok: true, id, mcpServers: mcpHub ? mcpHub.listServers() : [] });
      return true;
    }

    if (req.method === "POST" && p === "/api/studio/mcp-servers/preset") {
      const body = JSON.parse((await readBody()) || "{}");
      const presetId = String(body.presetId || "").trim();
      const presets = { ...DEFAULT_BUILTIN_ENHANCEMENT_SERVERS, ...loadMcpPresets() };
      if (!presets[presetId]) {
        return sendJson(res, 404, { ok: false, error: `未找到预设服务: ${presetId}` });
      }
      const cfg = getConfig() || {};
      const nextEntry = {
        ...presets[presetId],
        ...(cfg.externalMcpServers?.[presetId] || {}),
        enabled: body.enabled !== false,
        lazyOnDemand: true,
        mode: body.mode || presets[presetId].mode || "catalog"
      };
      const nextMap = { ...(cfg.externalMcpServers || {}), [presetId]: nextEntry };
      updateConfigLive({ externalMcpServers: nextMap });
      mcpHub?.syncConfig?.();
      sendJson(res, 200, { ok: true, id: presetId, enabled: nextEntry.enabled, mcpServers: mcpHub ? mcpHub.listServers() : [] });
      return true;
    }

    if (req.method === "POST" && p === "/api/studio/mcp-servers/delete") {
      const body = JSON.parse((await readBody()) || "{}");
      const id = String(body.id || "").trim();
      const cfg = getConfig() || {};
      const nextMap = { ...(cfg.externalMcpServers || {}) };
      delete nextMap[id];
      updateConfigLive({ externalMcpServers: nextMap });
      mcpHub?.syncConfig?.();
      sendJson(res, 200, { ok: true, id, mcpServers: mcpHub ? mcpHub.listServers() : [] });
      return true;
    }

    if (req.method === "POST" && p === "/api/studio/vault/save") {
      const body = JSON.parse((await readBody()) || "{}");
      const saved = vault.setSecret({
        alias: body.alias,
        secret: body.secret,
        fromEnv: body.fromEnv,
        authScheme: body.authScheme || "bearer",
        headerName: body.headerName,
        allowedDomains: body.allowedDomains || [],
        description: body.description || ""
      });
      sendJson(res, 200, { ...saved, vault: vault.listEntries() });
      return true;
    }

    if (req.method === "POST" && p === "/api/studio/vault/delete") {
      const body = JSON.parse((await readBody()) || "{}");
      const out = vault.deleteSecret(body.alias);
      sendJson(res, 200, { ...out, vault: vault.listEntries() });
      return true;
    }

    if (req.method === "POST" && p === "/api/studio/privacy/preview") {
      const body = JSON.parse((await readBody()) || "{}");
      if (body.toggleEnabled !== undefined) {
        updateConfigLive({ privacyMasking: Boolean(body.toggleEnabled) });
      }
      const preview = privacyMasker
        ? privacyMasker.previewMasking(body.sampleText || "")
        : { ok: false, error: "隐私脱敏引擎未就绪" };
      sendJson(res, 200, {
        ...preview,
        privacyMasking: Boolean(getConfig()?.privacyMasking),
        stats: privacyMasker ? privacyMasker.getStats() : null
      });
      return true;
    }

    if (req.method === "GET" && p === "/api/studio/skill/read") {
      const name = url.searchParams.get("name") || "";
      const skills = collectSkills() || [];
      const loaded = readLocalSkill({
        skills,
        name,
        isSensitivePathSafe,
        redactText
      });
      sendJson(res, loaded.ok ? 200 : 404, loaded);
      return true;
    }

    if (req.method === "POST" && p === "/api/studio/oauth/rotate-pin") {
      const pin = rotateOAuthPin();
      sendJson(res, 200, { ok: true, pin, oauth: getOAuthStatus() });
      return true;
    }

    if (req.method === "GET" && p === "/api/studio/onboarding/status") {
      const diag = getRuntimeDiagnostics() || {};
      sendJson(res, 200, inspectOnboardingEnvironment({
        rootDir,
        dataDir,
        mcpPort,
        getConfig,
        tunnelStatus: diag.tunnel || { status: "local" }
      }));
      return true;
    }

    if (req.method === "POST" && p === "/api/studio/onboarding/heal") {
      const body = JSON.parse((await readBody()) || "{}");
      const out = await healOnboardingEnvironment({
        action: String(body.action || "").trim(),
        rootDir,
        dataDir,
        updateConfigLive
      });
      const diag = getRuntimeDiagnostics() || {};
      const onboarding = inspectOnboardingEnvironment({
        rootDir,
        dataDir,
        mcpPort,
        getConfig,
        tunnelStatus: diag.tunnel || { status: "local" }
      });
      sendJson(res, out.ok ? 200 : 400, { ...out, onboarding });
      return true;
    }

    if (req.method === "POST" && p === "/api/studio/onboarding/tunnel-mode") {
      const body = JSON.parse((await readBody()) || "{}");
      const mode = String(body.mode || "cloudflare-quick").trim().toLowerCase();
      const normalizedMode = mode === "named" || mode === "cloudflare-named"
        ? "cloudflare-named"
        : "cloudflare-quick";
      const patch = { tunnelMode: normalizedMode };
      if (normalizedMode === "cloudflare-named" && body.publicDomain !== undefined) {
        patch.publicDomain = String(body.publicDomain || "").trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");
      } else if (normalizedMode === "cloudflare-quick") {
        patch.publicDomain = "";
      }
      if (body.tunnelName) {
        patch.tunnelName = String(body.tunnelName).trim();
      }
      updateConfigLive(patch);
      reconfigureTunnel();

      // Wait briefly if switching to Quick Tunnel so the assigned *.trycloudflare.com domain appears immediately
      if (normalizedMode === "cloudflare-quick") {
        const deadline = Date.now() + 6500;
        while (Date.now() < deadline) {
          const tunNow = (getRuntimeDiagnostics() || {}).tunnel || {};
          if (tunNow.publicDomain && tunNow.publicDomain.includes("trycloudflare.com")) break;
          await new Promise((r) => setTimeout(r, 350));
        }
      }

      const cfg = getConfig() || {};
      const oauth = getOAuthStatus() || {};
      const diag = getRuntimeDiagnostics() || {};
      const publicHost = diag.tunnel?.publicDomain || cfg.publicDomain || "";
      const pairing = buildGeminiWebPairingProfile({
        mcpPort,
        publicOrigin: publicHost,
        secretPath: cfg.secretPath || "",
        oauthPin: oauth.pin || ""
      });
      sendJson(res, 200, {
        ok: true,
        tunnelMode: normalizedMode,
        tunnel: diag.tunnel || { status: "connecting", mode: normalizedMode },
        pairing,
        onboarding: inspectOnboardingEnvironment({
          rootDir,
          dataDir,
          mcpPort,
          getConfig,
          tunnelStatus: diag.tunnel || { status: "connecting" }
        })
      });
      return true;
    }

    if (req.method === "POST" && p === "/api/studio/onboarding/verify") {
      const diag = getRuntimeDiagnostics() || {};
      const out = await verifyEndToEndMcpHandshake({
        mcpPort,
        getConfig,
        tunnelStatus: diag.tunnel || { status: "local" },
        updateConfigLive
      });
      sendJson(res, 200, out);
      return true;
    }

    if (req.method === "GET" && p === "/api/studio/update/check") {
      try {
        const force = url.searchParams.get("force") === "1";
        const cfg = getConfig() || {};
        const out = await checkGithubReleaseUpdate({
          repo: cfg.updateRepo || DEFAULT_GITHUB_REPO,
          currentVersion: version,
          dataDir,
          force,
          proxyConfig: cfg
        });
        sendJson(res, out.ok ? 200 : 502, out);
      } catch (err) {
        sendJson(res, 502, { ok: false, error: String(err?.message || err) });
      }
      return true;
    }

    if (req.method === "POST" && p === "/api/studio/update/apply") {
      try {
        let body = {};
        try { body = JSON.parse((await readBody(req, 16384)) || "{}"); } catch {}
        const cfg = getConfig() || {};
        const adminPort = Number(process.env.ARKBRIDGE_PUBLIC_ADMIN_PORT) || Number(cfg.adminPort) || (mcpPort + 1);
        const out = await applyGithubReleaseUpdate({
          repo: cfg.updateRepo || DEFAULT_GITHUB_REPO,
          currentVersion: version,
          rootDir,
          dataDir,
          adminPort,
          assetUrl: typeof body.assetUrl === "string" ? body.assetUrl : "",
          assetName: typeof body.assetName === "string" ? body.assetName : "",
          checksumUrl: typeof body.checksumUrl === "string" ? body.checksumUrl : "",
          reloadAfter: body.reloadAfter !== false,
          proxyConfig: cfg
        });
        sendJson(res, out.ok ? 200 : 500, out);
      } catch (err) {
        sendJson(res, 500, { ok: false, error: String(err?.message || err) });
      }
      return true;
    }

    return false;
  }

  return {
    handleStudioPage,
    handleStudioApi
  };
}
