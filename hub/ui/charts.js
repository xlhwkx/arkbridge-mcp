(function (root) {
  "use strict";
  const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const fmtMs = (ms) => {
    const n = Math.max(0, Math.round(Number(ms) || 0));
    return n < 1000 ? `${n}ms` : (n < 60000 ? `${(n / 1000).toFixed(1)}s` : `${Math.floor(n / 60000)}m${Math.floor((n % 60000) / 1000)}s`);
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

  function renderLatencyChart(recentMs, p50Ms = 0) {
    const list = Array.isArray(recentMs) ? recentMs.slice(-48) : [];
    const W = 380, H = 98, padL = 6, padR = 44, padT = 10, padB = 12;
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
    // Gentle hybrid log-linear curve so both 10ms and 1500ms calls stay readable
    const scaleY = (v) => {
      const ratio = Math.log1p(Math.max(0, v)) / Math.log1p(maxVal);
      return y0 - Math.max(0, Math.min(1, ratio)) * plotH;
    };

    const n = list.length;
    const pts = list.map((d, i) => {
      const ms = Math.max(0, Number(d?.ms) || 0);
      const x = n === 1 ? (padL + plotW * 0.5) : (padL + (i / (n - 1)) * plotW);
      const y = scaleY(ms);
      return { x, y, ms, ok: d?.ok !== false, tool: String(d?.tool || ""), ts: String(d?.ts || ""), idx: i };
    });

    const lineD = pts.map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
    const areaD = n === 1
      ? `M${(pts[0].x - 16).toFixed(1)},${y0} L${(pts[0].x - 16).toFixed(1)},${pts[0].y.toFixed(1)} L${(pts[0].x + 16).toFixed(1)},${pts[0].y.toFixed(1)} L${(pts[0].x + 16).toFixed(1)},${y0} Z`
      : `${lineD} L${pts[n - 1].x.toFixed(1)},${y0} L${pts[0].x.toFixed(1)},${y0} Z`;

    const p50Val = Math.max(0, Number(p50Ms) || 0);
    const p50Y = scaleY(p50Val);
    const p50Line = p50Val > 0
      ? `<line x1="${padL}" y1="${p50Y.toFixed(1)}" x2="${W - padR}" y2="${p50Y.toFixed(1)}" stroke="var(--cyan)" stroke-opacity="0.48" stroke-width="1" stroke-dasharray="3 3"/>`
      : "";

    const midLabelVal = Math.round(Math.expm1(Math.log1p(maxVal) * 0.5));
    const yTicks =
      `<text x="${W - padR + 5}" y="${(yTop + 3).toFixed(1)}" fill="var(--muted)" font-size="9.5" class="mono">${fmtMs(maxVal)}</text>` +
      `<text x="${W - padR + 5}" y="${(yMid + 3).toFixed(1)}" fill="var(--muted)" font-size="9.5" class="mono">${fmtMs(midLabelVal)}</text>` +
      `<text x="${W - padR + 5}" y="${(y0 + 3).toFixed(1)}" fill="var(--faint)" font-size="9.5" class="mono">0ms</text>`;

    const dots = pts.map((p, i) => {
      if (!p.ok) return `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="3.2" fill="var(--red)" stroke="var(--card)" stroke-width="1.2"/>`;
      if (i === n - 1) return `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="5.5" fill="var(--accent-strong)" fill-opacity="0.26"/><circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="2.8" fill="var(--accent)"/>`;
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
      `${defs}${baseGrid}${p50Line}` +
      `<path d="${areaD}" fill="url(#latAreaGrad)"/>` +
      (n > 1 ? `<path d="${lineD}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>` : "") +
      `${dots}${yTicks}` +
      `<line class="lat-cursor" id="latCursor" x1="0" y1="${padT}" x2="0" y2="${y0}" stroke="var(--fg)" stroke-opacity="0.28" stroke-dasharray="2 2" style="display:none"/>` +
      `<circle class="lat-focus" id="latFocus" cx="0" cy="0" r="4" fill="var(--card)" stroke="var(--accent)" stroke-width="2" style="display:none"/>` +
      hits;

    return { svg, points: pts, viewBoxW: W, viewBoxH: H };
  }

  function deriveBreakdown(toolBreakdown, recentMs) {
    if (Array.isArray(toolBreakdown) && toolBreakdown.length) return toolBreakdown.slice(0, 5);
    const map = new Map();
    for (const r of (Array.isArray(recentMs) ? recentMs : [])) {
      const k = String(r?.tool || "");
      if (!k) continue;
      let e = map.get(k);
      if (!e) { e = { tool: k, count: 0, errCount: 0, totalMs: 0, maxMs: 0 }; map.set(k, e); }
      const ms = Math.max(0, Number(r?.ms) || 0);
      e.count += 1; if (r?.ok === false) e.errCount += 1; e.totalMs += ms; if (ms > e.maxMs) e.maxMs = ms;
    }
    return [...map.values()]
      .map((e) => ({ tool: e.tool, count: e.count, errCount: e.errCount, avgMs: Math.round(e.totalMs / e.count), maxMs: e.maxMs }))
      .sort((a, b) => (b.count - a.count) || (b.avgMs - a.avgMs))
      .slice(0, 5);
  }

  function renderToolBreakdown(toolBreakdown, recentMs) {
    const rows = deriveBreakdown(toolBreakdown, recentMs);
    if (!rows.length) return `<div class="ana-empty">暂无工具耗时统计</div>`;
    const maxCount = Math.max(1, ...rows.map((r) => Number(r.count) || 0));
    const maxAvg = Math.max(1, ...rows.map((r) => Number(r.avgMs) || 0));
    return `<div class="bar-list">${rows.map((r) => {
      const cnt = Number(r.count) || 0;
      const avg = Math.max(0, Math.round(Number(r.avgMs) || 0));
      const err = Number(r.errCount) || 0;
      // Blend call share and latency weight so both frequent & slow tools pop visually
      const pct = Math.max(5, Math.min(100, Math.round(((cnt / maxCount) * 0.65 + (avg / maxAvg) * 0.35) * 100)));
      const cls = err > 0 ? "is-err" : (avg >= 500 ? "is-slow" : "is-ok");
      return `<div class="bar-row" title="${esc(r.tool)}: ${cnt} 次 · 均耗 ${fmtMs(avg)} · 峰值 ${fmtMs(r.maxMs || avg)}${err ? ` · 错误 ${err}` : ""}">` +
        `<span class="bar-name mono">${esc(r.tool)}</span>` +
        `<span class="bar-track"><span class="bar-fill ${cls}" style="width:${pct}%"></span></span>` +
        `<span class="bar-val mono num">${cnt}次 · ${fmtMs(avg)}</span>` +
        `</div>`;
    }).join("")}</div>`;
  }

  function deriveBuckets(buckets, recentMs) {
    if (Array.isArray(buckets) && buckets.length === 4) return buckets;
    const out = [
      { label: "<50ms", count: 0 },
      { label: "50-200ms", count: 0 },
      { label: "0.2-1s", count: 0 },
      { label: ">1s", count: 0 }
    ];
    for (const r of (Array.isArray(recentMs) ? recentMs : [])) {
      const ms = Math.max(0, Number(r?.ms) || 0);
      if (ms < 50) out[0].count += 1;
      else if (ms < 200) out[1].count += 1;
      else if (ms < 1000) out[2].count += 1;
      else out[3].count += 1;
    }
    return out;
  }

  function renderLatencyBuckets(buckets, recentMs) {
    const list = deriveBuckets(buckets, recentMs);
    const total = list.reduce((a, b) => a + (Number(b.count) || 0), 0);
    if (total === 0) return `<div class="ana-empty">暂无延迟分布数据</div>`;
    const maxC = Math.max(1, ...list.map((b) => Number(b.count) || 0));
    const tone = ["is-fast", "is-norm", "is-slow", "is-tail"];
    return `<div class="hist-grid">${list.map((b, i) => {
      const cnt = Number(b.count) || 0;
      const pct = Math.round((cnt / total) * 100);
      const h = cnt > 0 ? Math.max(12, Math.round((cnt / maxC) * 100)) : 0;
      return `<div class="hist-col">` +
        `<span class="hist-num mono num">${cnt > 0 ? `${cnt} (${pct}%)` : "—"}</span>` +
        `<div class="hist-well">${cnt > 0 ? `<div class="hist-bar ${tone[i]}" style="height:${h}%"></div>` : ""}</div>` +
        `<span class="hist-lbl mono">${esc(b.label)}</span>` +
        `</div>`;
    }).join("")}</div>`;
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
      const py = Math.max(36, (pt.y / 98) * rect.height);
      tipEl.innerHTML = `<div class="tip-tool mono">${esc(pt.tool || "tool")}</div><div class="tip-meta mono num"><span class="${pt.ok ? "ok" : "err"}">${pt.ok ? "成功" : "失败"}</span> · ${fmtMs(pt.ms)} · ${esc(fmtClock(pt.ts))}</div>`;
      tipEl.style.left = `${px}px`; tipEl.style.top = `${py}px`; tipEl.hidden = false;
    });
    svgEl.addEventListener("mouseleave", hide);
  }

  root.HubCharts = { renderSuccessRing, renderLatencyChart, renderToolBreakdown, renderLatencyBuckets, bindLatencyHover, fmtMs };
})(typeof globalThis !== "undefined" ? globalThis : window);
