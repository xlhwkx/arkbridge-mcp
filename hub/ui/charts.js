(function (root) {
  "use strict";
  const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const fmtMs = (ms) => {
    const n = Math.max(0, Math.round(Number(ms) || 0));
    return n < 1000 ? `${n}ms` : (n < 60000 ? `${(n / 1000).toFixed(1)}s` : `${Math.floor(n / 60000)}m${Math.floor((n % 60000) / 1000)}s`);
  };
  const fmtTok = (n) => {
    const v = Math.max(0, Math.round(Number(n) || 0));
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
    if (v >= 10_000) return `${(v / 1000).toFixed(1)}k`;
    if (v >= 1000) return `${(v / 1000).toFixed(2).replace(/\.?0+$/, "")}k`;
    return String(v);
  };

  function renderSuccessRing(okPct, errCount) {
    const pct = Math.max(0, Math.min(100, Number(okPct) || 0));
    const r = 11, c = 2 * Math.PI * r;
    const dash = (c * pct / 100).toFixed(2);
    const color = errCount > 0 ? (pct < 85 ? "var(--red)" : "var(--amber)") : "var(--green)";
    return `<svg class="kpi-ring-svg" width="28" height="28" viewBox="0 0 28 28" aria-hidden="true">` +
      `<circle cx="14" cy="14" r="${r}" fill="none" stroke="var(--line)" stroke-width="2.6"/>` +
      `<circle cx="14" cy="14" r="${r}" fill="none" stroke="${color}" stroke-width="2.6" stroke-linecap="round" stroke-dasharray="${dash} ${c.toFixed(2)}" transform="rotate(-90 14 14)"/>` +
      `</svg>`;
  }

  function renderTokenChart(recentTok) {
    const list = Array.isArray(recentTok) ? recentTok.slice(-36) : [];
    const W = 380, H = 98, padL = 6, padR = 44, padT = 10, padB = 10;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const y0 = padT + plotH, yMid = padT + plotH / 2, yTop = padT;
    const grid =
      `<line x1="${padL}" y1="${yTop}" x2="${W - padR}" y2="${yTop}" stroke="var(--line-2)" stroke-dasharray="3 3"/>` +
      `<line x1="${padL}" y1="${yMid.toFixed(1)}" x2="${W - padR}" y2="${yMid.toFixed(1)}" stroke="var(--line-2)" stroke-dasharray="3 3"/>` +
      `<line x1="${padL}" y1="${y0}" x2="${W - padR}" y2="${y0}" stroke="var(--line)"/>`;

    if (!list.length) {
      return {
        svg: `${grid}<text x="${((padL + W - padR) / 2).toFixed(1)}" y="${(yMid + 4).toFixed(1)}" text-anchor="middle" fill="var(--muted)" font-size="11">等待首次 MCP Token 采样</text>`,
        points: []
      };
    }

    const totals = list.map((d) => Math.max(0, (Number(d?.inTok) || 0) + (Number(d?.outTok) || 0)));
    const maxVal = Math.max(40, ...totals);
    const slots = Math.max(12, list.length);
    const slotW = plotW / slots;
    const barW = Math.max(4, Math.min(14, slotW - 3));
    const offset = slots - list.length;

    const pts = [];
    const bars = list.map((d, i) => {
      const inTok = Math.max(0, Math.round(Number(d?.inTok) || 0));
      const outTok = Math.max(0, Math.round(Number(d?.outTok) || 0));
      const savedTok = Math.max(0, Math.round(Number(d?.savedTok) || 0));
      const tot = inTok + outTok;
      const ratio = Math.log1p(tot) / Math.log1p(maxVal);
      const totalH = tot > 0 ? Math.max(4, ratio * plotH) : 2;
      const inH = tot > 0 ? Math.max(inTok > 0 ? 2 : 0, Math.round((inTok / tot) * totalH)) : 0;
      const outH = Math.max(0, totalH - inH);
      const cx = padL + (offset + i + 0.5) * slotW;
      const bx = cx - barW / 2;
      const topY = y0 - totalH;
      const ok = d?.ok !== false;
      pts.push({ idx: i, x: cx, y: topY, inTok, outTok, savedTok, total: tot, ok, tool: String(d?.tool || ""), ts: String(d?.ts || "") });
      const outFill = ok ? "var(--cyan)" : "var(--red)";
      const isLast = i === list.length - 1;
      const barMarkup =
        (outH > 0 ? `<rect x="${bx.toFixed(1)}" y="${topY.toFixed(1)}" width="${barW.toFixed(1)}" height="${(outH + 1).toFixed(1)}" rx="1.8" fill="${outFill}" fill-opacity="0.88"/>` : "") +
        (inH > 0 ? `<rect x="${bx.toFixed(1)}" y="${(y0 - inH).toFixed(1)}" width="${barW.toFixed(1)}" height="${inH.toFixed(1)}" rx="1.2" fill="var(--accent-strong)"/>` : "");
      return (isLast ? `<g class="tok-latest">${barMarkup}</g>` : barMarkup) +
        `<rect class="tok-hit" data-idx="${i}" x="${(padL + (offset + i) * slotW).toFixed(1)}" y="${padT}" width="${slotW.toFixed(1)}" height="${plotH}" fill="transparent"/>`;
    }).join("");

    const midVal = Math.round(Math.expm1(Math.log1p(maxVal) * 0.5));
    const ticks =
      `<text x="${W - padR + 5}" y="${(yTop + 3).toFixed(1)}" fill="var(--muted)" font-size="9.5" class="mono">${fmtTok(maxVal)}</text>` +
      `<text x="${W - padR + 5}" y="${(yMid + 3).toFixed(1)}" fill="var(--muted)" font-size="9.5" class="mono">${fmtTok(midVal)}</text>` +
      `<text x="${W - padR + 5}" y="${(y0 + 3).toFixed(1)}" fill="var(--faint)" font-size="9.5" class="mono">0</text>`;

    const cursor = `<line id="tokCursor" x1="0" y1="${padT}" x2="0" y2="${y0}" stroke="var(--fg)" stroke-opacity="0.3" stroke-dasharray="2 2" style="display:none"/>`;
    return { svg: `${grid}${cursor}${bars}${ticks}`, points: pts };
  }

  function bindTokenHover(svgEl, tipEl, wrapEl, getPts, fmtClock) {
    if (!svgEl || !tipEl || !wrapEl) return;
    const hide = () => {
      tipEl.hidden = true;
      const cur = svgEl.querySelector("#tokCursor");
      if (cur) cur.style.display = "none";
    };
    svgEl.addEventListener("mousemove", (e) => {
      const hit = e.target?.closest?.(".tok-hit"), pts = getPts();
      if (!hit || !pts.length) return hide();
      const pt = pts[Number(hit.getAttribute("data-idx"))];
      if (!pt) return hide();
      const cur = svgEl.querySelector("#tokCursor");
      if (cur) { cur.setAttribute("x1", pt.x.toFixed(1)); cur.setAttribute("x2", pt.x.toFixed(1)); cur.style.display = ""; }
      const rect = wrapEl.getBoundingClientRect();
      const px = Math.max(88, Math.min(rect.width - 88, (pt.x / 380) * rect.width));
      const py = Math.max(38, (pt.y / 98) * rect.height);
      const savedHtml = pt.savedTok > 0 ? ` · <span class="ok">省 ${fmtTok(pt.savedTok)}</span>` : "";
      tipEl.innerHTML = `<div class="tip-tool mono">${esc(pt.tool || "tool")}</div>` +
        `<div class="tip-meta mono num">共 ~${fmtTok(pt.total)} (入 ${fmtTok(pt.inTok)} · 出 ${fmtTok(pt.outTok)})${savedHtml} · ${esc(fmtClock(pt.ts))}</div>`;
      tipEl.style.left = `${px}px`; tipEl.style.top = `${py}px`; tipEl.hidden = false;
    });
    svgEl.addEventListener("mouseleave", hide);
  }

  function renderLatencyChart(recentMs, p50Ms = 0) {
    const list = Array.isArray(recentMs) ? recentMs.slice(-48) : [];
    const W = 380, H = 94, padL = 6, padR = 44, padT = 10, padB = 10;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const y0 = padT + plotH, yMid = padT + plotH / 2, yTop = padT;
    const baseGrid =
      `<line x1="${padL}" y1="${yTop}" x2="${W - padR}" y2="${yTop}" stroke="var(--line-2)" stroke-dasharray="3 3"/>` +
      `<line x1="${padL}" y1="${yMid.toFixed(1)}" x2="${W - padR}" y2="${yMid.toFixed(1)}" stroke="var(--line-2)" stroke-dasharray="3 3"/>` +
      `<line x1="${padL}" y1="${y0}" x2="${W - padR}" y2="${y0}" stroke="var(--line)"/>`;

    if (!list.length) {
      return {
        svg: `${baseGrid}<text x="${((padL + W - padR) / 2).toFixed(1)}" y="${(yMid + 4).toFixed(1)}" text-anchor="middle" fill="var(--muted)" font-size="11">等待首次工具调用</text>`,
        points: []
      };
    }

    const vals = list.map((d) => Math.max(0, Number(d?.ms) || 0));
    const maxVal = Math.max(50, ...vals, Number(p50Ms) || 0);
    const scaleY = (v) => y0 - Math.max(0, Math.min(1, Math.log1p(Math.max(0, v)) / Math.log1p(maxVal))) * plotH;

    const n = list.length;
    const pts = list.map((d, i) => {
      const ms = Math.max(0, Number(d?.ms) || 0);
      const x = n === 1 ? (padL + plotW * 0.5) : (padL + (i / (n - 1)) * plotW);
      return { x, y: scaleY(ms), ms, ok: d?.ok !== false, tool: String(d?.tool || ""), ts: String(d?.ts || ""), idx: i };
    });

    const lineD = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
    const areaD = n === 1
      ? `M${(pts[0].x - 16).toFixed(1)},${y0} L${(pts[0].x - 16).toFixed(1)},${pts[0].y.toFixed(1)} L${(pts[0].x + 16).toFixed(1)},${pts[0].y.toFixed(1)} L${(pts[0].x + 16).toFixed(1)},${y0} Z`
      : `${lineD} L${pts[n - 1].x.toFixed(1)},${y0} L${pts[0].x.toFixed(1)},${y0} Z`;

    const p50Val = Math.max(0, Number(p50Ms) || 0);
    const p50Line = p50Val > 0
      ? `<line x1="${padL}" y1="${scaleY(p50Val).toFixed(1)}" x2="${W - padR}" y2="${scaleY(p50Val).toFixed(1)}" stroke="var(--cyan)" stroke-opacity="0.48" stroke-width="1" stroke-dasharray="3 3"/>`
      : "";

    const midLabelVal = Math.round(Math.expm1(Math.log1p(maxVal) * 0.5));
    const yTicks =
      `<text x="${W - padR + 5}" y="${(yTop + 3).toFixed(1)}" fill="var(--muted)" font-size="9.5" class="mono">${fmtMs(maxVal)}</text>` +
      `<text x="${W - padR + 5}" y="${(yMid + 3).toFixed(1)}" fill="var(--muted)" font-size="9.5" class="mono">${fmtMs(midLabelVal)}</text>` +
      `<text x="${W - padR + 5}" y="${(y0 + 3).toFixed(1)}" fill="var(--faint)" font-size="9.5" class="mono">0ms</text>`;

    const dots = pts.map((p, i) => {
      if (!p.ok) return `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.2" fill="var(--red)" stroke="var(--card)" stroke-width="1.2"/>`;
      if (i === n - 1) return `<circle class="pt-radar" cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.4" fill="none" stroke="var(--cyan)" stroke-width="1.5"/><circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="5.5" fill="var(--accent-strong)" fill-opacity="0.26"/><circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="2.8" fill="var(--accent)"/>`;
      if (n <= 12) return `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="2.1" fill="var(--accent)" fill-opacity="0.85"/>`;
      return "";
    }).join("");

    const stepW = n === 1 ? plotW : (plotW / (n - 1));
    const hits = pts.map((p) => {
      const rx = Math.max(padL, p.x - stepW / 2);
      const rw = Math.min(W - padR - rx, stepW);
      return `<rect class="lat-hit" data-idx="${p.idx}" x="${rx.toFixed(1)}" y="${padT}" width="${Math.max(4, rw).toFixed(1)}" height="${plotH}" fill="transparent"/>`;
    }).join("");

    const defs =
      `<defs><linearGradient id="latAreaGrad" x1="0" y1="0" x2="0" y2="1">` +
      `<stop offset="0%" stop-color="var(--accent-strong)" stop-opacity="0.30"/>` +
      `<stop offset="100%" stop-color="var(--accent-strong)" stop-opacity="0.01"/>` +
      `</linearGradient></defs>`;

    const svg =
      `${defs}${baseGrid}${p50Line}<path d="${areaD}" fill="url(#latAreaGrad)"/>` +
      (n > 1 ? `<path d="${lineD}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>` : "") +
      `${dots}${yTicks}` +
      `<line class="lat-cursor" id="latCursor" x1="0" y1="${padT}" x2="0" y2="${y0}" stroke="var(--fg)" stroke-opacity="0.28" stroke-dasharray="2 2" style="display:none"/>` +
      `<circle class="lat-focus" id="latFocus" cx="0" cy="0" r="4" fill="var(--card)" stroke="var(--accent)" stroke-width="2" style="display:none"/>` +
      hits;

    return { svg, points: pts, viewBoxW: W, viewBoxH: H };
  }

  function bindLatencyHover(svgEl, tipEl, wrapEl, getPts, fmtClock) {
    if (!svgEl || !tipEl || !wrapEl) return;
    const hide = () => {
      tipEl.hidden = true;
      const cur = svgEl.querySelector("#latCursor"), foc = svgEl.querySelector("#latFocus");
      if (cur) cur.style.display = "none";
      if (foc) foc.style.display = "none";
    };
    svgEl.addEventListener("mousemove", (e) => {
      const hit = e.target?.closest?.(".lat-hit"), pts = getPts();
      if (!hit || !pts.length) return hide();
      const pt = pts[Number(hit.getAttribute("data-idx"))];
      if (!pt) return hide();
      const cur = svgEl.querySelector("#latCursor"), foc = svgEl.querySelector("#latFocus");
      if (cur) { cur.setAttribute("x1", pt.x.toFixed(1)); cur.setAttribute("x2", pt.x.toFixed(1)); cur.style.display = ""; }
      if (foc) { foc.setAttribute("cx", pt.x.toFixed(1)); foc.setAttribute("cy", pt.y.toFixed(1)); foc.setAttribute("stroke", pt.ok ? "var(--accent)" : "var(--red)"); foc.style.display = ""; }
      const rect = wrapEl.getBoundingClientRect();
      const px = Math.max(76, Math.min(rect.width - 76, (pt.x / 380) * rect.width));
      const py = Math.max(36, (pt.y / 94) * rect.height);
      tipEl.innerHTML = `<div class="tip-tool mono">${esc(pt.tool || "tool")}</div><div class="tip-meta mono num"><span class="${pt.ok ? "ok" : "err"}">${pt.ok ? "成功" : "失败"}</span> · ${fmtMs(pt.ms)} · ${esc(fmtClock(pt.ts))}</div>`;
      tipEl.style.left = `${px}px`; tipEl.style.top = `${py}px`; tipEl.hidden = false;
    });
    svgEl.addEventListener("mouseleave", hide);
  }

  function renderTokenBreakdown(topTools, recentTok) {
    let rows = Array.isArray(topTools) && topTools.length ? topTools.slice(0, 6) : [];
    if (!rows.length && Array.isArray(recentTok) && recentTok.length) {
      const map = new Map();
      for (const r of recentTok) {
        const k = String(r?.tool || ""); if (!k) continue;
        let e = map.get(k);
        if (!e) { e = { tool: k, count: 0, inTokens: 0, outTokens: 0, totalTokens: 0, errCount: 0 }; map.set(k, e); }
        e.count += 1; e.inTokens += Number(r?.inTok) || 0; e.outTokens += Number(r?.outTok) || 0;
        e.totalTokens = e.inTokens + e.outTokens; if (r?.ok === false) e.errCount += 1;
      }
      rows = [...map.values()].sort((a, b) => (b.totalTokens - a.totalTokens) || (b.count - a.count)).slice(0, 6);
    }
    if (!rows.length) return `<div class="ana-empty">暂无工具 Token 统计</div>`;
    const maxTok = Math.max(1, ...rows.map((r) => Number(r.totalTokens) || 0));
    return `<div class="bar-list">${rows.map((r) => {
      const tot = Math.max(0, Number(r.totalTokens) || 0);
      const inT = Math.max(0, Number(r.inTokens) || 0);
      const outT = Math.max(0, Number(r.outTokens) || 0);
      const barPct = Math.max(5, Math.min(100, Math.round((tot / maxTok) * 100)));
      const inShare = tot > 0 ? Math.round((inT / tot) * 100) : 0;
      return `<div class="bar-row" title="${esc(r.tool)}: ${r.count} 次 · 共 ~${fmtTok(tot)} (入 ${fmtTok(inT)} · 出 ${fmtTok(outT)})">` +
        `<span class="bar-name mono">${esc(r.tool)}</span>` +
        `<span class="bar-track"><span class="bar-split" style="width:${barPct}%"><i class="seg-in" style="width:${inShare}%"></i><i class="seg-out" style="width:${100 - inShare}%"></i></span></span>` +
        `<span class="bar-val mono num">${r.count}次 · ~${fmtTok(tot)}</span>` +
        `</div>`;
    }).join("")}</div>`;
  }

  function renderToolBreakdown(toolBreakdown, recentMs) {
    let rows = Array.isArray(toolBreakdown) && toolBreakdown.length ? toolBreakdown.slice(0, 6) : [];
    if (!rows.length && Array.isArray(recentMs) && recentMs.length) {
      const map = new Map();
      for (const r of recentMs) {
        const k = String(r?.tool || ""); if (!k) continue;
        let e = map.get(k);
        if (!e) { e = { tool: k, count: 0, errCount: 0, totalMs: 0, maxMs: 0 }; map.set(k, e); }
        const ms = Math.max(0, Number(r?.ms) || 0);
        e.count += 1; if (r?.ok === false) e.errCount += 1; e.totalMs += ms; if (ms > e.maxMs) e.maxMs = ms;
      }
      rows = [...map.values()].map((e) => ({ tool: e.tool, count: e.count, errCount: e.errCount, avgMs: Math.round(e.totalMs / e.count), maxMs: e.maxMs })).sort((a, b) => (b.count - a.count) || (b.avgMs - a.avgMs)).slice(0, 6);
    }
    if (!rows.length) return `<div class="ana-empty">暂无工具耗时统计</div>`;
    const maxCount = Math.max(1, ...rows.map((r) => Number(r.count) || 0));
    const maxAvg = Math.max(1, ...rows.map((r) => Number(r.avgMs) || 0));
    return `<div class="bar-list">${rows.map((r) => {
      const cnt = Number(r.count) || 0, avg = Math.max(0, Math.round(Number(r.avgMs) || 0)), err = Number(r.errCount) || 0;
      const pct = Math.max(5, Math.min(100, Math.round(((cnt / maxCount) * 0.6 + (avg / maxAvg) * 0.4) * 100)));
      const cls = err > 0 ? "is-err" : (avg >= 500 ? "is-slow" : "is-ok");
      return `<div class="bar-row" title="${esc(r.tool)}: ${cnt} 次 · 均耗 ${fmtMs(avg)} · 峰值 ${fmtMs(r.maxMs || avg)}${err ? ` · 错误 ${err}` : ""}">` +
        `<span class="bar-name mono">${esc(r.tool)}</span>` +
        `<span class="bar-track"><span class="bar-fill ${cls}" style="width:${pct}%"></span></span>` +
        `<span class="bar-val mono num">${cnt}次 · ${fmtMs(avg)}</span>` +
        `</div>`;
    }).join("")}</div>`;
  }

  function renderLatencyBuckets(buckets, recentMs) {
    let list = Array.isArray(buckets) && buckets.length === 4 ? buckets : null;
    if (!list) {
      list = [{ label: "<50ms", count: 0 }, { label: "50-200ms", count: 0 }, { label: "0.2-1s", count: 0 }, { label: ">1s", count: 0 }];
      for (const r of (Array.isArray(recentMs) ? recentMs : [])) {
        const ms = Math.max(0, Number(r?.ms) || 0);
        if (ms < 50) list[0].count += 1; else if (ms < 200) list[1].count += 1; else if (ms < 1000) list[2].count += 1; else list[3].count += 1;
      }
    }
    const total = list.reduce((a, b) => a + (Number(b.count) || 0), 0);
    if (total === 0) return `<div class="ana-empty">暂无延迟分布数据</div>`;
    const maxC = Math.max(1, ...list.map((b) => Number(b.count) || 0));
    const tone = ["is-fast", "is-norm", "is-slow", "is-tail"];
    return `<div class="hist-grid">${list.map((b, i) => {
      const cnt = Number(b.count) || 0, pct = Math.round((cnt / total) * 100);
      const h = cnt > 0 ? Math.max(12, Math.round((cnt / maxC) * 100)) : 0;
      return `<div class="hist-col"><span class="hist-num mono num">${cnt > 0 ? `${cnt} (${pct}%)` : "—"}</span><div class="hist-well">${cnt > 0 ? `<div class="hist-bar ${tone[i]}" style="height:${h}%"></div>` : ""}</div><span class="hist-lbl mono">${esc(b.label)}</span></div>`;
    }).join("")}</div>`;
  }

  function renderHeatStrip(recentMs, recentTok) {
    const msList = Array.isArray(recentMs) ? recentMs.slice(-24) : [];
    const tokList = Array.isArray(recentTok) ? recentTok.slice(-24) : [];
    const n = Math.max(msList.length, tokList.length);
    const pad = 24 - n;
    const weights = [];
    for (let i = 0; i < n; i++) {
      const m = msList[i] || {}, t = tokList[i] || {};
      const tok = (Number(t.inTok) || 0) + (Number(t.outTok) || 0);
      const ms = Number(m.ms) || 0;
      weights.push(Math.log1p(tok) * 0.65 + Math.log1p(ms) * 0.35);
    }
    const maxW = Math.max(1, ...weights), minW = weights.length ? Math.min(...weights) : 0;
    const span = Math.max(0.5, maxW - minW);
    const cells = [];
    for (let i = 0; i < 24; i++) {
      if (i < pad) {
        cells.push('<span class="heat-cell lv0" title="空闲槽位"></span>');
      } else {
        const idx = i - pad, m = msList[idx] || {}, t = tokList[idx] || {};
        const ok = m.ok !== false && t.ok !== false;
        const tok = (Number(t.inTok) || 0) + (Number(t.outTok) || 0);
        const norm = weights.length > 1 ? ((weights[idx] - minW) / span) : 0.6;
        const lv = ok ? Math.max(1, Math.min(4, 1 + Math.floor(norm * 3.99))) : 0;
        const cls = ok ? `lv${lv}` : "lverr";
        const tip = `${m.tool || t.tool || "tool"} · ${fmtMs(m.ms || 0)} · ~${fmtTok(tok)} tok · ${ok ? "成功" : "失败"}`;
        cells.push(`<span class="heat-cell ${cls}" title="${esc(tip)}"></span>`);
      }
    }
    return `<div class="heat-strip">${cells.join("")}</div>`;
  }

  function renderExecStage(inFlight, running, echo) {
    const inf = Array.isArray(inFlight) ? inFlight : [];
    const run = Array.isArray(running) ? running : [];
    const active = inf.length > 0 || run.length > 0;
    if (!active && !echo) return "";
    const isErr = !active && echo && echo.ok === false;
    const isEchoOk = !active && echo && echo.ok !== false;
    const tone = active ? "busy" : (isErr ? "err" : "ok");
    const strokeCol = active ? "url(#pipeGrad)" : (isErr ? "var(--red)" : "var(--green)");
    const nodeCol = active ? "var(--cyan)" : (isErr ? "var(--red)" : "var(--green)");
    const flowCls = active ? "pipe-flow" : (isEchoOk ? "pipe-flow pipe-rev" : "pipe-flow pipe-err");
    const topName = active ? (inf[0]?.toolName || run[0]?.target || run[0]?.label || "running") : (echo?.toolName || "tool");
    const countBadge = active && (inf.length + run.length) > 1 ? ` +${inf.length + run.length - 1}` : "";
    const topStarted = active ? (inf[0]?._clientStartMs || run[0]?._clientStartMs || Math.min(Date.now(), Number(inf[0]?.startedMs) || Date.now())) : 0;
    const statusRight = active
      ? `<span class="focus-right"><span class="eq-bars" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span><span class="focus-timer mono num" data-started="${topStarted}">${fmtMs(Date.now() - topStarted)}</span></span>`
      : `<span class="stage-echo mono num ${isErr ? "err" : "ok"}">${isErr ? "失败" : "完成"} · ${fmtMs(echo?.durationMs || 0)}${(echo?.totalTokens || 0) > 0 ? ` · ~${fmtTok(echo.totalTokens)}t` : ""}</span>`;

    const svg =
      `<svg class="stage-svg" viewBox="0 0 380 44" preserveAspectRatio="xMidYMid meet" aria-hidden="true">` +
      `<defs><linearGradient id="pipeGrad" gradientUnits="userSpaceOnUse" x1="60" y1="22" x2="320" y2="22"><stop offset="0%" stop-color="#6366f1"/><stop offset="48%" stop-color="#38bdf8"/><stop offset="100%" stop-color="#a5b4fc"/></linearGradient></defs>` +
      `<line x1="60" y1="22" x2="172" y2="22" stroke="var(--line)" stroke-width="1.5"/>` +
      `<line x1="208" y1="22" x2="320" y2="22" stroke="var(--line)" stroke-width="1.5"/>` +
      `<path class="${flowCls}" d="M60 22 H172" fill="none" stroke="${strokeCol}" stroke-width="2.6" stroke-linecap="round"/>` +
      `<path class="${flowCls}" d="M208 22 H320" fill="none" stroke="${strokeCol}" stroke-width="2.6" stroke-linecap="round"/>` +
      `<rect x="6" y="11" width="54" height="22" rx="11" fill="var(--card-2)" stroke="var(--line)" stroke-width="1"/>` +
      `<circle cx="17" cy="22" r="2.6" fill="var(--accent)"/>` +
      `<text x="38" y="25.5" text-anchor="middle" fill="var(--fg-2)" font-size="8.5" font-weight="600" class="mono">CLOUD</text>` +
      `<circle class="stage-ripple ${tone}" cx="190" cy="22" r="10" fill="none" stroke="${nodeCol}" stroke-width="1.5"/>` +
      `<circle class="stage-ripple r2 ${tone}" cx="190" cy="22" r="10" fill="none" stroke="${nodeCol}" stroke-width="1.1"/>` +
      `<circle cx="190" cy="22" r="14" fill="var(--card-2)" stroke="${nodeCol}" stroke-width="1.4"/>` +
      `<polygon points="190,12 192.6,19.4 200,22 192.6,24.6 190,32 187.4,24.6 180,22 187.4,19.4" fill="var(--accent)"/>` +
      `<circle cx="190" cy="22" r="2.2" fill="${isErr ? "var(--red)" : "var(--green)"}"/>` +
      `<rect x="320" y="11" width="54" height="22" rx="11" fill="var(--card-2)" stroke="${nodeCol}" stroke-width="1.2"/>` +
      `<circle cx="331" cy="22" r="2.6" fill="${nodeCol}"/>` +
      `<text x="352" y="25.5" text-anchor="middle" fill="var(--fg)" font-size="8.5" font-weight="600" class="mono">LOCAL</text>` +
      `</svg>`;

    const subArgs = active ? (inf[0]?.argsSummary || run[0]?.label || "") : "";
    const subTail = active ? (inf[0]?.progressTail || String(run[0]?.stderrTail || run[0]?.stdoutTail || "").trim()) : "";
    return `<div class="exec-stage is-${tone}">${svg}<div class="stage-bar"><span class="stage-tool mono" title="${esc(topName)}">${esc(topName)}${esc(countBadge)}</span>${statusRight}</div>${subArgs ? `<div class="focus-args mono" title="${esc(subArgs)}">${esc(subArgs)}</div>` : ""}${subTail ? `<div class="focus-tail mono"><div class="focus-tail-text">${esc(subTail)}</div></div>` : ""}</div>`;
  }

  root.HubCharts = {
    renderSuccessRing,
    renderTokenChart,
    bindTokenHover,
    renderLatencyChart,
    bindLatencyHover,
    renderTokenBreakdown,
    renderToolBreakdown,
    renderLatencyBuckets,
    renderHeatStrip,
    renderExecStage,
    fmtMs,
    fmtTok
  };
})(typeof globalThis !== "undefined" ? globalThis : window);
