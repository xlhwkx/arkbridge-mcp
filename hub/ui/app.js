(function () {
  "use strict";
  const $ = (id) => document.getElementById(id), nativeHost = window.chrome?.webview || null;
  let STATE = null, expandedCallId = null, es = null, sseState = "connecting", sseBackoff = 1500, sseTimer = null, tickTimer = null, theme = "system", feedFilter = "all", clearedBeforeMs = 0, flashCallId = null, panelExpanded = true;
  let LIVE = { uptimeSec: 0, inFlight: [], recentActivity: [], tasks: [], runningTasksCount: 0, activeLocks: {}, pauseWrites: false, securityProfile: "power", tunnel: { mode: "none", status: "local", readyConnections: 0 }, externalMcp: [], speedStats: { totalCalls: 0, errCount: 0, lastMs: 0, p50Ms: 0, p95Ms: 0, recentMs: [] } };

  const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const fmtMs = (ms) => { const n = Math.max(0, Math.round(Number(ms) || 0)); return n < 1000 ? `${n}ms` : (n < 60000 ? `${(n / 1000).toFixed(1)}s` : `${Math.floor(n / 60000)}m${Math.floor((n % 60000) / 1000)}s`); };
  const fmtRel = (iso) => { const t = Date.parse(iso || ""); if (!Number.isFinite(t)) return ""; const d = Math.max(0, Date.now() - t); return d < 5000 ? "刚刚" : (d < 60000 ? `${Math.floor(d / 1000)}s前` : (d < 3600000 ? `${Math.floor(d / 60000)}m前` : `${Math.floor(d / 3600000)}h前`)); };
  const fmtClock = (iso) => { const d = new Date(iso || Date.now()); return Number.isNaN(d.getTime()) ? "--:--:--" : d.toTimeString().slice(0, 8); };
  const toast = (msg) => { const el = $("toast"); el.textContent = msg; el.classList.add("show"); clearTimeout(toast._t); toast._t = setTimeout(() => el.classList.remove("show"), 2000); };

  function guard403(status) {
    if (status !== 403) return false;
    try { const last = Number(sessionStorage.getItem("hub_csrf_reload") || 0); if (Date.now() - last > 3000) { sessionStorage.setItem("hub_csrf_reload", String(Date.now())); location.reload(); return true; } } catch {}
    return false;
  }
  const apiGet = async (p) => { const r = await fetch(p, { credentials: "same-origin", headers: { "X-Hub-CSRF": CSRF } }); return guard403(r.status) ? null : (r.ok ? r.json() : null); };
  const apiPost = async (p, body = {}) => { const r = await fetch(p, { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json", "X-Hub-CSRF": CSRF }, body: JSON.stringify(body) }); return guard403(r.status) ? { ok: false } : r.json().catch(() => ({ ok: false })); };
  const copyText = (txt, okMsg = "已复制") => (!txt || txt === "-") ? toast("暂无可复制内容") : navigator.clipboard?.writeText(txt).then(() => toast(okMsg)).catch(() => toast(txt));
  const primaryMcp = () => { const l = Array.isArray(LIVE.externalMcp) ? LIVE.externalMcp : []; return l.find((s) => s.enabled) || l[0] || null; };

  function syncNativeTheme() { if (!nativeHost) return; const isDark = theme === "dark" || (theme === "system" && Boolean(window.matchMedia?.("(prefers-color-scheme: dark)")?.matches)); try { nativeHost.postMessage({ type: "setTheme", dark: isDark }); } catch {} }
  function applyTheme(val) { theme = ["system", "light", "dark"].includes(val) ? val : "system"; if (theme === "system") document.documentElement.removeAttribute("data-theme"); else document.documentElement.setAttribute("data-theme", theme); try { localStorage.setItem("hub_theme", theme); } catch {} document.querySelectorAll("[data-theme-val]").forEach((b) => b.classList.toggle("active", b.getAttribute("data-theme-val") === theme)); syncNativeTheme(); }

  function syncNativeStatus() {
    if (!nativeHost) return;
    const inF = LIVE.inFlight || [], run = (LIVE.tasks || []).filter((t) => t.status === "running"), act = inF.length + run.length;
    const state = sseState !== "open" ? "offline" : (act > 0 ? "busy" : "ok");
    try { nativeHost.postMessage({ type: "setStatus", activeCount: act, tool: inF[0]?.toolName || run[0]?.target || "", totalCalls: Number(LIVE.speedStats?.totalCalls) || 0, state }); } catch {}
  }

  function renderZone1() {
    const busyNow = (LIVE.inFlight || []).length > 0 || (LIVE.tasks || []).some((t) => t.status === "running");
    $("dotHub").className = "dot " + (sseState !== "open" ? (sseState === "connecting" ? "warn" : "err") : (busyNow ? "busy" : "ok"));
    $("pillHub").title = `Hub ${STATE?.version ? "v" + STATE.version + " · " : ""}运行 ${fmtMs((LIVE.uptimeSec || 0) * 1000)}`;
    const tun = LIVE.tunnel || {}, st = tun.status || "local";
    $("dotTunnel").className = "dot " + (st === "online" ? "ok" : (st === "connecting" ? "warn" : (st === "offline" ? "err" : "off")));
    $("txtTunnel").textContent = st === "online" ? (tun.readyConnections > 0 ? `隧道 ${tun.readyConnections}` : "隧道") : (st === "connecting" ? "隧道中" : (st === "offline" ? "隧道断" : "本地"));
    $("pillTunnel").title = [tun.mode || "local", tun.protocol, tun.publicDomain, st].filter(Boolean).join(" · ");
    const hasMcp = Array.isArray(LIVE.externalMcp) && LIVE.externalMcp.length > 0;
    $("pillMcp").hidden = !hasMcp;
    $("drawerMcpGroup").hidden = !hasMcp;
    const mcp = primaryMcp(), label = mcp?.id ? mcp.id[0].toUpperCase() + mcp.id.slice(1) : "MCP";
    if (!mcp) { $("dotMcp").className = "dot off"; $("txtMcp").textContent = "MCP"; $("pillMcp").title = "未配置外部 MCP"; }
    else if (mcp.connected) { $("dotMcp").className = "dot ok"; $("txtMcp").textContent = `${label} ${mcp.toolCount || 0}`; $("pillMcp").title = `${mcp.id} 已连接 (${mcp.toolCount || 0} 工具，点击重连)`; }
    else if (mcp.mode === "catalog" && mcp.enabled && !mcp.circuitOpen) { $("dotMcp").className = mcp.toolCount > 0 ? "dot ok" : "dot off"; $("txtMcp").textContent = mcp.toolCount > 0 ? `${label} ${mcp.toolCount}` : `${label} 按需`; $("pillMcp").title = `${mcp.id} 目录代理（${mcp.toolCount > 0 ? `缓存 ${mcp.toolCount} 工具` : "按需加载"}，点击预连）`; }
    else { $("dotMcp").className = "dot " + (mcp.circuitOpen ? "err" : (mcp.enabled ? "warn" : "off")); $("txtMcp").textContent = `${label} 离线`; $("pillMcp").title = `${mcp.id} 未连接，点击重连`; }
    $("drawerReconnectMcpBtn").textContent = `重连 ${label}`;
    $("drawerMcpStatus").textContent = mcp ? `${mcp.id} (${mcp.mode === "catalog" ? "按需" : "直连"}): ${mcp.connected ? `已连 (${mcp.toolCount || 0} 工具)` : (mcp.mode === "catalog" && mcp.toolCount > 0 ? `缓存 ${mcp.toolCount} 工具` : "未连接")}` : "未配置外部 MCP";
    syncNativeStatus();
  }

  function syncTicker() {
    const active = ((LIVE.inFlight || []).length > 0 || (LIVE.tasks || []).some((t) => t.status === "running")) && panelExpanded && !document.hidden;
    if (active && !tickTimer) {
      tickTimer = setInterval(() => document.querySelectorAll("[data-started]").forEach((el) => {
        const s = Number(el.getAttribute("data-started")) || 0; if (s > 0) el.textContent = fmtMs(Date.now() - s);
      }), 100);
    } else if (!active && tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  }

  function renderZone2() {
    const inFlight = LIVE.inFlight || [], running = (LIVE.tasks || []).filter((t) => t.status === "running");
    const active = inFlight.length > 0 || running.length > 0;
    $("focusCard").classList.toggle("is-active", active);
    if (!active) {
      const tag = LIVE.pauseWrites ? "已暂停写入" : (LIVE.securityProfile || "power");
      $("focusBody").innerHTML = `<div class="focus-idle"><span class="focus-idle-left"><i class="dot ${LIVE.pauseWrites ? "warn" : "ok"}"></i><span>空闲就绪 · 等待指令</span></span><span class="mono focus-tag">${esc(tag)}</span></div>`;
    } else {
      const html = [];
      for (const c of inFlight) {
        const s = c._clientStartMs || Math.min(Date.now(), Number(c.startedMs) || Date.now());
        html.push(`<div class="focus-item"><div class="focus-head"><span class="focus-name mono"><span class="focus-mark">▶</span>${esc(c.toolName)}</span><span class="focus-right"><span class="focus-timer mono num" data-started="${s}">${fmtMs(Date.now() - s)}</span></span></div>${c.argsSummary ? `<div class="focus-args mono" title="${esc(c.argsSummary)}">${esc(c.argsSummary)}</div>` : ""}${c.progressTail ? `<div class="focus-tail mono">${esc(c.progressTail)}</div>` : ""}</div>`);
      }
      for (const t of running) {
        const s = t._clientStartMs || (Date.now() - (Number(t.elapsedMs) || 0)), tail = String(t.stderrTail || t.stdoutTail || "").trim();
        html.push(`<div class="focus-item"><div class="focus-head"><span class="focus-name mono"><span class="focus-mark">⚙</span>${esc(t.target || t.label || t.id)}</span><span class="focus-right"><span class="focus-timer mono num" data-started="${s}">${fmtMs(Date.now() - s)}</span><button class="btn btn-xs btn-danger-soft" type="button" data-action="cancel-task" data-id="${esc(t.id)}">终止</button></span></div>${t.label && t.label !== t.target ? `<div class="focus-args mono">${esc(t.label)}</div>` : ""}${tail ? `<div class="focus-tail mono">${esc(tail)}</div>` : ""}</div>`);
      }
      $("focusBody").innerHTML = html.join("");
    }
    const locks = LIVE.activeLocks || {}, keys = Object.keys(locks), lb = $("locksBar");
    if (!keys.length) { lb.hidden = true; lb.innerHTML = ""; }
    else {
      const desc = keys.map((k) => `${k}(${locks[k]?.tool || "占用"}${locks[k]?.inFlight ? "" : ` ${locks[k]?.remainingSec || 0}s`})`).join(" · ");
      lb.hidden = false; lb.innerHTML = `<span class="locks-text mono" title="${esc(desc)}">锁: ${esc(desc)}</span><button class="btn btn-xs btn-danger-soft" type="button" data-action="release-locks">释放锁</button>`;
    }
    syncTicker();
    syncNativeStatus();
    const dotBusy = inFlight.length > 0 || running.length > 0;
    if (sseState === "open") $("dotHub").className = "dot " + (dotBusy ? "busy" : "ok");
  }

  function renderZone3() {
    const s = LIVE.speedStats || {}, recent = (s.recentMs || []).slice(-36), tot = Number(s.totalCalls) || 0, errN = Number(s.errCount) || 0;
    const okPct = tot > 0 ? Math.max(0, Math.round(((tot - errN) / tot) * 100)) : 100;
    $("speedMetrics").textContent = (tot > 0 || recent.length) ? `总计 ${tot} · 成功 ${okPct}% · 末次 ${fmtMs(s.lastMs)} · P50 ${fmtMs(s.p50Ms)} · P95 ${fmtMs(s.p95Ms)}` : "总计 0 · 末次 — · P50 — · P95 —";
    const actN = (LIVE.inFlight || []).length + (LIVE.tasks || []).filter((t) => t.status === "running").length;
    $("speedActiveBadge").hidden = actN === 0;
    if (actN > 0) $("speedActiveBadge").textContent = `⚡ ${actN}`;
    $("speedErrBadge").textContent = `错误 ${errN}`; $("speedErrBadge").classList.toggle("has-err", errN > 0);
    const maxMs = Math.max(10, ...recent.map((x) => Number(x.ms) || 0)), pad = 36 - recent.length, bars = [];
    for (let i = 0; i < 36; i++) {
      const x = i * 10 + 1;
      if (i < pad) bars.push(`<rect x="${x}" y="20" width="7" height="2" rx="1" fill="var(--line)"></rect>`);
      else {
        const it = recent[i - pad], ms = Math.max(0, Number(it.ms) || 0), h = Math.max(3, Math.round((Math.log1p(ms) / Math.log1p(maxMs)) * 20));
        const fill = it.ok === false ? "var(--red)" : (ms >= 500 ? "var(--amber)" : "var(--accent)");
        bars.push(`<rect x="${x}" y="${22 - h}" width="7" height="${h}" rx="1.5" fill="${fill}"><title>${esc(it.tool || "")} · ${fmtMs(ms)}</title></rect>`);
      }
    }
    $("speedSpark").innerHTML = bars.join("");
  }

  function renderZone4() {
    const raw = (LIVE.recentActivity || []).filter((r) => !clearedBeforeMs || (Date.parse(r.ts || "") || 0) >= clearedBeforeMs);
    const list = feedFilter === "err" ? raw.filter((r) => r.ok === false) : raw;
    $("feedCount").textContent = String(list.length);
    $("sseDot").className = "dot " + (sseState === "open" ? "ok" : (sseState === "connecting" ? "warn" : "err"));
    $("sseText").textContent = sseState === "open" ? "实时" : (sseState === "connecting" ? "重连中" : "离线");
    const el = $("feedList");
    if (!list.length) { el.innerHTML = `<div class="feed-empty">${feedFilter === "err" ? "暂无错误记录" : "暂无执行记录"}</div>`; return; }
    el.innerHTML = list.slice(0, 60).map((r, i) => {
      const cid = String(r.callId || `r_${i}`), open = expandedCallId === cid, isErr = r.ok === false, isNew = flashCallId && flashCallId === cid;
      const argPart = isErr ? (r.errorSummary || r.argsSummary || "执行失败") : (r.argsSummary || "—");
      const resPart = !isErr && r.resultSummary ? `<span class="feed-res">→ ${esc(r.resultSummary)}</span>` : "";
      return `<div class="feed-row${isNew ? " is-new" : ""}" data-call-id="${esc(cid)}"><div class="feed-line1"><i class="dot ${isErr ? "err" : "ok"}"></i><span class="feed-tool mono" title="${esc(r.toolName)}">${esc(r.toolName)}</span><span class="feed-meta num mono"><span>${fmtMs(r.durationMs)}</span><span>${esc(fmtRel(r.ts))}</span></span></div><div class="feed-line2 mono${isErr ? " is-err" : ""}" title="${esc(argPart)}">${esc(argPart)}${resPart}</div>${open ? `<div class="feed-detail mono"><div class="feed-detail-row"><span>${esc(fmtClock(r.ts))} · ${isErr ? "失败" : "成功"}</span><span>${fmtMs(r.durationMs)}</span></div>${r.argsSummary ? `<pre class="feed-detail-pre">参数: ${esc(r.argsSummary)}</pre>` : ""}${isErr && r.errorSummary ? `<pre class="feed-detail-pre is-err">错误: ${esc(r.errorSummary)}</pre>` : ""}${!isErr && r.resultSummary ? `<pre class="feed-detail-pre">结果: ${esc(r.resultSummary)}</pre>` : ""}</div>` : ""}</div>`;
    }).join("");
    flashCallId = null;
  }

  function renderZone5() {
    const paused = Boolean(LIVE.pauseWrites), pBtn = $("pauseWritesBtn"), sBtn = $("secondaryBtn"), running = (LIVE.tasks || []).filter((t) => t.status === "running");
    pBtn.classList.toggle("active", paused); pBtn.textContent = paused ? "恢复写入" : "暂停写入 (423)";
    if (running.length) { sBtn.textContent = "终止任务"; sBtn.className = "btn btn-sec btn-danger-soft"; sBtn.dataset.mode = "cancel"; sBtn.dataset.taskId = running[0].id; }
    else { sBtn.textContent = "复制链接"; sBtn.className = "btn btn-sec"; sBtn.dataset.mode = "copy"; sBtn.dataset.taskId = ""; }
  }

  function renderDrawer() {
    if (!STATE) return;
    const ep = STATE.endpoints || {}, pol = STATE.policy || {}, oa = STATE.oauth || {};
    $("drawerDirectUrl").textContent = ep.legacyMasked || ep.legacyFull || ep.oauthUrl || "-";
    const showOAuth = Boolean(pol.authMode && pol.authMode !== "legacy");
    $("drawerOAuthBox").hidden = !showOAuth;
    if (showOAuth) { $("drawerOAuthUrl").textContent = ep.oauthUrl || "-"; $("drawerOAuthPin").textContent = oa.pin || "----"; $("revokeAllBtn").hidden = !(Array.isArray(oa.tokens) && oa.tokens.length); }
    $("swAllowAll").checked = Boolean(pol.allowAllPaths);
    const roots = Array.isArray(pol.allowedRoots) ? pol.allowedRoots : [];
    $("drawerRootsList").innerHTML = roots.length ? roots.map((r, i) => `<div class="root-item"><span class="root-path mono" title="${esc(r)}">${esc(r)}</span><button class="btn btn-xs btn-danger-soft" type="button" data-action="rm-root" data-idx="${i}">×</button></div>`).join("") : '<span class="d-sub">未配置白名单目录</span>';
    const rawGrps = pol.enabledToolGroups;
    const grps = Array.isArray(rawGrps) && rawGrps.length ? new Set(rawGrps.map((g) => String(g).trim().toLowerCase())) : null;
    $("swGrpDesktop").checked = !grps || grps.has("desktop");
    $("swGrpBrowser").checked = !grps || grps.has("browser");
    $("swGrpMemory").checked = !grps || grps.has("memory");
    $("swAutoOpen").checked = pol.autoOpenStudio !== "off";
  }

  const renderAll = () => { renderZone1(); renderZone2(); renderZone3(); renderZone4(); renderZone5(); renderDrawer(); };

  function normalizeLive(snap) {
    if (!snap || typeof snap !== "object") return;
    const now = Date.now();
    LIVE = {
      ...LIVE, ...snap,
      inFlight: (snap.inFlight || []).map((c) => ({ ...c, _clientStartMs: now - (Number(c.elapsedMs) || 0) })),
      tasks: (snap.tasks || []).map((t) => ({ ...t, _clientStartMs: now - (Number(t.elapsedMs) || 0) }))
    };
  }
  function pushLocalSpeed(tool, ms, ok) {
    const s = LIVE.speedStats || (LIVE.speedStats = { totalCalls: 0, errCount: 0, lastMs: 0, p50Ms: 0, p95Ms: 0, recentMs: [] });
    s.totalCalls = (Number(s.totalCalls) || 0) + 1; if (!ok) s.errCount = (Number(s.errCount) || 0) + 1; s.lastMs = Number(ms) || 0;
    s.recentMs = [...(s.recentMs || []), { ts: new Date().toISOString(), tool, ms: s.lastMs, ok }].slice(-24);
    const sorted = s.recentMs.map((x) => x.ms).sort((a, b) => a - b);
    if (sorted.length) { s.p50Ms = sorted[Math.floor((sorted.length - 1) * 0.5)]; s.p95Ms = sorted[Math.floor((sorted.length - 1) * 0.95)]; }
  }

  function applySseEvent(evt) {
    if (!evt?.type) return;
    const d = (evt.data && typeof evt.data === "object") ? evt.data : evt;
    switch (evt.type) {
      case "hello": sseState = "open"; renderZone1(); renderZone4(); return;
      case "call_start":
        LIVE.inFlight = [...(LIVE.inFlight || []).filter((x) => x.callId !== d.callId), { callId: d.callId, toolName: d.toolName || "", argsSummary: d.argsSummary || "", startedMs: d.startedMs || Date.now(), progressTail: d.progressTail || "", _clientStartMs: Date.now() - (Number(d.elapsedMs) || 0) }];
        renderZone2(); renderZone3(); return;
      case "call_progress": { const it = (LIVE.inFlight || []).find((x) => x.callId === d.callId); if (it) { it.progressTail = d.progressTail ?? d.tail ?? ""; renderZone2(); } return; }
      case "call_end": {
        const prev = (LIVE.inFlight || []).find((x) => x.callId === d.callId);
        LIVE.inFlight = (LIVE.inFlight || []).filter((x) => x.callId !== d.callId);
        flashCallId = d.callId || null;
        LIVE.recentActivity = [{ callId: d.callId, ts: d.ts || evt.ts || new Date().toISOString(), toolName: d.toolName || prev?.toolName || "", argsSummary: d.argsSummary ?? prev?.argsSummary ?? "", ok: d.ok !== false, durationMs: Number(d.durationMs) || 0, errorSummary: d.errorSummary || "", resultSummary: d.resultSummary || "" }, ...(LIVE.recentActivity || [])].slice(0, 60);
        if (d.speedStats) LIVE.speedStats = d.speedStats; else pushLocalSpeed(d.toolName || "", d.durationMs, d.ok !== false);
        renderZone2(); renderZone3(); renderZone4(); renderZone5(); return;
      }
      case "task_update": {
        const tid = d.id || d.taskId; if (!tid) return;
        const tasks = [...(LIVE.tasks || [])], idx = tasks.findIndex((t) => t.id === tid), merged = { ...(idx >= 0 ? tasks[idx] : {}), ...d, id: tid };
        if (merged.status === "running" && !merged._clientStartMs) merged._clientStartMs = Date.now() - (Number(merged.elapsedMs) || 0);
        if (idx >= 0) tasks[idx] = merged; else tasks.unshift(merged);
        LIVE.tasks = tasks.slice(0, 20); LIVE.runningTasksCount = LIVE.tasks.filter((t) => t.status === "running").length;
        renderZone2(); renderZone5(); return;
      }
      case "task_tail": {
        const t = (LIVE.tasks || []).find((x) => x.id === (d.id || d.taskId));
        if (t) { if (d.stdoutTail !== undefined) t.stdoutTail = d.stdoutTail; if (d.stderrTail !== undefined) t.stderrTail = d.stderrTail; if (d.elapsedMs !== undefined) t.elapsedMs = d.elapsedMs; renderZone2(); }
        return;
      }
      case "tunnel_status": LIVE.tunnel = d.tunnel || d; return renderZone1();
      case "policy_update": { const p = d.policy || d; if (typeof p.pauseWrites === "boolean") LIVE.pauseWrites = p.pauseWrites; if (p.securityProfile) LIVE.securityProfile = p.securityProfile; if (STATE?.policy) Object.assign(STATE.policy, p); renderZone2(); renderZone5(); renderDrawer(); return; }
      case "locks_update": LIVE.activeLocks = d.activeLocks || d.locks || {}; return renderZone2();
      case "mcp_status": if (Array.isArray(d.externalMcp || d.servers)) { LIVE.externalMcp = d.externalMcp || d.servers; renderZone1(); } return;
    }
  }

  const fetchLive = async () => { const s = await apiGet("/api/live"); if (s) { normalizeLive(s); renderAll(); } };
  const fetchState = async () => { const s = await apiGet("/api/state"); if (s) { STATE = s; renderAll(); } };

  function connectSse() {
    if (sseTimer) { clearTimeout(sseTimer); sseTimer = null; }
    if (es) { try { es.close(); } catch {} es = null; }
    sseState = "connecting"; renderZone1(); renderZone4();
    try {
      es = new EventSource("/api/events");
      es.onopen = () => { const wasDown = sseBackoff > 1500; sseState = "open"; sseBackoff = 1500; renderZone1(); renderZone4(); if (wasDown) fetchLive(); };
      es.onmessage = (ev) => { try { applySseEvent(JSON.parse(ev.data)); } catch {} };
      es.onerror = () => {
        try { es.close(); } catch {} es = null; sseState = "offline"; renderZone1(); renderZone4();
        fetch("/api/live", { credentials: "same-origin", headers: { "X-Hub-CSRF": CSRF } }).then((r) => guard403(r.status)).catch(() => {});
        const wait = sseBackoff; sseBackoff = Math.min(15000, Math.round(sseBackoff * 1.8));
        sseTimer = setTimeout(connectSse, wait);
      };
    } catch { sseState = "offline"; renderZone1(); renderZone4(); }
  }

  function toggleDrawer(open) {
    const bd = $("drawerBackdrop"), next = open === undefined ? bd.hidden : Boolean(open);
    bd.hidden = !next; $("drawerToggleBtn").classList.toggle("active", next);
    $("drawerToggleBtn").setAttribute("aria-expanded", next ? "true" : "false");
    if (next) fetchState();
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
  const addRoot = () => {
    const v = $("newRootInput").value.trim(); if (!v) return;
    const roots = [...(STATE?.policy?.allowedRoots || [])]; if (!roots.includes(v)) roots.push(v);
    $("newRootInput").value = ""; updatePolicy({ allowedRoots: roots }, "已添加目录");
  };

  $("drawerToggleBtn").onclick = () => toggleDrawer();
  $("drawerCloseBtn").onclick = () => toggleDrawer(false);
  $("drawerBackdrop").onclick = (e) => { if (e.target === $("drawerBackdrop")) toggleDrawer(false); };
  $("pillMcp").onclick = reconnectMcp; $("drawerReconnectMcpBtn").onclick = reconnectMcp;
  $("sseStatusBtn").onclick = () => { sseBackoff = 1500; connectSse(); fetchLive(); };
  $("pauseWritesBtn").onclick = () => { const n = !LIVE.pauseWrites; updatePolicy({ pauseWrites: n }, n ? "已暂停远程写入 (423)" : "已恢复写入"); };
  $("secondaryBtn").onclick = async () => {
    const b = $("secondaryBtn");
    if (b.dataset.mode === "cancel" && b.dataset.taskId) { const out = await apiPost("/api/tasks/cancel", { id: b.dataset.taskId }); toast(out?.ok ? "已发送终止信号" : (out?.error || "终止失败")); }
    else copyText(STATE?.endpoints?.legacyFull || STATE?.endpoints?.oauthUrl, "已复制直连链接");
  };
  $("copyDirectBtn").onclick = () => copyText(STATE?.endpoints?.legacyFull || STATE?.endpoints?.oauthUrl, "已复制直连链接");
  $("copyOAuthBtn").onclick = () => copyText(STATE?.endpoints?.oauthUrl, "已复制 OAuth 端点");
  $("rotatePinBtn").onclick = async () => { if ((await apiPost("/api/oauth/rotate-pin"))?.ok) { toast("已换新 PIN"); fetchState(); } };
  $("revokeAllBtn").onclick = async () => { if ((await apiPost("/api/oauth/revoke", { all: true }))?.ok) { toast("已吊销全部 Token"); fetchState(); } };
  $("swAllowAll").onchange = (e) => updatePolicy({ allowAllPaths: e.target.checked }, e.target.checked ? "已允许任意路径" : "已开启白名单限制");
  const CORE_GROUPS = ["core", "git", "exec", "agents", "mcp_hub"];
  const OPT_GROUPS = [["swGrpDesktop", "desktop"], ["swGrpBrowser", "browser"], ["swGrpMemory", "memory"]];
  const syncToolGroups = () => {
    const opt = OPT_GROUPS.filter(([id]) => $(id).checked).map(([, g]) => g);
    updatePolicy({ enabledToolGroups: opt.length === OPT_GROUPS.length ? null : [...CORE_GROUPS, ...opt] }, "已更新工具组（秒级热生效）");
  };
  OPT_GROUPS.forEach(([id]) => { $(id).onchange = syncToolGroups; });
  $("addRootBtn").onclick = addRoot;
  $("newRootInput").onkeydown = (e) => { if (e.key === "Enter") addRoot(); };
  $("drawerRootsList").onclick = (e) => { const b = e.target.closest("[data-action='rm-root']"); if (b) updatePolicy({ allowedRoots: (STATE?.policy?.allowedRoots || []).filter((_, i) => i !== Number(b.getAttribute("data-idx"))) }, "已移除目录"); };
  $("themeSeg").onclick = (e) => { const b = e.target.closest("[data-theme-val]"); if (b) applyTheme(b.getAttribute("data-theme-val")); };
  $("swAutoOpen").onchange = (e) => updatePolicy({ autoOpenStudio: e.target.checked ? "on-activity" : "off" }, "已保存弹窗设置");
  $("popoutBtn").onclick = async () => { const out = await apiPost("/api/studio/popout", { mode: "app" }); toast(out?.ok ? "已弹出侧边卡窗口" : (out?.error || "弹出失败")); };
  $("focusCard").onclick = async (e) => {
    const b = e.target.closest("[data-action]"); if (!b) return;
    if (b.getAttribute("data-action") === "cancel-task") { const out = await apiPost("/api/tasks/cancel", { id: b.getAttribute("data-id") }); toast(out?.ok ? "任务已终止" : (out?.error || "终止失败")); }
    else if (b.getAttribute("data-action") === "release-locks") { await apiPost("/api/locks/release", {}); LIVE.activeLocks = {}; renderZone2(); toast("已释放独占锁"); }
  };
  $("feedList").onclick = (e) => { const r = e.target.closest(".feed-row"); if (r) { const cid = r.getAttribute("data-call-id"); expandedCallId = expandedCallId === cid ? null : cid; renderZone4(); } };
  $("feedFilters").onclick = (e) => { const b = e.target.closest("[data-filter]"); if (!b) return; const f = b.getAttribute("data-filter"); if (f === "clear") { clearedBeforeMs = Date.now(); expandedCallId = null; toast("已清空当前显示"); return renderZone4(); } feedFilter = f; document.querySelectorAll("#feedFilters [data-filter]").forEach((el) => el.classList.toggle("active", el.getAttribute("data-filter") === f)); renderZone4(); };
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("drawerBackdrop").hidden) toggleDrawer(false); });

  if (nativeHost) {
    const pinBtn = $("pinBtn"), colBtn = $("collapseBtn"), hoRow = $("hoverOpenRow"), hoSw = $("swHoverOpen");
    pinBtn.hidden = false; colBtn.hidden = false; hoRow.hidden = false;
    pinBtn.onclick = () => { try { nativeHost.postMessage({ type: "togglePin" }); } catch {} };
    colBtn.onclick = () => { try { nativeHost.postMessage({ type: "collapse" }); } catch {} };
    hoSw.onchange = (e) => { try { nativeHost.postMessage({ type: "setHoverOpen", enabled: e.target.checked }); } catch {}; toast(e.target.checked ? "已开启鼠标移入右侧展开" : "已改为仅点击右侧把手展开"); };
    const applyPinUi = (on) => { pinBtn.classList.toggle("active", on); pinBtn.setAttribute("aria-pressed", on ? "true" : "false"); pinBtn.title = on ? "取消置顶" : "窗口置顶"; };
    nativeHost.addEventListener("message", (ev) => {
      try {
        const d = typeof ev?.data === "string" ? JSON.parse(ev.data) : ev?.data;
        if (d?.type === "pinState") applyPinUi(Boolean(d.pinned));
        if (d?.type === "dockState") {
          applyPinUi(Boolean(d.pinned));
          if (typeof d.hoverOpen === "boolean") hoSw.checked = d.hoverOpen;
          if (typeof d.expanded === "boolean") { panelExpanded = d.expanded; syncTicker(); }
        }
      } catch {}
    });
  }
  document.addEventListener("visibilitychange", syncTicker);
  window.matchMedia?.("(prefers-color-scheme: dark)")?.addEventListener?.("change", () => { if (theme === "system") syncNativeTheme(); });
  try { applyTheme(localStorage.getItem("hub_theme") || "system"); } catch { applyTheme("system"); }
  Promise.all([fetchState(), fetchLive()]).then(connectSse);
  setInterval(fetchLive, 60000);
  setInterval(() => { if ((LIVE.recentActivity || []).length) renderZone4(); }, 10000);
})();
