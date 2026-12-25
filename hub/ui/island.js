(function () {
  "use strict";
  const $ = (id) => document.getElementById(id), nativeHost = window.chrome?.webview || null;
  const I = window.HubIcons, C = window.HubCharts;
  let es = null, sseState = "connecting", sseBackoff = 1500, sseTimer = null, tickTimer = null;
  let showSummary = false, summaryTimer = null;
  let activePulse = null, pulseExpiryTimer = null;
  let execEcho = null, echoTimer = null;
  let flashPulse = null, flashTimer = null;
  let lastActivity = null;
  const RANGES = ["today", "24h", "30d", "session"];
  const RANGE_LABELS = { today: "今日", "24h": "24h", "30d": "30天", session: "本次" };
  let metricsRange = "today";
  try { const savedRange = localStorage.getItem("hub_metrics_range_v52"); if (RANGES.includes(savedRange)) metricsRange = savedRange; } catch {}
  let LIVE = {
    inFlight: [], tasks: [], recentActivity: [], activePulse: null,
    tunnel: { status: "local", readyConnections: 0 },
    speedStats: { totalCalls: 0, errCount: 0, lastMs: 0, p50Ms: 0, p95Ms: 0, recentMs: [] },
    tokenStats: { totalTokens: 0, inTokens: 0, outTokens: 0, savedTokens: 0, schemaTokens: 0, schemaToolCount: 0 },
    windowStats: null
  };

  const fmtMs = (ms) => C.fmtMs(ms), fmtTok = (n) => C.fmtTok(n);

  function classifyToolScene(toolName) {
    const t = String(toolName || "");
    if (/^desktop_|^vision_|^browser_|screenshot|ocr/i.test(t)) return "vision";
    if (/^doc_|^web_|^read_|^edit_|^write_|^batch_|^grep_|^find_|^file_|^fs_|^mcp_hub|^local_|^git_|^search/i.test(t)) return "search";
    if (/^run_|^code_|^terminal_|^ast_|^data_query|^manage_process|^dispatch_/i.test(t)) return "code";
    return "code";
  }

  function sceneIconName(scene) {
    switch (scene) {
      case "vision": return "eye";
      case "search": return "search";
      case "sync": return "plug";
      case "think": return "sparkles";
      case "ok": return "check";
      case "err": return "alert";
      default: return "terminal";
    }
  }

  function renderMiniRing(okPct, errCount) {
    const pct = Math.max(0, Math.min(100, Number(okPct) || 0)), r = 5.5, c = 2 * Math.PI * r;
    const col = errCount > 0 ? (pct < 85 ? "var(--red)" : "var(--amber)") : "var(--emerald)";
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
      tickTimer = setInterval(() => {
        const el = $("scChip");
        const s = Number(el?.getAttribute("data-started")) || 0;
        if (s > 0 && el) el.textContent = fmtMs(Date.now() - s);
      }, 100);
    } else if (!active && tickTimer) { clearInterval(tickTimer); tickTimer = null; }
  }

  function armPulseExpiry(p) {
    if (pulseExpiryTimer) { clearTimeout(pulseExpiryTimer); pulseExpiryTimer = null; }
    if (!p) return;
    const remain = Math.max(200, (Number(p.expiresAt) || (Date.now() + (Number(p.ttlMs) || 12000))) - Date.now());
    pulseExpiryTimer = setTimeout(() => { activePulse = null; pulseExpiryTimer = null; render(); }, remain);
  }

  function setEcho(info) {
    if (echoTimer) { clearTimeout(echoTimer); echoTimer = null; }
    execEcho = info;
    const ms = info.ok === false ? 1400 : 750;
    echoTimer = setTimeout(() => { execEcho = null; echoTimer = null; render(); }, ms);
  }

  function setFlash(info) {
    if (flashTimer) { clearTimeout(flashTimer); flashTimer = null; }
    flashPulse = info;
    const ms = Math.max(500, Math.min(3500, Number(info?.ttlMs) || 1100));
    flashTimer = setTimeout(() => { flashPulse = null; flashTimer = null; render(); }, ms);
  }

  function toggleSummary(forceState) {
    const next = typeof forceState === "boolean" ? forceState : !showSummary;
    showSummary = next;
    if (summaryTimer) { clearTimeout(summaryTimer); summaryTimer = null; }
    if (showSummary) {
      summaryTimer = setTimeout(() => { showSummary = false; summaryTimer = null; render(); }, 8000);
    }
    render();
  }

  function renderSceneSlot(scene, title, sub, chipText, startedMs, showEq, showDots) {
    $("scIco").innerHTML = I.svg(sceneIconName(scene), 13);
    $("scTitle").textContent = title || "";
    $("scSub").textContent = sub || "";
    $("scSub").hidden = !sub;
    $("scEq").hidden = !showEq;
    $("scDots").hidden = !showDots;
    const chip = $("scChip");
    if (startedMs > 0) chip.setAttribute("data-started", String(startedMs));
    else chip.removeAttribute("data-started");
    chip.textContent = chipText || "";
    chip.hidden = !chipText;
  }

  function render() {
    const s = LIVE.speedStats || {}, tk = LIVE.tokenStats || {};
    const w = LIVE.windowStats && LIVE.windowStats[metricsRange] ? LIVE.windowStats[metricsRange] : null;
    const inF = LIVE.inFlight || [], run = (LIVE.tasks || []).filter((t) => t.status === "running");
    const mcpActive = inF.length > 0 || run.length > 0;
    const now = Date.now();
    if (activePulse && activePulse.expiresAt && now >= activePulse.expiresAt) activePulse = null;
    const tot = Number(w ? w.totalCalls : s.totalCalls) || 0, errN = Number(w ? w.errCount : s.errCount) || 0;
    const okPct = tot > 0 ? Math.max(0, Math.round(((tot - errN) / tot) * 100)) : 100;

    // Tunnel dot
    const tun = LIVE.tunnel || {}, tst = sseState !== "open" ? (sseState === "connecting" ? "warn" : "err") : (tun.status === "online" ? "ok" : (tun.status === "offline" ? "err" : "off"));
    $("tunDot").className = "tun-dot " + tst;
    $("tunDot").title = sseState !== "open" ? `实时流: ${sseState}` : (tun.status === "online" ? `隧道在线 (${tun.readyConnections || 0})` : "本地模式");

    // Idle metrics (window-aware)
    const rangeBtn = $("mRange");
    if (rangeBtn) rangeBtn.textContent = RANGE_LABELS[metricsRange] || "今日";
    $("mCalls").textContent = String(tot);
    $("mRing").innerHTML = renderMiniRing(okPct, errN);
    $("mRate").textContent = `${okPct}%`;
    $("mRateWrap").className = "pm-item pm-rate" + (errN > 0 ? (okPct < 85 ? " is-bad" : " has-err") : "");
    const tokTot = Number(w ? w.totalTokens : tk.totalTokens) || 0;
    $("mTok").textContent = tokTot > 0 ? `~${fmtTok(tokTot)}` : "0";
    const latMs = metricsRange === "session" ? ((s.recentMs || []).length ? s.p50Ms : 0) : ((w && w.avgMs > 0) ? w.avgMs : ((s.recentMs || []).length ? s.p50Ms : 0));
    $("mLat").textContent = (tot > 0 && latMs > 0) ? fmtMs(latMs) : "—";
    if ($("mLatWrap")) $("mLatWrap").title = metricsRange === "session" ? "本次 P50 中位响应延迟" : `${RANGE_LABELS[metricsRange] || "今日"}平均响应延迟`;

    // Compute fixed-pill scene priority: inFlight/task > activePulse > execEcho > flashPulse > summary > idle
    let scene = "idle";
    let tickActive = false;
    let statusTool = "";

    if (mcpActive) {
      const c = inF[0], t = run[0];
      statusTool = c ? c.toolName : (t?.target || t?.label || "task");
      scene = c ? classifyToolScene(c.toolName) : "code";
      const started = c ? (c._clientStartMs || now) : (t?._clientStartMs || now);
      const sub = c ? (c.progressTail || c.argsSummary || "") : (t?.label || "");
      const extraCnt = inF.length + run.length;
      const title = extraCnt > 1 ? `${statusTool} +${extraCnt - 1}` : statusTool;
      renderSceneSlot(scene, title, sub, fmtMs(Math.max(0, now - started)), started, scene === "code", scene === "search");
      tickActive = true;
    } else if (activePulse) {
      scene = activePulse.scene || "think";
      statusTool = activePulse.label || activePulse.source || "思考中";
      const pTok = (Number(activePulse.inTokens) || 0) + (Number(activePulse.outTokens) || 0);
      const started = activePulse._clientStartMs || now;
      const chip = pTok > 0 ? `+${fmtTok(pTok)} tok` : fmtMs(Math.max(0, now - started));
      renderSceneSlot(scene, statusTool, activePulse.detail || activePulse.source || "", chip, pTok > 0 ? 0 : started, scene === "code", scene === "search" || scene === "think");
      tickActive = pTok <= 0;
    } else if (execEcho) {
      scene = execEcho.ok === false ? "err" : "ok";
      statusTool = execEcho.toolName || "完成";
      const tokStr = execEcho.totalTokens > 0 ? `+${fmtTok(execEcho.totalTokens)}` : "";
      const msStr = execEcho.durationMs > 0 ? fmtMs(execEcho.durationMs) : "";
      const chip = execEcho.ok === false ? (msStr || "异常") : [tokStr, msStr].filter(Boolean).join(" · ") || "完成";
      renderSceneSlot(scene, statusTool, execEcho.ok === false ? (execEcho.errorSummary || "执行失败") : "", chip, 0, false, false);
    } else if (flashPulse) {
      scene = flashPulse.scene || "sync";
      statusTool = flashPulse.label || "同步";
      const pTok = (Number(flashPulse.inTokens) || 0) + (Number(flashPulse.outTokens) || 0);
      const chip = pTok > 0 ? `+${fmtTok(pTok)}` : (flashPulse.detail || "");
      renderSceneSlot(scene, statusTool, pTok > 0 ? (flashPulse.detail || "") : "", chip, 0, false, scene === "search");
    } else if (showSummary) {
      scene = "summary";
      const last = lastActivity || (LIVE.recentActivity || [])[0] || null;
      if (last) {
        const ok = last.ok !== false;
        $("sumIco").className = "sum-ico" + (ok ? "" : " is-err");
        $("sumIco").innerHTML = I.svg(ok ? "check" : "alert", 12);
        $("sumTool").textContent = last.toolName || last.label || "完成";
        const lTok = (Number(last.inTokens) || 0) + (Number(last.outTokens) || 0);
        $("sumTok").textContent = lTok > 0 ? `+${fmtTok(lTok)} tok` : "";
        $("sumMs").textContent = last.durationMs > 0 ? fmtMs(last.durationMs) : "";
      } else {
        $("sumIco").className = "sum-ico";
        $("sumIco").innerHTML = I.svg("activity", 12);
        $("sumTool").textContent = "暂无近期消耗";
        $("sumTok").textContent = "";
        $("sumMs").textContent = "";
      }
    }

    $("islandRoot").setAttribute("data-scene", scene);
    $("slotIdle").hidden = scene !== "idle";
    $("slotSummary").hidden = scene !== "summary";
    $("slotScene").hidden = scene === "idle" || scene === "summary";
    syncTicker(tickActive);

    if (nativeHost) {
      try {
        nativeHost.postMessage({
          type: "setStatus",
          activeCount: (mcpActive ? inF.length + run.length : 0) + (activePulse ? 1 : 0),
          tool: statusTool,
          totalCalls: tot,
          state: sseState !== "open" ? "offline" : ((mcpActive || activePulse) ? "busy" : "ok")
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
    if (Array.isArray(snap.recentActivity) && snap.recentActivity[0]) lastActivity = snap.recentActivity[0];
    if (snap.activePulse) {
      activePulse = { ...snap.activePulse, _clientStartMs: now - (Number(snap.activePulse.elapsedMs) || 0) };
      armPulseExpiry(activePulse);
    } else {
      activePulse = null;
      armPulseExpiry(null);
    }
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
        if (d.windowStats) LIVE.windowStats = d.windowStats;
        const inTok = Number(d.inTokens) || 0, outTok = Number(d.outTokens) || 0;
        lastActivity = { toolName: d.toolName || prev?.toolName || "", ok: d.ok !== false, durationMs: Number(d.durationMs) || 0, inTokens: inTok, outTokens: outTok };
        if (!LIVE.inFlight.length && !(LIVE.tasks || []).some((t) => t.status === "running")) {
          setEcho({ toolName: lastActivity.toolName, ok: lastActivity.ok, durationMs: lastActivity.durationMs, totalTokens: inTok + outTok, errorSummary: d.errorSummary || "" });
        }
        return render();
      }
      case "pulse": {
        const phase = String(d.phase || "flash").toLowerCase();
        if (phase === "start" || phase === "update") {
          if (echoTimer) { clearTimeout(echoTimer); echoTimer = null; } execEcho = null;
          activePulse = { ...d, _clientStartMs: Date.now() - (Number(d.elapsedMs) || 0), expiresAt: Date.now() + Math.max(500, Number(d.ttlMs) || 12000) };
          armPulseExpiry(activePulse);
        } else if (phase === "end") {
          activePulse = null; armPulseExpiry(null);
          const inTok = Number(d.inTokens) || 0, outTok = Number(d.outTokens) || 0;
          lastActivity = { toolName: d.label || d.source || "脉冲", ok: d.ok !== false, durationMs: Number(d.durationMs) || 0, inTokens: inTok, outTokens: outTok };
          setEcho({ toolName: lastActivity.toolName, ok: lastActivity.ok, durationMs: lastActivity.durationMs, totalTokens: inTok + outTok, errorSummary: d.detail || "" });
        } else {
          setFlash(d);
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

  // Click (toggle summary) vs Drag (>4px) on the fixed pill; range badge cycles today -> 24h -> 30d -> session
  const cycleRange = (e) => {
    if (e) e.stopPropagation();
    metricsRange = RANGES[(RANGES.indexOf(metricsRange) + 1) % RANGES.length];
    try { localStorage.setItem("hub_metrics_range_v52", metricsRange); } catch {}
    render();
  };
  if ($("mRange")) {
    $("mRange").addEventListener("mousedown", (e) => e.stopPropagation());
    $("mRange").addEventListener("mouseup", (e) => e.stopPropagation());
    $("mRange").addEventListener("click", cycleRange);
  }
  window.addEventListener("storage", (e) => {
    if (e.key === "hub_metrics_range_v52" && RANGES.includes(e.newValue)) { metricsRange = e.newValue; render(); }
  });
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
    if (dragStart && !didDrag) toggleSummary();
    dragStart = null; didDrag = false;
  });
  document.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (nativeHost) { try { nativeHost.postMessage({ type: "contextMenu" }); } catch {} }
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && showSummary) toggleSummary(false); });

  if (nativeHost) {
    nativeHost.addEventListener("message", (ev) => {
      try {
        const d = typeof ev?.data === "string" ? JSON.parse(ev.data) : ev?.data;
        if (d?.type === "toggleSummary") toggleSummary();
      } catch {}
    });
  }

  $("brandMark").innerHTML = I.brandLogo(20);
  fetchLive().then(connectSse);
  setInterval(fetchLive, 60000);
})();
