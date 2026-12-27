(function () {
  "use strict";
  const $ = (id) => document.getElementById(id), nativeHost = window.chrome?.webview || null;
  const I = window.HubIcons, C = window.HubCharts;
  let STATE = null, expandedCallId = null, es = null, sseState = "connecting", sseBackoff = 1500, sseTimer = null, tickTimer = null;
  let theme = "dark", activeTab = "overview", feedFilter = "all", logQuery = "", anaTab = "tokens", metricsRange = "today", clearedBeforeMs = 0, flashCallId = null, panelExpanded = true, chartPts = [], tokPts = [], execEcho = null, echoTimer = null;
  let LIVE = { uptimeSec: 0, inFlight: [], recentActivity: [], tasks: [], runningTasksCount: 0, activeLocks: {}, pauseWrites: false, securityProfile: "power", tunnel: { mode: "none", status: "local", readyConnections: 0 }, externalMcp: [], speedStats: { totalCalls: 0, errCount: 0, lastMs: 0, p50Ms: 0, p95Ms: 0, recentMs: [], toolBreakdown: [], buckets: [] }, tokenStats: { totalTokens: 0, inTokens: 0, outTokens: 0, savedTokens: 0, schemaTokens: 0, schemaToolCount: 0, imageCount: 0, recent: [], topTools: [] }, windowStats: null };

  const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const fmtMs = (ms) => C.fmtMs(ms), fmtTok = (n) => C.fmtTok(n);
  const fmtRel = (iso) => { const t = Date.parse(iso || ""); if (!Number.isFinite(t)) return ""; const d = Math.max(0, Date.now() - t); return d < 5000 ? "刚刚" : (d < 60000 ? `${Math.floor(d / 1000)}s前` : (d < 3600000 ? `${Math.floor(d / 60000)}m前` : `${Math.floor(d / 3600000)}h前`)); };
  const fmtClock = (iso) => { const d = new Date(iso || Date.now()); return Number.isNaN(d.getTime()) ? "--:--:--" : d.toTimeString().slice(0, 8); };
  const toast = (msg) => { const el = $("toast"); el.textContent = msg; el.classList.add("show"); clearTimeout(toast._t); toast._t = setTimeout(() => el.classList.remove("show"), 2000); };
  const resolvedDark = () => theme === "dark" || (theme === "system" && Boolean(window.matchMedia?.("(prefers-color-scheme: dark)")?.matches));

  function mountIcons() {
    $("brandMark").innerHTML = I.brandLogo(20);
    [["copyTopBtn", "copy", 14], ["pinBtn", "pin", 14], ["collapseBtn", "collapse", 15], ["icoTabOverview", "grid", 13], ["icoTabLogs", "list", 13], ["icoTabSettings", "settings", 13], ["icoTok", "coins", 13], ["icoTrend", "chartLine", 13], ["icoAna", "barChart", 13], ["icoHeat", "flame", 13], ["icoSse", "refresh", 11], ["clearFeedBtn", "trash", 13], ["icoSearch", "search", 13]].forEach(([id, n, sz]) => { $(id).innerHTML = I.svg(n, sz); });
  }
  function guard403(status) {
    if (status !== 403) return false;
    try { const last = Number(sessionStorage.getItem("hub_csrf_reload") || 0); if (Date.now() - last > 3000) { sessionStorage.setItem("hub_csrf_reload", String(Date.now())); location.reload(); return true; } } catch {}
    return false;
  }
  const apiGet = async (p) => { const r = await fetch(p, { credentials: "same-origin", headers: { "X-Hub-CSRF": CSRF } }); return guard403(r.status) ? null : (r.ok ? r.json() : null); };
  const apiPost = async (p, body = {}) => { const r = await fetch(p, { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", "X-Hub-CSRF": CSRF }, body: JSON.stringify(body) }); return guard403(r.status) ? { ok: false } : r.json().catch(() => ({ ok: false })); };
  const copyText = (txt, okMsg = "已复制") => (!txt || txt === "-") ? toast("暂无可复制内容") : navigator.clipboard?.writeText(txt).then(() => toast(okMsg)).catch(() => toast(txt));
  const primaryMcp = () => { const l = Array.isArray(LIVE.externalMcp) ? LIVE.externalMcp : []; return l.find((s) => s.enabled) || l[0] || null; };

  function syncNativeTheme() {
    const isDark = resolvedDark();
    document.documentElement.setAttribute("data-theme", isDark ? "dark" : "light");
    if (nativeHost) { try { nativeHost.postMessage({ type: "setTheme", dark: isDark }); } catch {} }
  }
  function applyTheme(val) {
    theme = ["dark", "light", "system"].includes(val) ? val : "dark";
    try { localStorage.setItem("hub_theme_v47", theme); } catch {}
    document.querySelectorAll("[data-theme-val]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-theme-val") === theme));
    syncNativeTheme();
  }
  function syncNativeStatus() {
    if (!nativeHost) return;
    const inF = LIVE.inFlight || [], run = (LIVE.tasks || []).filter((t) => t.status === "running"), act = inF.length + run.length, w = LIVE.windowStats?.[metricsRange];
    try { nativeHost.postMessage({ type: "setStatus", activeCount: act, tool: inF[0]?.toolName || run[0]?.target || "", totalCalls: Number(w ? w.totalCalls : LIVE.speedStats?.totalCalls) || 0, state: sseState !== "open" ? "offline" : (act > 0 ? "busy" : "ok") }); } catch {}
  }

  function switchTab(tab) {
    activeTab = ["overview", "logs", "settings"].includes(tab) ? tab : "overview";
    document.querySelectorAll("#mainTabs [data-tab]").forEach((b) => {
      const on = b.getAttribute("data-tab") === activeTab;
      b.classList.toggle("active", on); b.setAttribute("aria-selected", on ? "true" : "false");
    });
    ["overview", "logs", "settings"].forEach((t) => { $(`pane-${t}`).hidden = t !== activeTab; });
    if (activeTab === "settings") fetchState();
    if (activeTab === "logs") $("logErrDot").hidden = true;
  }

  function renderTopbar() {
    const tun = LIVE.tunnel || {}, st = tun.status || "local";
    $("dotTunnel").className = "dot " + (st === "online" ? "ok" : (st === "connecting" ? "warn" : (st === "offline" ? "err" : "off")));
    $("txtTunnel").textContent = st === "online" ? (tun.readyConnections > 0 ? `隧道 ${tun.readyConnections}` : "隧道") : (st === "connecting" ? "连接中" : (st === "offline" ? "隧道断" : "本地"));
    $("pillTunnel").title = [tun.mode || "local", tun.protocol, tun.publicDomain, st].filter(Boolean).join(" · ");
    const hasMcp = Array.isArray(LIVE.externalMcp) && LIVE.externalMcp.length > 0;
    $("pillMcp").hidden = !hasMcp; $("drawerMcpGroup").hidden = !hasMcp;
    const mcp = primaryMcp(), label = mcp?.id ? mcp.id[0].toUpperCase() + mcp.id.slice(1) : "MCP";
    if (!mcp) { $("dotMcp").className = "dot off"; $("txtMcp").textContent = "MCP"; }
    else if (mcp.connected) { $("dotMcp").className = "dot ok"; $("txtMcp").textContent = `${label} ${mcp.toolCount || 0}`; $("pillMcp").title = `${mcp.id} 已连接 (${mcp.toolCount || 0} 工具，点击重连)`; }
    else if (mcp.mode === "catalog" && mcp.enabled && !mcp.circuitOpen) { $("dotMcp").className = mcp.toolCount > 0 ? "dot ok" : "dot off"; $("txtMcp").textContent = mcp.toolCount > 0 ? `${label} ${mcp.toolCount}` : `${label} 按需`; $("pillMcp").title = `${mcp.id} 目录代理（${mcp.toolCount > 0 ? `缓存 ${mcp.toolCount} 工具` : "按需加载"}，点击预连）`; }
    else { $("dotMcp").className = "dot " + (mcp.circuitOpen ? "err" : (mcp.enabled ? "warn" : "off")); $("txtMcp").textContent = `${label} 离线`; $("pillMcp").title = `${mcp.id} 未连接，点击重连`; }
    $("drawerReconnectMcpBtn").textContent = `重连 ${label}`;
    $("drawerMcpStatus").textContent = mcp ? `${mcp.id} (${mcp.mode === "catalog" ? "按需" : "直连"}): ${mcp.connected ? `已连 (${mcp.toolCount || 0} 工具)` : (mcp.mode === "catalog" && mcp.toolCount > 0 ? `缓存 ${mcp.toolCount} 工具` : "未连接")}` : "未配置外部 MCP";
    syncNativeStatus();
  }

  function syncTicker() {
    const visibleNow = panelExpanded && !document.hidden;
    document.querySelector(".shell")?.classList.toggle("is-paused", !visibleNow);
    const active = ((LIVE.inFlight || []).length > 0 || (LIVE.tasks || []).some((t) => t.status === "running")) && visibleNow;
    if (active && !tickTimer) {
      tickTimer = setInterval(() => document.querySelectorAll("[data-started]").forEach((el) => { const s = Number(el.getAttribute("data-started")) || 0; if (s > 0) el.textContent = fmtMs(Date.now() - s); }), 100);
    } else if (!active && tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  }

  function renderFocus() {
    const inFlight = LIVE.inFlight || [], running = (LIVE.tasks || []).filter((t) => t.status === "running");
    const locks = LIVE.activeLocks || {}, lockKeys = Object.keys(locks), active = inFlight.length > 0 || running.length > 0;
    const fc = $("focusCard"), showEcho = !active && Boolean(execEcho);
    fc.hidden = !active && !showEcho && !lockKeys.length;
    fc.classList.toggle("is-busy", active);
    fc.classList.toggle("is-echo-ok", showEcho && execEcho.ok !== false);
    fc.classList.toggle("is-echo-err", showEcho && execEcho.ok === false);
    document.querySelector(".topbar")?.classList.toggle("is-busy", active);
    const html = [];
    if (active || showEcho) html.push(C.renderExecStage(inFlight, running, showEcho ? execEcho : null));
    if (active) {
      for (const c of inFlight.slice(1)) {
        const s = c._clientStartMs || Math.min(Date.now(), Number(c.startedMs) || Date.now());
        html.push(`<div class="focus-item"><div class="focus-head"><span class="focus-name mono">${I.svg("activity", 13)}${esc(c.toolName)}</span><span class="focus-right"><span class="focus-timer mono num" data-started="${s}">${fmtMs(Date.now() - s)}</span></span></div>${c.argsSummary ? `<div class="focus-args mono" title="${esc(c.argsSummary)}">${esc(c.argsSummary)}</div>` : ""}${c.progressTail ? `<div class="focus-tail mono"><div class="focus-tail-text">${esc(c.progressTail)}</div></div>` : ""}</div>`);
      }
      for (const t of (inFlight.length ? running : running.slice(1))) {
        const s = t._clientStartMs || (Date.now() - (Number(t.elapsedMs) || 0)), tail = String(t.stderrTail || t.stdoutTail || "").trim();
        html.push(`<div class="focus-item"><div class="focus-head"><span class="focus-name mono">${I.svg("activity", 13)}${esc(t.target || t.label || t.id)}</span><span class="focus-right"><span class="focus-timer mono num" data-started="${s}">${fmtMs(Date.now() - s)}</span><button class="btn btn-xs btn-danger-soft" type="button" data-action="cancel-task" data-id="${esc(t.id)}">${I.svg("stop", 11)}终止</button></span></div>${tail ? `<div class="focus-tail mono"><div class="focus-tail-text">${esc(tail)}</div></div>` : ""}</div>`);
      }
    }
    $("focusBody").innerHTML = html.join("");
    const lb = $("locksBar");
    if (!lockKeys.length) { lb.hidden = true; lb.innerHTML = ""; }
    else {
      const desc = lockKeys.map((k) => `${k}(${locks[k]?.tool || "占用"}${locks[k]?.inFlight ? "" : ` ${locks[k]?.remainingSec || 0}s`})`).join(" · ");
      lb.hidden = false; lb.innerHTML = `<span class="locks-text mono" title="${esc(desc)}">${I.svg("lock", 12)}${esc(desc)}</span><button class="btn btn-xs btn-danger-soft" type="button" data-action="release-locks">释放</button>`;
    }
    syncTicker(); syncNativeStatus();
  }

  function renderOverviewCharts() {
    const s = LIVE.speedStats || {}, tk = LIVE.tokenStats || {}, w = LIVE.windowStats?.[metricsRange] || null;
    const recentMs = Array.isArray(s.recentMs) ? s.recentMs : [], recentTok = Array.isArray(tk.recent) ? tk.recent : [];
    const tot = Number(w ? w.totalCalls : s.totalCalls) || 0, errN = Number(w ? w.errCount : s.errCount) || 0, okPct = tot > 0 ? Math.max(0, Math.round(((tot - errN) / tot) * 100)) : 100;
    const actN = (LIVE.inFlight || []).length + (LIVE.tasks || []).filter((t) => t.status === "running").length;
    $("kpiTotal").textContent = String(tot); $("kpiActive").hidden = actN === 0; if (actN > 0) $("kpiActive").textContent = `+${actN}`;
    $("kpiRing").innerHTML = C.renderSuccessRing(okPct, errN); $("kpiRate").textContent = `${okPct}%`;
    $("kpiErrSub").textContent = `${errN} 错误`; $("kpiErrSub").classList.toggle("has-err", errN > 0);
    $("logErrDot").hidden = !(errN > 0 && activeTab !== "logs");

    const tokTot = Number(w ? w.totalTokens : tk.totalTokens) || 0, tokIn = Number(w ? w.inTokens : tk.inTokens) || 0, tokOut = Number(w ? w.outTokens : tk.outTokens) || 0;
    $("kpiTok").textContent = tokTot > 0 ? `~${fmtTok(tokTot)}` : "0";
    $("kpiTokSub").textContent = `${fmtTok(tokIn)} / ${fmtTok(tokOut)}`;
    const latMain = metricsRange === "session" ? (recentMs.length ? s.p50Ms : 0) : ((w && w.avgMs > 0) ? w.avgMs : (recentMs.length ? s.p50Ms : 0));
    $("kpiP50").textContent = (tot > 0 && latMain > 0) ? fmtMs(latMain) : "—";
    $("kpiP95Sub").textContent = metricsRange === "session" ? ((tot > 0 || recentMs.length) ? `P95 ${fmtMs(s.p95Ms)}` : "P95 —") : (w && w.avgMs > 0 ? "均耗时" : "P95 —");

    const scTok = Number(tk.schemaTokens) || 0, savedTok = Number(w ? w.savedTokens : tk.savedTokens) || 0, imgs = Number(w ? w.imageCount : tk.imageCount) || 0;
    $("schemaBadge").hidden = scTok <= 0; if (scTok > 0) $("schemaBadge").textContent = `Schema ~${fmtTok(scTok)} (${tk.schemaToolCount || 0})`;
    $("rtkBadge").hidden = savedTok <= 0; if (savedTok > 0) $("rtkBadge").textContent = `RTK 省 ~${fmtTok(savedTok)}`;
    $("tokLegendNote").textContent = imgs > 0 ? `含 ${imgs} 张图 · MCP 上下文估算` : "本地 MCP 上下文估算";

    const tc = C.renderTokenChart(recentTok); tokPts = tc.points || []; $("tokSvg").innerHTML = tc.svg; $("tokTip").hidden = true;
    $("trendMeta").textContent = recentMs.length ? `近 ${recentMs.length} 次 · 末次 ${fmtMs(s.lastMs)}` : "近 0 次 · 末次 —";
    const lc = C.renderLatencyChart(recentMs, s.p50Ms); chartPts = lc.points || []; $("trendSvg").innerHTML = lc.svg; $("chartTip").hidden = true;
    $("anaBody").innerHTML = anaTab === "buckets" ? C.renderLatencyBuckets(s.buckets, recentMs) : (anaTab === "tools" ? C.renderToolBreakdown(s.toolBreakdown, recentMs) : C.renderTokenBreakdown(tk.topTools, recentTok));
    $("heatBody").innerHTML = C.renderHeatStrip(recentMs, recentTok);
    $("heatMeta").textContent = recentMs.length ? `最近 ${Math.min(24, recentMs.length)} 次强度` : "近 24 次脉搏";
  }

  function renderFeed() {
    const q = logQuery.trim().toLowerCase();
    const raw = (LIVE.recentActivity || []).filter((r) => (!clearedBeforeMs || (Date.parse(r.ts || "") || 0) >= clearedBeforeMs) && (!q || `${r.toolName} ${r.argsSummary} ${r.resultSummary} ${r.errorSummary}`.toLowerCase().includes(q)));
    const list = feedFilter === "err" ? raw.filter((r) => r.ok === false) : raw;
    const sseBtn = $("sseStatusBtn"); sseBtn.hidden = sseState === "open"; sseBtn.classList.toggle("is-err", sseState === "offline");
    $("sseText").textContent = sseState === "connecting" ? "重连中" : "已离线";
    const el = $("feedList");
    if (!list.length) { el.innerHTML = `<div class="feed-empty">${q ? "无匹配搜索结果" : (feedFilter === "err" ? "暂无错误记录" : "暂无执行记录")}</div>`; return; }
    el.innerHTML = list.slice(0, 60).map((r, i) => {
      const cid = String(r.callId || `r_${i}`), open = expandedCallId === cid, isErr = r.ok === false, isNew = flashCallId && flashCallId === cid;
      const argPart = isErr ? (r.errorSummary || r.argsSummary || "执行失败") : (r.argsSummary || "—");
      const resPart = !isErr && r.resultSummary ? `<span class="feed-res">→ ${esc(r.resultSummary)}</span>` : "";
      const rowTok = (Number(r.inTokens) || 0) + (Number(r.outTokens) || 0);
      const tokSpan = rowTok > 0 ? `<span class="feed-tok">~${fmtTok(rowTok)}t</span>` : "";
      const tokDetail = rowTok > 0 ? `<div class="feed-detail-row"><span>Token: 入 ~${fmtTok(r.inTokens || 0)} · 出 ~${fmtTok(r.outTokens || 0)}${(r.savedTokens || 0) > 0 ? ` · RTK 省 ~${fmtTok(r.savedTokens)}` : ""}</span><span>共 ~${fmtTok(rowTok)}</span></div>` : "";
      return `<div class="feed-row${isNew ? " is-new" : ""}${open ? " is-open" : ""}" data-call-id="${esc(cid)}"><div class="feed-line1"><span class="st-ico ${isErr ? "err" : "ok"}">${I.svg(isErr ? "alert" : "check", 13)}</span><span class="feed-tool mono" title="${esc(r.toolName)}">${esc(r.toolName)}</span><span class="feed-meta num mono">${tokSpan}<span>${fmtMs(r.durationMs)}</span><span>${esc(fmtRel(r.ts))}</span><span class="feed-chev">${I.svg("chevronRight", 12)}</span></span></div><div class="feed-line2 mono${isErr ? " is-err" : ""}" title="${esc(argPart)}">${esc(argPart)}${resPart}</div>${open ? `<div class="feed-detail mono"><div class="feed-detail-row"><span>${esc(fmtClock(r.ts))} · ${isErr ? "失败" : "成功"}</span><span>${fmtMs(r.durationMs)}</span></div>${tokDetail}${r.argsSummary ? `<pre class="feed-detail-pre">参数: ${esc(r.argsSummary)}</pre>` : ""}${isErr && r.errorSummary ? `<pre class="feed-detail-pre is-err">错误: ${esc(r.errorSummary)}</pre>` : ""}${!isErr && r.resultSummary ? `<pre class="feed-detail-pre">结果: ${esc(r.resultSummary)}</pre>` : ""}</div>` : ""}</div>`;
    }).join("");
    flashCallId = null;
  }

  function renderFooter() {
    const paused = Boolean(LIVE.pauseWrites), pBtn = $("pauseWritesBtn"), cBtn = $("cancelTaskBtn"), fm = $("footMeta");
    const running = (LIVE.tasks || []).filter((t) => t.status === "running");
    pBtn.classList.toggle("active", paused);
    pBtn.innerHTML = `${I.svg(paused ? "shieldCheck" : "shieldOff", 14)}<span>${paused ? "恢复写入" : "暂停写入 (423)"}</span>`;
    if (running.length) { cBtn.hidden = false; cBtn.innerHTML = `${I.svg("stop", 12)}<span>终止任务</span>`; cBtn.dataset.taskId = running[0].id; fm.hidden = true; }
    else { cBtn.hidden = true; cBtn.dataset.taskId = ""; fm.hidden = false; fm.textContent = `${STATE?.version ? "v" + STATE.version + " · " : ""}运行 ${fmtMs((LIVE.uptimeSec || 0) * 1000)}`; }
  }

  function renderSettings() {
    if (!STATE) return;
    const ep = STATE.endpoints || {}, pol = STATE.policy || {}, oa = STATE.oauth || {};
    $("drawerDirectUrl").textContent = ep.legacyMasked || ep.legacyFull || ep.oauthUrl || "-";
    const showOAuth = Boolean(pol.authMode && pol.authMode !== "legacy"); $("drawerOAuthBox").hidden = !showOAuth;
    if (showOAuth) { $("drawerOAuthUrl").textContent = ep.oauthUrl || "-"; $("drawerOAuthPin").textContent = oa.pin || "----"; $("revokeAllBtn").hidden = !(Array.isArray(oa.tokens) && oa.tokens.length); }
    $("swAllowAll").checked = Boolean(pol.allowAllPaths);
    const roots = Array.isArray(pol.allowedRoots) ? pol.allowedRoots : [];
    $("drawerRootsList").innerHTML = roots.length ? roots.map((r, i) => `<div class="root-item"><span class="root-path mono" title="${esc(r)}">${esc(r)}</span><button class="icon-btn icon-xs" type="button" data-action="rm-root" data-idx="${i}" aria-label="移除">${I.svg("close", 12)}</button></div>`).join("") : '<span class="d-sub">未配置白名单目录</span>';
    const rawGrps = pol.enabledToolGroups, grps = Array.isArray(rawGrps) && rawGrps.length ? new Set(rawGrps.map((g) => String(g).trim().toLowerCase())) : null;
    $("swGrpDesktop").checked = !grps || grps.has("desktop"); $("swGrpBrowser").checked = !grps || grps.has("browser"); $("swGrpMemory").checked = !grps || grps.has("memory");
    $("swAutoOpen").checked = pol.autoOpenStudio !== "off";
  }

  const renderAll = () => { renderTopbar(); renderFocus(); renderOverviewCharts(); renderFeed(); renderFooter(); renderSettings(); };

  function normalizeLive(snap) {
    if (!snap || typeof snap !== "object") return;
    const now = Date.now();
    LIVE = { ...LIVE, ...snap, inFlight: (snap.inFlight || []).map((c) => ({ ...c, _clientStartMs: now - (Number(c.elapsedMs) || 0) })), tasks: (snap.tasks || []).map((t) => ({ ...t, _clientStartMs: now - (Number(t.elapsedMs) || 0) })) };
  }

  function applySseEvent(evt) {
    if (!evt?.type) return;
    const d = (evt.data && typeof evt.data === "object") ? evt.data : evt;
    switch (evt.type) {
      case "hello": sseState = "open"; renderTopbar(); renderFeed(); return;
      case "schema_update": LIVE.tokenStats = { ...(LIVE.tokenStats || {}), schemaTokens: Number(d.schemaTokens) || 0, schemaToolCount: Number(d.schemaToolCount) || 0 }; return renderOverviewCharts();
      case "call_start":
        if (echoTimer) { clearTimeout(echoTimer); echoTimer = null; } execEcho = null;
        LIVE.inFlight = [...(LIVE.inFlight || []).filter((x) => x.callId !== d.callId), { callId: d.callId, toolName: d.toolName || "", argsSummary: d.argsSummary || "", startedMs: d.startedMs || Date.now(), progressTail: d.progressTail || "", _clientStartMs: Date.now() - (Number(d.elapsedMs) || 0) }];
        renderFocus(); renderOverviewCharts(); return;
      case "call_progress": { const it = (LIVE.inFlight || []).find((x) => x.callId === d.callId); if (it) { it.progressTail = d.progressTail ?? d.tail ?? ""; renderFocus(); } return; }
      case "call_end": {
        const prev = (LIVE.inFlight || []).find((x) => x.callId === d.callId);
        LIVE.inFlight = (LIVE.inFlight || []).filter((x) => x.callId !== d.callId); flashCallId = d.callId || null;
        const inT = Number(d.inTokens) || 0, outT = Number(d.outTokens) || 0;
        LIVE.recentActivity = [{ callId: d.callId, ts: d.ts || evt.ts || new Date().toISOString(), toolName: d.toolName || prev?.toolName || "", argsSummary: d.argsSummary ?? prev?.argsSummary ?? "", ok: d.ok !== false, durationMs: Number(d.durationMs) || 0, errorSummary: d.errorSummary || "", resultSummary: d.resultSummary || "", inTokens: inT, outTokens: outT, savedTokens: Number(d.savedTokens) || 0 }, ...(LIVE.recentActivity || [])].slice(0, 60);
        if (d.speedStats) LIVE.speedStats = d.speedStats; if (d.tokenStats) LIVE.tokenStats = d.tokenStats; if (d.windowStats) LIVE.windowStats = d.windowStats;
        if (!LIVE.inFlight.length && !(LIVE.tasks || []).some((t) => t.status === "running")) {
          if (echoTimer) clearTimeout(echoTimer);
          execEcho = { toolName: d.toolName || prev?.toolName || "", ok: d.ok !== false, durationMs: Number(d.durationMs) || 0, totalTokens: inT + outT };
          echoTimer = setTimeout(() => { execEcho = null; echoTimer = null; renderFocus(); }, 420);
        }
        renderFocus(); renderOverviewCharts(); renderFeed(); renderFooter(); return;
      }
      case "task_update": {
        const tid = d.id || d.taskId; if (!tid) return;
        const tasks = [...(LIVE.tasks || [])], idx = tasks.findIndex((t) => t.id === tid), merged = { ...(idx >= 0 ? tasks[idx] : {}), ...d, id: tid };
        if (merged.status === "running" && !merged._clientStartMs) merged._clientStartMs = Date.now() - (Number(merged.elapsedMs) || 0);
        if (idx >= 0) tasks[idx] = merged; else tasks.unshift(merged);
        LIVE.tasks = tasks.slice(0, 20); LIVE.runningTasksCount = LIVE.tasks.filter((t) => t.status === "running").length;
        renderFocus(); renderFooter(); return;
      }
      case "task_tail": { const t = (LIVE.tasks || []).find((x) => x.id === (d.id || d.taskId)); if (t) { if (d.stdoutTail !== undefined) t.stdoutTail = d.stdoutTail; if (d.stderrTail !== undefined) t.stderrTail = d.stderrTail; renderFocus(); } return; }
      case "tunnel_status": LIVE.tunnel = d.tunnel || d; return renderTopbar();
      case "policy_update": { const p = d.policy || d; if (typeof p.pauseWrites === "boolean") LIVE.pauseWrites = p.pauseWrites; if (p.securityProfile) LIVE.securityProfile = p.securityProfile; if (STATE?.policy) Object.assign(STATE.policy, p); renderFooter(); renderSettings(); return; }
      case "locks_update": LIVE.activeLocks = d.activeLocks || d.locks || {}; return renderFocus();
      case "mcp_status": if (Array.isArray(d.externalMcp || d.servers)) { LIVE.externalMcp = d.externalMcp || d.servers; renderTopbar(); } return;
    }
  }

  const fetchLive = async () => { const s = await apiGet("/api/live"); if (s) { normalizeLive(s); renderAll(); } };
  const fetchState = async () => { const s = await apiGet("/api/state"); if (s) { STATE = s; renderAll(); } };

  function connectSse() {
    if (sseTimer) { clearTimeout(sseTimer); sseTimer = null; }
    if (es) { try { es.close(); } catch {} es = null; }
    sseState = "connecting"; renderTopbar(); renderFeed();
    try {
      es = new EventSource("/api/events");
      es.onopen = () => { const wasDown = sseBackoff > 1500; sseState = "open"; sseBackoff = 1500; renderTopbar(); renderFeed(); if (wasDown) fetchLive(); };
      es.onmessage = (ev) => { try { applySseEvent(JSON.parse(ev.data)); } catch {} };
      es.onerror = () => {
        try { es.close(); } catch {} es = null; sseState = "offline"; renderTopbar(); renderFeed();
        fetch("/api/live", { credentials: "same-origin", headers: { "X-Hub-CSRF": CSRF } }).then((r) => guard403(r.status)).catch(() => {});
        const wait = sseBackoff; sseBackoff = Math.min(15000, Math.round(sseBackoff * 1.8));
        sseTimer = setTimeout(connectSse, wait);
      };
    } catch { sseState = "offline"; renderTopbar(); renderFeed(); }
  }

  async function reconnectMcp() {
    const mcp = primaryMcp(); toast(`正在重连 ${mcp?.id || "MCP"}...`);
    const out = await apiPost("/api/mcp-hub/reconnect", mcp?.id ? { server: mcp.id } : {});
    toast(out?.ok ? "重连完成" : (out?.error || "重连失败")); fetchLive();
  }
  async function updatePolicy(patch, okMsg) {
    const out = await apiPost("/api/policy", patch);
    if (out?.ok) { if (STATE?.policy) Object.assign(STATE.policy, patch); if (typeof patch.pauseWrites === "boolean") LIVE.pauseWrites = patch.pauseWrites; renderAll(); if (okMsg) toast(okMsg); }
    else { toast(out?.error || "策略更新失败"); fetchState(); }
  }
  const addRoot = () => { const v = $("newRootInput").value.trim(); if (!v) return; const roots = [...(STATE?.policy?.allowedRoots || [])]; if (!roots.includes(v)) roots.push(v); $("newRootInput").value = ""; updatePolicy({ allowedRoots: roots }, "已添加目录"); };

  C.bindTokenHover($("tokSvg"), $("tokTip"), $("tokWrap"), () => tokPts, fmtClock);
  C.bindLatencyHover($("trendSvg"), $("chartTip"), $("trendWrap"), () => chartPts, fmtClock);
  $("mainTabs").onclick = (e) => { const b = e.target.closest("[data-tab]"); if (b) switchTab(b.getAttribute("data-tab")); };
  $("copyTopBtn").onclick = () => copyText(STATE?.endpoints?.legacyFull || STATE?.endpoints?.oauthUrl, "已复制直连端点");
  $("pillMcp").onclick = reconnectMcp; $("drawerReconnectMcpBtn").onclick = reconnectMcp;
  $("sseStatusBtn").onclick = () => { sseBackoff = 1500; connectSse(); fetchLive(); };
  $("pauseWritesBtn").onclick = () => { const n = !LIVE.pauseWrites; updatePolicy({ pauseWrites: n }, n ? "已暂停远程写入 (423)" : "已恢复写入"); };
  $("cancelTaskBtn").onclick = async () => { const id = $("cancelTaskBtn").dataset.taskId; if (!id) return; const out = await apiPost("/api/tasks/cancel", { id }); toast(out?.ok ? "已发送终止信号" : (out?.error || "终止失败")); };
  $("copyDirectBtn").onclick = () => copyText(STATE?.endpoints?.legacyFull || STATE?.endpoints?.oauthUrl, "已复制直连链接");
  $("copyOAuthBtn").onclick = () => copyText(STATE?.endpoints?.oauthUrl, "已复制 OAuth 端点");
  $("rotatePinBtn").onclick = async () => { if ((await apiPost("/api/oauth/rotate-pin"))?.ok) { toast("已换新 PIN"); fetchState(); } };
  $("revokeAllBtn").onclick = async () => { if ((await apiPost("/api/oauth/revoke", { all: true }))?.ok) { toast("已吊销全部 Token"); fetchState(); } };
  $("swAllowAll").onchange = (e) => updatePolicy({ allowAllPaths: e.target.checked }, e.target.checked ? "已允许任意路径" : "已开启白名单限制");
  const CORE_GROUPS = ["core", "git", "exec", "agents", "mcp_hub"], OPT_GROUPS = [["swGrpDesktop", "desktop"], ["swGrpBrowser", "browser"], ["swGrpMemory", "memory"]];
  const syncToolGroups = () => { const opt = OPT_GROUPS.filter(([id]) => $(id).checked).map(([, g]) => g); updatePolicy({ enabledToolGroups: opt.length === OPT_GROUPS.length ? null : [...CORE_GROUPS, ...opt] }, "已更新工具组（秒级热生效）"); };
  OPT_GROUPS.forEach(([id]) => { $(id).onchange = syncToolGroups; });
  $("addRootBtn").onclick = addRoot; $("newRootInput").onkeydown = (e) => { if (e.key === "Enter") addRoot(); };
  $("drawerRootsList").onclick = (e) => { const b = e.target.closest("[data-action='rm-root']"); if (b) updatePolicy({ allowedRoots: (STATE?.policy?.allowedRoots || []).filter((_, i) => i !== Number(b.getAttribute("data-idx"))) }, "已移除目录"); };
  $("themeSeg").onclick = (e) => { const b = e.target.closest("[data-theme-val]"); if (b) applyTheme(b.getAttribute("data-theme-val")); };
  $("swAutoOpen").onchange = (e) => updatePolicy({ autoOpenStudio: e.target.checked ? "on-activity" : "off" }, "已保存弹窗设置");
  $("popoutBtn").onclick = async () => { const out = await apiPost("/api/studio/popout", { mode: "app" }); toast(out?.ok ? "已打开右侧抽屉" : (out?.error || "打开失败")); };
  const applyRange = (r, persist = true) => { metricsRange = ["today", "24h", "30d", "session"].includes(r) ? r : "today"; if (persist) { try { localStorage.setItem("hub_metrics_range_v52", metricsRange); } catch {} } document.querySelectorAll("#rangeTabs [data-range]").forEach((el) => el.classList.toggle("active", el.getAttribute("data-range") === metricsRange)); renderOverviewCharts(); syncNativeStatus(); };
  $("rangeTabs").onclick = (e) => { const b = e.target.closest("[data-range]"); if (b) applyRange(b.getAttribute("data-range")); }; $("anaTabs").onclick = (e) => { const b = e.target.closest("[data-ana]"); if (!b) return; anaTab = b.getAttribute("data-ana"); document.querySelectorAll("#anaTabs [data-ana]").forEach((el) => el.classList.toggle("active", el.getAttribute("data-ana") === anaTab)); renderOverviewCharts(); };
  $("focusCard").onclick = async (e) => { const b = e.target.closest("[data-action]"); if (!b) return; if (b.getAttribute("data-action") === "cancel-task") { const out = await apiPost("/api/tasks/cancel", { id: b.getAttribute("data-id") }); toast(out?.ok ? "任务已终止" : (out?.error || "终止失败")); } else if (b.getAttribute("data-action") === "release-locks") { await apiPost("/api/locks/release", {}); LIVE.activeLocks = {}; renderFocus(); toast("已释放独占锁"); } };
  $("feedList").onclick = (e) => { const r = e.target.closest(".feed-row"); if (r) { const cid = r.getAttribute("data-call-id"); expandedCallId = expandedCallId === cid ? null : cid; renderFeed(); } };
  $("feedFilters").onclick = (e) => { const b = e.target.closest("[data-filter]"); if (!b) return; feedFilter = b.getAttribute("data-filter"); document.querySelectorAll("#feedFilters [data-filter]").forEach((el) => el.classList.toggle("active", el.getAttribute("data-filter") === feedFilter)); renderFeed(); };
  $("logSearch").oninput = (e) => { logQuery = e.target.value || ""; renderFeed(); };
  $("clearFeedBtn").onclick = () => { clearedBeforeMs = Date.now(); expandedCallId = null; toast("已清空当前显示"); renderFeed(); };

  if (nativeHost) {
    const pinBtn = $("pinBtn"), colBtn = $("collapseBtn"), hoRow = $("hoverOpenRow"), hoSw = $("swHoverOpen");
    pinBtn.hidden = false; colBtn.hidden = false; hoRow.hidden = false; $("popoutRow").hidden = true;
    pinBtn.onclick = () => { try { nativeHost.postMessage({ type: "togglePin" }); } catch {} };
    colBtn.onclick = () => { try { nativeHost.postMessage({ type: "collapse" }); } catch {} };
    hoSw.onchange = (e) => { try { nativeHost.postMessage({ type: "setHoverOpen", enabled: e.target.checked }); } catch {}; toast(e.target.checked ? "已开启鼠标移入右侧展开" : "已改为仅点击右侧把手展开"); };
    const applyPinUi = (on) => { pinBtn.classList.toggle("active", on); pinBtn.setAttribute("aria-pressed", on ? "true" : "false"); pinBtn.title = on ? "取消置顶" : "窗口置顶"; };
    nativeHost.addEventListener("message", (ev) => {
      try {
        const d = typeof ev?.data === "string" ? JSON.parse(ev.data) : ev?.data;
        if (d?.type === "pinState") applyPinUi(Boolean(d.pinned));
        if (d?.type === "dockState") { applyPinUi(Boolean(d.pinned)); if (typeof d.hoverOpen === "boolean") hoSw.checked = d.hoverOpen; if (typeof d.expanded === "boolean") { panelExpanded = d.expanded; syncTicker(); } }
      } catch {}
    });
  }
  mountIcons();
  document.addEventListener("visibilitychange", syncTicker);
  window.matchMedia?.("(prefers-color-scheme: dark)")?.addEventListener?.("change", () => { if (theme === "system") syncNativeTheme(); });
  try { applyTheme(localStorage.getItem("hub_theme_v47") || "dark"); } catch { applyTheme("dark"); } try { applyRange(localStorage.getItem("hub_metrics_range_v52") || "today", false); } catch { applyRange("today", false); }
  window.addEventListener("storage", (e) => { if (e.key === "hub_metrics_range_v52") applyRange(e.newValue || "today", false); }); Promise.all([fetchState(), fetchLive()]).then(connectSse); setInterval(fetchLive, 60000); setInterval(() => { if ((LIVE.recentActivity || []).length) renderFeed(); }, 10000);
})();