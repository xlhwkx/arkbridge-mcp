(function () {
  "use strict";
  const $ = (id) => document.getElementById(id), nativeHost = window.chrome?.webview || null;
  const I = window.HubIcons, C = window.HubCharts;
  let es = null, sseState = "connecting", sseBackoff = 1500, sseTimer = null, tickTimer = null;
  let userCharts = false, execEcho = null, echoTimer = null, lastMode = "idle", chartPts = [], tokPts = [];
  let LIVE = {
    inFlight: [], tasks: [], tunnel: { status: "local", readyConnections: 0 },
    speedStats: { totalCalls: 0, errCount: 0, lastMs: 0, p50Ms: 0, p95Ms: 0, recentMs: [] },
    tokenStats: { totalTokens: 0, inTokens: 0, outTokens: 0, savedTokens: 0, schemaTokens: 0, schemaToolCount: 0, recent: [] }
  };

  const fmtMs = (ms) => C.fmtMs(ms), fmtTok = (n) => C.fmtTok(n);
  const fmtClock = (iso) => { const d = new Date(iso || Date.now()); return Number.isNaN(d.getTime()) ? "--:--:--" : d.toTimeString().slice(0, 8); };

  function renderMiniRing(okPct, errCount) {
    const pct = Math.max(0, Math.min(100, Number(okPct) || 0)), r = 5.5, c = 2 * Math.PI * r;
    const col = errCount > 0 ? (pct < 85 ? "var(--red)" : "var(--amber)") : "var(--green)";
    return `<svg class="mini-ring" width="14" height="14" viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="${r}" fill="none" stroke="var(--line)" stroke-width="2"/><circle cx="7" cy="7" r="${r}" fill="none" stroke="${col}" stroke-width="2" stroke-linecap="round" stroke-dasharray="${(c * pct / 100).toFixed(2)} ${c.toFixed(2)}" transform="rotate(-90 7 7)"/></svg>`;
  }

  function guard403(status) {
    if (status !== 403) return false;
    try { const last = Number(sessionStorage.getItem("hub_csrf_reload") || 0); if (Date.now() - last > 3000) { sessionStorage.setItem("hub_csrf_reload", String(Date.now())); location.reload(); return true; } } catch {}
    return false;
  }
  const apiGet = async (p) => { const r = await fetch(p, { credentials: "same-origin", headers: { "X-Hub-CSRF": CSRF } }); return guard403(r.status) ? null : (r.ok ? r.json() : null); };

  function syncTicker(active) {
    if (active && !tickTimer) {
      tickTimer = setInterval(() => document.querySelectorAll("[data-started]").forEach((el) => {
        const s = Number(el.getAttribute("data-started")) || 0; if (s > 0) el.textContent = fmtMs(Date.now() - s);
      }), 100);
    } else if (!active && tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  }

  function render() {
    const s = LIVE.speedStats || {}, tk = LIVE.tokenStats || {};
    const inF = LIVE.inFlight || [], run = (LIVE.tasks || []).filter((t) => t.status === "running");
    const active = inF.length > 0 || run.length > 0;
    const tot = Number(s.totalCalls) || 0, errN = Number(s.errCount) || 0;
    const okPct = tot > 0 ? Math.max(0, Math.round(((tot - errN) / tot) * 100)) : 100;

    // Tunnel dot
    const tun = LIVE.tunnel || {}, tst = sseState !== "open" ? (sseState === "connecting" ? "warn" : "err") : (tun.status === "online" ? "ok" : (tun.status === "offline" ? "err" : "off"));
    $("tunDot").className = "tun-dot " + tst;
    $("tunDot").title = sseState !== "open" ? `实时流: ${sseState}` : (tun.status === "online" ? `隧道在线 (${tun.readyConnections || 0})` : "本地模式");

    // Pill 4 core metrics
    $("mCalls").textContent = String(tot);
    $("mRing").innerHTML = renderMiniRing(okPct, errN);
    $("mRate").textContent = `${okPct}%`;
    $("mRateWrap").className = "pm-item pm-rate" + (errN > 0 ? (okPct < 85 ? " is-bad" : " has-err") : "");
    const tokTot = Number(tk.totalTokens) || 0;
    $("mTok").textContent = tokTot > 0 ? `~${fmtTok(tokTot)}` : "0";
    $("mLat").textContent = (tot > 0 || (s.recentMs || []).length) ? fmtMs(s.p50Ms) : "—";

    // Compute Dynamic Island mode
    let mode = "idle";
    if (active) mode = "busy";
    else if (execEcho) mode = execEcho.ok === false ? "echo-err" : "echo-ok";
    else if (userCharts) mode = "charts";

    $("islandRoot").setAttribute("data-mode", mode);
    const showStage = mode === "busy" || mode === "echo-ok" || mode === "echo-err";
    const showCharts = mode === "charts";
    $("islandStage").hidden = !showStage;
    $("islandCharts").hidden = !showCharts;

    if (showStage) {
      $("islandStage").innerHTML = C.renderExecStage(inF, run, active ? null : execEcho);
    } else {
      $("islandStage").innerHTML = "";
    }

    if (showCharts) {
      const scTok = Number(tk.schemaTokens) || 0, savedTok = Number(tk.savedTokens) || 0;
      $("schemaBadge").hidden = scTok <= 0; if (scTok > 0) $("schemaBadge").textContent = `Schema ~${fmtTok(scTok)} (${tk.schemaToolCount || 0})`;
      $("rtkBadge").hidden = savedTok <= 0; if (savedTok > 0) $("rtkBadge").textContent = `RTK 省 ~${fmtTok(savedTok)}`;
      const tc = C.renderTokenChart(tk.recent || []); tokPts = tc.points || []; $("tokSvg").innerHTML = tc.svg; $("tokTip").hidden = true;
      const recentMs = s.recentMs || [];
      $("trendMeta").textContent = recentMs.length ? `近 ${recentMs.length} 次 · 末次 ${fmtMs(s.lastMs)}` : "近 0 次 · 末次 —";
      const lc = C.renderLatencyChart(recentMs, s.p50Ms); chartPts = lc.points || []; $("trendSvg").innerHTML = lc.svg; $("chartTip").hidden = true;
    }

    syncTicker(active);
    if (nativeHost) {
      if (mode !== lastMode) {
        lastMode = mode;
        try { nativeHost.postMessage({ type: "islandMode", mode }); } catch {}
      }
      try {
        nativeHost.postMessage({
          type: "setStatus",
          activeCount: inF.length + run.length,
          tool: inF[0]?.toolName || run[0]?.target || "",
          totalCalls: tot,
          state: sseState !== "open" ? "offline" : (active ? "busy" : "ok")
        });
      } catch {}
    }
  }

  function normalizeLive(snap) {
    if (!snap || typeof snap !== "object") return;
    const now = Date.now();
    LIVE = {
      ...LIVE, ...snap,
      inFlight: (snap.inFlight || []).map((c) => ({ ...c, _clientStartMs: now - (Number(c.elapsedMs) || 0) })),
      tasks: (snap.tasks || []).map((t) => ({ ...t, _clientStartMs: now - (Number(t.elapsedMs) || 0) }))
    };
  }

  function applySseEvent(evt) {
    if (!evt?.type) return;
    const d = (evt.data && typeof evt.data === "object") ? evt.data : evt;
    switch (evt.type) {
      case "hello": sseState = "open"; return render();
      case "schema_update": LIVE.tokenStats = { ...(LIVE.tokenStats || {}), schemaTokens: Number(d.schemaTokens) || 0, schemaToolCount: Number(d.schemaToolCount) || 0 }; return render();
      case "call_start":
        if (echoTimer) { clearTimeout(echoTimer); echoTimer = null; } execEcho = null;
        LIVE.inFlight = [...(LIVE.inFlight || []).filter((x) => x.callId !== d.callId), { callId: d.callId, toolName: d.toolName || "", argsSummary: d.argsSummary || "", startedMs: d.startedMs || Date.now(), progressTail: d.progressTail || "", _clientStartMs: Date.now() - (Number(d.elapsedMs) || 0) }];
        return render();
      case "call_progress": { const it = (LIVE.inFlight || []).find((x) => x.callId === d.callId); if (it) { it.progressTail = d.progressTail ?? d.tail ?? ""; render(); } return; }
      case "call_end": {
        const prev = (LIVE.inFlight || []).find((x) => x.callId === d.callId);
        LIVE.inFlight = (LIVE.inFlight || []).filter((x) => x.callId !== d.callId);
        if (d.speedStats) LIVE.speedStats = d.speedStats;
        if (d.tokenStats) LIVE.tokenStats = d.tokenStats;
        if (!LIVE.inFlight.length && !(LIVE.tasks || []).some((t) => t.status === "running")) {
          if (echoTimer) clearTimeout(echoTimer);
          execEcho = { toolName: d.toolName || prev?.toolName || "", ok: d.ok !== false, durationMs: Number(d.durationMs) || 0, totalTokens: (Number(d.inTokens) || 0) + (Number(d.outTokens) || 0) };
          echoTimer = setTimeout(() => { execEcho = null; echoTimer = null; render(); }, 550);
        }
        return render();
      }
      case "task_update": {
        const tid = d.id || d.taskId; if (!tid) return;
        const tasks = [...(LIVE.tasks || [])], idx = tasks.findIndex((t) => t.id === tid), merged = { ...(idx >= 0 ? tasks[idx] : {}), ...d, id: tid };
        if (merged.status === "running" && !merged._clientStartMs) merged._clientStartMs = Date.now() - (Number(merged.elapsedMs) || 0);
        if (idx >= 0) tasks[idx] = merged; else tasks.unshift(merged);
        LIVE.tasks = tasks.slice(0, 20);
        return render();
      }
      case "tunnel_status": LIVE.tunnel = d.tunnel || d; return render();
    }
  }

  const fetchLive = async () => { const s = await apiGet("/api/live"); if (s) { normalizeLive(s); render(); } };
  function connectSse() {
    if (sseTimer) { clearTimeout(sseTimer); sseTimer = null; }
    if (es) { try { es.close(); } catch {} es = null; }
    sseState = "connecting"; render();
    try {
      es = new EventSource("/api/events");
      es.onopen = () => { const wasDown = sseBackoff > 1500; sseState = "open"; sseBackoff = 1500; render(); if (wasDown) fetchLive(); };
      es.onmessage = (ev) => { try { applySseEvent(JSON.parse(ev.data)); } catch {} };
      es.onerror = () => {
        try { es.close(); } catch {} es = null; sseState = "offline"; render();
        fetch("/api/live", { credentials: "same-origin", headers: { "X-Hub-CSRF": CSRF } }).then((r) => guard403(r.status)).catch(() => {});
        const wait = sseBackoff; sseBackoff = Math.min(15000, Math.round(sseBackoff * 1.8));
        sseTimer = setTimeout(connectSse, wait);
      };
    } catch { sseState = "offline"; render(); }
  }

  // Click vs Drag separation on the Dynamic Island pill bar
  let dragStart = null, didDrag = false;
  $("pillBar").addEventListener("mousedown", (e) => {
    if (e.button !== 0) return;
    dragStart = { x: e.screenX, y: e.screenY }; didDrag = false;
  });
  window.addEventListener("mousemove", (e) => {
    if (!dragStart) return;
    if (Math.hypot(e.screenX - dragStart.x, e.screenY - dragStart.y) > 4) {
      didDrag = true; dragStart = null;
      if (nativeHost) { try { nativeHost.postMessage({ type: "startDrag" }); } catch {} }
    }
  });
  window.addEventListener("mouseup", () => {
    if (dragStart && !didDrag) {
      userCharts = !userCharts;
      render();
    }
    dragStart = null; didDrag = false;
  });
  document.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (nativeHost) { try { nativeHost.postMessage({ type: "contextMenu" }); } catch {} }
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && userCharts) { userCharts = false; render(); } });

  if (nativeHost) {
    nativeHost.addEventListener("message", (ev) => {
      try {
        const d = typeof ev?.data === "string" ? JSON.parse(ev.data) : ev?.data;
        if (d?.type === "toggleCharts") { userCharts = !userCharts; render(); }
        if (d?.type === "collapseCharts") { userCharts = false; render(); }
      } catch {}
    });
  }

  $("brandMark").innerHTML = I.brandLogo(20);
  $("icoTok").innerHTML = I.svg("coins", 12);
  $("icoTrend").innerHTML = I.svg("chartLine", 12);
  C.bindTokenHover($("tokSvg"), $("tokTip"), $("tokWrap"), () => tokPts, fmtClock);
  C.bindLatencyHover($("trendSvg"), $("chartTip"), $("trendWrap"), () => chartPts, fmtClock);

  fetchLive().then(connectSse);
  setInterval(fetchLive, 60000);
})();
