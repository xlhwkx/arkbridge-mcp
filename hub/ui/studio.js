(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const I = window.HubIcons;
  const C = window.HubCharts;
  const Theme = window.StudioTheme;
  const Stage = window.StudioStage;
  const nativeHost = window.chrome?.webview || null;

  const esc = (s) => String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

  const {
    BUILTIN_GROUPS,
    ALL_GROUP_IDS,
    PRESET_CATALOG,
    PRESET_LABELS,
    ICEBREAKER_PROMPTS,
    MASK_SAMPLE_PRESETS,
    TOOL_NAME_ZH,
    RANGE_LABELS,
    RANGE_SHORT,
    friendlyToolName,
    formatAgo,
    computeSpeedTier
  } = window.StudioPresets;

  let activeTab = "overview";
  let librarySection = "builtin"; // builtin | swarm | mcp | skills
  try {
    const initParams = new URLSearchParams(location.search);
    const qTab = initParams.get("tab");
    const qSec = initParams.get("section");
    if (qTab && ["overview", "library", "privacy"].includes(qTab)) activeTab = qTab;
    if (qSec && ["builtin", "swarm", "mcp", "skills"].includes(qSec)) librarySection = qSec;
  } catch {}
  let metricsRange = "today";
  try {
    const savedR = localStorage.getItem("arkbridge_metrics_range");
    if (savedR && RANGE_LABELS[savedR]) metricsRange = savedR;
  } catch {}
  let customDomainDraft = "";
  let selectedTunnelMode = ""; // "" | "cloudflare-quick" | "cloudflare-named"
  let verifyState = null; // null | { running: true } | { ok, localMs, publicOk, publicMs, toolCount, activeModuleCount }
  let healBusyAction = "";
  let modeSwitchBusy = "";
  let recheckBusy = false;
  let recheckFlashOk = false;
  let recheckFlashTimer = null;
  let rotatePinBusy = false;
  let pinFlashOk = false;
  let domainInputErr = false;
  let initialRouteDecided = false;
  let onboardingModalOpen = false;
  let onboardingMandatory = false;
  let updateModalOpen = false;
  let updateModalBusy = false;
  let updateModalState = null; // { phase: 'checking'|'available'|'upToDate'|'applying'|'done'|'error', info, stepIdx, errorMsg }
  let wizardStep = 1; // 1: 环境检测 | 2: 连接方式 | 3: 配对验收
  let liveCallVerified = false;
  let quickUrlPollTimer = null;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let privacyRightTab = "mask";   // mask | vault
  let skillQuery = "";
  let skillSourceFilter = "all";  // all | personal | workspace
  let selectedSkillName = "";
  let loadedSkillText = "";

  const { stripSkillFrontmatter, formatInlineSkillMd, renderSkillDocHtml } = window.StudioMarkdown;

  function cleanUserFacingRunTitle(rawSummary) {
    const s = String(rawSummary || "").trim();
    if (!s || /[A-Za-z_]{5,}/.test(s) || /CLI|Worktree|ACI|v1\./i.test(s)) {
      return "跨文件并行分析与交叉核对";
    }
    return s;
  }
  let privacySample = MASK_SAMPLE_PRESETS.keys;
  let privacyPreviewText = "";
  let privacyRoundTripOk = true;

  // Live animation echo & real-time timers (100% driven by real SSE events)
  let liveEcho = null;
  let echoTimer = null;
  const domainEchoes = new Map();
  const domainEchoTimers = new Map();
  let stopwatchTimer = null;
  let overviewRafId = 0;
  let overviewNeedPin = false;
  let lastChartsSig = "";
  let lastTierSig = "";
  let sseReconnectTimer = null;

  function scheduleOverviewRender(pinRail = false) {
    if (pinRail) overviewNeedPin = true;
    if (overviewRafId) return;
    overviewRafId = requestAnimationFrame(() => {
      overviewRafId = 0;
      const shouldPin = overviewNeedPin;
      overviewNeedPin = false;
      if (activeTab === "overview") {
        renderOverview();
        if (shouldPin) pinExecutionRailTop();
      }
    });
  }
  let loadedUiHash = "";
  let sseEverOpened = false;
  const expandedLogKeys = new Set();
  let lastUserRailScrollMs = 0;
  const sessionRadarPrevStatus = new Map(); // sessionKey -> prev status
  let sessionRadarTickTimer = null;
  let sessionRadarHydrated = false;
  let sessionRadarHistoryOpen = false;

  let STATE = {
    version: "1.0.0",
    config: {},
    tunnel: { status: "local" },
    live: {},
    oauth: {},
    pairing: {},
    clients: [],
    service: { installed: false },
    mcpServers: [],
    mcpServerConfigs: {},
    mcpPresets: {},
    skills: [],
    vault: [],
    privacy: { maskedTotal: 0, restoredTotal: 0, activePlaceholders: 0 },
    nerve: { activeProjectRoot: "", activeAnchor: null, anchors: [], directives: [], queuedCount: 0, timeline: [], presets: [] },
    swarm: {
      multiAgentMode: "off",
      enabledLocalAgents: ["claude", "codex"],
      swarmRequireVerifyGate: true,
      swarmMaxConcurrency: 3,
      modes: [],
      engines: [],
      worktrees: [],
      roi: { totalRuns: 0, totalParentTokensShielded: 0, contextShieldRatioPct: 0, totalIssuesCaught: 0, verifyPassRatePct: null, empiricalVerdict: "", recentRuns: [] }
    }
  };

  let es = null;
  let toastTimer = null;
  let previewDebounce = null;

  function toast(msg) {
    const el = $("toastBar");
    if (!el) return;
    const raw = String(msg || "");
    el.textContent = window.ArkI18n ? window.ArkI18n.tr(raw) : raw;
    el.classList.add("show");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 2300);
  }

  function guard403(status) {
    if (status !== 403) return false;
    try {
      const last = Number(sessionStorage.getItem("ark_csrf_ts") || 0);
      if (Date.now() - last > 3000) {
        sessionStorage.setItem("ark_csrf_ts", String(Date.now()));
        location.reload();
        return true;
      }
    } catch {}
    return false;
  }

  async function apiReq(url, method = "GET", body = null) {
    try {
      const opts = {
        method,
        credentials: "same-origin",
        headers: { "X-Hub-CSRF": CSRF }
      };
      if (body !== null) {
        opts.headers["Content-Type"] = "application/json";
        opts.body = JSON.stringify(body);
      }
      const r = await fetch(url, opts);
      if (guard403(r.status)) return null;
      const data = await r.json().catch(() => ({ ok: false, error: `请求未成功 (${r.status})` }));
      if (!r.ok && data && data.ok === undefined) data.ok = false;
      return data;
    } catch {
      return null;
    }
  }

  function flashCopiedButton(btn) {
    if (!btn || btn.dataset.copyFlashing === "1") return;
    btn.dataset.copyFlashing = "1";
    const prevHtml = btn.innerHTML;
    btn.classList.add("is-copied");
    btn.innerHTML = `${I.svg("check", 13)}<span>已复制</span>`;
    setTimeout(() => {
      btn.classList.remove("is-copied");
      if (btn.isConnected) btn.innerHTML = prevHtml;
      delete btn.dataset.copyFlashing;
    }, 1500);
  }

  async function copyText(txt, tip = "已复制", triggerBtn = null) {
    const val = String(txt || "");
    let ok = false;
    try {
      const ta = document.createElement("textarea");
      ta.value = val;
      ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;top:-9999px;left:-9999px;opacity:0";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      ok = document.execCommand("copy");
      document.body.removeChild(ta);
    } catch {}
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(val);
        ok = true;
      }
    } catch {}
    if (ok) {
      flashCopiedButton(triggerBtn);
      toast(tip);
    } else {
      toast("复制未成功，请直接选中文字复制");
    }
  }

  function closeThemePopover() {
    const pop = $("themeGroup");
    const btn = $("btnThemeMenu");
    if (pop) pop.classList.add("hidden");
    if (btn) {
      btn.classList.remove("is-open");
      btn.setAttribute("aria-expanded", "false");
    }
  }

  function syncThemeButtons() {
    const mode = Theme.getMode();
    document.querySelectorAll("[data-theme-set]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-theme-set") === mode);
    });
    const icoMap = { light: "themeLight", dark: "themeDark", system: "themeSystem" };
    const nameMap = { light: "浅色外观", dark: "深色外观", system: "跟随系统" };
    const curIco = $("icoThemeCurrent");
    if (curIco) curIco.innerHTML = I.svg(icoMap[mode] || "themeDark", 15);
    const menuBtn = $("btnThemeMenu");
    if (menuBtn) menuBtn.title = `外观主题：${nameMap[mode] || "深色外观"}（点击切换）`;
  }

  function mountStaticIcons() {
    $("brandLogoSlot").innerHTML = I.brandLogo(22);
    document.querySelectorAll("[data-ico]").forEach((el) => {
      const name = el.getAttribute("data-ico") || "";
      const sz = name.startsWith("win") ? 12 : 15;
      el.innerHTML = I.svg(name, sz);
    });
  }

  function initNativeWindowChrome() {
    if (!nativeHost) return;
    const winCtrlEl = $("winControls");
    if (winCtrlEl) winCtrlEl.classList.remove("hidden");

    const syncMaxIcon = (isMax) => {
      const btn = $("btnWinMax");
      const ico = $("icoWinMax");
      if (ico) ico.innerHTML = I.svg(isMax ? "winRestore" : "winMax", 12);
      if (btn) btn.title = isMax ? "向下还原" : "最大化";
      document.documentElement.toggleAttribute("data-win-maximized", Boolean(isMax));
    };

    try {
      nativeHost.addEventListener("message", (ev) => {
        const data = typeof ev?.data === "string" ? JSON.parse(ev.data) : ev?.data;
        if (data && data.type === "windowState") {
          syncMaxIcon(Boolean(data.maximized));
        }
      });
      nativeHost.postMessage({ type: "windowControl", action: "queryState" });
    } catch {}

    const topbar = $("appTopbar");
    if (topbar) {
      const isInteractiveTarget = (el) =>
        Boolean(el?.closest("button, input, textarea, select, a, .topbar-nav, .theme-menu-wrap, .conn-pill, .update-btn, .github-btn, .win-controls"));

      topbar.addEventListener("mousedown", (e) => {
        if (e.button !== 0 || isInteractiveTarget(e.target)) return;
        if (e.detail >= 2) return;
        try { nativeHost.postMessage({ type: "dragWindow" }); } catch {}
      });

      topbar.addEventListener("dblclick", (e) => {
        if (isInteractiveTarget(e.target)) return;
        try { nativeHost.postMessage({ type: "windowControl", action: "toggleMaximize" }); } catch {}
      });
    }
  }

  function normalizeSkillsList(raw) {
    if (Array.isArray(raw)) return raw;
    if (Array.isArray(raw?.items)) return raw.items;
    return [];
  }

  function buildEffectiveOnboarding() {
    if (STATE.onboarding && Array.isArray(STATE.onboarding.checks)) {
      return STATE.onboarding;
    }
    const cfg = STATE.config || {};
    const tun = STATE.tunnel || STATE.live?.tunnel || { status: "local" };
    const shieldsOk = cfg.secretShield !== false && cfg.sensitivePathGuard !== false && !cfg.pauseWrites;
    const tunReady = tun.status === "online" || Boolean(tun.publicDomain || cfg.publicDomain);
    return {
      ok: true,
      allReady: shieldsOk && tunReady,
      allCriticalReady: shieldsOk,
      onboardingCompleted: Boolean(cfg.onboardingCompleted),
      tunnelMode: tun.mode === "cloudflare-quick" ? "cloudflare-quick" : (tun.publicDomain || cfg.publicDomain ? "cloudflare-named" : "cloudflare-quick"),
      publicDomain: tun.publicDomain || cfg.publicDomain || "",
      tunnelState: tun.status || "local",
      readyConnections: Number(tun.readyConnections) || 0,
      checks: [
        {
          id: "core_runtime",
          title: "本机核心服务",
          ok: true,
          detail: "端口 :28790 运行正常",
          fixAction: ""
        },
        {
          id: "public_tunnel",
          title: "公网隧道组件",
          ok: true,
          detail: tun.status === "online" ? `已连通 (${tun.publicDomain || "在线"})` : "cloudflared 已就绪",
          fixAction: ""
        },
        {
          id: "fast_search",
          title: "本地高速搜索",
          ok: true,
          detail: "高速搜索组件已就绪",
          fixAction: ""
        },
        {
          id: "security_guard",
          title: "隐私安全防线",
          ok: shieldsOk,
          detail: shieldsOk ? "密钥脱敏与目录隔离已开启" : "部分安全开关未开启",
          fixAction: shieldsOk ? "" : "enable_shields",
          fixLabel: "一键开启"
        }
      ]
    };
  }

  async function syncLiveSnapshot() {
    const snap = await apiReq(`/api/live?range=${encodeURIComponent(metricsRange)}`);
    if (!snap) return;
    STATE.live = {
      ...STATE.live,
      ...snap,
      inFlight: Array.isArray(snap.inFlight) ? snap.inFlight : []
    };
    if (snap.nerve) STATE.nerve = snap.nerve;
    if (snap.tunnel) STATE.tunnel = snap.tunnel;
    updateHeader();
    if (activeTab === "overview") renderOverview();
    if (onboardingModalOpen && document.activeElement?.id !== "inputPublicDomain") {
      renderOnboardingModal();
    }
  }

  async function loadBootstrap() {
    const data = await apiReq(`/api/studio/bootstrap?range=${encodeURIComponent(metricsRange)}`);
    if (!data || !data.ok) return;
    if (data.uiHash) {
      if (loadedUiHash && loadedUiHash !== data.uiHash) {
        location.reload();
        return;
      }
      loadedUiHash = data.uiHash;
    }
    STATE = {
      ...STATE,
      ...data,
      skills: normalizeSkillsList(data.skills)
    };
    if (window.ArkI18n) {
      let hasLocalChoice = false;
      let hasUrlChoice = false;
      try { hasLocalChoice = Boolean(localStorage.getItem("arkbridge_lang")); } catch {}
      try { hasUrlChoice = Boolean(new URLSearchParams(location.search).get("lang")); } catch {}
      if (!hasLocalChoice && !hasUrlChoice && data.config?.uiLanguage) {
        window.ArkI18n.setLocale(data.config.uiLanguage, { saveLocal: true, broadcast: false, forceRender: false });
      } else if (window.ArkI18n.getLocale() !== (data.config?.uiLanguage || "zh-CN")) {
        apiReq("/api/policy", "POST", { uiLanguage: window.ArkI18n.getLocale() }).catch(() => {});
      }
    }
    if (!data.onboarding) {
      const obRes = await apiReq("/api/studio/onboarding/status");
      if (obRes && obRes.ok) STATE.onboarding = obRes;
    }
    if (!customDomainDraft) {
      const dom = data.tunnel?.publicDomain || data.config?.publicDomain || "";
      if (dom && !dom.includes("trycloudflare.com")) customDomainDraft = dom;
    }
    if (!initialRouteDecided) {
      initialRouteDecided = true;
      const ob = buildEffectiveOnboarding();
      let forceByQuery = false;
      try { forceByQuery = new URLSearchParams(location.search).get("onboarding") === "1"; } catch {}
      let localDone = false;
      try { localDone = localStorage.getItem("arkbridge_onboarded_v2") === "1"; } catch {}
      const backendDone = Boolean(data.config?.onboardingCompleted || STATE.onboarding?.onboardingCompleted);
      if (forceByQuery || !ob.allCriticalReady || (!backendDone && !localDone)) {
        openOnboardingModal(true, 1);
      }
    }
    render();
  }

  function triggerEcho(toolName, durationMs, ok = true, redactedCount = 0, intent = "", stepBadge = "", explicitDomain = "") {
    if (echoTimer) clearTimeout(echoTimer);
    const cleanIntent = String(intent || "").trim();
    const cleanStep = String(stepBadge || "").trim();
    const displayLabel = cleanIntent
      ? `${cleanIntent}${cleanStep ? ` (${cleanStep})` : ""}`
      : friendlyToolName(toolName);
    const domain = explicitDomain || Stage.classifyDomain(toolName);
    const echoObj = {
      toolName,
      labelZh: displayLabel,
      shortIntent: cleanIntent || friendlyToolName(toolName),
      domain,
      flow: Stage.classifyFlowDirection ? Stage.classifyFlowDirection(toolName) : "in",
      speedTier: computeSpeedTier(durationMs),
      durationText: C.fmtMs(durationMs || 0),
      redactedCount: Number(redactedCount) || 0,
      ok
    };
    liveEcho = echoObj;
    domainEchoes.set(domain, echoObj);
    const prevDomainTimer = domainEchoTimers.get(domain);
    if (prevDomainTimer) clearTimeout(prevDomainTimer);
    domainEchoTimers.set(domain, setTimeout(() => {
      domainEchoes.delete(domain);
      domainEchoTimers.delete(domain);
      if (activeTab === "overview") renderOverview();
    }, 2600));
    echoTimer = setTimeout(() => {
      liveEcho = null;
      echoTimer = null;
      if (activeTab === "overview") renderOverview();
    }, 2600);
  }

  function pinExecutionRailTop() {
    const railEl = $("ovRailList");
    if (!railEl) return;
    const userScrolledRecently = Date.now() - lastUserRailScrollMs < 4000;
    if (!userScrolledRecently && railEl.scrollTop <= 28) {
      railEl.scrollTop = 0;
    }
  }

  function syncExpandableLogBoxes(railEl) {
    if (!railEl) return;
    railEl.querySelectorAll(".log-detail-box[data-log-key]").forEach((boxEl) => {
      if (boxEl.classList.contains("is-expanded")) {
        boxEl.classList.add("is-expandable");
        return;
      }
      const txtEl = boxEl.querySelector(".log-detail-text");
      if (!txtEl) return;
      const overflows = txtEl.scrollHeight > txtEl.clientHeight + 2;
      boxEl.classList.toggle("is-expandable", overflows);
      let hintRow = boxEl.querySelector(".log-expand-row");
      if (overflows && !hintRow) {
        hintRow = document.createElement("div");
        hintRow.className = "log-expand-row";
        hintRow.innerHTML = `<span class="log-expand-hint">展开全文</span>`;
        boxEl.appendChild(hintRow);
      } else if (!overflows && hintRow) {
        hintRow.remove();
      }
    });
  }

  let sseBackoffMs = 450;

  function connectSse() {
    if (sseReconnectTimer) { clearTimeout(sseReconnectTimer); sseReconnectTimer = null; }
    if (es) { try { es.close(); } catch {} }
    es = new EventSource("/api/events");

    es.onopen = () => {
      sseBackoffMs = 450;
      if (sseEverOpened) {
        loadBootstrap();
      }
      sseEverOpened = true;
      syncLiveSnapshot();
    };

    es.onerror = () => {
      try { es.close(); } catch {}
      es = null;
      if (!sseReconnectTimer) {
        const waitMs = sseBackoffMs;
        sseBackoffMs = Math.min(2400, Math.round(sseBackoffMs * 1.6));
        sseReconnectTimer = setTimeout(connectSse, waitMs);
      }
    };

    es.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data || "{}");
        if (msg.type === "tunnel_status") {
          STATE.tunnel = msg.tunnel || STATE.tunnel;
          updateHeader();
          if (activeTab === "overview") renderOverview();
          if (onboardingModalOpen && document.activeElement?.id !== "inputPublicDomain") {
            renderOnboardingModal();
          }
        } else if (msg.type === "call_start") {
          const prevInFlight = Array.isArray(STATE.live?.inFlight) ? STATE.live.inFlight : [];
          const filtered = prevInFlight.filter((x) => x && x.callId !== msg.callId);
          filtered.unshift({
            callId: msg.callId,
            toolName: msg.toolName,
            intent: msg.intent || "",
            stepBadge: msg.stepBadge || "",
            projectName: msg.projectName || "",
            argsSummary: msg.argsSummary || "",
            startedMs: msg.startedMs || Date.now(),
            progressTail: ""
          });
          STATE.live = { ...STATE.live, inFlight: filtered };
          if (activeTab === "overview") {
            renderOverview();
            pinExecutionRailTop();
          }
          if (onboardingModalOpen) {
            liveCallVerified = true;
            if (wizardStep === 3) renderOnboardingModal();
          }
        } else if (msg.type === "call_progress") {
          const list = Array.isArray(STATE.live?.inFlight) ? STATE.live.inFlight : [];
          const hit = list.find((x) => x && x.callId === msg.callId);
          if (hit && msg.progressTail && hit.progressTail !== msg.progressTail) {
            hit.progressTail = msg.progressTail;
            if (activeTab === "overview") scheduleOverviewRender(false);
          }
        } else if (msg.type === "call_end") {
          const prevInFlight = Array.isArray(STATE.live?.inFlight) ? STATE.live.inFlight : [];
          const matchedFlight = prevInFlight.find((x) => x && x.callId === msg.callId) || null;
          const nextInFlight = prevInFlight.filter((x) => x && x.callId !== msg.callId);
          const prevRecent = Array.isArray(STATE.live?.recentActivity) ? STATE.live.recentActivity : [];
          const endIso = msg.ts || new Date().toISOString();
          const endMs = Date.parse(endIso) || Date.now();
          const resolvedIntent = msg.intent || matchedFlight?.intent || "";
          const resolvedStep = msg.stepBadge || matchedFlight?.stepBadge || "";
          const resolvedProject = msg.projectName || matchedFlight?.projectName || "";
          const resolvedArgs = msg.argsSummary || matchedFlight?.argsSummary || "";
          const entry = {
            callId: msg.callId,
            ts: endIso,
            tsMs: endMs,
            toolName: msg.toolName || matchedFlight?.toolName || "",
            intent: resolvedIntent,
            stepBadge: resolvedStep,
            projectName: resolvedProject,
            argsSummary: resolvedArgs,
            ok: msg.ok !== false,
            durationMs: msg.durationMs || 0,
            redactedCount: Number(msg.redactedCount) || 0,
            errorSummary: msg.errorSummary || "",
            resultSummary: msg.resultSummary || ""
          };
          const nextRecent = [entry, ...prevRecent.filter((r) => r && r.callId !== msg.callId)].slice(0, 200);
          STATE.live = {
            ...STATE.live,
            inFlight: nextInFlight,
            recentActivity: nextRecent,
            speedStats: msg.speedStats || STATE.live?.speedStats,
            windowStats: msg.windowStats || STATE.live?.windowStats,
            domainStats: msg.domainStats || STATE.live?.domainStats,
            callBreakdown: msg.callBreakdown || STATE.live?.callBreakdown
          };
          // Optimistically mirror into STATE.nerve.timeline so completion is immediately #1 even before nerve_update arrives
          const prevTimeline = Array.isArray(STATE.nerve?.timeline) ? STATE.nerve.timeline : [];
          const hasInTimeline = msg.callId && prevTimeline.some((t) => t && t.callId === msg.callId);
          if (!hasInTimeline && entry.toolName) {
            const optimisticRow = {
              id: endMs,
              callId: entry.callId || `opt_${endMs}`,
              tsMs: endMs,
              projectRoot: STATE.nerve?.activeProjectRoot || "",
              projectName: resolvedProject,
              toolName: entry.toolName,
              intent: resolvedIntent || friendlyToolName(entry.toolName),
              explicitIntent: Boolean(resolvedIntent),
              stepBadge: resolvedStep,
              targetFile: "",
              fileName: "",
              durationMs: entry.durationMs,
              ok: entry.ok
            };
            STATE.nerve = {
              ...(STATE.nerve || {}),
              timeline: [optimisticRow, ...prevTimeline].slice(0, 45)
            };
          }
          const resolvedDomain = msg.domain || matchedFlight?.domain || Stage.classifyDomain(entry.toolName, msg.action || matchedFlight?.action || "");
          triggerEcho(entry.toolName, entry.durationMs, entry.ok, entry.redactedCount, resolvedIntent, resolvedStep, resolvedDomain);
          if (activeTab === "overview") {
            renderOverview();
            pinExecutionRailTop();
          }
          if (onboardingModalOpen) {
            liveCallVerified = true;
            if (wizardStep === 3) renderOnboardingModal();
          }
        } else if (msg.type === "nerve_update") {
          if (msg.nerve) STATE.nerve = msg.nerve;
          if (activeTab === "overview") scheduleOverviewRender(false);
        } else if (msg.type === "swarm_wave") {
          const nextWave = msg.phase === "start" ? (msg.activeWave || null) : null;
          STATE.live = { ...(STATE.live || {}), activeSwarmWave: nextWave };
          STATE.swarm = { ...(STATE.swarm || {}), activeWave: nextWave };
          if (msg.phase === "end") {
            const sum = msg.summary || {};
            triggerEcho(
              "agent_dispatch",
              sum.durationMs || 1200,
              true,
              0,
              sum.summary || `已完成 ${sum.workerCount || 1} 路子智能体协同`,
              ""
            );
            apiReq("/api/studio/swarm").then((swRes) => {
              if (swRes && swRes.ok !== false && swRes.multiAgentMode) {
                STATE.swarm = swRes;
                if (activeTab === "library" && librarySection === "swarm") renderLibrary();
              }
            }).catch(() => {});
          }
          if (activeTab === "overview") {
            renderOverview();
            pinExecutionRailTop();
          } else if (activeTab === "library" && librarySection === "swarm") {
            renderLibrary();
          }
        } else if (msg.type === "pulse") {
          if (msg.phase === "end" || msg.phase === "flash") {
            triggerEcho(msg.label || "exec_run", msg.durationMs || 18, msg.ok !== false, 0);
          }
          if (activeTab === "overview") renderOverview();
        }
      } catch {}
    };
  }

  function getActiveSwarmWaveView(nowMs = Date.now()) {
    const wave = STATE.live?.activeSwarmWave ?? STATE.swarm?.activeWave ?? null;
    if (!wave || !wave.waveId) return null;
    if (wave.expiresAt && nowMs > Number(wave.expiresAt)) return null;
    return wave;
  }

  function syncStopwatchTicker(hasBusy) {
    if (hasBusy && !stopwatchTimer) {
      stopwatchTimer = setInterval(() => {
        const now = Date.now();
        document.querySelectorAll("[data-live-started]").forEach((el) => {
          const started = Number(el.getAttribute("data-live-started")) || 0;
          if (started > 0) el.textContent = C.fmtMs(Math.max(0, now - started));
        });
        document.querySelectorAll("[data-stage-started]").forEach((el) => {
          const started = Number(el.getAttribute("data-stage-started")) || 0;
          if (started > 0) el.textContent = C.fmtMs(Math.max(0, now - started));
        });
      }, 100);
    } else if (!hasBusy && stopwatchTimer) {
      clearInterval(stopwatchTimer);
      stopwatchTimer = null;
    }
  }

  function getRangeCutoffMs(range = metricsRange, nowMs = Date.now()) {
    if (range === "session") {
      const started = Number(STATE.live?.sessionStartedMs) || 0;
      if (started > 0) return started;
      return Math.max(0, nowMs - (Number(STATE.live?.uptimeSec) || 0) * 1000);
    }
    if (range === "24h") return nowMs - 24 * 3600 * 1000;
    if (range === "30d") return nowMs - 30 * 24 * 3600 * 1000;
    const d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  // 100% Ground-Truth Tool Invocation Telemetry
  function getInvocationMetrics() {
    const nowMs = Date.now();
    const cutoffMs = getRangeCutoffMs(metricsRange, nowMs);
    const todayStartMs = getRangeCutoffMs("today", nowMs);
    const live = STATE.live || {};
    const speed = live.speedStats || {};
    const winMap = live.windowStats || null;
    const w = winMap && winMap[metricsRange] ? winMap[metricsRange] : null;
    const bdMap = live.callBreakdown || null;
    const bd = bdMap && bdMap[metricsRange] ? bdMap[metricsRange] : null;

    const wCalls = w ? (Number(w.totalCalls) || 0) : 0;
    const bdCalls = bd ? (Number(bd.totalCalls) || 0) : 0;
    const useBd = bdCalls >= wCalls && bdCalls > 0;
    const totalCalls = metricsRange === "session"
      ? (bdCalls > 0 ? bdCalls : (wCalls || (Number(speed.totalCalls) || 0)))
      : (useBd ? bdCalls : wCalls);
    const errCount = metricsRange === "session"
      ? (bdCalls > 0 ? (Number(bd.errCount) || 0) : (w ? (Number(w.errCount) || 0) : (Number(speed.errCount) || 0)))
      : (useBd ? (Number(bd.errCount) || 0) : (w ? (Number(w.errCount) || 0) : 0));
    const okCalls = Math.max(0, totalCalls - errCount);
    const okPct = totalCalls > 0 ? Math.max(0, Math.round((okCalls / totalCalls) * 100)) : 100;

    // Merge & strictly filter per-call latency samples to the selected metricsRange window
    const rawSampleSources = [
      ...(Array.isArray(live.historyMs) ? live.historyMs : []),
      ...(Array.isArray(speed.recentMs) ? speed.recentMs : [])
    ];
    const seenSamples = new Set();
    const windowSamples = [];
    for (const x of rawSampleSources) {
      if (!x) continue;
      const tsMs = Number(x.tsMs) || Date.parse(x.ts || "") || 0;
      if (!tsMs || tsMs < cutoffMs) continue;
      const msVal = Math.max(1, Math.round(Number(x.ms) || 0));
      const toolKey = String(x.tool || "");
      const sig = `${Math.floor(tsMs / 50)}|${toolKey}|${msVal}`;
      if (seenSamples.has(sig)) continue;
      seenSamples.add(sig);
      windowSamples.push({ ts: x.ts || new Date(tsMs).toISOString(), tsMs, tool: toolKey, ms: msVal });
    }
    windowSamples.sort((a, b) => a.tsMs - b.tsMs);

    const sampleAvgMs = windowSamples.length
      ? Math.round(windowSamples.reduce((s, x) => s + x.ms, 0) / windowSamples.length)
      : 0;
    const avgMs = totalCalls === 0
      ? 0
      : (metricsRange === "session"
          ? (sampleAvgMs || (Number(w?.avgMs) || 0))
          : ((w && Number(w.avgMs) > 0) ? Number(w.avgMs) : sampleAvgMs));
    const lastMs = windowSamples.length
      ? windowSamples[windowSamples.length - 1].ms
      : (totalCalls > 0 ? (Number(speed.lastMs) || avgMs) : 0);

    const fastPct = totalCalls === 0
      ? 100
      : (bd && bd.totalCalls > 0
          ? (Number(bd.fastPct) || 0)
          : (windowSamples.length
              ? Math.round((windowSamples.filter((x) => x.ms < 200).length / windowSamples.length) * 100)
              : 100));

    const ultraFastCalls = totalCalls === 0
      ? 0
      : (bd && bd.totalCalls > 0
          ? (Number(bd.ultraFastCalls) || 0)
          : windowSamples.filter((x) => x.ms < 50).length);
    const smoothCalls = totalCalls === 0
      ? 0
      : (bd && bd.totalCalls > 0
          ? (Number(bd.smoothCalls) || 0)
          : windowSamples.filter((x) => x.ms >= 50 && x.ms < 200).length);
    const heavyCalls = totalCalls === 0
      ? 0
      : (bd && bd.totalCalls > 0
          ? (Number(bd.heavyCalls) || 0)
          : windowSamples.filter((x) => x.ms >= 200).length);
    const tierBase = Math.max(1, ultraFastCalls + smoothCalls + heavyCalls);
    const ultraPct = totalCalls > 0 ? Math.round((ultraFastCalls / tierBase) * 100) : 100;
    const smoothPct = totalCalls > 0 ? Math.round((smoothCalls / tierBase) * 100) : 0;
    const heavyPct = totalCalls > 0 ? Math.max(0, 100 - ultraPct - smoothPct) : 0;

    const domains = (bd && bd.domains) ? bd.domains : (totalCalls > 0 ? (live.domainStats || {}) : {});
    const tools = (bd && Array.isArray(bd.tools)) ? bd.tools : [];

    let topDomainId = "";
    let topDomainCalls = 0;
    let sumDomainCalls = 0;
    for (const pod of Stage.DOMAIN_PODS) {
      const c = Number(domains?.[pod.id]?.calls) || 0;
      sumDomainCalls += c;
      if (c > topDomainCalls) {
        topDomainCalls = c;
        topDomainId = pod.id;
      }
    }
    const topDomainName = topDomainCalls > 0 ? (Stage.DOMAIN_TITLE_MAP[topDomainId] || "文件读写") : "等待调用";
    const topDomainShare = topDomainCalls > 0
      ? Math.max(1, Math.min(100, Math.round((topDomainCalls / Math.max(1, totalCalls || sumDomainCalls)) * 100)))
      : 0;

    const sessionSeries = Array.isArray(bdMap?.session?.series) ? bdMap.session.series : [];
    let rawSeries = metricsRange === "session"
      ? sessionSeries
      : (Array.isArray(w?.series) ? w.series : []);
    let freqSlotHint = metricsRange === "30d" ? "按日分布" : (metricsRange === "session" ? "每 5 分钟分布" : "按小时分布");

    if (metricsRange === "today" && rawSeries.length > 0) {
      const nowHour = new Date().getHours();
      const elapsed = rawSeries.filter((b) => {
        const mHr = String(b?.label || "").match(/^(\d{1,2}):00$/);
        return !mHr || Number(mHr[1]) <= nowHour;
      });
      const activeHourCount = elapsed.filter((b) => (Number(b?.calls) || 0) > 0).length;
      const sessionActiveCount = sessionSeries.filter((b) => (Number(b?.calls) || 0) > 0).length;

      if (activeHourCount <= 2 && sessionActiveCount >= 2) {
        rawSeries = sessionSeries;
        freqSlotHint = "近 60 分钟 · 每 5 分钟聚焦";
      } else if (elapsed.length >= 6) {
        const firstActiveIdx = elapsed.findIndex((b) => (Number(b?.calls) || 0) > 0);
        const startIdx = firstActiveIdx > 3
          ? Math.max(0, Math.min(firstActiveIdx - 2, elapsed.length - 10))
          : Math.max(0, elapsed.length - 12);
        rawSeries = elapsed.slice(startIdx);
        freqSlotHint = "今日活跃时段聚焦";
      }
    }

    const callPoints = rawSeries.map((b) => {
      const c = Number(b.calls) || 0;
      const okN = Math.max(0, c - (Number(b.err) || 0));
      const slotUnit = metricsRange === "30d" ? "当日" : "该时段";
      return {
        value: c,
        label: b.label || "",
        meta: `${b.label} · ${slotUnit}调用 ${c} 次${c > 0 ? ` (成功 ${okN} 次 · 均耗 ${C.fmtMs(b.avgMs || 0)})` : ""}`
      };
    });

    const peakSlotCalls = callPoints.length ? Math.max(...callPoints.map((p) => p.value)) : 0;
    const activeSlots = callPoints.filter((p) => p.value > 0).length;

    // Range-accurate latency spectrum points: distinct granularity per statistical period!
    const p2 = (n) => (n < 10 ? `0${n}` : String(n));
    const fmtClockSec = (ms) => {
      const d = new Date(ms);
      return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
    };
    const mapSamplesToPoints = (samples, showSec = false) =>
      samples.map((d, idx) => ({
        value: Math.max(1, Number(d.ms) || 1),
        label: showSec ? fmtClockSec(d.tsMs) : (formatAgo(d.ts) || `#${idx + 1}`),
        meta: `${friendlyToolName(d.tool)} · ${showSec ? fmtClockSec(d.tsMs) : formatAgo(d.ts)}`
      }));
    const mapBucketsToPoints = (buckets, unitPrefix = "") =>
      buckets.map((b) => ({
        value: Math.max(1, Number(b.avgMs) || 1),
        label: b.label || "",
        meta: `${unitPrefix}${b.label} · 均耗 ${C.fmtMs(b.avgMs || 0)} (${b.calls} 次)`
      }));

    let speedPoints = [];
    let latencySlotHint = "按响应快慢分段统计";
    if (totalCalls > 0) {
      if (metricsRange === "30d") {
        const d30Buckets = (Array.isArray(w?.series) ? w.series : []).filter(
          (b) => (Number(b?.calls) || 0) > 0 && (Number(b?.avgMs) || 0) > 0
        );
        latencySlotHint = "按日均耗分布";
        speedPoints = d30Buckets.length > 0
          ? mapBucketsToPoints(d30Buckets)
          : mapSamplesToPoints(windowSamples.slice(-28));
      } else if (metricsRange === "24h") {
        const h24Buckets = (Array.isArray(w?.series) ? w.series : []).filter(
          (b) => (Number(b?.calls) || 0) > 0 && (Number(b?.avgMs) || 0) > 0
        );
        if (h24Buckets.length >= 2) {
          latencySlotHint = "近 24h 按小时均耗";
          speedPoints = mapBucketsToPoints(h24Buckets);
        } else {
          latencySlotHint = "近 24h 逐次耗时";
          speedPoints = h24Buckets.length === 1 && !windowSamples.length
            ? mapBucketsToPoints(h24Buckets)
            : mapSamplesToPoints(windowSamples.slice(-28));
        }
      } else if (metricsRange === "today") {
        const todayBuckets = (Array.isArray(w?.series) ? w.series : []).filter(
          (b) =>
            (Number(b?.ts) || 0) >= todayStartMs &&
            (Number(b?.ts) || 0) <= nowMs &&
            (Number(b?.calls) || 0) > 0 &&
            (Number(b?.avgMs) || 0) > 0
        );
        if (todayBuckets.length >= 2) {
          latencySlotHint = "今日按小时均耗";
          speedPoints = mapBucketsToPoints(todayBuckets);
        } else {
          latencySlotHint = "今日逐次耗时";
          speedPoints = windowSamples.length > 0
            ? mapSamplesToPoints(windowSamples.slice(-28))
            : mapBucketsToPoints(todayBuckets);
        }
      } else {
        // metricsRange === "session"
        latencySlotHint = "本次启动逐次耗时";
        const sessionFiveMin = sessionSeries.filter(
          (b) => (Number(b?.calls) || 0) > 0 && (Number(b?.avgMs) || 0) > 0
        );
        speedPoints = windowSamples.length > 0
          ? mapSamplesToPoints(windowSamples.slice(-28), true)
          : mapBucketsToPoints(sessionFiveMin);
      }
    }

    const sortedLatencyVals = speedPoints.map((p) => p.value).filter((v) => v > 0).sort((a, b) => a - b);
    const medianMs = sortedLatencyVals.length
      ? sortedLatencyVals[Math.floor((sortedLatencyVals.length - 1) * 0.5)]
      : (totalCalls > 0 ? avgMs : 0);

    return {
      totalCalls,
      sessionCalls: Number(speed.totalCalls) || 0,
      okCalls,
      errCount,
      okPct,
      avgMs,
      medianMs,
      lastMs,
      fastPct,
      ultraFastCalls,
      smoothCalls,
      heavyCalls,
      ultraPct,
      smoothPct,
      heavyPct,
      domains,
      tools,
      topDomainName,
      topDomainCalls,
      topDomainShare,
      callPoints,
      freqSlotHint,
      peakSlotCalls,
      activeSlots,
      speedPoints,
      latencySlotHint
    };
  }

  function updateHeader() {
    $("verBadge").textContent = `v${STATE.version || "1.0.0"}`;
    const tun = STATE.tunnel || STATE.live?.tunnel || { status: "local" };
    const dot = $("tunnelDot");
    const txt = $("tunnelText");
    if (tun.status === "online") {
      dot.className = "dot ok";
      txt.textContent = tun.publicDomain ? tun.publicDomain : "公网已连通";
    } else if (tun.status === "connecting") {
      dot.className = "dot warn";
      txt.textContent = "正在连接公网...";
    } else {
      dot.className = "dot ok";
      txt.textContent = "本地直连";
    }

    const guardNote = STATE.service?.installed
      ? "已开启开机自动运行"
      : "后台连接守护运行中";
    const chipEl = $("tunnelChip");
    if (chipEl) {
      chipEl.title = `点击打开连接设置或切换域名模式（${guardNote}）`;
    }
  }

  function closeDrawer() {
    $("detailDrawer").classList.add("hidden");
  }

  function openDrawer(title, htmlContent) {
    $("drawerTitle").textContent = title;
    $("drawerBody").innerHTML = htmlContent;
    $("detailDrawer").classList.remove("hidden");
  }

  function render() {
    updateHeader();
    syncThemeButtons();
    if (!["overview", "library", "privacy"].includes(activeTab)) {
      activeTab = "overview";
    }
    document.querySelectorAll(".nav-btn").forEach((b) => {
      b.classList.toggle("active", b.getAttribute("data-tab") === activeTab);
    });

    if (activeTab === "overview") renderOverview();
    else if (activeTab === "library") renderLibrary();
    else if (activeTab === "privacy") renderPrivacy();

    if (onboardingModalOpen) renderOnboardingModal();
    if (window.ArkI18n) window.ArkI18n.applyDom(document.body);
  }

  // ==================== 1. 概览 (顶层紧凑汇总条 + 12模块连接看板 + 双栏宽幅分析图表 + 右侧实时动态) ====================
  function ensureOverviewSkeleton(vc) {
    if (vc.querySelector("#arkOverviewRoot")) return;
    vc.innerHTML = `
      <div class="overview-grid" id="arkOverviewRoot">
        <div class="overview-main">
          <div class="ov-kpi-strip">
            <div class="ov-kpi-card">
              <div class="ov-kpi-meta">
                <div class="kpi-lbl" id="kpiCallsLbl">今日调用总次数</div>
                <div class="kpi-sub num" id="kpiCallsSub">随时响应新调用</div>
              </div>
              <div class="ov-kpi-val num" id="kpiCallsVal">0 次</div>
            </div>

            <div class="ov-kpi-card tone-green">
              <div class="ov-kpi-meta">
                <div class="kpi-lbl">调用成功与异常</div>
                <div class="kpi-sub num" id="kpiRateSub">全部成功 · 0 次异常</div>
              </div>
              <div class="ov-kpi-right">
                <span class="ov-kpi-val num txt-green" id="kpiRateVal">100%</span>
                <span id="kpiRateRing" class="ov-ring-wrap"></span>
              </div>
            </div>

            <div class="ov-kpi-card tone-cyan">
              <div class="ov-kpi-meta">
                <div class="kpi-lbl">平均响应耗时</div>
                <div class="kpi-sub num" id="kpiSpeedSub">等待产生调用记录</div>
              </div>
              <div class="ov-kpi-val num" id="kpiSpeedVal">—</div>
            </div>

            <div class="ov-kpi-card tone-accent">
              <div class="ov-kpi-meta">
                <div class="kpi-lbl">最活跃能力模块</div>
                <div class="kpi-sub num" id="kpiTopDomSub">按真实调用次数统计</div>
              </div>
              <div class="ov-kpi-val ov-kpi-dom txt-accent" id="kpiTopDomVal">等待调用</div>
            </div>
          </div>

          <div class="stage-mount" id="ovStageMount"></div>

          <div class="wide-charts-2">
            <div class="chart-card">
              <div class="chart-head">
                <span id="chartFreqTitle">今日调用频次走势</span>
                <span class="chart-note num" id="chartFreqNote">按时段精确统计</span>
              </div>
              <div class="chart-host" id="ovChartFrequency"></div>
            </div>

            <div class="chart-card">
              <div class="chart-head">
                <div class="flex-row-center">
                  <span id="chartLatencyTitle">今日响应耗时走势</span>
                  <span class="chart-note num" id="chartLatencyNote">按响应快慢分段统计</span>
                </div>
                <div class="speed-tier-inline num" id="ovSpeedTierStrip"></div>
              </div>
              <div class="chart-host" id="ovChartLatency"></div>
            </div>
          </div>
        </div>

        <div class="overview-side">
          <div class="ov-range-card" aria-label="统计周期切换">
            <span class="filter-prefix">${I.svg("clock", 13)}<span>统计周期</span></span>
            <div class="filter-inline-bar" id="ovRangeSeg">
              <button type="button" class="filter-chip active" data-range="today">今日</button>
              <button type="button" class="filter-chip" data-range="24h">24h</button>
              <button type="button" class="filter-chip" data-range="30d">30天</button>
              <button type="button" class="filter-chip" data-range="session">本次</button>
            </div>
          </div>

          <section class="session-radar-card" id="ovSessionRadar" aria-label="活跃会话状态雷达"></section>

          <aside class="activity-rail cockpit-rail" aria-label="实时执行动态">
            <div class="rail-head">
              <span class="inline-ico-row">${I.svg("activity", 13)}<span>实时执行动态</span></span>
              <span id="ovRailStatus" class="num rail-sync-note">实时同步</span>
            </div>
            <div class="rail-list" id="ovRailList"></div>
          </aside>
        </div>
      </div>
    `;
  }

  function renderOverview() {
    const vc = $("viewContent");
    ensureOverviewSkeleton(vc);
    vc.querySelectorAll("#ovRangeSeg [data-range]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-range") === metricsRange);
    });

    const m = getInvocationMetrics();
    const rangeZh = RANGE_LABELS[metricsRange] || "今日";
    const rangeShort = RANGE_SHORT[metricsRange] || "今日";
    const rawInFlight = (STATE.live?.inFlight || []).filter((f) => f && f.callId);
    const recent = (STATE.live?.recentActivity || []).slice(0, 200);
    const timelineRows = Array.isArray(STATE.nerve?.timeline) ? STATE.nerve.timeline : [];
    const completedCallIds = new Set();
    for (const r of recent) {
      if (r?.callId && !String(r.callId).startsWith("hist_")) completedCallIds.add(r.callId);
    }
    for (const t of timelineRows) {
      if (t?.callId) completedCallIds.add(t.callId);
    }
    const inFlight = rawInFlight.filter((f) => !completedCallIds.has(f.callId));
    const allUnifiedHistory = buildUnifiedExecutionHistory(
      inFlight,
      recent,
      timelineRows,
      STATE.nerve?.activeProjectRoot || "",
      200
    );
    const rangeCutoffMs = getRangeCutoffMs(metricsRange, Date.now());
    const unifiedHistory = allUnifiedHistory.filter((it) => (Number(it.tsMs) || 0) >= rangeCutoffMs);
    const tun = STATE.tunnel || STATE.live?.tunnel || { status: "local" };
    const disabledMods = Array.isArray(STATE.config?.disabledModules) ? STATE.config.disabledModules : [];
    const activeModuleCount = Math.max(0, ALL_GROUP_IDS.length - disabledMods.length);

    // Compute real 12-second Combo Count & recent SecretShield trigger from ground-truth recentActivity
    const nowMs = Date.now();
    const comboCount = recent.filter((r) => {
      const t = Date.parse(r?.ts || "");
      return Number.isFinite(t) && nowMs - t <= 12_000;
    }).length + inFlight.length;
    const recentShieldHit = recent.some((r) => {
      const t = Date.parse(r?.ts || "");
      return Number.isFinite(t) && nowMs - t <= 5_000 && (Number(r?.redactedCount) || 0) > 0;
    });

    const activeWave = getActiveSwarmWaveView(nowMs);
    const activeByDomain = new Map();
    for (const f of inFlight) {
      const dom = f.domain || Stage.classifyDomain(f.toolName, f.action || "");
      const startedMs = Number(f.startedMs) || nowMs;
      const elapsed = Math.max(0, nowMs - startedMs);
      const stageIntent = f.intent
        ? `${f.intent}${f.stepBadge ? ` (${f.stepBadge})` : ""}`
        : friendlyToolName(f.toolName);
      const flow = Stage.classifyFlowDirection ? Stage.classifyFlowDirection(f.toolName) : "in";
      const prev = activeByDomain.get(dom);
      if (!prev) {
        activeByDomain.set(dom, {
          toolName: f.toolName,
          labelZh: stageIntent,
          domain: dom,
          flow,
          speedTier: computeSpeedTier(elapsed),
          startedMs,
          elapsedText: C.fmtMs(elapsed),
          count: 1
        });
      } else {
        prev.count += 1;
        if (flow === "out") prev.flow = "out";
        if (startedMs < prev.startedMs) {
          prev.startedMs = startedMs;
          prev.elapsedText = C.fmtMs(Math.max(0, nowMs - startedMs));
        }
      }
    }
    if (activeWave) {
      const startedMs = Number(activeWave.startedMs) || nowMs;
      const elapsed = Math.max(0, nowMs - startedMs);
      const waveCount = Math.max(1, Number(activeWave.workerCount || 1));
      const prevAgents = activeByDomain.get("agents");
      if (!prevAgents) {
        activeByDomain.set("agents", {
          toolName: "agent_dispatch",
          labelZh: `${waveCount} 路子智能体协同 · ${activeWave.title || "并行分析中"}`,
          domain: "agents",
          flow: "bi",
          speedTier: computeSpeedTier(elapsed),
          startedMs,
          elapsedText: C.fmtMs(elapsed),
          count: waveCount
        });
      } else {
        prevAgents.count += waveCount;
        prevAgents.flow = "bi";
      }
    }
    const activeStageItems = Array.from(activeByDomain.values());
    const activeStageItem = activeStageItems[0] || null;
    const echoStageItems = Array.from(domainEchoes.values());

    let lastStageItem = null;
    if (unifiedHistory.length > 0) {
      const latest = unifiedHistory[0];
      lastStageItem = {
        toolName: latest.toolName,
        labelZh: `${latest.title}${latest.stepBadge ? ` (${latest.stepBadge})` : ""}`,
        shortIntent: latest.title,
        domain: Stage.classifyDomain(latest.toolName),
        durationText: C.fmtMs(latest.durationMs || 0),
        agoText: formatAgo(new Date(latest.tsMs).toISOString()),
        ok: latest.ok !== false
      };
    }

    syncStopwatchTicker(activeStageItems.length > 0);

    Stage.mountOrUpdateStage($("ovStageMount"), {
      tunnelOnline: tun.status === "online",
      tunnelState: tun.status || "local",
      tunnelLabel: tun.status === "online"
        ? `公网与本机双向畅通${tun.readyConnections ? ` · ${tun.readyConnections} 路并发` : ""}`
        : "本机高速直连已就绪",
      rangeShort,
      activeModuleCount,
      totalModuleCount: ALL_GROUP_IDS.length,
      disabledModules: disabledMods,
      activeItem: activeStageItem,
      activeItems: activeStageItems,
      echoItem: liveEcho,
      echoItems: echoStageItems,
      lastItem: lastStageItem,
      inFlightCount: inFlight.length + (activeWave ? Number(activeWave.workerCount || 1) : 0),
      comboCount,
      shieldActive: recentShieldHit,
      domainStats: m.domains,
      totalCalls: m.totalCalls,
      okPct: m.okPct,
      fmtMs: C.fmtMs
    });

    $("kpiCallsLbl").textContent = `${rangeZh}调用总次数`;
    $("kpiCallsVal").textContent = `${m.totalCalls} 次`;
    if (inFlight.length > 0) {
      $("kpiCallsSub").textContent = `当前并发执行 ${inFlight.length} 项`;
    } else if (activeWave) {
      $("kpiCallsSub").textContent = `当前 ${activeWave.workerCount || 1} 路子智能体正在并行协同`;
    } else if (metricsRange === "30d" && m.peakSlotCalls > 0) {
      $("kpiCallsSub").textContent = `最高单日 ${m.peakSlotCalls} 次 · 活跃 ${m.activeSlots} 天`;
    } else if (metricsRange !== "session" && m.peakSlotCalls > 0) {
      $("kpiCallsSub").textContent = `最高单时 ${m.peakSlotCalls} 次 · 本次启动 ${m.sessionCalls} 次`;
    } else {
      $("kpiCallsSub").textContent = m.totalCalls > 0 ? `累计已响应 ${m.totalCalls} 次工具请求` : "等待新的工具调用";
    }

    const rateCol = m.errCount > 0 ? (m.okPct < 88 ? "var(--amber)" : "var(--green)") : "var(--green)";
    $("kpiRateVal").style.color = rateCol;
    $("kpiRateVal").textContent = `${m.okPct}%`;
    $("kpiRateSub").textContent = m.totalCalls > 0
      ? `成功 ${m.okCalls} 次 · ${m.errCount > 0 ? `异常 ${m.errCount} 次` : "0 次异常"}`
      : "运行稳定无报错";
    $("kpiRateRing").innerHTML = C.renderSuccessRing(m.okPct, m.errCount);

    $("kpiSpeedVal").textContent = m.avgMs > 0 ? C.fmtMs(m.avgMs) : "—";
    $("kpiSpeedSub").textContent = m.totalCalls > 0
      ? `极速(<200ms)占 ${m.fastPct}%${m.lastMs > 0 ? ` · 最近 ${C.fmtMs(m.lastMs)}` : ""}`
      : "等待产生耗时记录";

    const topDomEl = $("kpiTopDomVal");
    topDomEl.style.color = Theme.getResolved() === "light" ? "var(--accent)" : "var(--accent-2)";
    topDomEl.textContent = m.topDomainName;
    $("kpiTopDomSub").textContent = m.topDomainCalls > 0
      ? `${rangeShort}调用 ${m.topDomainCalls} 次 · 占全部 ${m.topDomainShare}%`
      : `${rangeZh}尚未触发工具`;

    const curLang = window.ArkI18n?.getLocale ? window.ArkI18n.getLocale() : "zh-CN";
    const curTheme = Theme.getResolved();
    const freqHost = $("ovChartFrequency");
    const latHost = $("ovChartLatency");
    const callSeriesDigest = m.callPoints.map((p) => `${p.label}:${p.value}`).join(",");
    const speedSeriesDigest = m.speedPoints.map((p) => `${p.label}:${p.value}`).join(",");
    const chartsSig = [
      metricsRange, curLang, curTheme, m.totalCalls, m.peakSlotCalls, m.medianMs, m.avgMs,
      m.latencySlotHint || "", callSeriesDigest, speedSeriesDigest,
      freqHost?.childElementCount ? 1 : 0, latHost?.childElementCount ? 1 : 0
    ].join("|");

    const slotLabel = m.freqSlotHint || (metricsRange === "30d" ? "按日调用频次" : (metricsRange === "session" ? "每 5 分钟频次" : "按小时调用频次"));
    $("chartFreqTitle").textContent = `${rangeZh}调用频次走势`;
    $("chartFreqNote").textContent = m.peakSlotCalls > 0
      ? `峰值 ${m.peakSlotCalls} 次 · ${slotLabel}`
      : slotLabel;

    const latTitleEl = $("chartLatencyTitle");
    if (latTitleEl) latTitleEl.textContent = `${rangeZh}响应耗时走势`;
    const latHint = m.latencySlotHint || "按响应快慢分段统计";
    $("chartLatencyNote").textContent = m.medianMs > 0
      ? `中位 ${C.fmtMs(m.medianMs)} · 均值 ${C.fmtMs(m.avgMs)} · ${latHint}`
      : latHint;
    const tierEl = $("ovSpeedTierStrip");
    const tierSig = `${metricsRange}|${curLang}|${m.ultraFastCalls}|${m.smoothCalls}|${m.heavyCalls}`;
    if (tierEl && (lastTierSig !== tierSig || !tierEl.childElementCount)) {
      lastTierSig = tierSig;
      tierEl.className = "speed-tier-inline num";
      tierEl.innerHTML = `
        <span class="tier-pill ultra"><i class="tier-dot ultra"></i>极速 &lt;50ms <b>${m.ultraFastCalls}</b></span>
        <span class="tier-pill smooth"><i class="tier-dot smooth"></i>流畅 50-200ms <b>${m.smoothCalls}</b></span>
        <span class="tier-pill heavy"><i class="tier-dot heavy"></i>长耗时 ≥200ms <b>${m.heavyCalls}</b></span>
      `;
    }

    if (lastChartsSig !== chartsSig) {
      lastChartsSig = chartsSig;
      Stage.mountResponsiveChart(freqHost, m.callPoints, {
        mode: "volume",
        color: "var(--accent)",
        gradId: "arkCallFreqArea",
        showBars: true,
        emptyText: `${rangeZh}暂无工具调用频次记录`,
        formatVal: (v) => `${Math.round(v)}次`
      });

      Stage.mountResponsiveChart(latHost, m.speedPoints, {
        mode: "latency",
        color: "var(--cyan)",
        gradId: "arkSpeedArea",
        showBars: false,
        refValue: m.medianMs,
        refLabel: m.medianMs > 0 ? `中位 ${C.fmtMs(m.medianMs)}` : "",
        emptyText: `${rangeZh}暂无响应耗时样本`,
        formatVal: (v) => C.fmtMs(v)
      });
    }

    renderCockpitZones(inFlight, recent, unifiedHistory, allUnifiedHistory);
  }

  function formatRelativeTarget(targetFile, projectRoot) {
    const rawTarget = String(targetFile || "").trim();
    if (!rawTarget) return "";
    const normTarget = rawTarget.replace(/\\/g, "/");
    const normRoot = String(projectRoot || "").trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (normRoot && normTarget.toLowerCase().startsWith(normRoot.toLowerCase() + "/")) {
      return normTarget.slice(normRoot.length + 1);
    }
    return normTarget;
  }

  function buildUnifiedExecutionHistory(inFlight, recentList, timelineList, activeProjectRoot = "", maxItems = 36) {
    const inFlightIds = new Set((Array.isArray(inFlight) ? inFlight : []).map((f) => f?.callId).filter(Boolean));
    const recent = Array.isArray(recentList) ? recentList : [];
    const timeline = Array.isArray(timelineList) ? timelineList : [];

    const byCallId = new Map();
    const mergedRows = [];

    for (const t of timeline) {
      if (!t || !t.toolName) continue;
      if (t.callId && inFlightIds.has(t.callId)) continue;
      const toolLabel = friendlyToolName(t.toolName);
      const cleanIntent = (t.intent && t.intent !== t.toolName) ? t.intent : toolLabel;
      const row = {
        seqId: Number(t.id) || 0,
        callId: t.callId || "",
        tsMs: Number(t.tsMs) || 0,
        toolName: t.toolName,
        toolLabel,
        title: cleanIntent || toolLabel,
        stepBadge: t.stepBadge || "",
        projectRoot: t.projectRoot || "",
        projectName: t.projectName || "",
        targetFile: t.targetFile || "",
        fileName: t.fileName || "",
        durationMs: Number(t.durationMs) || 0,
        ok: t.ok !== false,
        argsSummary: "",
        resultSummary: "",
        errorSummary: ""
      };
      mergedRows.push(row);
      if (row.callId) byCallId.set(row.callId, row);
    }

    for (const r of recent) {
      const toolName = r?.toolName || r?.tool || "";
      if (!r || !toolName) continue;
      const cid = String(r.callId || "");
      if (cid && inFlightIds.has(cid)) continue;
      const recTsMs = Number(r.tsMs) || Date.parse(r.ts || "") || 0;

      let matched = (cid && !cid.startsWith("hist_")) ? byCallId.get(cid) : null;
      if (!matched && recTsMs > 0) {
        matched = mergedRows.find((m) =>
          m.toolName === toolName &&
          Math.abs(m.tsMs - recTsMs) <= 1600 &&
          (!cid || cid.startsWith("hist_") || !m.callId)
        ) || null;
      }

      if (matched) {
        if (!matched.argsSummary && r.argsSummary) matched.argsSummary = r.argsSummary;
        if (!matched.resultSummary && r.resultSummary) matched.resultSummary = r.resultSummary;
        if (!matched.errorSummary && r.errorSummary) matched.errorSummary = r.errorSummary;
        if (!matched.stepBadge && r.stepBadge) matched.stepBadge = r.stepBadge;
        if (!matched.projectName && r.projectName) matched.projectName = r.projectName;
        if (r.intent && (!matched.title || matched.title === matched.toolLabel)) {
          matched.title = r.intent;
        }
        if (recTsMs > matched.tsMs) matched.tsMs = recTsMs;
      } else {
        const toolLabel = friendlyToolName(toolName);
        const row = {
          seqId: recTsMs,
          callId: cid,
          tsMs: recTsMs,
          toolName,
          toolLabel,
          title: r.intent || toolLabel,
          stepBadge: r.stepBadge || "",
          projectRoot: r.projectRoot || "",
          projectName: r.projectName || "",
          targetFile: "",
          fileName: "",
          durationMs: Number(r.durationMs) || 0,
          ok: r.ok !== false,
          argsSummary: r.argsSummary || "",
          resultSummary: r.resultSummary || "",
          errorSummary: r.errorSummary || ""
        };
        mergedRows.push(row);
        if (cid && !cid.startsWith("hist_")) byCallId.set(cid, row);
      }
    }

    mergedRows.sort((a, b) => (b.tsMs - a.tsMs) || (b.seqId - a.seqId));
    return mergedRows.slice(0, Math.max(1, Number(maxItems) || 36));
  }

  function parseStepMeta(stepBadge) {
    const m = String(stepBadge || "").match(/(\d+)\s*\/\s*(\d+)/);
    if (!m) return { cur: 0, total: 0, isFinal: false };
    const cur = Number(m[1]), total = Number(m[2]);
    return { cur, total, isFinal: total > 0 && cur >= total };
  }

  function formatIdleShort(ms) {
    const sec = Math.max(0, Math.floor(ms / 1000));
    if (sec < 60) return `${sec}s`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}分钟前`;
    return `${Math.floor(min / 60)}小时前`;
  }

  function resolveSessionLaneKey(item, fallbackName) {
    const rawName = String(item?.projectName || "").trim();
    if (rawName) return { key: rawName.toLowerCase(), label: rawName };
    const rawRoot = String(item?.projectRoot || "").trim().replace(/[\\/]+$/, "");
    if (rawRoot) {
      const base = rawRoot.split(/[\\/]/).pop() || rawRoot;
      return { key: base.toLowerCase(), label: base };
    }
    const fb = String(fallbackName || "").trim() || "默认会话";
    return { key: fb.toLowerCase(), label: fb };
  }

  function syncSessionRadarTicker(shouldTick) {
    if (shouldTick && !sessionRadarTickTimer) {
      sessionRadarTickTimer = setInterval(() => {
        if (activeTab === "overview") renderSessionRadar();
      }, 1000);
    } else if (!shouldTick && sessionRadarTickTimer) {
      clearInterval(sessionRadarTickTimer);
      sessionRadarTickTimer = null;
    }
  }

  function renderSessionRadar(inFlightArg, unifiedArg, activeWaveArg) {
    const host = $("ovSessionRadar");
    if (!host) return;
    const nowMs = Date.now();
    const nerve = STATE.nerve || {};
    const fallbackProj = nerve.activeAnchor?.projectName || "";
    const inFlight = Array.isArray(inFlightArg)
      ? inFlightArg
      : (STATE.live?.inFlight || []).filter((f) => f && f.callId);
    const recent = (STATE.live?.recentActivity || []).slice(0, 150);
    const timeline = Array.isArray(nerve.timeline) ? nerve.timeline : [];
    const unified = Array.isArray(unifiedArg)
      ? unifiedArg
      : buildUnifiedExecutionHistory(inFlight, recent, timeline, nerve.activeProjectRoot || "", 150);
    const activeWave = activeWaveArg !== undefined ? activeWaveArg : getActiveSwarmWaveView(nowMs);

    // Calibrated against real multi-turn Gemini telemetry:
    // - Mid-turn LLM reasoning pauses between consecutive tool calls routinely take 20-35s (even on repeated "5/5").
    // - A new conversational round starts on >= 60s true inter-call silence OR a step-counter reset (e.g. 5/5 -> 1/4 after >= 8s).
    // - Per-round done (violet) triggers at 35s-90s; whole-task truly done (green) triggers at >= 90s; auto-retires 3 min later (270s).
    const WINDOW_MS = 2 * 60 * 60 * 1000;
    const ROUND_GAP_MS = 60_000;
    const STEP_RESET_GAP_MS = 8_000;
    const ROUND_DONE_SILENCE_MS = 35_000;
    const TASK_DONE_SILENCE_MS = 90_000;
    const FRESH_DONE_WINDOW_MS = 270_000; // 90s settle + 3m highlight before auto-retire
    const lanesMap = new Map();

    const ensureLane = (key, label) => {
      let lane = lanesMap.get(key);
      if (!lane) {
        lane = {
          key,
          label,
          inFlightCount: 0,
          startedMs: 0,
          lastTsMs: 0,
          lastOk: true,
          lastIntent: "",
          lastStep: "",
          stepCur: 0,
          stepFinal: false,
          events: []
        };
        lanesMap.set(key, lane);
      }
      return lane;
    };

    for (const f of inFlight) {
      const { key, label } = resolveSessionLaneKey(f, fallbackProj);
      const lane = ensureLane(key, label);
      lane.inFlightCount += 1;
      const sMs = Number(f.startedMs) || nowMs;
      if (!lane.startedMs || sMs < lane.startedMs) lane.startedMs = sMs;
      if (sMs >= lane.lastTsMs) {
        lane.lastTsMs = sMs;
        lane.lastIntent = f.intent || friendlyToolName(f.toolName);
        lane.lastStep = f.stepBadge || "";
        const sm = parseStepMeta(lane.lastStep);
        lane.stepCur = sm.cur;
        lane.stepFinal = sm.isFinal;
      }
    }

    if (activeWave) {
      const waveKey = "__swarm_wave__";
      const lane = ensureLane(waveKey, activeWave.title || "多智能体协同");
      lane.inFlightCount = Math.max(lane.inFlightCount, Number(activeWave.workerCount) || 1);
      lane.startedMs = Number(activeWave.startedMs) || nowMs;
      lane.lastTsMs = Math.max(lane.lastTsMs, lane.startedMs);
      lane.lastIntent = `${activeWave.workerCount || 1} 路并行核对中`;
    }

    for (const r of unified) {
      const tsMs = Number(r.tsMs) || 0;
      if (!tsMs || nowMs - tsMs > WINDOW_MS) continue;
      const { key, label } = resolveSessionLaneKey(r, fallbackProj);
      const lane = ensureLane(key, label);
      const sm = parseStepMeta(r.stepBadge || "");
      const durMs = Math.max(0, Number(r.durationMs) || 0);
      const startMs = Math.max(0, tsMs - durMs);
      lane.events.push({
        startMs,
        endMs: tsMs,
        ok: r.ok !== false,
        stepCur: sm.cur,
        stepFinal: sm.isFinal
      });
      if (lane.inFlightCount === 0 && tsMs > lane.lastTsMs) {
        lane.lastTsMs = tsMs;
        lane.lastOk = r.ok !== false;
        lane.lastIntent = r.title || friendlyToolName(r.toolName);
        lane.lastStep = r.stepBadge || "";
        lane.stepCur = sm.cur;
        lane.stepFinal = sm.isFinal;
      }
    }

    const lanes = [...lanesMap.values()].map((lane) => {
      // Segment chronological tool calls into whole conversational rounds using:
      // (1) true inter-call silence >= 60s, OR (2) step-counter regression (e.g. 5/5 -> 1/4) after >= 8s.
      const sorted = lane.events.slice().sort((a, b) => (a.startMs - b.startMs) || (a.endMs - b.endMs));
      const rounds = [];
      for (const ev of sorted) {
        if (rounds.length === 0) {
          rounds.push({ startMs: ev.startMs, endMs: ev.endMs, calls: 1, lastStepCur: ev.stepCur, lastStepFinal: ev.stepFinal, lastOk: ev.ok });
          continue;
        }
        const prev = rounds[rounds.length - 1];
        const trueGapMs = ev.startMs - prev.endMs;
        const stepRegressed = ev.stepCur > 0 && prev.lastStepCur > 0 && ev.stepCur < prev.lastStepCur && trueGapMs >= STEP_RESET_GAP_MS;
        if (trueGapMs >= ROUND_GAP_MS || stepRegressed) {
          rounds.push({ startMs: ev.startMs, endMs: ev.endMs, calls: 1, lastStepCur: ev.stepCur, lastStepFinal: ev.stepFinal, lastOk: ev.ok });
        } else {
          prev.endMs = Math.max(prev.endMs, ev.endMs);
          prev.calls += 1;
          if (ev.stepCur > 0) prev.lastStepCur = ev.stepCur;
          prev.lastStepFinal = ev.stepFinal;
          prev.lastOk = ev.ok;
        }
      }

      const idleMs = Math.max(0, nowMs - (lane.lastTsMs || nowMs));

      let status = "thinking";
      let completedRounds = 0;
      let currentRound = 1;

      if (lane.inFlightCount > 0) {
        status = "running";
        if (rounds.length === 0) {
          completedRounds = 0;
          currentRound = 1;
        } else {
          const lastR = rounds[rounds.length - 1];
          const gapFromLast = (lane.startedMs || nowMs) - lastR.endMs;
          const stepRegressedInFlight = lane.stepCur > 0 && lastR.lastStepCur > 0 && lane.stepCur < lastR.lastStepCur && gapFromLast >= STEP_RESET_GAP_MS;
          if (gapFromLast >= ROUND_GAP_MS || stepRegressedInFlight) {
            completedRounds = rounds.length;
            currentRound = rounds.length + 1;
          } else {
            completedRounds = Math.max(0, rounds.length - 1);
            currentRound = rounds.length;
          }
        }
      } else if (!lane.lastOk) {
        status = "error";
        currentRound = Math.max(1, rounds.length);
        completedRounds = Math.max(0, currentRound - 1);
      } else if (idleMs >= TASK_DONE_SILENCE_MS) {
        status = "task_done";
        completedRounds = Math.max(1, rounds.length);
        currentRound = completedRounds;
      } else if (idleMs >= ROUND_DONE_SILENCE_MS) {
        status = "round_done";
        completedRounds = Math.max(1, rounds.length);
        currentRound = completedRounds;
      } else {
        status = "thinking";
        currentRound = Math.max(1, rounds.length);
        completedRounds = Math.max(0, currentRound - 1);
      }

      const freshDone = status === "task_done" && idleMs < FRESH_DONE_WINDOW_MS;
      const prevSt = sessionRadarPrevStatus.get(lane.key);
      if (sessionRadarHydrated && prevSt && prevSt !== "task_done" && status === "task_done") {
        toast(`✓ 「${lane.label}」任务已彻底结束（共 ${completedRounds} 轮），可查看结果`);
      }
      sessionRadarPrevStatus.set(lane.key, status);

      return { ...lane, status, idleMs, completedRounds, currentRound, freshDone };
    });

    sessionRadarHydrated = true;

    const rank = (l) => {
      if (l.status === "running") return 0;
      if (l.status === "thinking") return 1;
      if (l.status === "round_done") return 2;
      if (l.status === "error") return 3;
      if (l.status === "task_done" && l.freshDone) return 4;
      return 5;
    };
    lanes.sort((a, b) => (rank(a) - rank(b)) || (b.lastTsMs - a.lastTsMs));

    const runningCount = lanes.filter((l) => l.status === "running").length;
    const thinkingCount = lanes.filter((l) => l.status === "thinking").length;
    const roundDoneCount = lanes.filter((l) => l.status === "round_done").length;
    const activeErrorCount = lanes.filter((l) => l.status === "error" && l.idleMs < FRESH_DONE_WINDOW_MS).length;
    const freshDoneCount = lanes.filter((l) => l.status === "task_done" && l.freshDone).length;
    const totalCompletedRounds = lanes.reduce((sum, l) => sum + (l.completedRounds || 0), 0);

    const activeLanes = lanes.filter((l) =>
      l.status === "running" ||
      l.status === "thinking" ||
      l.status === "round_done" ||
      (l.status === "error" && l.idleMs < FRESH_DONE_WINDOW_MS) ||
      (l.status === "task_done" && l.freshDone)
    );
    const archivedLanes = lanes.filter((l) => !activeLanes.includes(l));
    if (archivedLanes.length === 0) sessionRadarHistoryOpen = false;

    syncSessionRadarTicker(runningCount > 0 || thinkingCount > 0 || roundDoneCount > 0 || freshDoneCount > 0 || activeErrorCount > 0);

    const renderLaneCard = (l, archived) => {
      let stateText = "";
      if (l.status === "running") {
        stateText = `执行中 ${C.fmtMs(Math.max(0, nowMs - l.startedMs))}`;
      } else if (l.status === "thinking") {
        stateText = `思考衔接中 ${Math.max(0, Math.floor(l.idleMs / 1000))}s`;
      } else if (l.status === "round_done") {
        stateText = `本轮已结束 · 待续`;
      } else if (l.status === "error") {
        stateText = `执行受阻 · ${formatIdleShort(l.idleMs)}`;
      } else {
        stateText = l.idleMs < 150_000
          ? `任务已彻底结束`
          : `已彻底结束 · ${formatIdleShort(l.idleMs)}`;
      }
      const roundBadgeText = l.status === "task_done"
        ? `共完成 ${l.completedRounds} 轮`
        : (l.status === "round_done"
            ? `第 ${l.currentRound} 轮完`
            : `第 ${l.currentRound} 轮`);
      const rowCls = `sr-item is-${l.status}${l.freshDone ? " is-fresh" : ""}${archived ? " is-archived" : ""}`;
      const stepHtml = !archived && (l.status === "running" || l.status === "thinking") && l.lastStep
        ? `<span class="sr-step mono">${esc(l.lastStep)}</span>`
        : "";
      return `
        <div class="${rowCls}">
          <div class="sr-top">
            <div class="sr-name-wrap">
              <span class="sr-dot is-${l.status}"></span>
              <span class="sr-name mono" title="${esc(l.label)}">${esc(l.label)}</span>
              <span class="sr-round is-${l.status} mono">${esc(roundBadgeText)}</span>
              ${stepHtml}
            </div>
            <div class="sr-right-wrap">
              <span class="sr-state-tag is-${l.status}${l.freshDone ? " is-fresh" : ""}">${esc(stateText)}</span>
            </div>
          </div>
          <div class="sr-intent" title="${esc(l.lastIntent)}">${esc(l.lastIntent || "等待指令")}</div>
        </div>
      `;
    };

    const isCompact = activeLanes.length === 0 && !sessionRadarHistoryOpen;
    host.classList.toggle("is-compact", isCompact);

    let headRightHtml = `<span class="sr-pill is-idle">待命中</span>`;
    if (activeLanes.length > 0) {
      let pill = `<span class="sr-pill is-task_done">${freshDoneCount} 项已彻底结束 · 共 ${totalCompletedRounds} 轮</span>`;
      if (runningCount > 0) {
        pill = `<span class="sr-pill is-running">${runningCount} 个执行中</span>`;
      } else if (thinkingCount > 0) {
        pill = `<span class="sr-pill is-thinking">${thinkingCount} 个思考衔接中</span>`;
      } else if (roundDoneCount > 0) {
        pill = `<span class="sr-pill is-round_done">${roundDoneCount} 项本轮已结束 · 待续</span>`;
      } else if (activeErrorCount > 0) {
        pill = `<span class="sr-pill is-error">${activeErrorCount} 项受阻待处理</span>`;
      }
      const histBtn = archivedLanes.length > 0
        ? `<button type="button" class="sr-history-btn${sessionRadarHistoryOpen ? " is-open" : ""}" data-toggle-sr-history="1" title="展开或收起近期已退场会话">${sessionRadarHistoryOpen ? "收起 ▴" : `近期 ${archivedLanes.length} ▾`}</button>`
        : "";
      headRightHtml = `${pill}${histBtn}`;
    } else if (archivedLanes.length > 0) {
      headRightHtml = `<button type="button" class="sr-history-btn${sessionRadarHistoryOpen ? " is-open" : ""}" data-toggle-sr-history="1" title="展开或收起近期已退场会话">待命中 · 近期 ${archivedLanes.length} 会话 / ${totalCompletedRounds} 轮 ${sessionRadarHistoryOpen ? "▴" : "▾"}</button>`;
    }

    let bodyHtml = "";
    if (!isCompact) {
      const parts = [];
      if (activeLanes.length > 0) {
        parts.push(activeLanes.slice(0, 6).map((l) => renderLaneCard(l, false)).join(""));
      }
      if (sessionRadarHistoryOpen && archivedLanes.length > 0) {
        if (activeLanes.length > 0) {
          parts.push(`<div class="sr-archive-divider"><span>近期已退场会话</span></div>`);
        }
        parts.push(archivedLanes.slice(0, 6).map((l) => renderLaneCard(l, true)).join(""));
      }
      if (parts.length > 0) {
        bodyHtml = `<div class="sr-list">${parts.join("")}</div>`;
      }
    }

    const nextHtml = `
      <div class="sr-head">
        <span class="inline-ico-row sr-title">${I.svg("sparkles", 13)}<span>活跃会话雷达</span></span>
        <div class="sr-head-right">
          ${headRightHtml}
        </div>
      </div>
      ${bodyHtml}
    `;
    if (host._lastHtml !== nextHtml) {
      host.innerHTML = nextHtml;
      host._lastHtml = nextHtml;
    }
  }

  function renderCockpitZones(inFlightArg, recentArg, unifiedArg, radarUnifiedArg) {
    const railEl = $("ovRailList");
    if (!railEl) return;
    const nowMs = Date.now();
    const cutoffMs = getRangeCutoffMs(metricsRange, nowMs);
    const rangeShort = RANGE_SHORT[metricsRange] || "今日";
    const rangeZh = RANGE_LABELS[metricsRange] || "今日";
    const nerve = STATE.nerve || {};
    const timeline = Array.isArray(nerve.timeline) ? nerve.timeline : [];
    const recent = Array.isArray(recentArg)
      ? recentArg
      : (STATE.live?.recentActivity || []).slice(0, 200);
    const rawInFlight = Array.isArray(inFlightArg)
      ? inFlightArg
      : (STATE.live?.inFlight || []).filter((f) => f && f.callId);
    const radarUnified = Array.isArray(radarUnifiedArg)
      ? radarUnifiedArg
      : buildUnifiedExecutionHistory(rawInFlight, recent, timeline, nerve.activeProjectRoot || "", 200);
    const filteredForRange = Array.isArray(unifiedArg)
      ? unifiedArg
      : radarUnified.filter((it) => (Number(it.tsMs) || 0) >= cutoffMs);
    const unified = filteredForRange.slice(0, 100);
    const inFlight = rawInFlight;
    const activeWave = getActiveSwarmWaveView();

    renderSessionRadar(inFlight, radarUnified, activeWave);

    // Range-Filtered Newest-First Human-Language Execution Stream
    const statusEl = $("ovRailStatus");
    const totalMatching = filteredForRange.length;
    if (statusEl) {
      statusEl.textContent = inFlight.length > 0
        ? `正在执行 ${inFlight.length} 项`
        : (activeWave
            ? `${activeWave.workerCount || 1} 路子智能体协同中`
            : (totalMatching > 0 ? `${rangeShort} ${totalMatching} 条记录` : `${rangeShort}暂无记录`));
    }

    const renderDetailBoxHtml = (detailText, logKey, titleTip) => {
      if (!detailText) return "";
      const isExpanded = Boolean(logKey && expandedLogKeys.has(logKey));
      const likelyLong = detailText.length > 108 || detailText.split(/\r?\n/).length > 3;
      const cls = `log-detail-box mono${isExpanded ? " is-expanded is-expandable" : (likelyLong ? " is-expandable" : "")}`;
      const hintHtml = (isExpanded || likelyLong)
        ? `<div class="log-expand-row"><span class="log-expand-hint">${isExpanded ? "收起详情" : "展开全文"}</span></div>`
        : "";
      return `<div class="${cls}" data-log-key="${esc(logKey)}" title="${esc(titleTip || "点击展开或收起完整内容")}">
        <div class="log-detail-text">${esc(detailText)}</div>
        ${hintHtml}
      </div>`;
    };

    const waveRailHtml = activeWave ? (() => {
      const waveStarted = Number(activeWave.startedMs) || Date.now();
      const workers = Array.isArray(activeWave.workers) ? activeWave.workers.slice(0, 6) : [];
      const modeTag = activeWave.mode === "hybrid_swarm" ? "本机多模型协同" : "网页多智能体协同";
      const workersHtml = workers.length > 0
        ? `<div class="swarm-rail-workers">
            ${workers.map((w) => `<div class="swarm-rail-worker">
              <span class="swarm-worker-role">${esc(w.role || "并行助手")}</span>
              <span class="swarm-worker-task" title="${esc(w.task || "")}">${esc(w.task || "")}</span>
            </div>`).join("")}
          </div>`
        : "";
      return `<div class="log-item active swarm-rail-card">
        <div class="log-top">
          <div class="log-title-wrap">
            <i class="log-dot busy"></i>
            <span class="log-name">${esc(activeWave.title || "多智能体并行协同中")}</span>
          </div>
          <div class="log-top-right">
            <span class="step-tag mono num">${Number(activeWave.workerCount || workers.length || 1)} 路并行</span>
            <span class="log-time mono num txt-cyan" data-live-started="${waveStarted}">${C.fmtMs(Math.max(0, Date.now() - waveStarted))}</span>
          </div>
        </div>
        ${workersHtml}
        <div class="log-meta-row">
          <div class="log-detail-left">
            <span class="log-tool-tag">${esc(modeTag)}</span>
            <span class="log-sub">云端与本机态势实时同步</span>
          </div>
          <span class="log-ago txt-cyan">协同运行中</span>
        </div>
      </div>`;
    })() : "";

    const inFlightHtml = inFlight.map((f) => {
      const toolLabel = friendlyToolName(f.toolName);
      const title = f.intent || toolLabel;
      const started = Number(f.startedMs) || Date.now();
      const detail = f.progressTail || f.argsSummary || "";
      const projTag = f.projectName || nerve.activeAnchor?.projectName || "本机工作区";
      const logKey = f.callId || `run_${f.toolName}_${started}`;
      return `<div class="log-item active">
        <div class="log-top">
          <div class="log-title-wrap">
            <i class="log-dot busy"></i>
            <span class="log-name">${esc(title)}</span>
          </div>
          <div class="log-top-right">
            ${f.stepBadge ? `<span class="step-tag mono num">${esc(f.stepBadge)}</span>` : ""}
            <span class="log-time mono num txt-cyan" data-live-started="${started}">${C.fmtMs(Math.max(0, Date.now() - started))}</span>
          </div>
        </div>
        ${renderDetailBoxHtml(detail, logKey, detail)}
        <div class="log-meta-row">
          <div class="log-detail-left">
            <span class="log-tool-tag">${esc(toolLabel)}</span>
            <span class="log-sub mono" title="${esc(projTag)}">${esc(projTag)}</span>
          </div>
          <span class="log-ago txt-cyan">正在执行</span>
        </div>
      </div>`;
    }).join("");

    let historyHtml = "";
    const topSlice = unified.slice(0, 100);
    if (topSlice.length > 0) {
      historyHtml = topSlice.map((item, idx) => {
        const ok = item.ok !== false;
        const isLatest = idx === 0 && inFlight.length === 0 && !activeWave;
        const relPath = formatRelativeTarget(item.targetFile, item.projectRoot);
        const extraDetail = !ok
          ? (item.errorSummary || item.argsSummary || "")
          : (item.argsSummary || item.resultSummary || "");
        const detailLines = [];
        if (relPath) detailLines.push(relPath);
        if (extraDetail && (!relPath || !extraDetail.includes(item.fileName || "__none__"))) {
          detailLines.push(extraDetail);
        }
        const detailBoxText = detailLines.join(" · ");
        const projSub = item.projectName || (ok ? "执行完成" : "调用未通过");
        const ago = item.tsMs > 0 ? formatAgo(new Date(item.tsMs).toISOString()) : "";
        const logKey = item.callId || `hist_${item.toolName}_${item.tsMs}_${idx}`;
        return `<div class="log-item${isLatest ? " is-latest" : ""}">
          <div class="log-top">
            <div class="log-title-wrap">
              <i class="log-dot ${ok ? "ok" : "err"}"></i>
              <span class="log-name" title="${esc(item.title)}">${esc(item.title)}</span>
            </div>
            <div class="log-top-right">
              ${isLatest ? `<span class="latest-tag">最新</span>` : ""}
              ${item.stepBadge ? `<span class="step-tag mono num">${esc(item.stepBadge)}</span>` : ""}
              <span class="log-time num ${ok ? "txt-green" : "txt-red"}">${ok ? C.fmtMs(item.durationMs || 0) : "未通过"}</span>
            </div>
          </div>
          ${renderDetailBoxHtml(detailBoxText, logKey, item.targetFile || detailBoxText)}
          <div class="log-meta-row">
            <div class="log-detail-left">
              <span class="log-tool-tag">${esc(item.toolLabel)}</span>
              <span class="log-sub mono" title="${esc(projSub)}">${esc(projSub)}</span>
            </div>
            ${ago ? `<span class="log-ago num" data-ago-ms="${item.tsMs || 0}">${esc(ago)}</span>` : ""}
          </div>
        </div>`;
      }).join("");
    } else if (!inFlight.length && !activeWave) {
      historyHtml = `<div class="empty-hint">${esc(rangeZh)}暂无工具执行记录</div>`;
    }

    const nextRailSig = JSON.stringify({
      r: metricsRange,
      w: activeWave ? [activeWave.waveId, activeWave.workerCount, activeWave.title] : null,
      f: inFlight.map((f) => [f.callId, f.toolName, f.intent, f.stepBadge, f.progressTail, f.argsSummary]),
      h: topSlice.map((it) => [it.callId, it.tsMs, it.toolName, it.title, it.stepBadge, it.durationMs, it.ok, it.argsSummary, it.resultSummary, it.errorSummary, it.targetFile]),
      e: [...expandedLogKeys]
    });

    if (railEl._lastSig === nextRailSig && railEl.children.length > 0) {
      railEl.querySelectorAll("[data-ago-ms]").forEach((el) => {
        const ms = Number(el.getAttribute("data-ago-ms")) || 0;
        if (ms > 0) {
          const txt = formatAgo(new Date(ms).toISOString());
          if (el.textContent !== txt) el.textContent = txt;
        }
      });
      return;
    }

    const prevScrollTop = railEl.scrollTop;
    railEl.innerHTML = waveRailHtml + inFlightHtml + historyHtml;
    railEl._lastSig = nextRailSig;
    syncExpandableLogBoxes(railEl);
    if (prevScrollTop > 28 || (Date.now() - lastUserRailScrollMs < 4000)) {
      railEl.scrollTop = prevScrollTop;
    }
  }

  // ==================== 极简分步连接引导弹窗 (单屏单步 · 低阅读负担 · 全动作实时反馈) ====================
  function getDefaultTunnelMode() {
    const ob = buildEffectiveOnboarding();
    const tun = STATE.tunnel || STATE.live?.tunnel || { status: "local" };
    const p = STATE.pairing || {};
    const remoteUrl = p.capabilityEndpoint || p.oauthEndpoint || ob.quickSavedUrl || "";
    const isQuick = String(tun.publicDomain || remoteUrl).includes("trycloudflare.com") || ob.tunnelMode === "cloudflare-quick";
    if (!isQuick && Boolean(tun.publicDomain || customDomainDraft || ob.namedCfgExists)) {
      return "cloudflare-named";
    }
    return "cloudflare-quick";
  }

  function syncQuickUrlPolling(shouldPoll) {
    if (shouldPoll && !quickUrlPollTimer) {
      let ticks = 0;
      quickUrlPollTimer = setInterval(async () => {
        ticks += 1;
        if (!onboardingModalOpen || wizardStep !== 3 || ticks > 12) {
          clearInterval(quickUrlPollTimer);
          quickUrlPollTimer = null;
          return;
        }
        await loadBootstrap();
        const p = STATE.pairing || {};
        const url = p.capabilityEndpoint || p.oauthEndpoint || "";
        if (/^https:\/\//i.test(url)) {
          clearInterval(quickUrlPollTimer);
          quickUrlPollTimer = null;
        }
      }, 1500);
    } else if (!shouldPoll && quickUrlPollTimer) {
      clearInterval(quickUrlPollTimer);
      quickUrlPollTimer = null;
    }
  }

  function openOnboardingModal(mandatory = false, step = 1) {
    onboardingModalOpen = true;
    onboardingMandatory = Boolean(mandatory);
    wizardStep = Math.max(1, Math.min(3, Number(step) || 1));
    if (!selectedTunnelMode) selectedTunnelMode = getDefaultTunnelMode();
    closeDrawer();
    const modal = $("onboardingModal");
    if (modal) modal.classList.remove("hidden");
    renderOnboardingModal();
  }

  function closeOnboardingModal() {
    if (onboardingMandatory) return;
    onboardingModalOpen = false;
    syncQuickUrlPolling(false);
    const modal = $("onboardingModal");
    if (modal) modal.classList.add("hidden");
  }

  async function recheckEnvironment() {
    if (recheckBusy) return;
    recheckBusy = true;
    recheckFlashOk = false;
    if (recheckFlashTimer) { clearTimeout(recheckFlashTimer); recheckFlashTimer = null; }
    renderOnboardingModal();

    const [obRes] = await Promise.all([
      apiReq("/api/studio/onboarding/status"),
      loadBootstrap(),
      sleep(400)
    ]);
    if (obRes && obRes.ok && Array.isArray(obRes.checks)) {
      STATE.onboarding = obRes;
    }
    recheckBusy = false;
    recheckFlashOk = true;
    renderOnboardingModal();

    const ob = buildEffectiveOnboarding();
    const okCount = ob.checks.filter((c) => c.ok).length;
    toast(`环境重新检测完成：${okCount} / ${ob.checks.length} 项正常`);

    recheckFlashTimer = setTimeout(() => {
      recheckFlashOk = false;
      recheckFlashTimer = null;
      if (onboardingModalOpen && wizardStep === 1) renderOnboardingModal();
    }, 1800);
  }

  async function applyTunnelModeAndAdvance(explicitMode = "") {
    if (modeSwitchBusy) return;
    const domInput = $("inputPublicDomain");
    if (domInput) {
      customDomainDraft = domInput.value.trim().replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
    }
    const mode = explicitMode || selectedTunnelMode || getDefaultTunnelMode();
    selectedTunnelMode = mode;

    if (mode === "cloudflare-named" && !customDomainDraft) {
      domainInputErr = true;
      renderOnboardingModal();
      $("inputPublicDomain")?.focus();
      toast("请先输入你的自有域名");
      return;
    }
    domainInputErr = false;
    modeSwitchBusy = mode;
    renderOnboardingModal();

    const [res] = await Promise.all([
      apiReq("/api/studio/onboarding/tunnel-mode", "POST", {
        mode,
        publicDomain: mode === "cloudflare-named" ? customDomainDraft : ""
      }),
      sleep(320)
    ]);
    modeSwitchBusy = "";

    if (res && res.ok) {
      if (res.tunnel) STATE.tunnel = res.tunnel;
      if (res.pairing) STATE.pairing = res.pairing;
      if (res.onboarding) STATE.onboarding = res.onboarding;
      updateHeader();
      wizardStep = 3;
      renderOnboardingModal();
      toast(mode === "cloudflare-quick" ? "已启用免费 HTTPS 通道" : `已启用固定域名 ${customDomainDraft}`);
      return;
    }

    // Fallback if worker hasn't been hot-reloaded yet: save via /api/policy and synthesize HTTPS pairing URL
    await apiReq("/api/policy", "POST", {
      tunnelMode: mode,
      publicDomain: mode === "cloudflare-named" ? customDomainDraft : ""
    });
    await loadBootstrap();
    if (mode === "cloudflare-named" && customDomainDraft) {
      const curUrl = STATE.pairing?.capabilityEndpoint || STATE.pairing?.oauthEndpoint || "";
      const pathMatch = curUrl.match(/(\/mcp[^?#]*)/);
      const mcpPath = pathMatch ? pathMatch[1] : "/mcp";
      const nextUrl = `https://${customDomainDraft}${mcpPath}`;
      STATE.pairing = { ...STATE.pairing, capabilityEndpoint: nextUrl, oauthEndpoint: nextUrl };
      STATE.tunnel = { ...STATE.tunnel, publicDomain: customDomainDraft, mode: "cloudflare-named" };
    }
    updateHeader();
    wizardStep = 3;
    renderOnboardingModal();
    toast(mode === "cloudflare-quick" ? "已选择免费通道，进入配对验收" : `已设置域名 ${customDomainDraft}`);
  }

  async function runHandshakeVerification() {
    if (verifyState?.running) return;
    verifyState = { running: true };
    renderOnboardingModal();
    const t0 = Date.now();
    const [res] = await Promise.all([
      apiReq("/api/studio/onboarding/verify", "POST", {}),
      sleep(380)
    ]);
    if (res && res.localOk !== undefined) {
      verifyState = res;
    } else {
      const snap = await apiReq("/api/live?range=today");
      const rtt = Math.max(2, Date.now() - t0 - 380);
      const tun = snap?.tunnel || STATE.tunnel || {};
      const disCount = Array.isArray(STATE.config?.disabledModules) ? STATE.config.disabledModules.length : 0;
      verifyState = {
        ok: Boolean(snap),
        localOk: Boolean(snap),
        localMs: rtt,
        toolCount: 25,
        activeModuleCount: Math.max(0, 12 - disCount),
        publicConfigured: Boolean(tun.publicDomain || STATE.config?.publicDomain),
        publicOk: tun.status === "online",
        publicMs: Number(tun.lastEdgeLatencyMs) || rtt
      };
    }
    if (verifyState?.ok) {
      if (STATE.config) STATE.config.onboardingCompleted = true;
      if (STATE.onboarding) STATE.onboarding.onboardingCompleted = true;
    }
    renderOnboardingModal();
    toast(verifyState?.ok ? "连接验收通过！" : "连接未通过，请返回检查环境");
  }

  function renderOnboardingModal() {
    const modal = $("onboardingModal");
    if (!modal) return;
    if (!onboardingModalOpen) {
      modal.classList.add("hidden");
      syncQuickUrlPolling(false);
      return;
    }
    modal.classList.remove("hidden");

    const ob = buildEffectiveOnboarding();
    const tun = STATE.tunnel || STATE.live?.tunnel || { status: "local" };
    const p = STATE.pairing || {};
    const remoteUrl = p.capabilityEndpoint || p.oauthEndpoint || ob.quickSavedUrl || "http://127.0.0.1:28790/mcp";
    const isPublicHttps = /^https:\/\//i.test(remoteUrl);
    const isQuickOnline = String(tun.publicDomain || remoteUrl).includes("trycloudflare.com");
    const isNamedOnline = tun.status === "online" && !isQuickOnline && Boolean(tun.publicDomain);
    if (!selectedTunnelMode) selectedTunnelMode = getDefaultTunnelMode();
    const isNamedSelected = selectedTunnelMode === "cloudflare-named";
    const pin = STATE.oauth?.pin || p.approvalPin || "";

    const step1Done = Boolean(ob.allCriticalReady);
    const step2Done = Boolean(step1Done && (tun.status === "online" || isPublicHttps));
    const handshakeOk = Boolean(
      liveCallVerified ||
      (verifyState && verifyState.ok && (!verifyState.publicConfigured || verifyState.publicOk || tun.status === "online"))
    );

    if (onboardingMandatory && !step1Done && wizardStep > 1) {
      wizardStep = 1;
    }

    syncQuickUrlPolling(wizardStep === 3 && !isPublicHttps && tun.status === "connecting");

    const stepDefs = [
      {
        idx: 1,
        title: "环境检测",
        done: step1Done && wizardStep > 1,
        canJump: true
      },
      {
        idx: 2,
        title: "连接方式",
        done: step2Done && wizardStep > 2,
        canJump: !onboardingMandatory || step1Done || wizardStep >= 2
      },
      {
        idx: 3,
        title: "配对验收",
        done: handshakeOk,
        canJump: !onboardingMandatory || (step1Done && step2Done) || wizardStep === 3
      }
    ];

    let bodyHtml = "";
    let footHtml = "";

    if (wizardStep === 1) {
      const passedCount = ob.checks.filter((c) => c.ok).length;
      bodyHtml = `
        <div class="wizard-step-screen" data-screen-step="1">
          <div class="wizard-screen-head">
            <div class="wizard-screen-title">
              <span>运行环境检测</span>
            </div>
            <span class="badge ${recheckBusy ? "cyan" : (step1Done ? "ok" : "amber")} num">${recheckBusy ? "正在扫描..." : `${passedCount} / ${ob.checks.length} 正常${recheckFlashOk ? " · 已刷新" : ""}`}</span>
          </div>

          <div class="env-check-list">
            ${ob.checks.map((ck) => `
              <div class="env-check-row ${recheckBusy ? "is-checking" : (ck.ok ? "is-ok" : "is-warn")}">
                <div class="env-check-left">
                  <span class="env-status-ico">${recheckBusy ? `<span class="spin-ico">${I.svg("refresh", 14)}</span>` : I.svg(ck.ok ? "check" : "alert", 15)}</span>
                  <div>
                    <div class="env-check-name">${esc(ck.title)}</div>
                    <div class="env-check-desc">${esc(recheckBusy ? "正在检测..." : ck.detail)}</div>
                  </div>
                </div>
                <div>
                  ${recheckBusy
                    ? `<span class="badge">检测中</span>`
                    : (ck.fixAction
                      ? `<button type="button" class="btn sm primary" data-heal-act="${esc(ck.fixAction)}" ${healBusyAction ? "disabled" : ""}>${healBusyAction === ck.fixAction ? `<span class="spin-ico">${I.svg("refresh", 12)}</span><span>修复中...</span>` : esc(ck.fixLabel || "一键修复")}</button>`
                      : `<span class="badge ok">正常</span>`)}
                </div>
              </div>
            `).join("")}
          </div>
        </div>
      `;

      footHtml = `
        <button type="button" class="btn lg ${recheckFlashOk ? "is-copied" : ""}" data-act="recheck-env" ${recheckBusy ? "disabled" : ""}>
          <span class="nav-icon ${recheckBusy ? "spin-ico" : ""}">${I.svg(recheckFlashOk ? "check" : "refresh", 14)}</span>
          <span>${recheckBusy ? "正在检测..." : (recheckFlashOk ? "已重新检测" : "重新检测")}</span>
        </button>
        <div class="wizard-foot-right">
          <button type="button" class="btn lg primary" data-wiz-next="2" ${(step1Done && !recheckBusy) ? "" : "disabled"}>
            <span>${step1Done ? "下一步" : "请先修复异常项"}</span>
          </button>
        </div>
      `;
    } else if (wizardStep === 2) {
      const domainInputVal = customDomainDraft || tun.publicDomain || STATE.config?.publicDomain || "";
      const cleanDomainVal = domainInputVal.includes("trycloudflare.com") ? "" : domainInputVal;
      bodyHtml = `
        <div class="wizard-step-screen" data-screen-step="2">
          <div class="wizard-screen-head">
            <div class="wizard-screen-title">
              <span>选择公网连接方式</span>
            </div>
            <span class="badge ${tun.status === "online" ? "ok" : "cyan"}">${tun.status === "online" ? "公网已在线" : "二选一"}</span>
          </div>

          <div class="tunnel-choice-grid">
            <div class="tunnel-choice-card ${!isNamedSelected ? "active" : ""}" data-select-tunnel="cloudflare-quick">
              <div>
                <div class="flex-row-between">
                  <span class="badge cyan">免费 · 免注册</span>
                  ${isQuickOnline ? `<span class="badge ok">当前在线</span>` : ""}
                </div>
                <div class="tunnel-choice-title">我没有个人域名</div>
                <div class="tunnel-choice-desc">自动分配免费 HTTPS 地址，即开即用（重启后需重新复制）。</div>
              </div>
              <button type="button" class="btn lg ${!isNamedSelected ? "primary" : ""}" data-switch-tunnel="cloudflare-quick" ${modeSwitchBusy ? "disabled" : ""}>
                ${modeSwitchBusy === "cloudflare-quick" ? `<span class="spin-ico">${I.svg("refresh", 14)}</span><span>正在分配...</span>` : `<span>使用免费通道</span>`}
              </button>
            </div>

            <div class="tunnel-choice-card ${isNamedSelected ? "active" : ""}" data-select-tunnel="cloudflare-named">
              <div>
                <div class="flex-row-between">
                  <span class="badge ok">永久固定 · 推荐</span>
                  ${isNamedOnline ? `<span class="badge ok">当前在线</span>` : ""}
                </div>
                <div class="tunnel-choice-title">我有自有域名</div>
                <div class="tunnel-choice-desc">绑定你的 Cloudflare 域名，电脑重启地址永久不变。</div>
                <div class="wiz-domain-wrap">
                  <input class="input mono wiz-domain-input ${domainInputErr ? "input-err" : ""}" id="inputPublicDomain" value="${esc(cleanDomainVal)}" placeholder="输入域名，如 mcp.example.com" />
                </div>
              </div>
              <button type="button" class="btn lg ${isNamedSelected ? "primary" : ""}" data-switch-tunnel="cloudflare-named" ${modeSwitchBusy ? "disabled" : ""}>
                ${modeSwitchBusy === "cloudflare-named" ? `<span class="spin-ico">${I.svg("refresh", 14)}</span><span>正在启用...</span>` : `<span>使用固定域名</span>`}
              </button>
            </div>
          </div>
        </div>
      `;

      footHtml = `
        <button type="button" class="btn lg" data-wiz-prev="1" ${modeSwitchBusy ? "disabled" : ""}>上一步</button>
        <div class="wizard-foot-right">
          <button type="button" class="btn lg primary" data-act="apply-tunnel-next" ${modeSwitchBusy ? "disabled" : ""}>
            ${modeSwitchBusy ? `<span class="spin-ico">${I.svg("refresh", 14)}</span><span>正在连接...</span>` : `<span>下一步</span>`}
          </button>
        </div>
      `;
    } else {
      bodyHtml = `
        <div class="wizard-step-screen" data-screen-step="3">
          <div class="wizard-screen-head">
            <div class="wizard-screen-title">
              ${I.clientLogo("gemini-web", 22)}
              <span>接入 Gemini 网页版</span>
            </div>
            ${pin ? `
              <div class="flex-row-gap6">
                <span class="badge accent num ${pinFlashOk ? "is-flash" : ""}">验证码 ${esc(pin)}</span>
                <button type="button" class="btn sm" data-copy="${esc(pin)}" data-copy-tip="已复制验证码 ${esc(pin)}">复制</button>
                <button type="button" class="btn sm" data-act="rotate-pin" ${rotatePinBusy ? "disabled" : ""}>${rotatePinBusy ? "更换中..." : "更换"}</button>
              </div>
            ` : `<span class="badge ${isPublicHttps ? "ok" : "cyan"}">${isPublicHttps ? "HTTPS 地址就绪" : "本地地址"}</span>`}
          </div>

          <div class="pairing-url-box">
            <span class="pairing-url-text mono selectable">${esc(isPublicHttps ? remoteUrl : (tun.status === "connecting" ? "正在分配公网 HTTPS 地址，请稍候..." : remoteUrl))}</span>
            <button type="button" class="btn primary" data-copy="${esc(remoteUrl)}" data-copy-tip="已复制连接地址">${I.svg("copy", 14)}<span>复制地址</span></button>
          </div>

          <div class="gemini-steps-3">
            <div class="gemini-step-card">
              <span class="gemini-step-tag">第 1 步</span>
              <span class="gemini-step-title">打开工具菜单</span>
              <span class="gemini-step-desc">点击 Gemini 输入框下方 <b>+ / 工具</b></span>
            </div>
            <div class="gemini-step-card">
              <span class="gemini-step-tag">第 2 步</span>
              <span class="gemini-step-title">粘贴连接地址</span>
              <span class="gemini-step-desc">添加自定义 MCP 并粘贴上方地址</span>
            </div>
            <div class="gemini-step-card">
              <span class="gemini-step-tag">第 3 步</span>
              <span class="gemini-step-title">勾选开关即用</span>
              <span class="gemini-step-desc">勾选刚添加的开关，整场对话生效</span>
            </div>
          </div>

          <div class="verify-result-bar ${handshakeOk ? "ok" : ""}">
            ${verifyState?.running ? `
              <span class="inline-ico-row"><span class="spin-ico">${I.svg("refresh", 14)}</span><span>正在测试本机与公网连接...</span></span>
              <span class="mono num">TESTING</span>
            ` : (liveCallVerified ? `
              <span class="inline-ico-row">${I.svg("check", 15)}<span><b>连接正常</b> · 已收到网页端实时调用</span></span>
              <span class="mono num">200 OK</span>
            ` : (handshakeOk && verifyState ? `
              <span class="inline-ico-row">${I.svg("check", 15)}<span><b>连接正常</b> · 本机 ${verifyState.localMs}ms${verifyState.publicConfigured ? " · 公网 HTTPS 畅通" : ""}</span></span>
              <span class="mono num">200 OK</span>
            ` : `
              <span class="txt-fg2">点击右下角「立即验收」测试连接是否畅通</span>
              <span class="badge amber">待验收</span>
            `))}
          </div>

          <div class="prompt-try-list">
            ${ICEBREAKER_PROMPTS.map((pr) => `
              <button type="button" class="prompt-try-btn" data-copy="${esc(pr.text)}" data-copy-tip="已复制测试提问，可粘贴到 Gemini 发送">
                <span>测试提问：${esc(pr.label)}</span>
                <span class="prompt-copy-ico">${I.svg("copy", 13)}</span>
              </button>
            `).join("")}
          </div>
        </div>
      `;

      footHtml = `
        <button type="button" class="btn lg" data-wiz-prev="2" ${verifyState?.running ? "disabled" : ""}>上一步</button>
        <div class="wizard-foot-right">
          <button type="button" class="btn lg ${handshakeOk ? "" : "primary"}" data-act="verify-handshake" ${verifyState?.running ? "disabled" : ""}>
            <span class="nav-icon ${verifyState?.running ? "spin-ico" : ""}">${I.svg(verifyState?.running ? "refresh" : "activity", 14)}</span>
            <span>${verifyState?.running ? "正在验收..." : (handshakeOk ? "重新验收" : "立即验收")}</span>
          </button>
          <button type="button" class="btn lg primary" data-act="finish-wizard" ${handshakeOk ? "" : "disabled"}>
            ${I.svg("check", 15)}
            <span>开始使用</span>
          </button>
        </div>
      `;
    }

    modal.innerHTML = `
      <div class="wizard-dialog">
        <div class="wizard-head">
          <div class="wizard-head-top">
            <div class="wizard-brand-block">
              <span class="brand-logo">${I.brandLogo(24)}</span>
              <div class="wizard-brand-title">连接向导</div>
            </div>
            <div>
              ${onboardingMandatory
                ? `<span class="badge accent">完成后进入工作台</span>`
                : `<button type="button" class="icon-close" data-act="close-wizard" title="关闭">${I.svg("close", 15)}</button>`}
            </div>
          </div>

          <div class="wizard-head-steps">
            ${stepDefs.map((st) => `
              <button type="button" class="wizard-step-pill ${wizardStep === st.idx ? "current" : (st.done ? "done" : "")} ${st.canJump ? "can-jump" : "is-locked"}" data-wiz-step="${st.idx}" ${st.canJump ? "" : "disabled"}>
                <span class="wiz-idx num">${st.done ? I.svg("check", 12) : st.idx}</span>
                <span class="wiz-title">${esc(st.title)}</span>
              </button>
            `).join("")}
          </div>
        </div>

        <div class="wizard-body">
          ${bodyHtml}
        </div>

        <div class="wizard-foot">
          ${footHtml}
        </div>
      </div>
    `;
  }

  // ==================== 3. 能力库 (核心能力 + 极简多智能体协同 + 默认开启增强扩展 + 结构化技能阅读器) ====================
  function renderLibrary() {
    syncStopwatchTicker(false);
    const skills = STATE.skills || [];
    const sw = STATE.swarm || {};
    const curSwarmMode = sw.multiAgentMode || STATE.config?.multiAgentMode || "off";
    const swarmTabTag = curSwarmMode === "off" ? "标准" : (curSwarmMode === "web_native" ? "网页" : "本机");
    const mcpCfgMap = STATE.mcpServerConfigs || {};
    const enabledMcpCount = PRESET_CATALOG.filter((p) => mcpCfgMap[p.id]?.enabled !== false).length +
      Object.keys(mcpCfgMap).filter((id) => !PRESET_CATALOG.some((p) => p.id === id) && mcpCfgMap[id]?.enabled !== false).length;

    const tabs = [
      { id: "builtin", label: "核心能力", count: BUILTIN_GROUPS.length },
      { id: "swarm", label: "多智能体协同", count: swarmTabTag },
      { id: "mcp", label: "扩展服务", count: enabledMcpCount },
      { id: "skills", label: "本地技能", count: skills.length }
    ];
    const segHtml = `<div class="subview-tabs" role="tablist">${tabs.map((t) =>
      `<button type="button" role="tab" class="subview-pill ${librarySection === t.id ? "active" : ""}" data-lib-tab="${t.id}"><span>${t.label}</span><span class="subview-count num">${t.count}</span></button>`
    ).join("")}</div>`;
    const buildLibToolbar = (metaHtml, rightHtml) => `
      <div class="library-toolbar">
        <div class="library-toolbar-left">
          ${segHtml}
          ${metaHtml || ""}
        </div>
        <div class="library-toolbar-right">
          ${rightHtml || ""}
        </div>
      </div>
    `;

    if (librarySection === "builtin") {
      const disabledSet = new Set(Array.isArray(STATE.config?.disabledModules) ? STATE.config.disabledModules : []);
      const enabledCount = BUILTIN_GROUPS.length - disabledSet.size;
      const dom30d = STATE.live?.callBreakdown?.["30d"]?.domains || STATE.live?.domainStats || {};
      const sum30d = BUILTIN_GROUPS.reduce((s, g) => s + (Number(dom30d?.[g.id]?.calls) || 0), 0);

      $("viewContent").innerHTML = `
        ${buildLibToolbar(
          `<span class="badge ok num">已启用 ${enabledCount} / ${BUILTIN_GROUPS.length}</span>
           ${sum30d > 0 ? `<span class="badge accent num">近 30 天累计响应 ${sum30d} 次</span>` : ""}
           <span class="library-toolbar-note">可按需独立开启或关闭各项能力，修改后立即生效</span>`,
          disabledSet.size > 0
            ? `<button type="button" class="btn sm primary" data-act="enable-all-modules">一键全部启用</button>`
            : `<span class="badge ok">全量模块在线</span>`
        )}

        <div class="scroll-y">
          <div class="grid-4 library-grid-fill">
            ${BUILTIN_GROUPS.map((g) => {
              const isOn = !disabledSet.has(g.id);
              const calls30 = Number(dom30d?.[g.id]?.calls) || 0;
              const avgMs30 = Number(dom30d?.[g.id]?.avgMs) || 0;
              return `<div class="item-card ${isOn ? "" : "is-off"}">
                <div class="card-top">
                  <div class="card-head-left">
                    <span class="card-ico-wrap">${I.svg(g.ico, 17)}</span>
                    <div class="card-head-meta">
                      <div class="card-title">${esc(g.title)}</div>
                      <span class="num card-sub-meta">${calls30 > 0 ? `近30天调用 ${calls30} 次` : "原生常驻就绪"}</span>
                    </div>
                  </div>
                  <button type="button" class="switch ${isOn ? "on" : ""}" data-toggle-module="${g.id}" aria-label="${esc(g.title)}开关"></button>
                </div>
                <div class="card-desc">${esc(g.desc)}</div>
                <div class="op-chips">
                  ${(g.ops || []).map((op) => `<span class="op-chip">${esc(op)}</span>`).join("")}
                </div>
                <div class="card-foot">
                  <span class="card-status-lbl ${isOn ? "is-on" : ""}">${isOn ? "已开启" : "已关闭"}</span>
                  <span class="num card-sub-meta">${avgMs30 > 0 ? `平均耗时 ${C.fmtMs(avgMs30)}` : "毫秒级响应"}</span>
                </div>
              </div>`;
            }).join("")}
          </div>
        </div>
      `;
      return;
    }

    if (librarySection === "swarm") {
      const modeCards = [
        {
          id: "off",
          ico: "shieldCheck",
          title: "单智能体模式",
          tag: "默认 · 无额外消耗",
          desc: "由单个智能体直接响应并完成任务，速度最快，不会产生任何额外额度消耗。",
          costNote: "无额外额度开销 · 适合日常修改与常规操作"
        },
        {
          id: "web_native",
          ico: "sparkles",
          title: "网页多智能体协同",
          tag: "推荐 · 仅用网页额度",
          desc: "处理复杂任务时自动分出多个网页助手并行查找与交叉核对，不消耗本机其他软件额度。",
          costNote: "约增加 1–2 倍网页对话量 · 适合大型分析与对比"
        },
        {
          id: "hybrid_swarm",
          ico: "modAgents",
          title: "本机多模型协同",
          tag: "联动本机助手",
          desc: "联合电脑上已安装的其他编程助手共同审阅或分工处理，发挥不同模型的互补优势。",
          costNote: "按下方开启项消耗对应本机助手额度"
        }
      ];

      const engineSpecs = [
        { id: "claude", name: "Claude 编程助手", brand: "claude-code", desc: "适合代码交叉审阅与复杂重构" },
        { id: "codex", name: "Codex 编程助手", brand: "codex-mcp", desc: "适合边界逻辑核对与问题复核" },
        { id: "agy", name: "Antigravity 助手", brand: "", ico: "modAgents", desc: "适合后台长任务异步协助" },
        { id: "gemini", name: "Gemini 本地助手", brand: "gemini-web", desc: "适合本地项目快速批量排查" }
      ];
      const engineMap = new Map((Array.isArray(sw.engines) ? sw.engines : []).map((e) => [e.id, e]));
      const enabledSet = new Set(Array.isArray(sw.enabledLocalAgents) ? sw.enabledLocalAgents : ["claude", "codex"]);
      const isHybrid = curSwarmMode === "hybrid_swarm";

      const roi = sw.roi || {};
      const totalRuns = Number(roi.totalRuns || 0);
      const avgMs = Number(roi.avgDurationMs || 0);
      const issuesCaught = Number(roi.totalIssuesCaught || 0);
      const recentRuns = Array.isArray(roi.recentRuns) ? roi.recentRuns.slice(0, 4) : [];
      const worktrees = Array.isArray(sw.worktrees) ? sw.worktrees : [];

      const statusBadge = isHybrid
        ? `<span class="badge warn">本机多模型已开启</span>`
        : (curSwarmMode === "web_native"
            ? `<span class="badge accent">网页多智能体已开启</span>`
            : `<span class="badge ok">单智能体模式 · 无额外消耗</span>`);

      const roleZh = { scout: "并行查找", reviewer: "独立复核", builder: "协同处理", architect: "方案评估" };
      const modeZh = { off: "单智能体", web_native: "网页协同", hybrid_swarm: "本机协同" };
      const activeWave = getActiveSwarmWaveView();
      const liveWaveBannerHtml = activeWave ? `
        <div class="swarm-live-banner">
          <div class="swarm-live-head">
            <div class="swarm-live-title-wrap">
              <i class="log-dot busy"></i>
              <span class="swarm-live-title">当前有 ${Number(activeWave.workerCount || 1)} 路子智能体正在并行协同</span>
              <span class="swarm-live-sub">${esc(activeWave.title || "")}</span>
            </div>
            <span class="badge accent mono num" data-live-started="${Number(activeWave.startedMs) || Date.now()}">${C.fmtMs(Math.max(0, Date.now() - (Number(activeWave.startedMs) || Date.now())))}</span>
          </div>
          <div class="swarm-live-workers">
            ${(Array.isArray(activeWave.workers) ? activeWave.workers : []).map((w) => `
              <div class="swarm-live-worker-chip">
                <span class="swarm-worker-role">${esc(w.role || "并行助手")}</span>
                <span class="swarm-worker-task">${esc(w.task || "")}</span>
              </div>
            `).join("")}
          </div>
        </div>
      ` : "";

      $("viewContent").innerHTML = `
        ${buildLibToolbar(
          `${statusBadge}
           <span class="library-toolbar-note">由您决定是否开启多智能体协作，按任务难度自主平衡效果与额度</span>`,
          activeWave
            ? `<span class="badge accent num">${Number(activeWave.workerCount || 1)} 路子智能体运行中</span>`
            : (isHybrid
                ? `<span class="badge warn num">已授权 ${enabledSet.size} 项本机助手</span>`
                : `<span class="badge ok">本机其他助手零消耗</span>`)
        )}

        <div class="scroll-y swarm-workspace">
          ${liveWaveBannerHtml}
          <div class="swarm-mode-grid" role="radiogroup" aria-label="多智能体协同模式">
            ${modeCards.map((m) => {
              const active = curSwarmMode === m.id;
              return `<div class="swarm-mode-card ${active ? "is-active" : ""}" data-set-swarm-mode="${m.id}" role="radio" aria-checked="${active}" tabindex="0">
                <div class="swarm-card-top">
                  <div class="swarm-card-title-group">
                    <span class="card-ico-wrap">${I.svg(m.ico, 16)}</span>
                    <div class="swarm-card-headings">
                      <span class="swarm-mode-title">${esc(m.title)}</span>
                      <span class="swarm-mode-tag">${esc(m.tag)}</span>
                    </div>
                  </div>
                  <span class="swarm-radio-pill ${active ? "is-on" : ""}">${active ? "使用中" : "切换"}</span>
                </div>
                <div class="swarm-mode-desc">${esc(m.desc)}</div>
                <div class="swarm-card-foot">
                  <span class="swarm-cost-hint">${esc(m.costNote)}</span>
                </div>
              </div>`;
            }).join("")}
          </div>

          <div class="swarm-bottom-grid">
            <div class="sec-card swarm-panel-card">
              <div class="sec-card-head">
                <span class="card-title">本机编程助手</span>
                <span class="badge ${isHybrid ? "accent" : "ok"}">${isHybrid ? "仅调用已开启项" : "当前已锁定 · 不消耗本机额度"}</span>
              </div>
              <div class="swarm-engine-grid ${isHybrid ? "" : "is-muted"}">
                ${engineSpecs.map((sp) => {
                  const info = engineMap.get(sp.id) || {};
                  const installed = Boolean(info.installed);
                  const checked = enabledSet.has(sp.id);
                  const icoHtml = (sp.brand && I.clientLogo)
                    ? I.clientLogo(sp.brand, 17)
                    : `<span class="card-ico-wrap sm">${I.svg(sp.ico || "modAgents", 15)}</span>`;
                  return `<div class="swarm-engine-tile ${isHybrid && checked && installed ? "is-active" : ""}">
                    <div class="swarm-engine-head">
                      <div class="swarm-engine-id">
                        ${icoHtml}
                        <div>
                          <div class="swarm-engine-name">${esc(sp.name)}</div>
                          <div class="swarm-engine-status ${installed ? "is-ready" : ""}">${installed ? "电脑已就绪" : "未检测到安装"}</div>
                        </div>
                      </div>
                      <button type="button" class="switch ${checked ? "on" : ""}" data-toggle-swarm-engine="${sp.id}" aria-label="开启${esc(sp.name)}"></button>
                    </div>
                    <div class="swarm-engine-desc">${esc(sp.desc)}</div>
                  </div>`;
                }).join("")}
              </div>
              ${worktrees.length > 0 ? `
                <div class="swarm-pending-bar">
                  <span class="swarm-pending-txt">有 ${worktrees.length} 项独立协作改动待确认</span>
                  <div class="flex-row-gap6">
                    <button type="button" class="btn sm primary" data-wt-act="apply" data-wt-id="${esc(worktrees[0].id)}">验证并应用</button>
                    <button type="button" class="btn sm" data-wt-act="discard" data-wt-id="${esc(worktrees[0].id)}">放弃</button>
                  </div>
                </div>
              ` : ""}
            </div>

            <div class="sec-card swarm-panel-card">
              <div class="sec-card-head">
                <span class="card-title">协同效果统计</span>
                <span class="sec-note-sm">使用过程中自动记录</span>
              </div>
              <div class="swarm-stat-row">
                <div class="swarm-stat-box">
                  <span class="swarm-stat-lbl">累计协同次数</span>
                  <span class="swarm-stat-val num">${totalRuns} 次</span>
                </div>
                <div class="swarm-stat-box">
                  <span class="swarm-stat-lbl">平均单次耗时</span>
                  <span class="swarm-stat-val num">${avgMs > 0 ? C.fmtMs(avgMs) : "—"}</span>
                </div>
                <div class="swarm-stat-box">
                  <span class="swarm-stat-lbl">协助发现问题</span>
                  <span class="swarm-stat-val num">${issuesCaught} 处</span>
                </div>
              </div>
              <div class="swarm-history-box">
                ${recentRuns.length > 0
                  ? recentRuns.map((r) => `
                    <div class="swarm-history-item">
                      <div class="swarm-history-left">
                        <span class="badge ${r.mode === "hybrid_swarm" ? "warn" : "accent"}">${esc(modeZh[r.mode] || "网页协同")}</span>
                        <span class="swarm-history-title">${esc(cleanUserFacingRunTitle(r.intentSummary))}</span>
                      </div>
                      <span class="swarm-history-meta">${esc(roleZh[r.role] || "并行协作")}</span>
                    </div>
                  `).join("")
                  : `<div class="swarm-history-empty">开启多智能体协同后，实际协作记录会显示在这里</div>`
                }
              </div>
            </div>
          </div>
        </div>
      `;
      syncStopwatchTicker(Boolean(activeWave));
      return;
    }

    if (librarySection === "mcp") {
      const serverMap = new Map();
      for (const s of (STATE.mcpServers || [])) {
        serverMap.set(s.id || s.name, s);
      }
      const customIds = Object.keys(mcpCfgMap).filter(
        (id) => !PRESET_CATALOG.some((p) => p.id === id)
      );

      const allCards = [
        ...PRESET_CATALOG.map((p) => {
          const entry = mcpCfgMap[p.id] || { enabled: true };
          return {
            id: p.id,
            ico: p.ico || "sparkles",
            title: p.title,
            desc: p.desc,
            ops: p.ops || [],
            isPreset: true,
            isOn: entry.enabled !== false,
            live: serverMap.get(p.id) || null
          };
        }),
        ...customIds.map((id) => {
          const entry = mcpCfgMap[id] || {};
          return {
            id,
            ico: "plug",
            title: id,
            desc: "自定义接入的扩展服务，支持按需调用与统一安全保护。",
            ops: ["自定义接入", "按需唤醒"],
            isPreset: false,
            isOn: entry.enabled !== false,
            live: serverMap.get(id) || null
          };
        })
      ];

      const onTotal = allCards.filter((c) => c.isOn).length;

      $("viewContent").innerHTML = `
        ${buildLibToolbar(
          `<span class="badge ok num">已启用 ${onTotal} / ${allCards.length}</span>
           <span class="library-toolbar-note">平台内置增强服务已默认开启，用到时自动按需唤醒，平时不占用系统资源</span>`,
          `<button type="button" class="btn sm primary" data-act="open-add-mcp">+ 添加自定义扩展</button>`
        )}

        <div class="scroll-y">
          <div class="ext-grid grid-3-ext">
            ${allCards.map((item) => `
              <div class="item-card ${item.isOn ? "" : "is-off"}">
                <div class="card-top">
                  <div class="card-head-left">
                    <span class="card-ico-wrap">${I.svg(item.ico, 17)}</span>
                    <div class="card-head-meta">
                      <div class="card-title">${esc(item.title)}</div>
                      <span class="card-sub-meta">${item.isPreset ? "官方内置增强 · 按需唤醒" : "自定义扩展服务"}</span>
                    </div>
                  </div>
                  <button type="button" class="switch ${item.isOn ? "on" : ""}" data-toggle-preset="${esc(item.id)}" data-preset-on="${item.isOn ? "1" : "0"}" aria-label="${esc(item.title)}开关"></button>
                </div>
                <div class="card-desc">${esc(item.desc)}</div>
                <div class="op-chips">
                  ${(item.ops || []).map((op) => `<span class="op-chip">${esc(op)}</span>`).join("")}
                </div>
                <div class="card-foot">
                  <span class="card-status-lbl ${item.isOn ? "is-on" : ""}">${item.isOn ? "已开启" : "已关闭"}</span>
                  <div class="flex-row-gap6">
                    <button type="button" class="btn sm ghost" data-edit-mcp="${esc(item.id)}">设置</button>
                    ${!item.isPreset ? `<button type="button" class="btn sm danger" data-delete-mcp="${esc(item.id)}">移除</button>` : ""}
                  </div>
                </div>
              </div>
            `).join("")}
          </div>
        </div>
      `;
      return;
    }

    const q = skillQuery.trim().toLowerCase();
    const personalTotal = skills.filter((s) => s.source === "personal").length;
    const workspaceTotal = skills.length - personalTotal;
    const filtered = skills.filter((s) => {
      if (skillSourceFilter === "personal" && s.source !== "personal") return false;
      if (skillSourceFilter === "workspace" && s.source === "personal") return false;
      return !q || s.name.toLowerCase().includes(q) || String(s.description || "").toLowerCase().includes(q);
    });

    if ((!selectedSkillName || !filtered.some((s) => s.name === selectedSkillName)) && filtered.length) {
      selectSkill(filtered[0].name);
      return;
    }
    const activeSkillObj = skills.find((s) => s.name === selectedSkillName) || null;

    $("viewContent").innerHTML = `
      ${buildLibToolbar(
        `<span class="badge accent num">共 ${skills.length} 项技能</span>
         <span class="library-toolbar-note">集中查阅个人全局与项目专属技能手册，点击左侧条目即可排版精读</span>`,
        `<div class="filter-inline-bar" role="tablist" aria-label="技能来源筛选">
           <button type="button" class="filter-chip ${skillSourceFilter === "all" ? "active" : ""}" data-skill-filter="all">全部 (${skills.length})</button>
           <button type="button" class="filter-chip ${skillSourceFilter === "personal" ? "active" : ""}" data-skill-filter="personal">个人 (${personalTotal})</button>
           <button type="button" class="filter-chip ${skillSourceFilter === "workspace" ? "active" : ""}" data-skill-filter="workspace">项目 (${workspaceTotal})</button>
         </div>`
      )}
      <div class="skills-split">
        <div class="panel skills-nav-panel">
          <div class="skills-search-box">
            <div class="skills-search-wrap">
              <span class="skills-search-ico">${I.svg("search", 14)}</span>
              <input class="input skills-search-input" id="inputSkillSearch" value="${esc(skillQuery)}" placeholder="搜索技能名称或用途..." />
              ${skillQuery ? `<button type="button" class="skills-clear-btn" data-act="clear-skill-search" aria-label="清空搜索">${I.svg("close", 12)}</button>` : ""}
            </div>
          </div>
          <div class="scroll-y skills-list-scroll">
            ${filtered.length ? filtered.map((s) => {
              const isSel = selectedSkillName === s.name;
              const isPersonal = s.source === "personal";
              return `<button type="button" class="skill-nav-item ${isSel ? "selected" : ""}" data-open-skill="${esc(s.name)}">
                <span class="skill-item-ico">${I.svg(isPersonal ? "sparkles" : "modMemory", 14)}</span>
                <span class="skill-item-body">
                  <span class="skill-item-top">
                    <span class="skill-item-title">${esc(s.name)}</span>
                    <span class="skill-item-tag">${isPersonal ? "个人" : "项目"}</span>
                  </span>
                  <span class="skill-item-desc">${esc(s.description || (isPersonal ? "个人通用工作流指南" : "项目专属规范指南"))}</span>
                </span>
              </button>`;
            }).join("") : `<div class="empty-hint">未找到匹配的技能条目</div>`}
          </div>
        </div>

        <div class="panel skills-doc-panel">
          <div class="skills-doc-head">
            <div class="skills-doc-title-wrap">
              <div class="skills-doc-title-row">
                <span class="card-ico-wrap">${I.svg("modMemory", 16)}</span>
                <div>
                  <div class="skills-doc-main-title">${esc(selectedSkillName || "技能说明手册")}</div>
                  <div class="skills-doc-sub">${esc(activeSkillObj?.description || "从左侧选择任意技能即可阅读排版后的详细说明")}</div>
                </div>
              </div>
            </div>
            ${selectedSkillName ? `<div class="flex-row-gap6">
              <span class="badge ${activeSkillObj?.source === "personal" ? "accent" : "ok"}">${activeSkillObj?.source === "personal" ? "个人技能" : "项目技能"}</span>
              <button type="button" class="btn sm" data-copy="${esc(selectedSkillName)}" data-copy-tip="已复制技能名称">复制名称</button>
            </div>` : ""}
          </div>
          <div class="skills-reader scroll-y skills-doc-body">${renderSkillDocHtml(loadedSkillText)}</div>
        </div>
      </div>
    `;
  }

  async function selectSkill(name) {
    selectedSkillName = name;
    loadedSkillText = "正在读取本地技能手册...";
    if (activeTab === "library" && librarySection === "skills") renderLibrary();
    const doc = await apiReq(`/api/studio/skill/read?name=${encodeURIComponent(name)}`);
    loadedSkillText = doc?.content || doc?.markdown || doc?.error || "暂无技能正文内容";
    if (activeTab === "library" && librarySection === "skills") renderLibrary();
  }

  // ==================== 4. 隐私与安全 (顶部4卡安全态势条 + 左右对齐满屏Bento网格 + 脱敏预览 + 本地密钥保险箱) ====================
  function renderPrivacy() {
    syncStopwatchTicker(false);
    const cfg = STATE.config || {};
    const prof = cfg.securityProfile || "power";
    const profNames = { readonly: "只读保护模式", standard: "日常标准模式", power: "完全掌控模式" };
    const svcOn = Boolean(STATE.service?.installed);
    const pvStats = STATE.privacy || { maskedTotal: 0, restoredTotal: 0, activePlaceholders: 0 };

    const profiles = [
      { id: "readonly", name: "只读保护", tag: "零修改风险", sub: "仅允许浏览代码、全文检索与桌面观察，禁止一切写入和命令运行" },
      { id: "standard", name: "日常标准", tag: "平衡推荐", sub: "允许在授权目录内读写编辑与安全构建，高危破坏性系统指令受控拦截" },
      { id: "power", name: "完全掌控", tag: "全能力解锁", sub: "开放全部文件、常驻脚本、桌面操控与浏览器自动化能力，配合脱敏护盾" }
    ];

    const protectedScopes = [
      { title: "SSH 与 GPG 私钥库", sub: "~/.ssh · id_rsa · *.pem" },
      { title: "浏览器密码与登录态", sub: "Chrome / Edge Login Data" },
      { title: "云厂商与容器凭据", sub: ".aws · .kube · .docker" },
      { title: "环境变量密钥清单", sub: ".env.production · secrets" },
      { title: "本地密钥保险箱", sub: "AES-256-GCM 本地加密库" },
      { title: "系统账户与证书存储", sub: "SAM · Windows 凭据库" }
    ];

    const guardCount = (cfg.sensitivePathGuard !== false ? 1 : 0) + (cfg.secretShield !== false ? 1 : 0) + (cfg.privacyMasking ? 1 : 0);

    $("viewContent").innerHTML = `
      <div class="privacy-workspace">
        <div class="ov-kpi-strip">
          <div class="ov-kpi-card">
            <div class="ov-kpi-meta">
              <div class="kpi-lbl">当前运行权限级别</div>
              <div class="kpi-sub">${cfg.pauseWrites ? "已开启紧急暂停写入锁" : "支持随时一键无感切换"}</div>
            </div>
            <div class="ov-kpi-val">${esc(profNames[prof] || "完全掌控")}</div>
          </div>

          <div class="ov-kpi-card tone-green">
            <div class="ov-kpi-meta">
              <div class="kpi-lbl">主动隐私防线状态</div>
              <div class="kpi-sub">${cfg.sensitivePathGuard !== false && cfg.secretShield !== false ? "敏感目录与明文抹除双重在线" : "建议保持路径与密钥抹除开启"}</div>
            </div>
            <div class="ov-kpi-val num txt-green">${guardCount} / 3 开启</div>
          </div>

          <div class="ov-kpi-card tone-cyan">
            <div class="ov-kpi-meta">
              <div class="kpi-lbl">隐私脱敏统计</div>
              <div class="kpi-sub num">${cfg.privacyMasking ? `全局已启用 · 已还原 ${Number(pvStats.restoredTotal) || 0} 处` : "可在右侧预览效果并随时开启"}</div>
            </div>
            <div class="ov-kpi-val num">${Number(pvStats.maskedTotal) || 0} 处</div>
          </div>

          <div class="ov-kpi-card tone-accent">
            <div class="ov-kpi-meta">
              <div class="kpi-lbl">本地密钥保险箱</div>
              <div class="kpi-sub">${svcOn ? "已配置开机后台自动运行" : "本机加密保存 · 明文不出本机"}</div>
            </div>
            <div class="ov-kpi-val num">${STATE.vault.length} 枚密钥</div>
          </div>
        </div>

        <div class="privacy-main-grid">
          <div class="privacy-col">
            <div class="sec-card priv-card-modes">
              <div class="sec-card-head">
                <span class="card-title">三级运行权限模式</span>
                <span class="badge accent">即时生效</span>
              </div>
              <div class="profile-cards" role="radiogroup" aria-label="运行权限模式">
                ${profiles.map((p) => `<button type="button" role="radio" aria-checked="${prof === p.id}" class="prof-card ${prof === p.id ? "active" : ""}" data-set-profile="${p.id}">
                  <div class="prof-top">
                    <span class="prof-title-wrap"><span class="prof-radio"></span><span class="prof-name">${esc(p.name)}</span></span>
                    <span class="badge ${prof === p.id ? "ok" : ""}">${prof === p.id ? "生效中" : esc(p.tag)}</span>
                  </div>
                  <div class="prof-sub">${esc(p.sub)}</div>
                </button>`).join("")}
              </div>
            </div>

            <div class="sec-card priv-card-toggles">
              <div class="sec-card-head">
                <span class="card-title">主动安全与系统运行开关</span>
                <span class="sec-note-sm">修改后立即生效</span>
              </div>
              <div class="toggle-grid-2x2">
                <div class="sec-toggle-tile ${cfg.pauseWrites ? "warn-active" : ""}">
                  <div class="sec-toggle-top">
                    <span class="sec-toggle-title">紧急暂停一切写入</span>
                    <button type="button" class="switch ${cfg.pauseWrites ? "danger-on" : ""}" data-toggle-policy="pauseWrites" aria-label="紧急暂停一切写入"></button>
                  </div>
                  <div class="sec-toggle-desc">开启后瞬间冻结所有文件修改、删除与脚本命令执行，仅保留安全只读浏览。</div>
                </div>

                <div class="sec-toggle-tile">
                  <div class="sec-toggle-top">
                    <span class="sec-toggle-title">敏感隐私目录保护</span>
                    <button type="button" class="switch ${cfg.sensitivePathGuard !== false ? "on" : ""}" data-toggle-policy="sensitivePathGuard" aria-label="敏感隐私目录保护"></button>
                  </div>
                  <div class="sec-toggle-desc">自动拦截对系统私钥、浏览器密码库与云账号凭据的越权读取请求。</div>
                </div>

                <div class="sec-toggle-tile">
                  <div class="sec-toggle-top">
                    <span class="sec-toggle-title">返回文本密钥自动抹除</span>
                    <button type="button" class="switch ${cfg.secretShield !== false ? "on" : ""}" data-toggle-policy="secretShield" aria-label="返回文本密钥自动抹除"></button>
                  </div>
                  <div class="sec-toggle-desc">工具输出离开本机前自动扫描并抹除意外打印的令牌、私钥与数据库连接密码。</div>
                </div>

                <div class="sec-toggle-tile">
                  <div class="sec-toggle-top">
                    <span class="sec-toggle-title">开机自动后台静默启动</span>
                    <button type="button" class="switch ${svcOn ? "on" : ""}" data-act="toggle-service" aria-label="开机自动后台静默启动"></button>
                  </div>
                  <div class="sec-toggle-desc">登录电脑后在后台自动启动本地服务与连接通道，无需每次手动打开。</div>
                </div>
              </div>
            </div>

            <div class="sec-card priv-card-scopes">
              <div class="sec-card-head">
                <span class="card-title">默认受保护的高敏隐私范围</span>
                <span class="badge ok">默认重点保护</span>
              </div>
              <div class="protected-scope-grid">
                ${protectedScopes.map((sc) => `<div class="scope-pill-card">
                  <span class="scope-pill-title">${I.svg("shieldCheck", 13)}<span>${esc(sc.title)}</span></span>
                  <span class="scope-pill-sub mono">${esc(sc.sub)}</span>
                </div>`).join("")}
              </div>
            </div>
          </div>

          <div class="privacy-col privacy-col-clip">
            <div class="sec-card priv-card-sandbox">
              <div class="sec-card-head sec-card-head-wrap">
                <div class="subview-tabs" role="tablist">
                  <button type="button" role="tab" class="subview-pill ${privacyRightTab === "mask" ? "active" : ""}" data-priv-tab="mask"><span>隐私脱敏预览</span></button>
                  <button type="button" role="tab" class="subview-pill ${privacyRightTab === "vault" ? "active" : ""}" data-priv-tab="vault"><span>本地密钥保险箱</span><span class="subview-count num">${STATE.vault.length}</span></button>
                </div>
                ${privacyRightTab === "mask"
                  ? `<div class="flex-row-center">
                      <span class="mask-toggle-lbl ${cfg.privacyMasking ? "is-on" : ""}">${cfg.privacyMasking ? "全局双向脱敏已开启" : "全局开关未开启"}</span>
                      <button type="button" class="switch ${cfg.privacyMasking ? "on" : ""}" data-act="toggle-privacy-mask" aria-label="双向隐私脱敏开关"></button>
                    </div>`
                  : `<button type="button" class="btn sm primary" data-act="open-add-vault">+ 存入新密钥</button>`}
              </div>

              ${privacyRightTab === "mask" ? `
                <div class="sec-card-sub">发往云端大模型前自动将密钥、连接串与隐私邮箱替换为可逆占位符；当大模型传回占位符调用本机工具时，在本地内存中毫秒级无损还原，真实明文永不出境。</div>

                <div class="mask-preset-bar">
                  <span class="filter-prefix">测试样本：</span>
                  <div class="filter-inline-bar">
                    <button type="button" class="filter-chip ${privacySample === MASK_SAMPLE_PRESETS.keys ? "active" : ""}" data-mask-preset="keys">接口密钥与邮箱</button>
                    <button type="button" class="filter-chip ${privacySample === MASK_SAMPLE_PRESETS.db ? "active" : ""}" data-mask-preset="db">数据库连接密码</button>
                    <button type="button" class="filter-chip ${privacySample === MASK_SAMPLE_PRESETS.cloud ? "active" : ""}" data-mask-preset="cloud">云平台访问令牌</button>
                  </div>
                </div>

                <div class="mask-compare-grid">
                  <div class="mask-pane">
                    <div class="mask-pane-head">
                      <span>本机原始敏感内容（输入或粘贴测试）</span>
                      <span class="badge">仅驻留本地内存</span>
                    </div>
                    <textarea class="textarea mask-box" id="inputMaskSample">${esc(privacySample)}</textarea>
                  </div>

                  <div class="mask-pane">
                    <div class="mask-pane-head">
                      <span>云端大模型实际可见的脱敏文本</span>
                      <span class="badge ok">已剥离敏感明文</span>
                    </div>
                    <div class="doc-viewer mono scroll-y mask-box mask-output-box" id="maskPreviewOutput">${esc(privacyPreviewText || "正在生成实时脱敏对照结果...")}</div>
                  </div>
                </div>

                <div class="mask-verify-strip" id="maskVerifyStrip">
                  <span class="inline-ico-row">${I.svg("check", 14)}<span id="maskVerifyText">${privacyRoundTripOk ? "内存往返无损还原校验通过：占位符可 100% 精确还原为原始密钥" : "正在执行往返还原一致性校验..."}</span></span>
                  <span class="mono num">0 字节明文外泄</span>
                </div>
              ` : `
                <div class="sec-card-sub">将第三方平台接口令牌（如 GitHub、阿里云、OpenAI 等）以 AES-256-GCM 高强度加密保存在本机，仅在请求你授权的白名单域名时由本地网关自动注入请求头，大模型全程只用别名、看不见任何密钥字符。</div>

                <div class="vault-steps-bar">
                  <div class="vault-step">
                    <span class="vault-step-num">第一步</span>
                    <span class="vault-step-txt">设置好记的密钥别名</span>
                    <span class="scope-pill-sub">例如 github_pat</span>
                  </div>
                  <div class="vault-step">
                    <span class="vault-step-num">第二步</span>
                    <span class="vault-step-txt">锁定允许发送的域名</span>
                    <span class="scope-pill-sub">防止密钥发往陌生站点</span>
                  </div>
                  <div class="vault-step">
                    <span class="vault-step-num">第三步</span>
                    <span class="vault-step-txt">网关后台自动代填鉴权</span>
                    <span class="scope-pill-sub">大模型零明文完成调用</span>
                  </div>
                </div>

                ${STATE.vault.length ? `<div class="scroll-y"><div class="vault-list-grid">
                  ${STATE.vault.map((v) => `<div class="vault-item-card">
                    <div>
                      <div class="flex-row-between">
                        <span class="row-title mono">${esc(v.alias)}</span>
                        <span class="badge ok">已加密锁定</span>
                      </div>
                      <div class="row-desc vault-domain-desc">白名单域名：<span class="mono">${esc((v.allowedDomains || []).join(", ") || "未限制")}</span></div>
                    </div>
                    <div class="vault-card-foot">
                      <button type="button" class="btn sm danger" data-delete-vault="${esc(v.alias)}">移除此密钥</button>
                    </div>
                  </div>`).join("")}
                </div></div>` : `
                  <div class="vault-empty-card">
                    <span class="card-ico-wrap">${I.svg("key", 18)}</span>
                    <div class="card-title">本地密钥保险箱当前为空</div>
                    <div class="card-desc vault-empty-desc">存入外部接口密钥或绑定系统环境变量后，智能体即可通过别名安全调用第三方接口，彻底杜绝在聊天窗口粘贴明文密钥。</div>
                    <button type="button" class="btn primary" data-act="open-add-vault">+ 立即存入第一枚密钥</button>
                  </div>
                `}
              `}
            </div>
          </div>
        </div>
      </div>
    `;

    if (privacyRightTab === "mask") {
      refreshMaskPreview();
    }
  }

  async function refreshMaskPreview() {
    const res = await apiReq("/api/studio/privacy/preview", "POST", { sampleText: privacySample });
    if (res && typeof res.maskedText === "string") {
      privacyPreviewText = res.maskedText;
      privacyRoundTripOk = res.roundTripExact !== false;
      if (res.stats) STATE.privacy = res.stats;
      const box = $("maskPreviewOutput");
      if (box) box.textContent = privacyPreviewText;
      const vTxt = $("maskVerifyText");
      if (vTxt) {
        vTxt.textContent = privacyRoundTripOk
          ? "内存往返无损还原校验通过：占位符可 100% 精确还原为原始密钥"
          : "提示：当前样本未触发敏感特征占位符";
      }
    }
  }

  function openMcpDrawer(serverId = "") {
    const isEdit = Boolean(serverId && STATE.mcpServerConfigs?.[serverId]);
    const cfg = isEdit
      ? STATE.mcpServerConfigs[serverId]
      : { enabled: true, mode: "catalog", transport: "stdio", command: "npx", args: ["-y", "@playwright/mcp@latest"] };

    openDrawer(isEdit ? `参数设置 · ${serverId}` : "添加自定义扩展服务", `
      <form id="formMcpServer" class="drawer-form">
        <div class="form-field">
          <label class="form-label">服务唯一标识（英文或数字）</label>
          <input class="input mono" name="id" value="${esc(serverId)}" placeholder="例如 playwright" ${isEdit ? "readonly" : ""} required />
        </div>
        <div class="form-field">
          <label class="form-label">唤醒与运行策略</label>
          <select class="select" name="mode">
            <option value="catalog" ${cfg.mode !== "direct" ? "selected" : ""}>按需自动唤醒（空闲零内存，推荐）</option>
            <option value="direct" ${cfg.mode === "direct" ? "selected" : ""}>后台常驻运行</option>
          </select>
        </div>
        <div class="form-field">
          <label class="form-label">本地启动命令（每行一个参数）或远程 HTTP 地址</label>
          <textarea class="textarea drawer-spec-area" name="spec">${esc(cfg.url ? cfg.url : [cfg.command || "", ...(cfg.args || [])].filter(Boolean).join("\n"))}</textarea>
        </div>
        <button type="submit" class="btn primary">保存并立即生效</button>
      </form>
    `);
  }

  function openVaultDrawer() {
    openDrawer("存入本地加密密钥", `
      <form id="formVault" class="drawer-form">
        <div class="form-field">
          <label class="form-label">密钥引用别名（供智能体安全调用）</label>
          <input class="input mono" name="alias" placeholder="例如 github_token" required />
        </div>
        <div class="form-field">
          <label class="form-label">密钥明文内容（加密落盘后永不可逆向查看）</label>
          <input class="input mono" type="password" name="secret" placeholder="粘贴密钥，或留空改从本机环境变量读取" />
        </div>
        <div class="form-field">
          <label class="form-label">或绑定本机环境变量名（选填）</label>
          <input class="input mono" name="fromEnv" placeholder="例如 GITHUB_TOKEN" />
        </div>
        <div class="form-field">
          <label class="form-label">授权白名单域名（仅允许向这些域名注入密钥，逗号分隔）</label>
          <input class="input mono" name="domains" placeholder="api.github.com" required />
        </div>
        <button type="submit" class="btn primary">AES-256 加密存入本机</button>
      </form>
    `);
  }

  // ==================== 全局交互事件委托 ====================
  document.addEventListener("click", async (e) => {
    const t = e.target;

    if (t.closest("#btnLangToggle")) {
      if (window.ArkI18n) {
        const nextLang = window.ArkI18n.toggleLocale();
        STATE.config = { ...(STATE.config || {}), uiLanguage: nextLang };
        apiReq("/api/policy", "POST", { uiLanguage: nextLang }).catch(() => {});
        render();
        toast(nextLang === "en" ? "Switched to English" : "已切换为简体中文");
      }
      return;
    }

    if (t.closest("#btnThemeMenu")) {
      const pop = $("themeGroup");
      const btn = $("btnThemeMenu");
      if (pop && btn) {
        const opening = pop.classList.contains("hidden");
        pop.classList.toggle("hidden", !opening);
        btn.classList.toggle("is-open", opening);
        btn.setAttribute("aria-expanded", String(opening));
      }
      return;
    }

    const themeBtn = t.closest("[data-theme-set]");
    if (themeBtn) {
      const mode = themeBtn.getAttribute("data-theme-set");
      Theme.setMode(mode);
      syncThemeButtons();
      closeThemePopover();
      if (activeTab === "overview") renderOverview();
      const names = { light: "浅色外观", dark: "深色外观", system: "跟随系统外观" };
      toast(`已切换为${names[mode] || "新外观"}`);
      return;
    }

    if (!t.closest("#themeMenuWrap")) {
      closeThemePopover();
    }

    const nav = t.closest(".nav-btn[data-tab]");
    if (nav) {
      activeTab = nav.getAttribute("data-tab");
      closeDrawer();
      render();
      return;
    }

    if (t.closest("#btnCloseDrawer")) {
      closeDrawer();
      return;
    }

    if (t.closest("#btnRefresh") || t.closest("[data-act='refresh']")) {
      if (onboardingModalOpen && wizardStep === 1) {
        await recheckEnvironment();
      } else {
        await loadBootstrap();
        toast("状态已刷新");
      }
      return;
    }

    const winActBtn = t.closest("[data-win-act]");
    if (winActBtn && nativeHost) {
      const action = winActBtn.getAttribute("data-win-act");
      nativeHost.postMessage({ type: "windowControl", action });
      return;
    }

    const ghLink = t.closest("#btnGithubRepo");
    if (ghLink && nativeHost) {
      e.preventDefault();
      nativeHost.postMessage({ type: "openExternal", url: ghLink.getAttribute("href") || "https://github.com/xlhwkx/arkbridge-mcp" });
      return;
    }

    if (t.closest("#btnCheckUpdate")) {
      openAndCheckUpdateModal(true);
      return;
    }

    const updActBtn = t.closest("[data-upd-act]");
    if (updActBtn) {
      const act = updActBtn.getAttribute("data-upd-act");
      if (act === "close" && !updateModalBusy) {
        closeUpdateModal();
      } else if (act === "recheck" && !updateModalBusy) {
        openAndCheckUpdateModal(true);
      } else if (act === "apply" && !updateModalBusy) {
        runStudioHotUpdateFromModal();
      } else if (act === "openRelease") {
        const targetUrl = updateModalState?.info?.releaseUrl
          || $("#btnGithubRepo")?.getAttribute("href")
          || "";
        if (targetUrl) {
          if (nativeHost) nativeHost.postMessage({ type: "openExternal", url: targetUrl });
          else window.open(targetUrl, "_blank", "noopener,noreferrer");
        }
      }
      return;
    }

    if (t.id === "updateModal" && updateModalOpen && !updateModalBusy) {
      closeUpdateModal();
      return;
    }

    if (t.closest("[data-toggle-sr-history]")) {
      sessionRadarHistoryOpen = !sessionRadarHistoryOpen;
      renderSessionRadar();
      return;
    }

    const detailToggleBox = t.closest(".log-detail-box[data-log-key]");
    if (detailToggleBox && detailToggleBox.classList.contains("is-expandable")) {
      const sel = window.getSelection ? String(window.getSelection() || "") : "";
      if (sel.length > 0) return;
      const logKey = detailToggleBox.getAttribute("data-log-key") || "";
      if (logKey) {
        if (expandedLogKeys.has(logKey)) expandedLogKeys.delete(logKey);
        else expandedLogKeys.add(logKey);
        renderCockpitZones();
      }
      return;
    }

    const rangeBtn = t.closest("[data-range]");
    if (rangeBtn) {
      const nextR = rangeBtn.getAttribute("data-range");
      if (nextR && nextR !== metricsRange) {
        metricsRange = nextR;
        try { localStorage.setItem("arkbridge_metrics_range", metricsRange); } catch {}
        const railEl = $("ovRailList");
        if (railEl) railEl.scrollTop = 0;
        renderOverview();
        await syncLiveSnapshot();
      }
      return;
    }

    const copyBtn = t.closest("[data-copy]");
    if (copyBtn) {
      copyText(copyBtn.getAttribute("data-copy"), copyBtn.getAttribute("data-copy-tip") || "已复制", copyBtn);
      return;
    }

    if (t.closest("#tunnelChip")) {
      if (onboardingModalOpen) {
        if (onboardingMandatory) {
          toast("请先完成当前连接向导");
        } else {
          closeOnboardingModal();
        }
        return;
      }
      const ob = buildEffectiveOnboarding();
      const tun = STATE.tunnel || STATE.live?.tunnel || { status: "local" };
      const defaultStep = !ob.allCriticalReady ? 1 : (tun.status === "online" ? 3 : 2);
      openOnboardingModal(false, defaultStep);
      return;
    }

    if (t.closest("[data-act='close-wizard']")) {
      closeOnboardingModal();
      return;
    }

    if (t.id === "onboardingModal" && !onboardingMandatory) {
      closeOnboardingModal();
      return;
    }

    const wizStepBtn = t.closest("[data-wiz-step]");
    if (wizStepBtn && !wizStepBtn.disabled) {
      const nextStep = Number(wizStepBtn.getAttribute("data-wiz-step")) || 1;
      wizardStep = Math.max(1, Math.min(3, nextStep));
      renderOnboardingModal();
      return;
    }

    const wizNextBtn = t.closest("[data-wiz-next]");
    if (wizNextBtn && !wizNextBtn.disabled) {
      wizardStep = Math.max(1, Math.min(3, Number(wizNextBtn.getAttribute("data-wiz-next")) || 2));
      renderOnboardingModal();
      return;
    }

    const wizPrevBtn = t.closest("[data-wiz-prev]");
    if (wizPrevBtn && !wizPrevBtn.disabled) {
      wizardStep = Math.max(1, Math.min(3, Number(wizPrevBtn.getAttribute("data-wiz-prev")) || 1));
      renderOnboardingModal();
      return;
    }

    const finishBtn = t.closest("[data-act='finish-wizard']");
    if (finishBtn && !finishBtn.disabled) {
      try {
        localStorage.setItem("arkbridge_onboarded_v2", "1");
        localStorage.setItem("arkbridge_onboarded", "1");
      } catch {}
      apiReq("/api/policy", "POST", { onboardingCompleted: true });
      onboardingMandatory = false;
      onboardingModalOpen = false;
      syncQuickUrlPolling(false);
      $("onboardingModal")?.classList.add("hidden");
      activeTab = "overview";
      render();
      toast("配置完成，欢迎使用 ArkBridge");
      return;
    }

    if (t.closest("[data-act='recheck-env']")) {
      await recheckEnvironment();
      return;
    }

    const healBtn = t.closest("[data-heal-act]");
    if (healBtn) {
      const action = healBtn.getAttribute("data-heal-act");
      healBusyAction = action;
      renderOnboardingModal();
      const [res] = await Promise.all([
        apiReq("/api/studio/onboarding/heal", "POST", { action }),
        sleep(320)
      ]);
      healBusyAction = "";
      if (res && res.ok) {
        if (res.onboarding) STATE.onboarding = res.onboarding;
        await loadBootstrap();
        renderOnboardingModal();
        toast(res.message || "已自动修复");
      } else if (action === "enable_shields") {
        await apiReq("/api/policy", "POST", { secretShield: true, sensitivePathGuard: true, pauseWrites: false });
        await loadBootstrap();
        renderOnboardingModal();
        toast("已开启全部安全防线");
      } else {
        renderOnboardingModal();
        toast(res?.error || "自动安装失败，请检查网络连接");
      }
      return;
    }

    const switchTunBtn = t.closest("[data-switch-tunnel]");
    if (switchTunBtn) {
      await applyTunnelModeAndAdvance(switchTunBtn.getAttribute("data-switch-tunnel"));
      return;
    }

    if (t.closest("[data-act='apply-tunnel-next']")) {
      await applyTunnelModeAndAdvance("");
      return;
    }

    const selectCard = t.closest("[data-select-tunnel]");
    if (selectCard) {
      const nextMode = selectCard.getAttribute("data-select-tunnel") || "cloudflare-quick";
      if (t.id === "inputPublicDomain") {
        if (selectedTunnelMode !== "cloudflare-named") {
          selectedTunnelMode = "cloudflare-named";
          document.querySelectorAll("[data-select-tunnel]").forEach((el) => {
            const m = el.getAttribute("data-select-tunnel");
            el.classList.toggle("active", m === "cloudflare-named");
            el.querySelector("[data-switch-tunnel]")?.classList.toggle("primary", m === "cloudflare-named");
          });
        }
        return;
      }
      if (selectedTunnelMode !== nextMode) {
        const inp = $("inputPublicDomain");
        if (inp) customDomainDraft = inp.value;
        selectedTunnelMode = nextMode;
        domainInputErr = false;
        renderOnboardingModal();
        if (nextMode === "cloudflare-named") $("inputPublicDomain")?.focus();
      }
      return;
    }

    if (t.closest("[data-act='verify-handshake']")) {
      await runHandshakeVerification();
      return;
    }

    if (t.closest("[data-act='rotate-pin']")) {
      if (rotatePinBusy) return;
      rotatePinBusy = true;
      renderOnboardingModal();
      const [res] = await Promise.all([
        apiReq("/api/studio/oauth/rotate-pin", "POST", {}),
        sleep(240)
      ]);
      rotatePinBusy = false;
      if (res?.ok) {
        STATE.oauth = res.oauth || STATE.oauth;
        if (STATE.pairing) STATE.pairing.approvalPin = res.pin;
        pinFlashOk = true;
        renderOnboardingModal();
        toast(`已更换验证码：${res.pin}`);
        setTimeout(() => { pinFlashOk = false; }, 600);
      } else {
        renderOnboardingModal();
        toast("当前连接无需验证码");
      }
      return;
    }

    const libTab = t.closest("[data-lib-tab]");
    if (libTab) {
      librarySection = libTab.getAttribute("data-lib-tab");
      closeDrawer();
      renderLibrary();
      return;
    }

    const swarmModeCard = t.closest("[data-set-swarm-mode]");
    if (swarmModeCard) {
      const nextMode = swarmModeCard.getAttribute("data-set-swarm-mode");
      if (nextMode && nextMode !== (STATE.swarm?.multiAgentMode || STATE.config?.multiAgentMode || "off")) {
        const res = await apiReq("/api/studio/swarm/config", "POST", { multiAgentMode: nextMode });
        if (res?.ok && res.swarm) {
          STATE.swarm = res.swarm;
          STATE.config = { ...(STATE.config || {}), multiAgentMode: res.swarm.multiAgentMode };
          renderLibrary();
          const titles = {
            off: "已切换为「单智能体模式」（无额外额度消耗）",
            web_native: "已开启「网页多智能体协同」（仅使用当前网页额度）",
            hybrid_swarm: "已开启「本机多模型协同」"
          };
          toast(titles[nextMode] || "协同模式已更新");
        } else {
          toast(res?.error || "切换未成功");
        }
      }
      return;
    }

    const swarmEngBtn = t.closest("[data-toggle-swarm-engine]");
    if (swarmEngBtn) {
      const engId = swarmEngBtn.getAttribute("data-toggle-swarm-engine");
      const curSet = new Set(Array.isArray(STATE.swarm?.enabledLocalAgents) ? STATE.swarm.enabledLocalAgents : ["claude", "codex"]);
      if (curSet.has(engId)) curSet.delete(engId); else curSet.add(engId);
      const res = await apiReq("/api/studio/swarm/config", "POST", { enabledLocalAgents: [...curSet] });
      if (res?.ok && res.swarm) {
        STATE.swarm = res.swarm;
        STATE.config = { ...(STATE.config || {}), enabledLocalAgents: res.swarm.enabledLocalAgents };
        renderLibrary();
        toast(curSet.has(engId) ? "已开启该本机编程助手" : "已关闭该本机编程助手");
      }
      return;
    }

    const wtBtn = t.closest("[data-wt-act]");
    if (wtBtn) {
      const action = wtBtn.getAttribute("data-wt-act");
      const worktreeId = wtBtn.getAttribute("data-wt-id");
      const res = await apiReq("/api/studio/swarm/worktree", "POST", {
        action,
        worktreeId,
        verifyCommand: action === "apply" ? "npm test" : ""
      });
      if (res?.ok && res.swarm) {
        STATE.swarm = res.swarm;
        renderLibrary();
        toast(action === "apply" ? "验证通过，已应用协作改动" : "已放弃并清理该协作改动");
      } else {
        toast(res?.result?.message || res?.error || "操作未完成");
      }
      return;
    }

    if (t.closest("[data-act='enable-all-modules']")) {
      await apiReq("/api/policy", "POST", { disabledModules: [] });
      await loadBootstrap();
      toast("已重新启用全部 12 大核心能力模块");
      return;
    }

    const modSwitch = t.closest("[data-toggle-module]");
    if (modSwitch) {
      const modId = modSwitch.getAttribute("data-toggle-module");
      const disabledSet = new Set(Array.isArray(STATE.config?.disabledModules) ? STATE.config.disabledModules : []);
      if (disabledSet.has(modId)) disabledSet.delete(modId); else disabledSet.add(modId);
      await apiReq("/api/policy", "POST", { disabledModules: [...disabledSet] });
      await loadBootstrap();
      toast("核心能力模块开关已即时同步");
      return;
    }

    const presetToggle = t.closest("[data-toggle-preset]");
    if (presetToggle) {
      const presetId = presetToggle.getAttribute("data-toggle-preset");
      const currentlyOn = presetToggle.getAttribute("data-preset-on") === "1";
      const nextOn = !currentlyOn;
      const isBuiltInPreset = PRESET_CATALOG.some((p) => p.id === presetId);
      let res;
      if (isBuiltInPreset) {
        res = await apiReq("/api/studio/mcp-servers/preset", "POST", { presetId, enabled: nextOn });
      } else {
        const prevCfg = STATE.mcpServerConfigs?.[presetId] || {};
        res = await apiReq("/api/studio/mcp-servers/save", "POST", {
          id: presetId,
          serverConfig: { ...prevCfg, enabled: nextOn }
        });
      }
      if (res?.ok) {
        await loadBootstrap();
        toast(nextOn ? `已开启增强服务：${PRESET_LABELS[presetId] || presetId}` : `已关闭增强服务：${PRESET_LABELS[presetId] || presetId}`);
      } else {
        toast(res?.error || "切换扩展服务未成功");
      }
      return;
    }

    const skillFilterBtn = t.closest("[data-skill-filter]");
    if (skillFilterBtn) {
      skillSourceFilter = skillFilterBtn.getAttribute("data-skill-filter") || "all";
      renderLibrary();
      return;
    }

    if (t.closest("[data-act='clear-skill-search']")) {
      skillQuery = "";
      renderLibrary();
      $("inputSkillSearch")?.focus();
      return;
    }

    if (t.closest("[data-act='open-add-mcp']")) {
      openMcpDrawer("");
      return;
    }

    const editMcp = t.closest("[data-edit-mcp]");
    if (editMcp) {
      openMcpDrawer(editMcp.getAttribute("data-edit-mcp"));
      return;
    }

    const recMcp = t.closest("[data-reconnect-mcp]");
    if (recMcp) {
      const server = recMcp.getAttribute("data-reconnect-mcp");
      await apiReq("/api/mcp-hub/reconnect", "POST", { server });
      await loadBootstrap();
      toast("已重新握手该扩展服务");
      return;
    }

    const delMcp = t.closest("[data-delete-mcp]");
    if (delMcp) {
      const id = delMcp.getAttribute("data-delete-mcp");
      const res = await apiReq("/api/studio/mcp-servers/delete", "POST", { id });
      if (res?.ok) {
        closeDrawer();
        await loadBootstrap();
        toast("已停用并移除该扩展服务");
      }
      return;
    }

    const skillRow = t.closest("[data-open-skill]");
    if (skillRow) {
      selectSkill(skillRow.getAttribute("data-open-skill"));
      return;
    }

    const profBtn = t.closest("[data-set-profile]");
    if (profBtn) {
      const securityProfile = profBtn.getAttribute("data-set-profile");
      await apiReq("/api/policy", "POST", { securityProfile });
      await loadBootstrap();
      toast("运行权限级别已切换生效");
      return;
    }

    const polSwitch = t.closest("[data-toggle-policy]");
    if (polSwitch) {
      const key = polSwitch.getAttribute("data-toggle-policy");
      const cur = (key === "secretShield" || key === "sensitivePathGuard")
        ? STATE.config?.[key] !== false
        : Boolean(STATE.config?.[key]);
      await apiReq("/api/policy", "POST", { [key]: !cur });
      await loadBootstrap();
      toast("主动安全防线设置已更新");
      return;
    }

    if (t.closest("[data-act='toggle-service']")) {
      const action = STATE.service?.installed ? "uninstall" : "install";
      const res = await apiReq("/api/studio/service", "POST", { action });
      if (res?.ok) {
        STATE.service = res;
        updateHeader();
        renderPrivacy();
        toast(res.installed ? "已开启开机后台静默启动" : "已关闭开机自动启动");
      } else {
        toast(res?.error || "修改系统计划任务未成功");
      }
      return;
    }

    const privTab = t.closest("[data-priv-tab]");
    if (privTab) {
      privacyRightTab = privTab.getAttribute("data-priv-tab");
      renderPrivacy();
      return;
    }

    const samplePresetBtn = t.closest("[data-mask-preset]");
    if (samplePresetBtn) {
      const key = samplePresetBtn.getAttribute("data-mask-preset");
      if (MASK_SAMPLE_PRESETS[key]) {
        privacySample = MASK_SAMPLE_PRESETS[key];
        const inp = $("inputMaskSample");
        if (inp) inp.value = privacySample;
        refreshMaskPreview();
      }
      return;
    }

    if (t.closest("[data-act='toggle-privacy-mask']")) {
      const next = !STATE.config?.privacyMasking;
      const res = await apiReq("/api/studio/privacy/preview", "POST", {
        toggleEnabled: next,
        sampleText: privacySample
      });
      if (res) {
        STATE.config.privacyMasking = Boolean(res.privacyMasking);
        privacyPreviewText = res.maskedText || privacyPreviewText;
        if (res.stats) STATE.privacy = res.stats;
        renderPrivacy();
        toast(STATE.config.privacyMasking ? "已开启全局双向隐私脱敏保护" : "已关闭全局双向隐私脱敏");
      }
      return;
    }

    if (t.closest("[data-act='open-add-vault']")) {
      openVaultDrawer();
      return;
    }

    const delVault = t.closest("[data-delete-vault]");
    if (delVault) {
      const alias = delVault.getAttribute("data-delete-vault");
      const res = await apiReq("/api/studio/vault/delete", "POST", { alias });
      if (res?.ok) {
        STATE.vault = res.vault || [];
        renderPrivacy();
        toast("已从本机保险箱移除该密钥");
      }
      return;
    }
  });

  document.addEventListener("input", (e) => {
    if (e.target?.id === "inputSkillSearch") {
      skillQuery = e.target.value;
      renderLibrary();
      const el = $("inputSkillSearch");
      if (el) { el.focus(); el.setSelectionRange(skillQuery.length, skillQuery.length); }
    } else if (e.target?.id === "inputPublicDomain") {
      customDomainDraft = e.target.value;
      if (domainInputErr && customDomainDraft.trim()) {
        domainInputErr = false;
        e.target.classList.remove("input-err");
      }
    } else if (e.target?.id === "inputMaskSample") {
      privacySample = e.target.value;
      if (previewDebounce) clearTimeout(previewDebounce);
      previewDebounce = setTimeout(refreshMaskPreview, 140);
    }
  });

  document.addEventListener("submit", async (e) => {
    if (e.target?.id === "formMcpServer") {
      e.preventDefault();
      const fd = new FormData(e.target);
      const id = String(fd.get("id") || "").trim();
      const mode = String(fd.get("mode") || "catalog");
      const lines = String(fd.get("spec") || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (!lines.length) {
        toast("请填写启动命令或远程服务地址");
        return;
      }
      const isUrl = /^https?:\/\//i.test(lines[0]);
      const serverConfig = isUrl
        ? { enabled: true, mode, transport: "streamable-http", url: lines[0] }
        : { enabled: true, mode, transport: "stdio", command: lines[0], args: lines.slice(1) };

      const res = await apiReq("/api/studio/mcp-servers/save", "POST", { id, serverConfig });
      if (res?.ok) {
        closeDrawer();
        await loadBootstrap();
        toast("扩展服务已保存并纳入目录");
      } else {
        toast(res?.error || "保存未成功");
      }
      return;
    }

    if (e.target?.id === "formVault") {
      e.preventDefault();
      const fd = new FormData(e.target);
      const alias = String(fd.get("alias") || "").trim();
      const secret = String(fd.get("secret") || "");
      const fromEnv = String(fd.get("fromEnv") || "").trim();
      const allowedDomains = String(fd.get("domains") || "").split(",").map((s) => s.trim()).filter(Boolean);
      const res = await apiReq("/api/studio/vault/save", "POST", {
        alias,
        secret: secret || undefined,
        fromEnv: fromEnv || undefined,
        authScheme: "bearer",
        allowedDomains
      });
      if (res?.ok) {
        STATE.vault = res.vault || [];
        closeDrawer();
        renderPrivacy();
        toast("密钥已加密存入本机保险箱");
      } else {
        toast(res?.error || "存入失败");
      }
      return;
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target?.id === "inputPublicDomain" && onboardingModalOpen && wizardStep === 2) {
      e.preventDefault();
      applyTunnelModeAndAdvance("cloudflare-named");
      return;
    }
    if (e.key === "Escape" && updateModalOpen && !updateModalBusy) {
      e.preventDefault();
      closeUpdateModal();
      return;
    }
    if (e.key === "Escape" && onboardingModalOpen) {
      if (onboardingMandatory) {
        e.preventDefault();
        toast("请先完成 3 步引导验收");
      } else {
        closeOnboardingModal();
      }
    }
  });

  document.addEventListener("wheel", (e) => {
    if (e.target?.closest?.("#ovRailList")) {
      lastUserRailScrollMs = Date.now();
    }
  }, { passive: true });

  document.addEventListener("pointerdown", (e) => {
    if (e.target?.closest?.("#ovRailList")) {
      lastUserRailScrollMs = Date.now();
    }
  }, { passive: true });

  window.addEventListener("resize", () => {
    const railEl = $("ovRailList");
    if (railEl) syncExpandableLogBoxes(railEl);
  });

  function formatUpdateBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return "";
    if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
    return `${(n / (1024 * 1024)).toFixed(2)} MB`;
  }

  function renderReleaseNotesCleanHtml(rawNotes) {
    const lines = String(rawNotes || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/^#{1,4}\s+/.test(l));
    if (lines.length === 0) {
      return `<ul class="upd-notes-list"><li>性能优化、稳定性加固与工作台交互体验升级。</li></ul>`;
    }
    const items = lines.slice(0, 8).map((ln) => {
      const stripped = ln.replace(/^[-*•]\s+/, "");
      let safe = esc(stripped);
      safe = safe.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
      safe = safe.replace(/`([^`]+)`/g, "<code>$1</code>");
      return `<li>${safe}</li>`;
    });
    return `<ul class="upd-notes-list">${items.join("")}</ul>`;
  }

  function closeUpdateModal() {
    updateModalOpen = false;
    updateModalBusy = false;
    const modal = $("updateModal");
    if (modal) {
      modal.classList.add("hidden");
      modal.innerHTML = "";
    }
  }

  function ensureUpdateDialogShell(modal) {
    let dialog = modal.querySelector(".update-dialog");
    if (!dialog) {
      modal.innerHTML = `
        <div class="update-dialog is-entering">
          <div class="upd-head">
            <div class="upd-head-left">
              <span class="upd-logo-orb">${I.brandLogo(21)}</span>
              <div class="upd-head-titles">
                <h2 class="upd-title">版本更新中心</h2>
                <span class="upd-sub" id="updSubText">连接 GitHub Releases 官方源</span>
              </div>
            </div>
            <button type="button" class="icon-close" id="updCloseTopBtn" data-upd-act="close" title="关闭">
              ${I.svg("close", 15)}
            </button>
          </div>
          <div class="upd-body" id="updBodySlot"></div>
          <div class="upd-foot" id="updFootSlot"></div>
        </div>
      `;
      dialog = modal.querySelector(".update-dialog");
      dialog?.addEventListener("animationend", () => dialog.classList.remove("is-entering"), { once: true });
      if (window.ArkI18n) window.ArkI18n.applyDom(modal);
    }
    return dialog;
  }

  function syncUpdateProgressInPlace() {
    const st = updateModalState;
    if (!st || (st.phase !== "applying" && st.phase !== "done")) return false;
    const progFill = $("updProgFill");
    if (!progFill) return false;

    const isDone = st.phase === "done";
    const isApplying = st.phase === "applying";
    const stepIdx = Number(st.stepIdx || 0);
    const pct = isDone ? 100 : [18, 46, 74, 92][Math.min(3, Math.max(0, stepIdx))];
    progFill.style.width = `${pct}%`;

    const subEl = $("updSubText");
    if (subEl) {
      subEl.textContent = isDone ? "更新完成，正在刷新工作台..." : "正在执行安全热更新...";
      if (window.ArkI18n) window.ArkI18n.applyDom(subEl.parentElement || subEl);
    }
    const closeBtn = $("updCloseTopBtn");
    if (closeBtn) closeBtn.classList.toggle("hidden", updateModalBusy);

    const stepNodes = document.querySelectorAll("#updateModal [data-upd-step-idx]");
    stepNodes.forEach((node) => {
      const idx = Number(node.getAttribute("data-upd-step-idx"));
      const done = isDone || idx < stepIdx;
      const active = !isDone && idx === stepIdx;
      const nextState = done ? "done" : (active ? "active" : "idle");
      if (node.getAttribute("data-step-state") === nextState) return;
      node.setAttribute("data-step-state", nextState);
      node.classList.toggle("is-done", done);
      node.classList.toggle("is-active", active);
      const icoSlot = node.querySelector("[data-upd-step-ico]");
      if (icoSlot) {
        icoSlot.innerHTML = done
          ? I.svg("check", 14)
          : (active ? `<span class="spin-ico">${I.svg("refresh", 13)}</span>` : I.svg("clock", 13));
      }
    });

    const cancelBtn = $("updLaterBtn");
    if (cancelBtn) cancelBtn.classList.toggle("hidden", isApplying || isDone);

    const relBtn = $("updOpenRelBtn");
    if (relBtn) relBtn.disabled = isApplying;

    const ctaBtn = $("updApplyCtaBtn");
    if (ctaBtn) {
      ctaBtn.disabled = isApplying || isDone;
      const nextPhaseTag = isDone ? "done" : "applying";
      if (ctaBtn.getAttribute("data-cta-phase") !== nextPhaseTag) {
        ctaBtn.setAttribute("data-cta-phase", nextPhaseTag);
        ctaBtn.innerHTML = `
          ${isDone ? I.svg("check", 15) : `<span class="spin-ico">${I.svg("refresh", 14)}</span>`}
          <span>${isDone ? "更新完成，正在刷新工作台..." : "正在执行安全热更新..."}</span>
        `;
        if (window.ArkI18n) window.ArkI18n.applyDom(ctaBtn);
      }
    }
    return true;
  }

  function renderUpdateModal() {
    const modal = $("updateModal");
    if (!modal) return;
    if (!updateModalOpen || !updateModalState) {
      modal.classList.add("hidden");
      return;
    }
    modal.classList.remove("hidden");
    ensureUpdateDialogShell(modal);

    // If already mounted in applying/done view, update progress bar & step pills in-place with 0 DOM remounts!
    if ((updateModalState.phase === "applying" || updateModalState.phase === "done") && syncUpdateProgressInPlace()) {
      return;
    }

    const st = updateModalState;
    const info = st.info || {};
    const curVer = `v${String(info.currentVersion || STATE.version || "1.0.0").replace(/^v/i, "")}`;
    const latestVer = `v${String(info.latestVersion || info.latestTag || curVer).replace(/^v/i, "")}`;
    const sizeTxt = formatUpdateBytes(info.assetSize);
    const pubDate = info.publishedAt ? String(info.publishedAt).slice(0, 10) : "";

    let bodyHtml = "";
    let footHtml = "";
    let subText = "连接 GitHub Releases 官方源";

    if (st.phase === "checking") {
      bodyHtml = `
        <div class="upd-state-center">
          <div class="upd-state-orb"><span class="spin-ico">${I.svg("refresh", 22)}</span></div>
          <div class="upd-state-title">正在连接 GitHub 检查新版本...</div>
          <div class="upd-state-desc">正在校验远端版本标签与签名清单，请稍候</div>
        </div>
      `;
      footHtml = `
        <span></span>
        <div class="upd-foot-right">
          <button type="button" class="btn" data-upd-act="close">关闭</button>
        </div>
      `;
    } else if (st.phase === "error") {
      const isApplyErr = st.errorStage === "apply";
      const canRetryApply = isApplyErr && Boolean(info.assetUrl);
      if (isApplyErr) subText = "安全热更新未完成";
      bodyHtml = `
        <div class="upd-state-center">
          <div class="upd-state-orb is-err">${I.svg("alert", 22)}</div>
          <div class="upd-state-title">${isApplyErr ? "自动更新中断，当前运行环境完好无损" : "检查更新失败，请稍后重试"}</div>
          <div class="upd-state-desc selectable">${esc(st.errorMsg || "网络请求异常")}</div>
        </div>
      `;
      footHtml = `
        <button type="button" class="upd-link-btn" data-upd-act="openRelease">${I.svg("github", 14)}<span>查看 GitHub 发行页</span></button>
        <div class="upd-foot-right">
          <button type="button" class="btn" data-upd-act="close">关闭</button>
          ${canRetryApply
            ? `<button type="button" class="btn primary" data-upd-act="apply">${I.svg("refresh", 14)}<span>重试热更新</span></button>`
            : `<button type="button" class="btn primary" data-upd-act="recheck">${I.svg("refresh", 14)}<span>重新检查</span></button>`}
        </div>
      `;
    } else if (st.phase === "upToDate") {
      bodyHtml = `
        <div class="upd-state-center">
          <div class="upd-state-orb is-ok">${I.svg("check", 24)}</div>
          <div class="upd-state-title">当前已是最新正式版</div>
          <div class="upd-meta-row" style="justify-content:center">
            <span class="upd-chip is-green mono">${esc(curVer)}</span>
            ${pubDate ? `<span class="upd-chip mono">${I.svg("clock", 12)}<span>${esc(pubDate)}</span></span>` : ""}
          </div>
          <div class="upd-state-desc">本机运行代码与 GitHub 最新正式发行版完全同步</div>
        </div>
        ${info.releaseNotes ? `
          <div class="upd-notes-wrap">
            <div class="upd-notes-head"><span>本次更新亮点</span><span class="mono">${esc(curVer)}</span></div>
            <div class="upd-notes-body">${renderReleaseNotesCleanHtml(info.releaseNotes)}</div>
          </div>
        ` : ""}
      `;
      footHtml = `
        <button type="button" class="upd-link-btn" data-upd-act="openRelease">${I.svg("github", 14)}<span>查看 GitHub 发行页</span></button>
        <div class="upd-foot-right">
          <button type="button" class="btn" data-upd-act="recheck">${I.svg("refresh", 13)}<span>重新检查</span></button>
          <button type="button" class="btn primary" data-upd-act="close">知道了</button>
        </div>
      `;
    } else {
      const isApplying = st.phase === "applying";
      const isDone = st.phase === "done";
      subText = isDone ? "更新完成，正在刷新工作台..." : (isApplying ? "正在执行安全热更新..." : "发现可用新版本");
      const stepIdx = Number(st.stepIdx || 0);
      const pct = isDone ? 100 : (isApplying ? [18, 46, 74, 92][Math.min(3, Math.max(0, stepIdx))] : 0);
      const stepLabels = [
        "1. 拉取发行资产包",
        "2. SHA-256 签名核验",
        "3. 白名单安全热替换",
        "4. 蓝绿无感热重载"
      ];

      bodyHtml = `
        <div class="upd-hero">
          <div class="upd-ver-track">
            <div class="upd-ver-box">
              <span class="upd-ver-lbl">当前运行版本</span>
              <span class="upd-ver-num mono">${esc(curVer)}</span>
            </div>
            <div class="upd-ver-arrow">${I.svg("chevronRight", 17)}</div>
            <div class="upd-ver-box is-target">
              <span class="upd-ver-lbl">最新正式版本</span>
              <span class="upd-ver-num mono">${esc(latestVer)}</span>
            </div>
          </div>
          <div class="upd-meta-row">
            <span class="upd-chip is-green">${I.svg("shieldCheck", 13)}<span>SHA-256 官方校验保护</span></span>
            <span class="upd-chip is-violet">${I.svg("sparkles", 12)}<span>蓝绿 0ms 无感热切换</span></span>
            ${sizeTxt ? `<span class="upd-chip mono">${esc(sizeTxt)}</span>` : ""}
            ${pubDate ? `<span class="upd-chip mono">${esc(pubDate)}</span>` : ""}
          </div>
        </div>

        <div class="upd-notes-wrap">
          <div class="upd-notes-head">
            <span>本次更新亮点</span>
            <span class="mono">${esc(info.assetName || latestVer)}</span>
          </div>
          <div class="upd-notes-body">${renderReleaseNotesCleanHtml(info.releaseNotes)}</div>
        </div>

        ${(isApplying || isDone) ? `
          <div class="upd-progress-box" id="updProgressBox">
            <div class="upd-prog-bar"><div class="upd-prog-fill" id="updProgFill" style="width:${pct}%"></div></div>
            <div class="upd-steps-grid">
              ${stepLabels.map((lbl, idx) => {
                const done = isDone || idx < stepIdx;
                const active = !isDone && idx === stepIdx;
                const stKey = done ? "done" : (active ? "active" : "idle");
                const cls = done ? "is-done" : (active ? "is-active" : "");
                const ico = done
                  ? I.svg("check", 14)
                  : (active ? `<span class="spin-ico">${I.svg("refresh", 13)}</span>` : I.svg("clock", 13));
                return `<div class="upd-step-item ${cls}" data-upd-step-idx="${idx}" data-step-state="${stKey}"><span data-upd-step-ico>${ico}</span><span>${lbl}</span></div>`;
              }).join("")}
            </div>
          </div>
        ` : `
          <div class="upd-safe-strip" id="updSafeStrip">
            <span class="upd-safe-ico">${I.svg("shieldCheck", 15)}</span>
            <span>本地配置、SQLite 审计记录与加密保险箱 100% 原地保留，异常自动回滚</span>
          </div>
        `}
      `;

      footHtml = `
        <button type="button" class="upd-link-btn" id="updOpenRelBtn" data-upd-act="openRelease" ${isApplying ? "disabled" : ""}>
          ${I.svg("github", 14)}<span>查看 GitHub 发行页</span>
        </button>
        <div class="upd-foot-right">
          <button type="button" class="btn ${(isApplying || isDone) ? "hidden" : ""}" id="updLaterBtn" data-upd-act="close">稍后再说</button>
          <button type="button" class="upd-cta-btn" id="updApplyCtaBtn" data-cta-phase="${st.phase}" data-upd-act="apply" ${(isApplying || isDone) ? "disabled" : ""}>
            ${isDone ? I.svg("check", 15) : (isApplying ? `<span class="spin-ico">${I.svg("refresh", 14)}</span>` : I.svg("download", 15))}
            <span>${isDone ? "更新完成，正在刷新工作台..." : (isApplying ? "正在执行安全热更新..." : "立即无感热更新")}</span>
          </button>
        </div>
      `;
    }

    const subEl = $("updSubText");
    if (subEl) subEl.textContent = subText;
    const closeBtn = $("updCloseTopBtn");
    if (closeBtn) closeBtn.classList.toggle("hidden", updateModalBusy);
    const bodySlot = $("updBodySlot");
    if (bodySlot) bodySlot.innerHTML = bodyHtml;
    const footSlot = $("updFootSlot");
    if (footSlot) footSlot.innerHTML = footHtml;
    if (window.ArkI18n) window.ArkI18n.applyDom(modal);
  }

  async function openAndCheckUpdateModal(force = true) {
    updateModalOpen = true;
    updateModalBusy = false;
    updateModalState = { phase: "checking", info: { currentVersion: STATE.version || "1.0.0" } };
    renderUpdateModal();

    const info = await apiReq(`/api/studio/update/check${force ? "?force=1" : ""}`, "GET");
    if (!updateModalOpen) return;
    if (!info?.ok) {
      updateModalState = {
        phase: "error",
        errorStage: "check",
        info: info || { currentVersion: STATE.version || "1.0.0" },
        errorMsg: info?.error || "检查更新失败，请稍后重试"
      };
      renderUpdateModal();
      return;
    }
    const dot = $("updateDot");
    if (dot) dot.classList.toggle("hidden", !info.hasUpdate);
    updateModalState = {
      phase: info.hasUpdate ? "available" : "upToDate",
      info,
      stepIdx: 0
    };
    renderUpdateModal();
  }

  async function runStudioHotUpdateFromModal() {
    const info = updateModalState?.info;
    if (!info || updateModalBusy) return;
    updateModalBusy = true;
    updateModalState = { phase: "applying", info, stepIdx: 0 };
    renderUpdateModal();

    const stepTimer1 = setTimeout(() => {
      if (updateModalBusy && updateModalState?.phase === "applying") {
        updateModalState.stepIdx = 1;
        renderUpdateModal();
      }
    }, 550);
    const stepTimer2 = setTimeout(() => {
      if (updateModalBusy && updateModalState?.phase === "applying") {
        updateModalState.stepIdx = 2;
        renderUpdateModal();
      }
    }, 1250);
    const stepTimer3 = setTimeout(() => {
      if (updateModalBusy && updateModalState?.phase === "applying") {
        updateModalState.stepIdx = 3;
        renderUpdateModal();
      }
    }, 1950);

    try {
      const res = await apiReq("/api/studio/update/apply", "POST", {
        assetUrl: info.assetUrl,
        assetName: info.assetName,
        checksumUrl: info.checksumUrl
      });
      clearTimeout(stepTimer1);
      clearTimeout(stepTimer2);
      clearTimeout(stepTimer3);

      if (res?.ok) {
        const dot = $("updateDot");
        if (dot) dot.classList.add("hidden");
        updateModalState = { phase: "done", info, stepIdx: 4 };
        renderUpdateModal();
        setTimeout(() => {
          updateModalBusy = false;
          window.location.reload();
        }, 1050);
      } else {
        updateModalBusy = false;
        updateModalState = {
          phase: "error",
          errorStage: "apply",
          info,
          errorMsg: res?.error || "自动更新失败"
        };
        renderUpdateModal();
      }
    } catch (err) {
      clearTimeout(stepTimer1);
      clearTimeout(stepTimer2);
      clearTimeout(stepTimer3);
      updateModalBusy = false;
      updateModalState = {
        phase: "error",
        errorStage: "apply",
        info,
        errorMsg: String(err?.message || err || "自动更新失败")
      };
      renderUpdateModal();
    }
  }

  Theme.init();
  mountStaticIcons();
  initNativeWindowChrome();
  syncThemeButtons();
  if (window.ArkI18n) {
    window.ArkI18n.onChange(() => {
      // Force overview skeleton labels to refresh cleanly on locale switch
      const ovRoot = document.getElementById("arkOverviewRoot");
      if (ovRoot && activeTab === "overview") ovRoot.remove();
      render();
    });
  }
  loadBootstrap();
  connectSse();
  setInterval(() => {
    if (document.visibilityState !== "hidden" && activeTab === "overview") {
      syncLiveSnapshot();
    }
  }, 4500);
})();
