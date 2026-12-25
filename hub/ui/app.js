(function () {
  "use strict";

  let STATE = null;
  let LIVE = null;
  let HEALTH = null;
  let PERM_DATA = null;
  let LAST_SCANNED_MCP = [];

  let activeTab = "live";
  let subState = {
    liveRight: "channels",
    health: "core",
    security: "endpoints"
  };
  let selectedClientId = "";
  let LANG = "zh";
  let THEME = "system";

  let currentEs = null;
  let sseConnected = false;
  let sseReconnectTimer = null;
  let sseBackoffMs = 1500;
  let liveRefreshTimer = null;
  let confirmResolver = null;

  const CLIENT_STYLES = {
    gemini: { label: "Gemini", short: "G" },
    muse:   { label: "Meta Muse", short: "M" },
    cue:    { label: "Manus Cue", short: "C" },
    dot:    { label: "ChatGPT Dot", short: "D" },
    xuexue: { label: "雪雪", short: "雪" },
    today:  { label: "Today", short: "T" },
    legacy: { label: "SecretPath", short: "L" },
    stdio:  { label: "Local Stdio", short: "S" },
    local:  { label: "Local Hub", short: "H" }
  };

  const TAB_TITLES = {
    zh: { live: "实时总览", health: "健康与工具", security: "安全与访问", audit: "审计与性能" },
    en: { live: "Live Overview", health: "Health & Tools", security: "Security & Access", audit: "Audit & Metrics" }
  };

  const I18N = {
    zh: {
      navConsole: "工作区",
      tabLive: "实时总览",
      tabHealth: "健康与工具",
      tabSecurity: "安全与访问",
      tabAudit: "审计与性能",
      popoutBtn: "独立小窗",
      refreshBtn: "刷新",
      kpiInFlight: "此刻执行中",
      kpiClients: "控制通道",
      kpiTasks: "派活任务",
      kpiHealth: "功能就绪度",
      radarTitle: "实时执行雷达",
      recentLiveTitle: "最近实时动态",
      recentLiveHint: "按调用方实时追踪",
      thTime: "时间",
      thClient: "控制方",
      thTool: "工具",
      thSummary: "动作摘要",
      thStatus: "状态",
      thDuration: "耗时",
      segLiveChannels: "控制通道与锁",
      segLiveTasks: "异步任务流",
      releaseLocksBtn: "释放全部锁",
      refreshTasksBtn: "刷新任务",
      locksSectionTitle: "独占资源锁",
      segHealthCore: "子系统与 8 大工具组",
      segHealthExt: "多智能体与外部 MCP",
      subsystemsTitle: "子系统与依赖体检",
      recheckBtn: "重新体检",
      toolGroupsMatrixTitle: "8 大工具组",
      enableAllGroupsBtn: "全部开启",
      agentsTitle: "本机可插拔多智能体",
      agentsHint: "仅开启的 CLI 可被派活",
      mcpHubTitle: "外部 MCP 聚合",
      scanMcp: "扫描本机 IDE",
      presetLabel: "快捷预设：",
      segSecEndpoints: "端点与 OAuth",
      segSecPolicy: "安全策略与根目录",
      segSecPerms: "多端权限中心",
      segSecCheckpoints: "回滚检查点",
      endpointsTitle: "MCP 接入端点与穿透",
      secretPathCaption: "快速直连链接（SecretPath）",
      oauthUrlCaption: "OAuth 2.1 标准端点",
      copyBtn: "复制",
      rotateBtn: "换锁",
      authModeLabel: "HTTP 鉴权模式",
      authModeDesc: "SecretPath 直连 / OAuth 2.1 / 双模并行",
      tunnelModeLabel: "穿透模式",
      tunnelModeDesc: "修改后需重启守护进程生效",
      autoOpenLabel: "桌面自动弹出时机",
      autoOpenDesc: "每次启动最多自动弹 1 次，不叠开窗口",
      winModeLabel: "窗口形态",
      winModeDesc: "独立小窗使用无地址栏 App 窗口",
      oauthCardTitle: "OAuth 2.1 一次性门禁",
      oauthOffTitle: "OAuth 2.1 当前未启用",
      oauthOffDesc: "当前使用 SecretPath 快速直连模式。需要 PIN 审批时可一键切换。",
      switchOauthBtn: "切换为 OAuth 2.1",
      pinCaption: "一次性授权 PIN",
      rotatePinBtn: "换新",
      activeTokensLabel: "已签发 Token",
      revokeAllBtn: "吊销全部",
      secTitle: "实时安全策略",
      rootsTitle: "授权工作区白名单",
      allowAllLabel: "允许任意路径",
      pickFolderBtn: "选目录",
      addBtn: "添加",
      permCenterTitle: "客户端通道",
      permDetailTitle: "客户端精细权限",
      checkpointsTitle: "改码 Checkpoints（一键回滚）",
      checkpointsHint: "仅在写入或批量编辑文件前自动创建",
      auditCallsLabel: "统计调用",
      auditOkRateLabel: "成功率",
      auditErrLabel: "错误 / 拦截",
      auditP95Label: "最高 P95",
      onlyErrLabel: "仅看报错",
      auditTitle: "工具调用审计日志（已脱敏）",
      metricsTitle: "工具耗时与错误率排行"
    },
    en: {
      navConsole: "Workspace",
      tabLive: "Live Overview",
      tabHealth: "Health & Tools",
      tabSecurity: "Security & Access",
      tabAudit: "Audit & Metrics",
      popoutBtn: "Popout Window",
      refreshBtn: "Refresh",
      kpiInFlight: "In Flight",
      kpiClients: "Channels",
      kpiTasks: "Tasks",
      kpiHealth: "Readiness",
      radarTitle: "Live Execution Radar",
      recentLiveTitle: "Recent Live Activity",
      recentLiveHint: "Real-time per caller",
      thTime: "Time",
      thClient: "Client",
      thTool: "Tool",
      thSummary: "Summary",
      thStatus: "Status",
      thDuration: "Time",
      segLiveChannels: "Channels & Locks",
      segLiveTasks: "Async Tasks",
      releaseLocksBtn: "Release Locks",
      refreshTasksBtn: "Refresh",
      locksSectionTitle: "Exclusive Locks",
      segHealthCore: "Subsystems & 8 Groups",
      segHealthExt: "Agents & External MCP",
      subsystemsTitle: "Subsystems Health",
      recheckBtn: "Re-check",
      toolGroupsMatrixTitle: "8 Tool Groups",
      enableAllGroupsBtn: "Enable All",
      agentsTitle: "Local Pluggable Agents",
      agentsHint: "Only enabled CLIs can be dispatched",
      mcpHubTitle: "External MCP Hub",
      scanMcp: "Scan Local IDEs",
      presetLabel: "Presets:",
      segSecEndpoints: "Endpoints & OAuth",
      segSecPolicy: "Policy & Roots",
      segSecPerms: "Client Permissions",
      segSecCheckpoints: "Checkpoints",
      endpointsTitle: "MCP Endpoints & Tunnel",
      secretPathCaption: "Direct Link (SecretPath)",
      oauthUrlCaption: "OAuth 2.1 Endpoint",
      copyBtn: "Copy",
      rotateBtn: "Rotate",
      authModeLabel: "HTTP Auth Mode",
      authModeDesc: "SecretPath / OAuth 2.1 / Dual",
      tunnelModeLabel: "Tunnel Mode",
      tunnelModeDesc: "Restart daemon to apply",
      autoOpenLabel: "Auto-Open Trigger",
      autoOpenDesc: "Opens at most once per start",
      winModeLabel: "Window Mode",
      winModeDesc: "Frameless desktop window or browser tab",
      oauthCardTitle: "OAuth 2.1 Gate",
      oauthOffTitle: "OAuth 2.1 Disabled",
      oauthOffDesc: "Currently using direct SecretPath. Switch to enable PIN approval.",
      switchOauthBtn: "Switch to OAuth 2.1",
      pinCaption: "One-Time Approval PIN",
      rotatePinBtn: "Rotate",
      activeTokensLabel: "Issued Tokens",
      revokeAllBtn: "Revoke All",
      secTitle: "Live Security Policy",
      rootsTitle: "Allowed Workspace Roots",
      allowAllLabel: "Allow All Paths",
      pickFolderBtn: "Browse",
      addBtn: "Add",
      permCenterTitle: "Client Channels",
      permDetailTitle: "Client Permission Editor",
      checkpointsTitle: "Edit Checkpoints (Rollback)",
      checkpointsHint: "Created automatically before edits",
      auditCallsLabel: "Total Calls",
      auditOkRateLabel: "Success Rate",
      auditErrLabel: "Err / Blocked",
      auditP95Label: "Max P95",
      onlyErrLabel: "Errors Only",
      auditTitle: "Tool Audit Log (Redacted)",
      metricsTitle: "Tool Latency & Error Ranking"
    }
  };

  function $(id) { return document.getElementById(id); }

  function clientMeta(id) {
    const key = String(id || "local").toLowerCase();
    return CLIENT_STYLES[key] || {
      label: id || "Unknown",
      short: String(id || "?").slice(0, 1).toUpperCase()
    };
  }

  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtMs(ms) {
    const n = Number(ms) || 0;
    if (n < 1000) return n + "ms";
    if (n < 60000) return (n / 1000).toFixed(1) + "s";
    const m = Math.floor(n / 60000);
    const s = Math.floor((n % 60000) / 1000);
    return m + "m " + s + "s";
  }

  function fmtAgo(iso) {
    if (!iso) return LANG === "en" ? "Never" : "从未活跃";
    const diff = Math.max(0, Date.now() - Date.parse(iso));
    if (diff < 5000) return LANG === "en" ? "Just now" : "刚刚";
    if (diff < 60000) return Math.floor(diff / 1000) + (LANG === "en" ? "s ago" : "秒前");
    if (diff < 3600000) return Math.floor(diff / 60000) + (LANG === "en" ? "m ago" : "分钟前");
    return iso.replace("T", " ").slice(5, 19);
  }

  function toast(msg) {
    const el = $("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(window._hubToastTimer);
    window._hubToastTimer = setTimeout(() => el.classList.remove("show"), 2400);
  }

  function askConfirm(message, title = "确认操作") {
    return new Promise((resolve) => {
      confirmResolver = resolve;
      $("confirmTitle").textContent = title;
      $("confirmMessage").textContent = message;
      $("confirmDialog").hidden = false;
      $("confirmOkBtn").focus();
    });
  }

  function closeConfirm(result) {
    $("confirmDialog").hidden = true;
    const fn = confirmResolver;
    confirmResolver = null;
    if (fn) fn(Boolean(result));
  }

  $("confirmCancelBtn").onclick = () => closeConfirm(false);
  $("confirmOkBtn").onclick = () => closeConfirm(true);
  $("confirmDialog").onclick = (e) => {
    if (e.target === $("confirmDialog")) closeConfirm(false);
  };

  /* ==================== THEME & I18N ==================== */
  function applyTheme(mode) {
    THEME = ["system", "light", "dark"].includes(mode) ? mode : "system";
    if (THEME === "system") {
      document.documentElement.removeAttribute("data-theme");
    } else {
      document.documentElement.setAttribute("data-theme", THEME);
    }
    try { localStorage.setItem("hub_theme", THEME); } catch {}
    updateThemeBtnLabel();
  }

  function updateThemeBtnLabel() {
    const labels = LANG === "en"
      ? { system: "Auto", light: "Light", dark: "Dark" }
      : { system: "跟随系统", light: "浅色", dark: "深色" };
    $("themeBtn").textContent = labels[THEME] || labels.system;
  }

  function applyI18n() {
    const dict = I18N[LANG] || I18N.zh;
    document.querySelectorAll("[data-i18n]").forEach((el) => {
      const k = el.getAttribute("data-i18n");
      if (dict[k]) el.textContent = dict[k];
    });
    $("topPageTitle").textContent = (TAB_TITLES[LANG] || TAB_TITLES.zh)[activeTab] || activeTab;
    updateThemeBtnLabel();
  }

  /* ==================== API & CSRF GUARD ==================== */
  function maybeReloadOnStaleCsrf(status) {
    if (status !== 403) return false;
    try {
      const last = Number(sessionStorage.getItem("hub_csrf_reload_ts") || 0);
      if (Date.now() - last > 3000) {
        sessionStorage.setItem("hub_csrf_reload_ts", String(Date.now()));
        location.reload();
        return true;
      }
    } catch {}
    return false;
  }

  async function apiGet(p) {
    const r = await fetch(p, { headers: { "X-CSRF-Token": CSRF } });
    if (maybeReloadOnStaleCsrf(r.status)) return {};
    return r.json();
  }

  async function apiPost(p, body = {}) {
    const r = await fetch(p, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": CSRF },
      body: JSON.stringify(body)
    });
    if (maybeReloadOnStaleCsrf(r.status)) return { ok: false, reloaded: true };
    return r.json();
  }

  function copyText(txt) {
    if (!txt || txt === "-") return;
    navigator.clipboard?.writeText(txt).then(() => toast("已复制到剪贴板")).catch(() => toast(txt));
  }

  /* ==================== TAB & SUB-VIEW SWITCHING ==================== */
  function switchTab(id) {
    if (!["live", "health", "security", "audit"].includes(id)) return;
    activeTab = id;
    document.querySelectorAll(".nav-item").forEach((b) => {
      const on = b.getAttribute("data-tab") === id;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    document.querySelectorAll(".tab-pane").forEach((p) => {
      p.classList.toggle("active", p.id === "tab-" + id);
    });
    $("topPageTitle").textContent = (TAB_TITLES[LANG] || TAB_TITLES.zh)[id] || id;
    $("segHealth").hidden = id !== "health";
    $("segSecurity").hidden = id !== "security";

    if (id === "live") refreshLive();
    if (id === "health") { refreshHealth(); refreshMcpHub(); }
    if (id === "security") {
      if (subState.security === "permissions") refreshClientPermissions();
      if (subState.security === "checkpoints") refreshCheckpoints();
    }
    if (id === "audit") { refreshMetrics(); refreshAudit(); }
  }

  function switchSubTab(group, val) {
    subState[group] = val;
    if (group === "liveRight") {
      $("segLiveRight").querySelectorAll(".seg-btn").forEach((b) => {
        b.classList.toggle("active", b.getAttribute("data-subtab") === "liveRight:" + val);
      });
      $("liveRightChannels").hidden = val !== "channels";
      $("liveRightTasks").hidden = val !== "tasks";
      $("releaseAllLocksBtn").hidden = val !== "channels";
      $("refreshTasksBtn").hidden = val !== "tasks";
      return;
    }
    if (group === "health") {
      $("segHealth").querySelectorAll(".seg-btn").forEach((b) => {
        b.classList.toggle("active", b.getAttribute("data-subtab") === "health:" + val);
      });
      $("sub-health-core").classList.toggle("active", val === "core");
      $("sub-health-ext").classList.toggle("active", val === "ext");
      if (val === "ext") refreshMcpHub();
      return;
    }
    if (group === "security") {
      $("segSecurity").querySelectorAll(".seg-btn").forEach((b) => {
        b.classList.toggle("active", b.getAttribute("data-subtab") === "security:" + val);
      });
      $("sub-security-endpoints").classList.toggle("active", val === "endpoints");
      $("sub-security-policy").classList.toggle("active", val === "policy");
      $("permissionCenterCard").classList.toggle("active", val === "permissions");
      $("sub-security-checkpoints").classList.toggle("active", val === "checkpoints");
      if (val === "permissions") refreshClientPermissions();
      if (val === "checkpoints") refreshCheckpoints();
    }
  }

  document.querySelectorAll(".nav-item").forEach((btn) => {
    btn.onclick = () => switchTab(btn.getAttribute("data-tab"));
  });

  document.querySelectorAll("[data-subtab]").forEach((btn) => {
    btn.onclick = () => {
      const [group, val] = String(btn.getAttribute("data-subtab") || "").split(":");
      if (group && val) switchSubTab(group, val);
    };
  });

  /* ==================== TAB 1: LIVE RENDERING ==================== */
  async function refreshLive() {
    try {
      const lv = await apiGet("/api/live");
      if (!lv || typeof lv !== "object") return;
      LIVE = lv;
      renderLive(lv);
    } catch {}
  }

  function renderLive(lv) {
    const inFlight = lv.inFlight || [];
    const clients = lv.clients || [];
    const tasks = lv.tasks || [];
    const runningTasks = tasks.filter((t) => t.status === "running");
    const activeClients = clients.filter((c) => c.status === "busy" || c.status === "online");

    $("badgeLive").textContent = String(inFlight.length + runningTasks.length);
    $("kpiInFlightVal").textContent = String(inFlight.length);
    $("kpiInFlightSub").textContent = inFlight.length
      ? (clientMeta(inFlight[0].clientId).label + " · " + inFlight[0].toolName)
      : "空闲待命中";
    $("kpiFlightDot").className = "dot " + (inFlight.length ? "busy" : "off");

    $("kpiClientsVal").textContent = String(clients.length);
    $("kpiClientsTag").textContent = activeClients.length + " 活跃";
    $("kpiClientsTag").className = "pill-tag " + (activeClients.length ? "ok" : "off");
    $("kpiClientsSub").textContent = activeClients.length
      ? activeClients.map((c) => clientMeta(c.id).label).join(", ")
      : ("共 " + clients.length + " 条通道");

    $("kpiTasksVal").textContent = String(runningTasks.length);
    $("kpiTasksTag").textContent = runningTasks.length ? (runningTasks.length + " 运行中") : ("共 " + tasks.length + " 条");
    $("kpiTasksTag").className = "pill-tag " + (runningTasks.length ? "busy" : "off");
    $("kpiTasksSub").textContent = runningTasks.length
      ? (clientMeta(runningTasks[0].requestedBy).label + " → " + runningTasks[0].target)
      : "暂无运行任务";

    const qBtn = $("quickPauseBtn");
    qBtn.classList.toggle("active", Boolean(lv.pauseWrites));
    qBtn.textContent = lv.pauseWrites ? "已熔断写入 · 恢复" : "暂停远程写入";

    $("liveUpdatedAt").textContent = "运行 " + fmtMs((lv.uptimeSec || 0) * 1000);
    $("radarProfileTag").textContent = lv.securityProfile || "-";
    $("radarDot").className = "dot " + (inFlight.length ? "busy" : "ok");

    // In-flight execution radar
    const box = $("inFlightBox");
    if (!inFlight.length) {
      box.innerHTML = '<div class="radar-idle"><span>当前所有通道空闲待命 — 客户端调用工具时将实时展示执行进度</span><span class="pill-tag ok">就绪</span></div>';
    } else {
      box.innerHTML = inFlight.map((c) => {
        const cm = clientMeta(c.clientId);
        return '<div class="radar-call">' +
          '<div class="row-main">' +
            '<div class="row-title">' +
              '<span class="avatar">' + esc(cm.short) + '</span>' +
              '<span>' + esc(cm.label) + '</span>' +
              '<span class="pill-tag busy mono">' + esc(c.toolName) + '</span>' +
            '</div>' +
            '<div class="row-sub mono">' + esc(c.argsSummary || "executing...") + '</div>' +
          '</div>' +
          '<span class="mono num pill-tag busy">' + fmtMs(c.elapsedMs) + '</span>' +
        '</div>';
      }).join("");
    }

    // Clients list
    const cg = $("liveClientsGrid");
    if (!clients.length) {
      cg.innerHTML = '<div class="empty-box"><div class="empty-title">暂无活跃控制通道</div><div class="empty-sub">客户端发起首次连接后将自动出现在此列表。</div></div>';
    } else {
      cg.innerHTML = clients.map((c) => {
        const cm = clientMeta(c.id);
        const stLabel = c.status === "busy" ? "执行中" : (c.status === "online" ? "在线" : (c.status === "idle" ? "近期" : "待命"));
        const stClass = c.status === "busy" ? "busy" : (c.status === "online" ? "ok" : "off");
        const perm = [c.securityProfile, c.readOnlyMode ? "只读" : "", c.disableShell ? "禁Shell" : "", c.pauseWrites ? "423" : ""].filter(Boolean).join(" · ");
        const toolLine = c.currentTool
          ? ("正在调用 " + c.currentTool)
          : (c.lastTool ? ("最近 " + c.lastTool) : "等待调用");
        return '<div class="list-row">' +
          '<div class="row-main">' +
            '<div class="row-title">' +
              '<span class="avatar">' + esc(cm.short) + '</span>' +
              '<span class="row-title-text">' + esc(cm.label) + '</span>' +
              '<span class="mono panel-hint">' + esc(c.id) + '</span>' +
            '</div>' +
            '<div class="row-sub mono">' + esc(toolLine) + ' · ' + esc(fmtAgo(c.lastSeenAt)) + ' · ' + c.totalCalls + '次 · ' + esc(perm || "power") + '</div>' +
          '</div>' +
          '<span class="pill-tag ' + stClass + '">' + stLabel + '</span>' +
        '</div>';
      }).join("");
    }

    // Active locks
    const locks = lv.activeLocks || {};
    const lockKeys = Object.keys(locks);
    const lb = $("liveLocksBox");
    if (!lockKeys.length) {
      lb.innerHTML = '<div class="list-row"><span class="panel-hint">当前无独占桌面或浏览器资源锁</span></div>';
    } else {
      lb.innerHTML = lockKeys.map((slot) => {
        const lk = locks[slot];
        const cm = clientMeta(lk.owner);
        return '<div class="list-row">' +
          '<div class="row-main">' +
            '<div class="row-title mono">' + esc(slot) + ' → ' + esc(cm.label) + '</div>' +
            '<div class="row-sub">' + esc(lk.tool) + ' · ' + (lk.inFlight ? "执行中" : (lk.remainingSec + "s 冷却")) + '</div>' +
          '</div>' +
          '<button class="btn btn-danger-subtle btn-xs" type="button" data-action="release-lock" data-val="' + encodeURIComponent(slot) + '">释放</button>' +
        '</div>';
      }).join("");
    }

    // Tasks board
    const tb = $("tasksBoardBox");
    if (!tasks.length) {
      tb.innerHTML = '<div class="empty-box"><div class="empty-title">暂无后台派活记录</div><div class="empty-sub">调用 dispatch_agent 或异步命令后会在此显示调度流。</div></div>';
    } else {
      tb.innerHTML = tasks.slice(0, 16).map((t) => {
        const from = clientMeta(t.requestedBy);
        const stCls = t.status === "running" ? "busy" : (t.status === "done" || t.status === "completed" ? "ok" : (t.status === "cancelled" ? "warn" : "err"));
        const stTxt = t.status === "running" ? "运行中" : (t.status === "done" || t.status === "completed" ? "已完成" : (t.status === "cancelled" ? "已终止" : t.status));
        const tail = (t.stderrTail || t.stdoutTail || "").trim();
        return '<div class="task-item ' + (t.status === "running" ? "running" : "") + '">' +
          '<div class="row-head">' +
            '<div class="inline-actions">' +
              '<span class="pill-tag off">' + esc(from.label) + '</span>' +
              '<span class="panel-hint">→</span>' +
              '<span class="pill-tag ok mono">' + esc(t.target) + '</span>' +
              '<span class="pill-tag ' + stCls + '">' + esc(stTxt) + '</span>' +
            '</div>' +
            '<div class="inline-actions">' +
              '<span class="mono num panel-hint">' + fmtMs(t.elapsedMs) + (t.pid ? (" · PID " + t.pid) : "") + '</span>' +
              (t.status === "running" ? ('<button class="btn btn-danger-subtle btn-xs" type="button" data-action="cancel-task" data-val="' + encodeURIComponent(t.id) + '">终止</button>') : '') +
            '</div>' +
          '</div>' +
          '<div class="row-sub-wrap mono">' + esc(t.label) + '</div>' +
          (tail ? ('<details><summary class="panel-hint">输出尾部</summary><div class="task-log mono">' + esc(tail) + '</div></details>') : '') +
        '</div>';
      }).join("");
    }

    // Recent activity table
    const recent = lv.recentActivity || [];
    $("recentCountHint").textContent = String(recent.length);
    $("recentActivityBody").innerHTML = recent.slice(0, 25).map((r) => {
      const cm = clientMeta(r.clientId);
      const summary = r.argsSummary || "-";
      return '<tr>' +
        '<td class="mono num cell-time">' + esc((r.ts || "").replace("T", " ").slice(11, 19)) + '</td>' +
        '<td><span class="pill-tag off" title="' + esc(cm.label) + '">' + esc(cm.label) + '</span></td>' +
        '<td class="mono cell-tool" title="' + esc(r.toolName) + '">' + esc(r.toolName) + '</td>' +
        '<td class="mono cell-summary" title="' + esc(summary) + '">' + esc(summary) + '</td>' +
        '<td>' + (r.ok ? '<span class="pill-tag ok">OK</span>' : '<span class="pill-tag err">ERR</span>') + '</td>' +
        '<td class="mono num num-col">' + fmtMs(r.durationMs) + '</td>' +
      '</tr>';
    }).join("") || '<tr><td colspan="6" class="panel-hint">本次启动后暂无调用记录（历史记录在「审计与性能」查看）</td></tr>';
  }

  /* ==================== TAB 2: HEALTH & TOOLS ==================== */
  async function refreshHealth() {
    try {
      const h = await apiGet("/api/health-matrix");
      if (!h || typeof h !== "object") return;
      HEALTH = h;
      renderHealth(h);
    } catch {}
  }

  function renderHealth(h) {
    const sum = h.summary || {};
    $("badgeHealth").textContent = (sum.loadedTools || 0) + "/" + (sum.totalTools || 0);
    $("kpiHealthVal").textContent = (sum.loadedTools || 0) + "/" + (sum.totalTools || 0);
    $("kpiHealthTag").textContent = sum.warnSubsystems ? (sum.warnSubsystems + " 提醒") : "全部就绪";
    $("kpiHealthTag").className = "pill-tag " + (sum.warnSubsystems ? "warn" : "ok");
    $("kpiHealthSub").textContent = "子系统 " + (sum.okSubsystems || 0) + "/" + (sum.totalSubsystems || 0) + " 正常";

    $("subsystemsGrid").innerHTML = (h.subsystems || []).map((s) => {
      const tagTxt = s.status === "ok" ? "正常" : (s.status === "warn" ? "需检查" : (s.status === "err" ? "异常" : "待机"));
      return '<div class="list-row-col">' +
        '<div class="row-head">' +
          '<span class="row-title">' + esc(s.name) + '</span>' +
          '<span class="pill-tag ' + esc(s.status) + '">' + tagTxt + '</span>' +
        '</div>' +
        '<div class="row-sub-wrap mono">' + esc(s.detail || "-") + '</div>' +
        '<div class="row-sub-wrap">' + esc(s.reason || "") + '</div>' +
      '</div>';
    }).join("") || '<div class="empty-box"><div class="empty-title">暂无子系统体检数据</div></div>';

    $("toolGroupsSummary").textContent = "已加载 " + (sum.loadedTools || 0) + " / " + (sum.totalTools || 0);
    $("toolGroupsMatrix").innerHTML = (h.groups || []).map((g) => {
      const stTxt = g.status === "ok" ? "已加载" : (g.status === "warn" ? "策略受限" : "未加载");
      return '<div class="list-row-col">' +
        '<div class="row-head">' +
          '<div class="row-title">' +
            '<span>' + esc(g.label) + '</span>' +
            '<span class="mono panel-hint">(' + g.toolCount + ')</span>' +
            '<span class="pill-tag ' + esc(g.status) + '">' + stTxt + '</span>' +
            '<span class="mono panel-hint">' + esc(g.id) + '</span>' +
          '</div>' +
          '<label class="switch"><input type="checkbox" data-action="toggle-tool-group" data-val="' + encodeURIComponent(g.id) + '" ' + (g.enabled ? "checked" : "") + '><span class="slider"></span></label>' +
        '</div>' +
        (g.reason ? ('<div class="row-sub-wrap">' + esc(g.reason) + '</div>') : '') +
        '<div class="tool-chips">' + (g.tools || []).map((t) => '<span class="tool-chip mono">' + esc(t) + '</span>').join("") + '</div>' +
      '</div>';
    }).join("");
  }

  async function refreshMcpHub() {
    try {
      const res = await apiGet("/api/mcp-hub");
      const list = res.servers || [];
      $("mcpHubList").innerHTML = list.length
        ? list.map((srv) => {
            const isHttp = srv.transport === "streamable-http" || (Boolean(srv.url) && !srv.command);
            const transportTag = isHttp ? '<span class="pill-tag busy mono">HTTP</span>' : '<span class="pill-tag off mono">STDIO</span>';
            const endpointText = isHttp
              ? String(srv.url || "-")
              : (String(srv.command || "") + " " + (srv.args || []).join(" ")).trim();
            const statusCls = srv.connected ? "ok" : (srv.circuitOpen ? "err" : (srv.enabled ? "off" : "warn"));
            const statusTxt = srv.connected
              ? ("connected · " + srv.toolCount)
              : (srv.circuitOpen ? "circuit open" : (srv.enabled ? (srv.mode || "idle") : "disabled"));
            return '<div class="list-row">' +
              '<div class="row-main">' +
                '<div class="row-title">' +
                  '<span class="row-title-text">' + esc(srv.id) + '</span>' +
                  transportTag +
                  '<span class="pill-tag ' + statusCls + '">' + esc(statusTxt) + '</span>' +
                '</div>' +
                '<div class="row-sub mono">' + esc(endpointText || "-") + '</div>' +
              '</div>' +
              '<div class="row-end">' +
                '<button class="btn btn-pill btn-xs" type="button" data-action="mcp-toggle" data-val="' + encodeURIComponent(srv.id) + '">' + (srv.enabled ? "关" : "开") + '</button>' +
                '<button class="btn btn-pill btn-xs" type="button" data-action="mcp-reconnect" data-val="' + encodeURIComponent(srv.id) + '">重连</button>' +
                '<button class="btn btn-danger-subtle btn-xs" type="button" data-action="mcp-remove" data-val="' + encodeURIComponent(srv.id) + '">×</button>' +
              '</div>' +
            '</div>';
          }).join("")
        : '<div class="empty-box"><div class="empty-title">未配置外部 MCP 服务</div><div class="empty-sub">支持 streamable-http URL 或 stdio 命令，可点「扫描本机 IDE」自动发现。</div></div>';
    } catch {}
  }

  /* ==================== TAB 3: SECURITY & PERMISSIONS ==================== */
  async function refreshCheckpoints() {
    try {
      const res = await apiGet("/api/checkpoints?limit=20");
      const list = res.checkpoints || [];
      $("cpList").innerHTML = list.length
        ? list.map((cp) =>
            '<div class="list-row">' +
              '<div class="row-main">' +
                '<div class="row-title mono">' + esc(cp.id) + '</div>' +
                '<div class="row-sub">' + esc(cp.tool) + ' · ' + (cp.files?.length || 0) + ' file(s) · ' + esc((cp.ts || "").replace("T", " ").slice(0, 19)) + '</div>' +
              '</div>' +
              '<button class="btn btn-danger-subtle btn-xs" type="button" data-action="restore-cp" data-val="' + encodeURIComponent(cp.id) + '">回滚</button>' +
            '</div>'
          ).join("")
        : '<div class="empty-box"><div class="empty-title">暂无 Checkpoints 记录</div><div class="empty-sub">执行文件写入或批量编辑前会自动留存回滚检查点。</div></div>';
    } catch {}
  }

  async function refreshClientPermissions() {
    try {
      const res = await apiGet("/api/clients/permissions");
      if (!res || typeof res !== "object") return;
      PERM_DATA = res;
      renderPermissionCenter(res);
    } catch {}
  }

  function renderPermissionCenter(res) {
    const masterEl = $("clientMasterList");
    const detailEl = $("clientPermsBox");
    if (!masterEl || !detailEl) return;

    const list = res?.clients || [];
    $("permClientCount").textContent = String(list.length);

    if (!list.length) {
      selectedClientId = "";
      $("permDetailTitle").textContent = LANG === "en" ? "Client Permission Editor" : "客户端精细权限";
      $("permDetailSub").textContent = "暂无已配置通道";
      masterEl.innerHTML = '<div class="empty-box"><div class="empty-title">未配置多端通道</div><div class="empty-sub">点击右上角「+ 新增」为不同 AI 分配独立路径与权限。</div></div>';
      detailEl.innerHTML = '<div class="empty-box"><div class="empty-title">未选中客户端</div><div class="empty-sub">在 config.json 的 clientPaths 或左侧新增通道后，可在此配置权限档位、工具组裁剪与目录沙箱。</div></div>';
      return;
    }

    if (!selectedClientId || !list.some((c) => c.id === selectedClientId)) {
      selectedClientId = list[0].id;
    }

    masterEl.innerHTML = list.map((c) => {
      const cm = clientMeta(c.id);
      const isSel = c.id === selectedClientId;
      return '<div class="list-row is-clickable ' + (isSel ? "is-selected" : "") + '" data-action="select-perm-client" data-val="' + encodeURIComponent(c.id) + '">' +
        '<div class="row-main">' +
          '<div class="row-title">' +
            '<span class="avatar">' + esc(cm.short) + '</span>' +
            '<span class="row-title-text">' + esc(cm.label) + '</span>' +
          '</div>' +
          '<div class="row-sub mono">' + esc(c.id) + ' · ' + esc(c.securityProfile || "power") + '</div>' +
        '</div>' +
        (c.expired ? '<span class="pill-tag err">过期</span>' : '<span class="pill-tag ok mono">e' + esc(String(c.policyEpoch || 1)) + '</span>') +
      '</div>';
    }).join("");

    const c = list.find((item) => item.id === selectedClientId) || list[0];
    const cm = clientMeta(c.id);
    const cid = encodeURIComponent(c.id);
    const allGroups = Object.keys(res?.toolGroups || STATE?.toolGroupsCatalog || {});
    const globalEnabledGroups = Array.isArray(res?.globalDefaults?.enabledToolGroups)
      ? (res.globalDefaults.enabledToolGroups.includes("none") ? [] : res.globalDefaults.enabledToolGroups)
      : (Array.isArray(STATE?.policy?.enabledToolGroups) ? (STATE.policy.enabledToolGroups.includes("none") ? [] : STATE.policy.enabledToolGroups) : allGroups);

    const hasCustomGroups = Array.isArray(c.enabledToolGroups) && c.enabledToolGroups.length > 0;
    const activeGroups = hasCustomGroups
      ? (c.enabledToolGroups.includes("none") ? [] : c.enabledToolGroups.filter((g) => globalEnabledGroups.includes(g)))
      : globalEnabledGroups;
    const origCustomAttr = hasCustomGroups ? esc(c.enabledToolGroups.join(",")) : "";
    const isDenyAllRoots = Array.isArray(c.allowedRoots) && c.allowedRoots.length === 0;
    const rootsVal = isDenyAllRoots ? "none" : (Array.isArray(c.allowedRoots) ? c.allowedRoots.join(", ") : "");

    $("permDetailTitle").textContent = cm.label + " (" + c.id + ")";
    $("permDetailSub").textContent = c.expired ? "通道已过期" : ("策略版本 epoch " + String(c.policyEpoch || 1));

    const groupChips = allGroups.map((g) => {
      const globallyAllowed = globalEnabledGroups.includes(g);
      const checked = globallyAllowed && activeGroups.includes(g) ? "checked" : "";
      const disabledAttr = globallyAllowed ? "" : ' disabled title="全局策略已禁用该工具组"';
      const offBadge = globallyAllowed ? "" : ' <span class="perm-off-note">(全局已关)</span>';
      return '<label class="perm-group-chip' + (globallyAllowed ? "" : " is-disabled") + '">' +
        '<input type="checkbox" data-client-group="' + cid + '" data-global-enabled="' + (globallyAllowed ? "1" : "0") + '" value="' + esc(g) + '" ' + checked + disabledAttr + '> ' +
        '<span class="mono">' + esc(g) + '</span>' + offBadge +
      '</label>';
    }).join("");

    detailEl.innerHTML =
      '<div class="perm-editor" data-client-card="' + cid + '" data-orig-groups="' + origCustomAttr + '">' +
        '<div class="perm-editor-head">' +
          '<div class="perm-controls-bar">' +
            '<select class="select" data-client-profile="' + cid + '">' +
              '<option value="power"' + (c.securityProfile === "power" ? " selected" : "") + '>power</option>' +
              '<option value="standard"' + (c.securityProfile === "standard" ? " selected" : "") + '>standard</option>' +
              '<option value="readonly"' + (c.securityProfile === "readonly" ? " selected" : "") + '>readonly</option>' +
            '</select>' +
            '<label class="perm-check-label"><input type="checkbox" data-client-readonly="' + cid + '"' + (c.readOnlyMode ? " checked" : "") + '> 只读</label>' +
            '<label class="perm-check-label"><input type="checkbox" data-client-pause="' + cid + '"' + (c.pauseWrites ? " checked" : "") + '> 423 暂停写</label>' +
            '<label class="perm-check-label"><input type="checkbox" data-client-noshell="' + cid + '"' + (c.disableShell ? " checked" : "") + '> 禁 Shell</label>' +
          '</div>' +
          '<div class="inline-actions">' +
            '<button class="btn btn-primary" type="button" data-action="save-client-perm" data-val="' + cid + '">保存权限</button>' +
            '<button class="btn btn-danger-subtle" type="button" data-action="delete-client" data-val="' + cid + '">删除通道</button>' +
          '</div>' +
        '</div>' +
        '<div>' +
          '<div class="field-caption">工具组裁剪（未单独裁剪时自动继承全局 8 大工具组）</div>' +
          '<div class="perm-groups-grid">' + groupChips + '</div>' +
        '</div>' +
        '<div class="perm-roots-row">' +
          '<div class="field-caption">专属目录白名单（留空继承全局 allowedRoots，填 none 禁止全部路径，多个绝对路径用逗号分隔）</div>' +
          '<input type="text" class="input mono" data-client-roots="' + cid + '" placeholder="例如: D:\\project\\repoA, D:\\project\\repoB 或 none" value="' + esc(rootsVal) + '">' +
        '</div>' +
      '</div>';
  }

  /* ==================== TAB 4: AUDIT & METRICS ==================== */
  async function refreshMetrics() {
    try {
      const res = await apiGet("/api/metrics");
      const list = (res.tools || []).slice(0, 30);
      const totalCalls = list.reduce((acc, m) => acc + (Number(m.calls) || 0), 0);
      const totalOk = list.reduce((acc, m) => acc + (Number(m.okCount) || 0), 0);
      const totalErr = list.reduce((acc, m) => acc + (Number(m.errorCount) || 0) + (Number(m.blockedCount) || 0), 0);
      const maxP95 = list.reduce((acc, m) => Math.max(acc, Number(m.p95Ms) || 0), 0);

      $("auditTotalCalls").textContent = String(totalCalls);
      $("auditOkRate").textContent = totalCalls ? ((totalOk / totalCalls) * 100).toFixed(1) + "%" : "—";
      $("auditErrCount").textContent = String(totalErr);
      $("auditTopP95").textContent = totalCalls ? fmtMs(maxP95) : "—";

      const maxCalls = Math.max(1, ...list.map((m) => Number(m.calls) || 0));
      $("metricsBody").innerHTML = list.map((m) => {
        const pct = Math.max(1.5, Math.round(((Number(m.calls) || 0) / maxCalls) * 100));
        const errCnt = (Number(m.errorCount) || 0) + (Number(m.blockedCount) || 0);
        const highErr = Number(m.errorRate) >= 5;
        return '<div class="metric-row">' +
          '<div class="metric-top">' +
            '<span class="metric-name mono">' + esc(m.tool) + '</span>' +
            '<span class="metric-nums mono num">' + m.calls + '次 · ' + m.avgMs + 'ms / P95 ' + m.p95Ms + 'ms' + (errCnt ? (' · ' + m.errorRate + '% err') : '') + '</span>' +
          '</div>' +
          '<div class="metric-bar-track"><div class="metric-bar-fill' + (highErr ? ' has-err' : '') + '" style="width:' + pct + '%;"></div></div>' +
        '</div>';
      }).join("") || '<div class="empty-box"><div class="empty-title">暂无耗时统计</div><div class="empty-sub">工具调用后将自动汇总 Avg / P95 / 错误率。</div></div>';
    } catch {}
  }

  async function refreshAudit() {
    try {
      const tool = $("auditFilter").value.trim();
      const onlyErrors = $("auditOnlyErr").checked ? "1" : "0";
      const res = await apiGet("/api/audit?limit=80&tool=" + encodeURIComponent(tool) + "&onlyErrors=" + onlyErrors);
      const entries = res.entries || [];
      $("auditCountHint").textContent = String(entries.length);
      $("auditBody").innerHTML = entries.map((e) => {
        const statusTag = e.blockedBy ? '<span class="pill-tag warn">BLOCKED</span>' : (e.ok === false ? '<span class="pill-tag err">ERR</span>' : '<span class="pill-tag ok">OK</span>');
        const detail = typeof e.detail === "string" ? e.detail : JSON.stringify(e.detail || "");
        const who = String(e.principal || "local").replace(/^client:/, "");
        const fullTs = (e.ts || "").replace("T", " ").slice(0, 19);
        const shortTs = fullTs.slice(5);
        return '<tr>' +
          '<td class="mono num cell-time" title="' + esc(fullTs) + '">' + esc(shortTs) + '</td>' +
          '<td><span class="pill-tag off" title="' + esc(who) + '">' + esc(who) + '</span></td>' +
          '<td class="mono cell-tool" title="' + esc(e.tool) + '">' + esc(e.tool) + '</td>' +
          '<td>' + statusTag + '</td>' +
          '<td class="mono num num-col">' + (e.durationMs != null ? e.durationMs + "ms" : "—") + '</td>' +
          '<td class="mono cell-summary" title="' + esc(detail.slice(0, 600)) + '">' + esc(detail.slice(0, 220)) + '</td>' +
        '</tr>';
      }).join("") || '<tr><td colspan="6" class="panel-hint">暂无匹配的审计记录</td></tr>';
    } catch {}
  }

  /* ==================== FULL STATE SYNC ==================== */
  async function refreshAll() {
    const s = await apiGet("/api/state");
    if (!s || !s.policy) return;
    STATE = s;

    $("osBadge").textContent = s.platform || "win32";
    $("verBadge").textContent = "v" + (s.version || "-");
    $("portBadge").textContent = ":" + s.mcpPort;
    $("subtitle").textContent = "MCP :" + s.mcpPort + " · Studio :" + s.adminPort;
    $("tunnelTag").textContent = s.tunnelMode || "auto";

    const autoOpen = s.policy.autoOpenStudio || "on-client";
    const winMode = s.policy.studioWindowMode || "app";
    $("autoOpenSel").value = autoOpen;
    $("winModeSel").value = winMode;
    $("autoOpenTag").textContent = autoOpen === "off" ? "手动" : (autoOpen === "on-start" ? "启动弹1次" : "接入弹1次");
    $("autoOpenTag").className = "pill-tag " + (autoOpen === "off" ? "off" : "ok");

    const authModeVal = (s.policy.authMode === "oauth2" || s.policy.authMode === "dual") ? s.policy.authMode : "legacy";
    const isOAuth = authModeVal === "oauth2" || authModeVal === "dual";
    const isLegacyOn = authModeVal === "legacy" || authModeVal === "dual";

    $("oauthUrl").textContent = s.endpoints.oauthUrl;
    $("legacyUrl").textContent = s.endpoints.legacyMasked;
    $("secretPathSection").hidden = !isLegacyOn;
    $("oauthUrlSection").hidden = !isOAuth;
    $("oauthInactiveBanner").hidden = isOAuth;
    $("oauthActiveBody").hidden = !isOAuth;
    $("inactiveEndpointNote").textContent = authModeVal === "dual"
      ? "当前为 Dual 双模并行，SecretPath 与 OAuth 2.1 均已开启。"
      : (authModeVal === "oauth2" ? "当前为 OAuth 2.1 模式，SecretPath 已关闭。" : "当前为 SecretPath 快速直连模式。");
    $("tunnelModeSel").value = s.tunnelMode || "cloudflare-quick";

    $("pinVal").textContent = s.oauth?.pin || "----";
    const activeTokens = s.oauth?.activeTokens || [];
    const tokTag = $("tokenCountTag");
    tokTag.textContent = isOAuth ? (activeTokens.length + " active") : "OFF";
    tokTag.className = "pill-tag mono " + (isOAuth ? "ok" : "off");
    $("tokenList").innerHTML = activeTokens.length
      ? activeTokens.map((t) =>
          '<div class="list-row">' +
            '<div class="row-main">' +
              '<div class="row-title">' + esc(t.client_name) + '</div>' +
              '<div class="row-sub mono">' + esc(t.id) + '</div>' +
            '</div>' +
            '<button class="btn btn-danger-subtle btn-xs" type="button" data-action="revoke-token" data-val="' + encodeURIComponent(t.id) + '">吊销</button>' +
          '</div>'
        ).join("")
      : '<div class="list-row"><span class="panel-hint">暂无活跃 OAuth Token</span></div>';

    $("secProfileSel").value = s.policy.securityProfile || "power";
    $("swPauseWrites").checked = Boolean(s.policy.pauseWrites);
    $("swReadOnly").checked = Boolean(s.policy.readOnlyMode);
    $("swDisableShell").checked = Boolean(s.policy.disableShell);
    $("swSecretShield").checked = Boolean(s.policy.secretShield);
    $("swSensitiveGuard").checked = Boolean(s.policy.sensitivePathGuard);
    $("authModeSel").value = authModeVal;
    $("swAllowAll").checked = Boolean(s.policy.allowAllPaths);

    $("rootsList").innerHTML = (s.policy.allowedRoots || []).map((r) =>
      '<div class="list-row">' +
        '<span class="mono row-title-text">' + esc(r) + '</span>' +
        '<button class="btn btn-danger-subtle btn-xs" type="button" data-action="remove-root" data-val="' + encodeURIComponent(r) + '">×</button>' +
      '</div>'
    ).join("") || '<div class="empty-box"><div class="empty-title">暂无白名单目录</div><div class="empty-sub">添加工作区绝对路径或开启「允许任意路径」。</div></div>';

    $("agentsGrid").innerHTML = (s.agents || []).map((a) =>
      '<div class="list-row">' +
        '<div class="row-main">' +
          '<div class="row-title">' +
            '<span>' + esc(a.label) + '</span>' +
            '<span class="pill-tag ' + (a.installed ? "ok" : "off") + '">' + (a.installed ? "已安装" : "未找到") + '</span>' +
            '<span class="mono panel-hint">' + esc(a.id) + '</span>' +
          '</div>' +
          '<div class="row-sub mono">' + esc(a.resolvedCommand || a.command || "-") + '</div>' +
        '</div>' +
        '<label class="switch"><input type="checkbox" ' + (a.enabled ? "checked" : "") + ' data-action="toggle-agent" data-val="' + encodeURIComponent(a.id) + '"><span class="slider"></span></label>' +
      '</div>'
    ).join("") || '<div class="empty-box"><div class="empty-title">未发现可插拔智能体</div></div>';

    const tasks = [refreshLive(), refreshHealth()];
    if (activeTab === "health") tasks.push(refreshMcpHub());
    if (activeTab === "security") {
      tasks.push(refreshClientPermissions(), refreshCheckpoints());
    }
    if (activeTab === "audit") {
      tasks.push(refreshAudit(), refreshMetrics());
    }
    await Promise.all(tasks);
  }

  /* ==================== POLICY & MUTATIONS ==================== */
  async function savePolicy(patch) {
    const r = await apiPost("/api/policy", patch);
    if (r && r.ok === false) { toast(r.error || "保存失败"); return; }
    const rr = Array.isArray(r?.restartRequired) && r.restartRequired.length
      ? ("（需重启: " + r.restartRequired.join(", ") + "）")
      : "";
    toast("已保存" + rr);
    await refreshAll();
  }

  async function toggleAgent(id, enabled) {
    await apiPost("/api/agent-toggle", { id, enabled });
    toast(id + ": " + (enabled ? "已开启" : "已关闭"));
    await refreshAll();
  }

  async function revokeOne(id) {
    await apiPost("/api/oauth/revoke", { id });
    toast("已吊销 Token");
    await refreshAll();
  }

  async function removeRoot(rootPath) {
    const next = (STATE?.policy?.allowedRoots || []).filter((r) => r !== rootPath);
    await savePolicy({ allowedRoots: next });
  }

  $("autoOpenSel").onchange = (e) => savePolicy({ autoOpenStudio: e.target.value });
  $("winModeSel").onchange = (e) => savePolicy({ studioWindowMode: e.target.value });
  $("secProfileSel").onchange = (e) => savePolicy({ securityProfile: e.target.value });
  $("swPauseWrites").onchange = (e) => savePolicy({ pauseWrites: e.target.checked });
  $("swReadOnly").onchange = (e) => savePolicy({ readOnlyMode: e.target.checked });
  $("swDisableShell").onchange = (e) => savePolicy({ disableShell: e.target.checked });
  $("swSecretShield").onchange = (e) => savePolicy({ secretShield: e.target.checked });
  $("swSensitiveGuard").onchange = (e) => savePolicy({ sensitivePathGuard: e.target.checked });
  $("authModeSel").onchange = (e) => savePolicy({ authMode: e.target.value });
  $("tunnelModeSel").onchange = (e) => savePolicy({ tunnelMode: e.target.value });
  $("swAllowAll").onchange = (e) => savePolicy({ allowAllPaths: e.target.checked });

  $("quickPauseBtn").onclick = () => {
    const curPaused = LIVE && typeof LIVE.pauseWrites === "boolean" ? LIVE.pauseWrites : Boolean(STATE?.policy?.pauseWrites);
    savePolicy({ pauseWrites: !curPaused });
  };

  async function triggerPopout() {
    const r = await apiPost("/api/studio/popout", { mode: "app" });
    toast(r.ok ? "已弹出独立桌面小窗" : (r.error || "弹出失败"));
  }
  $("popoutBtn").onclick = triggerPopout;
  $("testPopoutBtn").onclick = triggerPopout;

  $("copyLegacyBtn").onclick = () => { if (STATE?.endpoints?.legacyFull) copyText(STATE.endpoints.legacyFull); };
  $("copyOauthBtn").onclick = () => copyText($("oauthUrl").textContent);
  $("copyPinBtn").onclick = () => copyText($("pinVal").textContent);
  $("copyNewClientSecretBtn").onclick = () => copyText($("newClientSecretText").textContent);

  $("toggleNewClientBtn").onclick = () => {
    const drawer = $("newClientDrawer");
    drawer.hidden = !drawer.hidden;
    if (!drawer.hidden) $("newClientIdInput").focus();
  };

  $("createClientBtn").onclick = async () => {
    const id = ($("newClientIdInput")?.value || "").trim();
    const profile = $("newClientProfileSel")?.value || "standard";
    const newRootsText = ($("newClientRootsInput")?.value || "").trim();
    const rawRoots = newRootsText.toLowerCase() === "none"
      ? []
      : (newRootsText ? newRootsText.split(",").map((x) => x.trim()).filter(Boolean) : null);
    if (!id) { toast("请输入客户端 ID"); return; }
    const r = await apiPost("/api/clients/create", { clientId: id, securityProfile: profile, allowedRoots: rawRoots });
    if (!r?.ok) { toast(r?.error || "创建失败"); return; }
    $("newClientIdInput").value = "";
    $("newClientRootsInput").value = "";
    $("newClientDrawer").hidden = true;
    selectedClientId = id;
    const origin = STATE?.endpoints?.oauthUrl
      ? STATE.endpoints.oauthUrl.replace(/\/mcp$/, "")
      : ("http://127.0.0.1:" + (STATE?.mcpPort || 28790));
    $("newClientSecretText").textContent = origin + (r.secretPath || "");
    $("newClientSecretBanner").hidden = false;
    toast("已创建客户端通道 " + id);
    await refreshClientPermissions();
    await refreshLive();
  };

  $("addRootBtn").onclick = async () => {
    const val = $("newRootInput").value.trim();
    if (!val) return;
    const cur = STATE?.policy?.allowedRoots || [];
    if (!cur.includes(val)) await savePolicy({ allowedRoots: [...cur, val] });
    $("newRootInput").value = "";
  };

  $("pickFolderBtn").onclick = async () => {
    const res = await apiPost("/api/pick-folder");
    if (!res.cancelled && res.path) {
      $("newRootInput").value = res.path;
      const cur = STATE?.policy?.allowedRoots || [];
      if (!cur.includes(res.path)) await savePolicy({ allowedRoots: [...cur, res.path] });
    } else if (res.error) toast(res.error);
  };

  $("rotateSecretBtn").onclick = async () => {
    if (!(await askConfirm("生成新的 SecretPath 后，旧直连链接将立刻失效。", "更换 SecretPath"))) return;
    const r = await apiPost("/api/secret-path/rotate");
    if (r.ok) { toast("已换新锁，请复制新链接"); await refreshAll(); }
  };

  $("switchToOauthBtn").onclick = () => savePolicy({ authMode: "oauth2" });
  $("rotatePinBtn").onclick = async () => { await apiPost("/api/oauth/rotate-pin"); toast("PIN 已轮换"); await refreshAll(); };
  $("revokeAllBtn").onclick = async () => {
    if (!(await askConfirm("吊销全部已签发的 OAuth 2.1 Token？所有客户端需重新授权。", "吊销全部 Token"))) return;
    const r = await apiPost("/api/oauth/revoke-all");
    toast("已吊销 " + (r.revokedTokens || 0) + " 个 Token");
    await refreshAll();
  };

  $("refreshClientPermsBtn").onclick = () => refreshClientPermissions();
  $("refreshCpBtn").onclick = () => refreshCheckpoints();
  $("refreshMetricsBtn").onclick = () => { refreshMetrics(); refreshAudit(); };
  $("refreshHealthBtn").onclick = () => refreshHealth();
  $("refreshTasksBtn").onclick = () => refreshLive();
  $("resetToolGroupsBtn").onclick = () => savePolicy({ enabledToolGroups: [] });

  $("scanMcpBtn").onclick = async () => {
    const r = await apiPost("/api/mcp-hub/scan");
    const found = r.discovered || [];
    LAST_SCANNED_MCP = found;
    if (!found.length) { toast("未扫描到本机 IDE MCP"); return; }
    $("mcpHubList").innerHTML =
      '<div class="list-row"><span class="panel-hint">扫描结果（点击导入）</span><button class="btn btn-pill btn-xs" type="button" data-action="mcp-back">返回已配置列表</button></div>' +
      found.map((d) => {
        const isHttp = d.transport === "streamable-http" || (Boolean(d.url) && !d.command);
        const ep = isHttp ? String(d.url || "") : (String(d.command || "") + " " + (d.args || []).join(" ")).trim();
        return '<div class="list-row">' +
          '<div class="row-main">' +
            '<div class="row-title">' +
              '<span>' + esc(d.id) + '</span>' +
              '<span class="pill-tag ' + (isHttp ? "busy" : "off") + ' mono">' + (isHttp ? "HTTP" : "STDIO") + '</span>' +
              '<span class="pill-tag off">' + esc(d.source || "ide") + '</span>' +
            '</div>' +
            '<div class="row-sub mono">' + esc(ep) + '</div>' +
          '</div>' +
          '<button class="btn btn-primary btn-xs" type="button" data-action="mcp-import" data-val="' + encodeURIComponent(d.id) + '">导入</button>' +
        '</div>';
      }).join("");
    toast("发现 " + found.length + " 个 MCP 服务");
  };

  $("releaseAllLocksBtn").onclick = async () => {
    const r = await apiPost("/api/locks/release", {});
    toast("已释放 " + (r.released || 0) + " 个资源锁");
    await refreshLive();
  };

  $("refreshBtn").onclick = () => refreshAll();
  $("langBtn").onclick = () => { LANG = LANG === "zh" ? "en" : "zh"; applyI18n(); };
  $("themeBtn").onclick = () => {
    const order = ["system", "light", "dark"];
    applyTheme(order[(order.indexOf(THEME) + 1) % order.length]);
  };
  $("auditFilter").oninput = () => refreshAudit();
  $("auditOnlyErr").onchange = () => refreshAudit();
  $("sseReconnectBtn").onclick = () => {
    if (!sseConnected) {
      sseBackoffMs = 1500;
      connectSse(true);
      toast("正在重新连接实时通道...");
    } else {
      refreshLive();
      toast("实时推送在线");
    }
  };

  /* ==================== DELEGATED ACTIONS ==================== */
  document.addEventListener("click", async (e) => {
    const btn = e.target?.closest?.("[data-action]");
    if (!btn) return;
    const action = btn.getAttribute("data-action");
    const val = decodeURIComponent(btn.getAttribute("data-val") || "");

    if (action === "select-perm-client") {
      selectedClientId = val;
      if (PERM_DATA) renderPermissionCenter(PERM_DATA);
      return;
    }

    if (action === "save-client-perm") {
      const cid = encodeURIComponent(val);
      const profEl = document.querySelector('select[data-client-profile="' + cid + '"]');
      const roEl = document.querySelector('input[data-client-readonly="' + cid + '"]');
      const pauseEl = document.querySelector('input[data-client-pause="' + cid + '"]');
      const noShellEl = document.querySelector('input[data-client-noshell="' + cid + '"]');
      const rootsEl = document.querySelector('input[data-client-roots="' + cid + '"]');
      const cardEl = document.querySelector('[data-client-card="' + cid + '"]');
      const origGroupsRaw = (cardEl?.getAttribute("data-orig-groups") || "").trim();
      const origCustomGroups = origGroupsRaw ? origGroupsRaw.split(",").filter(Boolean) : null;
      const groupEls = [...document.querySelectorAll('input[data-client-group="' + cid + '"]')];
      const enabledInGlobalEls = groupEls.filter((el) => el.getAttribute("data-global-enabled") !== "0");
      const disabledInGlobalSet = new Set(groupEls.filter((el) => el.getAttribute("data-global-enabled") === "0").map((el) => el.value));
      const checkedGroups = enabledInGlobalEls.filter((el) => el.checked).map((el) => el.value);
      const rootsText = (rootsEl?.value || "").trim();
      const rawRoots = rootsText.toLowerCase() === "none"
        ? []
        : (rootsText ? rootsText.split(",").map((x) => x.trim()).filter(Boolean) : null);

      const patch = {
        securityProfile: profEl?.value || "power",
        readOnlyMode: Boolean(roEl?.checked),
        pauseWrites: Boolean(pauseEl?.checked),
        disableShell: Boolean(noShellEl?.checked),
        allowedRoots: rawRoots
      };
      if (enabledInGlobalEls.length > 0) {
        const allGlobalAndChecked = enabledInGlobalEls.length === groupEls.length && checkedGroups.length >= groupEls.length;
        if (allGlobalAndChecked) {
          patch.enabledToolGroups = null;
        } else if (!origCustomGroups && checkedGroups.length >= enabledInGlobalEls.length) {
          patch.enabledToolGroups = null;
        } else {
          const preservedDisabled = origCustomGroups
            ? origCustomGroups.filter((g) => disabledInGlobalSet.has(g))
            : [];
          const merged = [...new Set([...checkedGroups, ...preservedDisabled])];
          patch.enabledToolGroups = merged.length === 0 ? ["none"] : merged;
        }
      }
      const r = await apiPost("/api/clients/permissions", { clientId: val, patch });
      toast(r?.ok ? ("已更新客户端 " + val + " 权限") : (r?.error || "保存失败"));
      await refreshClientPermissions();
      await refreshLive();
      return;
    }

    if (action === "delete-client") {
      if (!(await askConfirm("删除客户端通道 " + val + "？该专属 SecretPath 将立刻失效。", "删除客户端通道"))) return;
      const r = await apiPost("/api/clients/delete", { clientId: val });
      toast(r?.ok ? ("已删除客户端通道 " + val) : (r?.error || "删除失败"));
      if (selectedClientId === val) selectedClientId = "";
      await refreshClientPermissions();
      await refreshLive();
      return;
    }

    if (action === "mcp-back") { refreshMcpHub(); return; }
    if (action === "remove-root") { removeRoot(val); return; }
    if (action === "revoke-token") { revokeOne(val); return; }

    if (action === "cancel-task") {
      if (!(await askConfirm("确定立即终止任务 " + val + "？", "终止异步任务"))) return;
      const r = await apiPost("/api/tasks/cancel", { id: val });
      toast(r.ok ? "已终止任务" : (r.error || "终止失败"));
      refreshLive();
      return;
    }

    if (action === "restore-cp") {
      if (!(await askConfirm("回滚检查点 " + val + " 将覆盖对应文件的当前改动。", "回滚检查点"))) return;
      const r = await apiPost("/api/checkpoints/restore", { id: val });
      toast(r.ok ? ("已回滚 " + r.restoredCount + " 个文件") : (r.error || "回滚失败"));
      refreshAll();
      return;
    }

    if (action === "release-lock") {
      await apiPost("/api/locks/release", { slot: val });
      toast("已释放锁");
      refreshLive();
      return;
    }

    if (action === "mcp-import") {
      const item = LAST_SCANNED_MCP.find((x) => x.id === val);
      if (!item) return;
      const cur = { ...(STATE?.policy?.externalMcpServers || {}) };
      if (item.transport === "streamable-http" || (item.url && !item.command)) {
        cur[item.id] = { transport: "streamable-http", url: item.url, mode: "catalog", enabled: true };
      } else {
        cur[item.id] = { command: item.command, args: item.args || [], ...(item.cwd ? { cwd: item.cwd } : {}), mode: "catalog", enabled: true };
      }
      savePolicy({ externalMcpServers: cur });
      return;
    }

    if (action === "mcp-toggle") {
      const cur = { ...(STATE?.policy?.externalMcpServers || {}) };
      if (!cur[val]) return;
      cur[val] = { ...cur[val], enabled: cur[val].enabled === false };
      savePolicy({ externalMcpServers: cur });
      return;
    }

    if (action === "mcp-reconnect") {
      const r = await apiPost("/api/mcp-hub/reconnect", { server: val });
      toast(r.ok ? ("已重连 " + val) : (r.error || "重连失败"));
      refreshMcpHub();
      return;
    }

    if (action === "mcp-remove") {
      if (!(await askConfirm("移除外部 MCP 服务 " + val + "？", "移除外部 MCP"))) return;
      const cur = { ...(STATE?.policy?.externalMcpServers || {}) };
      delete cur[val];
      savePolicy({ externalMcpServers: cur });
      return;
    }

    if (action === "mcp-preset") {
      const PRESETS = {
        "ast-grep": { command: "uvx", args: ["--from", "git+https://github.com/ast-grep/ast-grep-mcp", "ast-grep-server"], mode: "catalog", enabled: true },
        "serena": { command: "uvx", args: ["--from", "git+https://github.com/oraios/serena", "serena-mcp-server"], mode: "catalog", enabled: true },
        "context7": { command: "npx", args: ["-y", "@upstash/context7-mcp"], mode: "catalog", enabled: true }
      };
      const tpl = PRESETS[val];
      if (!tpl) return;
      const cur = { ...(STATE?.policy?.externalMcpServers || {}) };
      cur[val] = tpl;
      savePolicy({ externalMcpServers: cur });
    }
  });

  document.addEventListener("change", (e) => {
    const profSel = e.target?.closest?.("select[data-client-profile]");
    if (profSel) {
      const cid = profSel.getAttribute("data-client-profile");
      const roEl = document.querySelector('input[data-client-readonly="' + cid + '"]');
      const noShellEl = document.querySelector('input[data-client-noshell="' + cid + '"]');
      if (profSel.value === "readonly") {
        if (roEl) roEl.checked = true;
        if (noShellEl) noShellEl.checked = true;
      } else if (profSel.value === "standard") {
        if (roEl) roEl.checked = false;
        if (noShellEl) noShellEl.checked = true;
      } else if (profSel.value === "power") {
        if (roEl) roEl.checked = false;
        if (noShellEl) noShellEl.checked = false;
      }
      return;
    }

    const inp = e.target?.closest?.('input[data-action="toggle-agent"]');
    if (inp) {
      toggleAgent(decodeURIComponent(inp.getAttribute("data-val") || ""), Boolean(inp.checked));
      return;
    }

    const tg = e.target?.closest?.('input[data-action="toggle-tool-group"]');
    if (tg) {
      const allNames = Object.keys(STATE?.toolGroupsCatalog || {});
      if (!allNames.length) return;
      const checked = [...document.querySelectorAll('input[data-action="toggle-tool-group"]:checked')]
        .map((el) => decodeURIComponent(el.getAttribute("data-val") || ""));
      const nextGroups = checked.length >= allNames.length ? [] : (checked.length === 0 ? ["none"] : checked);
      savePolicy({ enabledToolGroups: nextGroups });
    }
  });

  /* ==================== KEYBOARD SHORTCUTS ==================== */
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!$("confirmDialog").hidden) {
        e.preventDefault();
        closeConfirm(false);
        return;
      }
      if (!$("newClientDrawer").hidden) {
        $("newClientDrawer").hidden = true;
        return;
      }
      if (document.activeElement && document.activeElement !== document.body) {
        document.activeElement.blur();
      }
      return;
    }

    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const tag = (e.target?.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || e.target?.isContentEditable) return;
    if (!$("confirmDialog").hidden) return;

    if (e.key === "1") { e.preventDefault(); switchTab("live"); }
    else if (e.key === "2") { e.preventDefault(); switchTab("health"); }
    else if (e.key === "3") { e.preventDefault(); switchTab("security"); }
    else if (e.key === "4") { e.preventDefault(); switchTab("audit"); }
    else if (e.key === "r" || e.key === "R") { e.preventDefault(); refreshAll(); }
  });

  /* ==================== SSE WITH CLOSED RECOVERY ==================== */
  function scheduleLiveRefresh() {
    if (liveRefreshTimer) return;
    liveRefreshTimer = setTimeout(() => {
      liveRefreshTimer = null;
      refreshLive();
    }, 250);
  }

  function scheduleSseReconnect() {
    if (sseReconnectTimer) return;
    const delay = sseBackoffMs;
    sseBackoffMs = Math.min(10000, Math.round(sseBackoffMs * 1.8));
    sseReconnectTimer = setTimeout(() => {
      sseReconnectTimer = null;
      connectSse(true);
    }, delay);
  }

  function connectSse(forceRebuild = false) {
    if (forceRebuild && currentEs) {
      try { currentEs.close(); } catch {}
      currentEs = null;
    }
    if (currentEs && currentEs.readyState !== EventSource.CLOSED) return;
    if (sseReconnectTimer) {
      clearTimeout(sseReconnectTimer);
      sseReconnectTimer = null;
    }

    try {
      const es = new EventSource("/api/events");
      currentEs = es;

      es.onopen = () => {
        sseConnected = true;
        sseBackoffMs = 1500;
        $("sseDot").className = "dot ok";
        $("sseLabel").textContent = "实时在线";
      };

      es.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data || "{}");
          if (msg.type === "client_presence" && msg.event === "connect") {
            toast(clientMeta(msg.clientId).label + " 已接入控制");
          }
          if (msg.type !== "hello") scheduleLiveRefresh();
        } catch {}
      };

      es.onerror = () => {
        sseConnected = false;
        $("sseDot").className = "dot warn";
        $("sseLabel").textContent = "重连中...";

        const isClosed = es.readyState === EventSource.CLOSED;
        fetch("/api/live", { headers: { "X-CSRF-Token": CSRF } })
          .then((r) => {
            if (r.status === 403) {
              if (!maybeReloadOnStaleCsrf(403)) {
                setTimeout(() => location.reload(), 3500);
              }
              return;
            }
            if (isClosed) {
              if (currentEs === es) {
                try { es.close(); } catch {}
                currentEs = null;
              }
              scheduleSseReconnect();
            }
          })
          .catch(() => {
            if (isClosed) {
              if (currentEs === es) {
                try { es.close(); } catch {}
                currentEs = null;
              }
              scheduleSseReconnect();
            }
          });
      };
    } catch {
      scheduleSseReconnect();
    }
  }

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) {
      if (!sseConnected && (!currentEs || currentEs.readyState === EventSource.CLOSED)) {
        connectSse(true);
      }
      refreshLive().catch(() => {});
      if (activeTab === "audit") {
        refreshAudit().catch(() => {});
        refreshMetrics().catch(() => {});
      }
    }
  });

  /* ==================== BOOTSTRAP ==================== */
  try {
    applyTheme(localStorage.getItem("hub_theme") || "system");
  } catch {
    applyTheme("system");
  }
  applyI18n();
  refreshAll();
  connectSse(false);

  // Fast fallback only when SSE is down
  setInterval(() => {
    if (document.hidden || sseConnected) return;
    refreshLive().catch(() => {});
  }, 3000);

  // Low-frequency safety net when SSE is healthy (60s)
  setInterval(() => {
    if (document.hidden) return;
    refreshLive().catch(() => {});
  }, 60000);

  // Poll audit ONLY when Audit tab is active
  setInterval(() => {
    if (document.hidden || activeTab !== "audit") return;
    refreshAudit().catch(() => {});
  }, 12000);
})();
