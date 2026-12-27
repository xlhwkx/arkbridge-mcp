// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { findLocalChromeExecutable } from "../kernel/cdp-bridge.mjs";
import { killProcessTreeBestEffort } from "./exec-utils.mjs";

// Warm Headless CDP Visual Geometry, Layout Squash, SVG Overflow & Console/Network Bundle Auditor
// Inspired by ChromeDevTools/chrome-devtools-mcp (persistent warm browser + capture_debug_bundle)
// and microsoft/playwright-mcp (--snapshot-boxes ARIA bounding rects).

const IDLE_SLEEP_MS = 10 * 60_000;

const warmBrowser = {
  proc: null,
  port: 0,
  profileDir: "",
  idleTimer: null,
  starting: null,
  launches: 0,
  audits: 0
};

function touchIdleTimer() {
  if (warmBrowser.idleTimer) {
    clearTimeout(warmBrowser.idleTimer);
    warmBrowser.idleTimer = null;
  }
  warmBrowser.idleTimer = setTimeout(() => {
    closeWarmAuditBrowser();
  }, IDLE_SLEEP_MS);
  if (typeof warmBrowser.idleTimer.unref === "function") warmBrowser.idleTimer.unref();
}

export function closeWarmAuditBrowser() {
  if (warmBrowser.idleTimer) {
    clearTimeout(warmBrowser.idleTimer);
    warmBrowser.idleTimer = null;
  }
  if (warmBrowser.proc) {
    const pid = warmBrowser.proc.pid;
    killProcessTreeBestEffort(pid, warmBrowser.proc);
    warmBrowser.proc = null;
  }
  warmBrowser.port = 0;
  if (warmBrowser.profileDir) {
    try { fs.rmSync(warmBrowser.profileDir, { recursive: true, force: true }); } catch {}
    warmBrowser.profileDir = "";
  }
}

function httpJsonRequest(url, method = "GET", timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request(
      { hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, timeout: Math.max(Number(timeoutMs) || 0, 12000) },
      (res) => {
        let buf = "";
        res.setEncoding("utf8");
        res.on("data", (c) => { buf += c; });
        res.on("end", () => {
          try {
            resolve(buf ? JSON.parse(buf) : {});
          } catch {
            resolve({ raw: buf });
          }
        });
      }
    );
    req.once("timeout", () => { try { req.destroy(); } catch {} reject(new Error("CDP HTTP timeout")); });
    req.once("error", reject);
    req.end();
  });
}

async function ensureWarmHeadlessPort() {
  if (warmBrowser.proc && warmBrowser.port > 0 && warmBrowser.proc.exitCode === null) {
    try {
      await httpJsonRequest(`http://127.0.0.1:${warmBrowser.port}/json/version`, "GET", 1200);
      touchIdleTimer();
      return { port: warmBrowser.port, warmHit: true };
    } catch {
      closeWarmAuditBrowser();
    }
  }
  if (warmBrowser.starting) return await warmBrowser.starting;

  warmBrowser.starting = (async () => {
    const exe = findLocalChromeExecutable();
    if (!exe) {
      throw new Error("No local Chrome or Microsoft Edge executable found for UI geometry audit.");
    }
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "arkbridge-ui-audit-"));
    const args = [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-sync",
      "--mute-audio",
      "--hide-scrollbars",
      "--remote-debugging-port=0",
      `--user-data-dir=${profileDir}`,
      "about:blank"
    ];

    const child = spawn(exe, args, {
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"]
    });
    child.unref?.();

    const wsUrl = await new Promise((resolve, reject) => {
      let stderrBuf = "";
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for headless browser DevTools endpoint (${stderrBuf.slice(-200)})`));
      }, 10_000);
      if (typeof timer.unref === "function") timer.unref();

      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        stderrBuf += chunk;
        const m = stderrBuf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/[^\s\r\n]+)/);
        if (m) {
          clearTimeout(timer);
          resolve({ url: m[1], port: Number(m[2]) });
        }
      });
      child.once("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Headless browser exited prematurely with code ${code}`));
      });
    });

    warmBrowser.proc = child;
    warmBrowser.port = wsUrl.port;
    warmBrowser.profileDir = profileDir;
    warmBrowser.launches += 1;
    child.once("exit", () => {
      if (warmBrowser.proc === child) {
        warmBrowser.proc = null;
        warmBrowser.port = 0;
      }
    });
    touchIdleTimer();
    return { port: wsUrl.port, warmHit: false };
  })();

  try {
    return await warmBrowser.starting;
  } finally {
    warmBrowser.starting = null;
  }
}

function createCdpPageSession(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 1;
    const pending = new Map();
    const listeners = new Map();

    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error("CDP WebSocket connect timeout"));
    }, 5000);

    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve({
        send(method, params = {}, timeoutMs = 8000) {
          const id = nextId++;
          return new Promise((res, rej) => {
            const t = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
            }, timeoutMs);
            pending.set(id, { res, rej, t });
            ws.send(JSON.stringify({ id, method, params }));
          });
        },
        on(event, fn) {
          if (!listeners.has(event)) listeners.set(event, []);
          listeners.get(event).push(fn);
        },
        close() {
          for (const [, p] of pending) {
            clearTimeout(p.t);
            p.rej(new Error("CDP session closed"));
          }
          pending.clear();
          try { ws.close(); } catch {}
        }
      });
    });

    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
        if (msg.id && pending.has(msg.id)) {
          const p = pending.get(msg.id);
          pending.delete(msg.id);
          clearTimeout(p.t);
          if (msg.error) p.rej(new Error(msg.error.message || JSON.stringify(msg.error)));
          else p.res(msg.result || {});
        } else if (msg.method && listeners.has(msg.method)) {
          for (const fn of listeners.get(msg.method)) {
            try { fn(msg.params || {}); } catch {}
          }
        }
      } catch {}
    });

    ws.addEventListener("error", (err) => {
      clearTimeout(timer);
      reject(new Error(err?.message || "CDP WebSocket error"));
    });
  });
}

export function parseViewportsSpec(rawSpec) {
  if (Array.isArray(rawSpec) && rawSpec.length > 0) {
    return rawSpec.slice(0, 6).map((v) => {
      if (typeof v === "string") {
        const [w, h] = v.toLowerCase().split("x").map(Number);
        return { width: Math.max(200, w || 1440), height: Math.max(40, h || 900) };
      }
      return { width: Math.max(200, Number(v?.width) || 1440), height: Math.max(40, Number(v?.height) || 900) };
    });
  }
  if (typeof rawSpec === "string" && rawSpec.trim()) {
    return rawSpec.split(/[,;\s]+/).filter(Boolean).slice(0, 6).map((tok) => {
      const [w, h] = tok.toLowerCase().split("x").map(Number);
      return { width: Math.max(200, w || 1440), height: Math.max(40, h || 900) };
    });
  }
  return [
    { width: 1920, height: 1080 },
    { width: 1280, height: 800 }
  ];
}

export const IN_PAGE_GEOMETRY_AUDIT_EXPR = (scopeSelector, includeAriaBoxes) => `(() => {
  const scopeRoot = ${JSON.stringify(scopeSelector || "")}
    ? (document.querySelector(${JSON.stringify(scopeSelector || "")}) || document.body)
    : document.body;
  if (!scopeRoot) return { error: "Document body missing" };

  const describeEl = (el) => {
    if (!el || !el.tagName) return "unknown";
    const tag = el.tagName.toLowerCase();
    const id = el.id ? "#" + el.id : "";
    const cls = typeof el.className === "string" && el.className.trim()
      ? "." + el.className.trim().split(/\\s+/).slice(0, 2).join(".")
      : "";
    return tag + id + cls;
  };

  const isVisible = (el, cs, r) => {
    if (!cs || cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) return false;
    return r.width > 0.5 && r.height > 0.5;
  };

  const textOverflows = [];
  const svgOverflows = [];
  const squashedCards = [];
  const alignmentIssues = [];
  const ariaBoxes = [];

  // 1. HTML horizontal text/container overflows & vertical Flexbox squashed cards
  const allEls = scopeRoot.querySelectorAll("*");
  for (let i = 0; i < allEls.length; i++) {
    const el = allEls[i];
    if (el instanceof SVGElement) continue;
    const r = el.getBoundingClientRect();
    if (r.width <= 0.5 || r.height <= 0.5) continue;
    const cs = getComputedStyle(el);
    if (!isVisible(el, cs, r)) continue;

    // 1a. Unintended horizontal text clipping / overflow
    const ox = cs.overflowX;
    const allowsHorizScroll = ox === "auto" || ox === "scroll";
    const usesEllipsis = cs.textOverflow === "ellipsis";
    if (!allowsHorizScroll && !usesEllipsis && el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 3) {
      const directText = Array.from(el.childNodes)
        .filter((n) => n.nodeType === 3 && n.textContent.trim())
        .map((n) => n.textContent.trim())
        .join(" ");
      if (directText || el.children.length === 0) {
        if (textOverflows.length < 25) {
          textOverflows.push({
            selector: describeEl(el),
            clientWidth: Math.round(el.clientWidth),
            scrollWidth: Math.round(el.scrollWidth),
            overflowPx: Math.round(el.scrollWidth - el.clientWidth),
            text: (directText || el.textContent || "").trim().slice(0, 60)
          });
        }
      }
    }

    // 1a-bis. Multi-line -webkit-line-clamp + vertical padding N+1th-line pixel bleed check
    const clampLines = cs.webkitLineClamp && cs.webkitLineClamp !== "none" ? Number(cs.webkitLineClamp) : 0;
    if (clampLines > 0 && (cs.overflowY === "hidden" || cs.overflowY === "clip") && textOverflows.length < 25) {
      const borderBottom = parseFloat(cs.borderBottomWidth || "0") || 0;
      const clipBottom = r.bottom - borderBottom;
      const range = document.createRange();
      range.selectNodeContents(el);
      const rawRects = Array.from(range.getClientRects()).filter(
        (cr) => cr.width > 0.5 && cr.height > 0.5 && cr.top < clipBottom - 0.5
      );
      const lineBands = [];
      for (let k = 0; k < rawRects.length; k++) {
        const cr = rawRects[k];
        const prev = lineBands[lineBands.length - 1];
        if (!prev || Math.abs(cr.top - prev.top) > 3) {
          lineBands.push({ top: cr.top, bottom: Math.min(cr.bottom, clipBottom) });
        } else {
          prev.bottom = Math.max(prev.bottom, Math.min(cr.bottom, clipBottom));
        }
      }
      if (lineBands.length > clampLines) {
        const leakedBand = lineBands[clampLines];
        const bleedPx = Number(Math.max(0, leakedBand.bottom - leakedBand.top).toFixed(1));
        if (bleedPx >= 0.8) {
          textOverflows.push({
            reason: "line-clamp-padding-bleed",
            selector: describeEl(el),
            clampLines,
            visibleLines: lineBands.length,
            bleedPx,
            paddingBottomPx: Number((parseFloat(cs.paddingBottom || "0") || 0).toFixed(1)),
            text: (el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 60)
          });
        }
      }
    }

    // 1b. Vertical Flexbox card height collapse (e.g. missing flex-shrink: 0 inside column scroll container)
    const parent = el.parentElement;
    if (parent) {
      const pcs = getComputedStyle(parent);
      const isColFlexItem = (pcs.display === "flex" || pcs.display === "inline-flex") && pcs.flexDirection.startsWith("column");
      const oy = cs.overflowY;
      const isScrollableSelf = oy === "auto" || oy === "scroll";
      const usesLineClamp = cs.webkitLineClamp && cs.webkitLineClamp !== "none" && Number(cs.webkitLineClamp) > 0;
      if (isColFlexItem && !isScrollableSelf && !usesLineClamp && (oy === "hidden" || oy === "clip")) {
        if (el.scrollHeight > el.clientHeight + 8 && (el.clientHeight < 34 || el.clientHeight < el.scrollHeight * 0.62)) {
          if (squashedCards.length < 20) {
            squashedCards.push({
              selector: describeEl(el),
              parent: describeEl(parent),
              clientHeight: Math.round(el.clientHeight),
              naturalHeight: Math.round(el.scrollHeight),
              flexShrink: cs.flexShrink,
              text: (el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 60)
            });
          }
        }
      }
    }

    // 1c. Horizontal icon + text centerline alignment check
    if ((cs.display === "flex" || cs.display === "inline-flex") && cs.flexDirection === "row" && cs.alignItems === "center" && el.children.length >= 2 && el.children.length <= 5) {
      const first = el.children[0];
      const second = el.children[1];
      const firstIsIcon = first.tagName.toLowerCase() === "svg" || first.tagName.toLowerCase() === "img" || /icon|badge|dot/i.test(String(first.className || ""));
      if (firstIsIcon && (second.textContent || "").trim().length > 0) {
        const r1 = first.getBoundingClientRect();
        const r2 = second.getBoundingClientRect();
        if (r1.height > 4 && r2.height > 4 && Math.abs(r1.top - r2.top) < 30) {
          const c1 = r1.top + r1.height / 2;
          const c2 = r2.top + r2.height / 2;
          const deltaY = Math.abs(c1 - c2);
          if (deltaY > 4 && alignmentIssues.length < 15) {
            alignmentIssues.push({
              row: describeEl(el),
              icon: describeEl(first),
              label: describeEl(second),
              centerDeltaYPx: Number(deltaY.toFixed(1)),
              text: (second.textContent || "").trim().slice(0, 40)
            });
          }
        }
      }
    }

    // 1d. Optional Playwright-style ARIA viewport bounding boxes
    if (${Boolean(includeAriaBoxes)} && ariaBoxes.length < 80) {
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute("role") || "";
      if (
        tag === "button" || tag === "a" || tag === "input" || tag === "select" || tag === "textarea" ||
        role === "button" || role === "tab" || role === "switch" || role === "menuitem"
      ) {
        if (r.bottom >= 0 && r.right >= 0 && r.top <= window.innerHeight && r.left <= window.innerWidth) {
          ariaBoxes.push({
            role: role || tag,
            selector: describeEl(el),
            label: (el.getAttribute("aria-label") || el.getAttribute("title") || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 50),
            box: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)]
          });
        }
      }
    }
  }

  // 2. SVG <text> escaping parent pod <rect> bounds
  const svgTexts = scopeRoot.querySelectorAll("svg text");
  for (let i = 0; i < svgTexts.length; i++) {
    const t = svgTexts[i];
    const label = (t.textContent || "").trim();
    if (!label) continue;
    const tr = t.getBoundingClientRect();
    if (tr.width <= 0.5 || tr.height <= 0.5) continue;
    const cs = getComputedStyle(t);
    if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) continue;

    // Walk up to nearest <g> that owns a bounding <rect>
    let g = t.parentElement;
    let hostRect = null;
    while (g && g.tagName.toLowerCase() !== "svg") {
      const directRect = Array.from(g.children).find((c) => c.tagName && c.tagName.toLowerCase() === "rect");
      if (directRect) {
        const rr = directRect.getBoundingClientRect();
        if (rr.width >= 36 && rr.height >= 16) {
          hostRect = rr;
          break;
        }
      }
      g = g.parentElement;
    }
    if (hostRect) {
      const overRight = tr.right - hostRect.right;
      const overBottom = tr.bottom - hostRect.bottom;
      const overLeft = hostRect.left - tr.left;
      const overTop = hostRect.top - tr.top;
      if (overRight > 2.5 || overBottom > 2.5 || overLeft > 2.5 || overTop > 2.5) {
        if (svgOverflows.length < 25) {
          svgOverflows.push({
            selector: describeEl(t),
            text: label.slice(0, 60),
            overRightPx: Math.round(Math.max(0, overRight)),
            overBottomPx: Math.round(Math.max(0, overBottom)),
            overLeftPx: Math.round(Math.max(0, overLeft)),
            overTopPx: Math.round(Math.max(0, overTop))
          });
        }
      }
    }
  }

  return {
    title: document.title || "",
    docScrollWidth: document.documentElement.scrollWidth,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
    horizontalPageOverflowPx: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
    issueCounts: {
      textOverflows: textOverflows.length,
      svgOverflows: svgOverflows.length,
      squashedCards: squashedCards.length,
      alignmentIssues: alignmentIssues.length
    },
    textOverflows,
    svgOverflows,
    squashedCards,
    alignmentIssues,
    ...(ariaBoxes.length ? { ariaBoxes } : {})
  };
})()`;

export async function runUiGeometryAudit({
  url,
  viewports = null,
  waitMs = 240,
  selectorScope = "",
  includeAriaBoxes = false,
  clickSelectors = []
} = {}) {
  const started = performance.now();
  const { port, warmHit } = await ensureWarmHeadlessPort();
  const parsedViewports = parseViewportsSpec(viewports);

  const tabInfo = await httpJsonRequest(`http://127.0.0.1:${port}/json/new?about:blank`, "PUT", 4000);
  if (!tabInfo?.webSocketDebuggerUrl) {
    throw new Error("Failed to open CDP audit tab on warm headless browser.");
  }

  const session = await createCdpPageSession(tabInfo.webSocketDebuggerUrl);
  const consoleErrors = [];
  const networkFailures = [];
  const reqUrls = new Map();

  try {
    session.on("Runtime.consoleAPICalled", (p) => {
      if (p.type === "error" || p.type === "assert") {
        const msg = (p.args || []).map((a) => a.value ?? a.description ?? "").join(" ").trim();
        if (msg && consoleErrors.length < 20) consoleErrors.push({ source: `console.${p.type}`, message: msg.slice(0, 240) });
      }
    });
    session.on("Runtime.exceptionThrown", (p) => {
      const desc = p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || "Uncaught exception";
      if (consoleErrors.length < 20) consoleErrors.push({ source: "uncaught_exception", message: String(desc).slice(0, 260) });
    });
    session.on("Log.entryAdded", (p) => {
      if (p.entry?.level === "error" && consoleErrors.length < 20) {
        consoleErrors.push({ source: p.entry.source || "browser_log", message: String(p.entry.text || "").slice(0, 240) });
      }
    });
    session.on("Network.requestWillBeSent", (p) => {
      if (p.requestId && p.request?.url) reqUrls.set(p.requestId, p.request.url);
    });
    session.on("Network.responseReceived", (p) => {
      const status = Number(p.response?.status) || 0;
      if (status >= 400 && networkFailures.length < 20) {
        networkFailures.push({ url: String(p.response?.url || "").slice(0, 200), status });
      }
    });
    session.on("Network.loadingFailed", (p) => {
      if (p.canceled) return;
      const u = reqUrls.get(p.requestId) || "";
      if (networkFailures.length < 20) {
        networkFailures.push({ url: String(u).slice(0, 200), errorText: p.errorText || "loadingFailed" });
      }
    });

    await session.send("Page.enable");
    await session.send("Runtime.enable");
    await session.send("Log.enable");
    await session.send("Network.enable");

    const firstVp = parsedViewports[0];
    await session.send("Emulation.setDeviceMetricsOverride", {
      width: firstVp.width,
      height: firstVp.height,
      deviceScaleFactor: 1,
      mobile: false
    });

    let loadFired = false;
    session.on("Page.loadEventFired", () => { loadFired = true; });
    await session.send("Page.navigate", { url });

    const loadDeadline = Date.now() + 8000;
    while (!loadFired && Date.now() < loadDeadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, Math.min(4000, waitMs)));
    }

    // Optional pre-audit tab/view clicks (e.g. switching Studio workspace tabs before auditing)
    if (Array.isArray(clickSelectors) && clickSelectors.length > 0) {
      for (const sel of clickSelectors.slice(0, 5)) {
        await session.send("Runtime.evaluate", {
          expression: `(() => { const el = document.querySelector(${JSON.stringify(String(sel))}); if (el) el.click(); })()`,
          returnByValue: true
        });
        await new Promise((r) => setTimeout(r, 120));
      }
    }

    const viewportReports = [];
    let totalGeometryIssues = 0;

    for (const vp of parsedViewports) {
      await session.send("Emulation.setDeviceMetricsOverride", {
        width: vp.width,
        height: vp.height,
        deviceScaleFactor: 1,
        mobile: false
      });
      await session.send("Runtime.evaluate", {
        expression: "new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))",
        awaitPromise: true,
        returnByValue: true
      });

      const evalRes = await session.send("Runtime.evaluate", {
        expression: IN_PAGE_GEOMETRY_AUDIT_EXPR(selectorScope, includeAriaBoxes),
        returnByValue: true
      });
      const rep = evalRes?.result?.value || { error: "Evaluation returned empty" };
      const vpIssues =
        (rep.issueCounts?.textOverflows || 0) +
        (rep.issueCounts?.svgOverflows || 0) +
        (rep.issueCounts?.squashedCards || 0) +
        (rep.issueCounts?.alignmentIssues || 0);
      totalGeometryIssues += vpIssues;
      viewportReports.push({
        viewport: `${vp.width}x${vp.height}`,
        passed: vpIssues === 0,
        ...rep
      });
    }

    warmBrowser.audits += 1;
    touchIdleTimer();
    const totalIssues = totalGeometryIssues + consoleErrors.length + networkFailures.length;

    return {
      ok: true,
      passed: totalIssues === 0,
      url,
      warmHit,
      durationMs: Math.round(performance.now() - started),
      summary: {
        totalIssues,
        geometryIssues: totalGeometryIssues,
        consoleErrors: consoleErrors.length,
        networkFailures: networkFailures.length,
        viewportsChecked: viewportReports.map((v) => v.viewport)
      },
      consoleErrors,
      networkFailures,
      viewportReports
    };
  } finally {
    session.close();
    if (tabInfo?.id) {
      httpJsonRequest(`http://127.0.0.1:${port}/json/close/${tabInfo.id}`, "GET", 1500).catch(() => {});
    }
  }
}

export function getWarmAuditBrowserStatus() {
  return {
    warmActive: Boolean(warmBrowser.proc && warmBrowser.port > 0),
    port: warmBrowser.port || null,
    launches: warmBrowser.launches,
    audits: warmBrowser.audits
  };
}
