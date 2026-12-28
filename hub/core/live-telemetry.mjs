import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { redactSecrets } from "../security-core.mjs";
import { resolveEffectiveAuthMode } from "./config-store.mjs";
import {
  ALL_TOOL_GROUP_NAMES,
  CAPABILITY_MODULE_IDS,
  TOOL_GROUPS,
  classifyCapabilityModule,
  normalizeToolGroups
} from "../tools/tool-groups.mjs";
import { createMetricsStore } from "./metrics-store.mjs";

const DOMAIN_KEYS = CAPABILITY_MODULE_IDS;

export function classifyTelemetryDomain(toolName, action = "") {
  return classifyCapabilityModule(toolName, action);
}

export function estimateTextTokens(text) {
  if (!text) return 0;
  const s = typeof text === "string" ? text : String(text);
  if (!s.length) return 0;
  let nonAscii = 0;
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 127) nonAscii += 1;
  }
  const ascii = s.length - nonAscii;
  return Math.max(1, Math.ceil(ascii / 4 + nonAscii * 0.72));
}

export function estimateMcpCallTokens(toolName, toolArgs, result) {
  let argsJson = "";
  try { argsJson = JSON.stringify(toolArgs || {}); } catch {}
  const inTokens = estimateTextTokens(argsJson) + estimateTextTokens(String(toolName || "")) + 10;
  let outTokens = 0;
  let savedTokens = 0;
  let imageCount = 0;
  if (Array.isArray(result?.content)) {
    for (const block of result.content) {
      if (block?.type === "text" && typeof block.text === "string") {
        outTokens += estimateTextTokens(block.text);
        const rtkMatch = block.text.match(/\[RTK compact:\s*(\d+)\s*->\s*(\d+)\s*chars/);
        if (rtkMatch) {
          const before = Number(rtkMatch[1]) || 0;
          const after = Number(rtkMatch[2]) || 0;
          if (before > after) savedTokens += Math.max(0, Math.round((before - after) / 4));
        }
      } else if (block?.type === "image") {
        imageCount += 1;
        outTokens += 258;
      } else if (block) {
        try { outTokens += estimateTextTokens(JSON.stringify(block)); } catch {}
      }
    }
  }
  return { inTokens, outTokens, totalTokens: inTokens + outTokens, savedTokens, imageCount };
}

export function createLiveTelemetry({
  dataDir,
  getConfig,
  resourceLocker,
  listLiveTasks,
  buildAgentRegistry,
  getDevtoolsStatus,
  canUseWin32DesktopFallback,
  idempotentWin32Count = 9,
  resolveRipgrepPath,
  mcpHub,
  getTunnelStatus = () => ({ mode: "local", status: "local", readyConnections: 0, protocol: "", publicDomain: "", lastCheckedAt: null }),
  onClientActivity = null
}) {
  const inFlightCalls = new Map();
  const recentActivity = [];
  const speedRing = [];
  const historyRing = [];
  const toolStats = new Map();
  function createWindowBreakdownAcc() {
    return {
      totalCalls: 0,
      errCount: 0,
      ultraFastCalls: 0,
      fastCalls: 0,
      domains: Object.fromEntries(
        DOMAIN_KEYS.map((k) => [k, { calls: 0, errCount: 0, totalMs: 0, lastMs: 0, lastTs: "" }])
      ),
      tools: new Map()
    };
  }

  const breakdownAcc = {
    today: createWindowBreakdownAcc(),
    "24h": createWindowBreakdownAcc(),
    "30d": createWindowBreakdownAcc(),
    session: createWindowBreakdownAcc()
  };
  const sessionFiveMinSlots = new Map(); // slotStartMs -> { calls, err, totalMs }
  const localDayKey = (ms = Date.now()) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
  };
  let activeTodayKey = localDayKey();

  const sessionStartedMs = Date.now();
  const liveEventListeners = new Set();
  const MAX_RECENT_ACTIVITY = 240;
  const MAX_SPEED_RING = 160;
  const MAX_HISTORY_RING = 240;
  const MAX_TOOL_STATS = 64;
  let totalCalls = 0;
  let errCount = 0;
  let totalDurationMs = 0;
  let totalInTokens = 0;
  let totalOutTokens = 0;
  let totalSavedTokens = 0;
  let totalImages = 0;
  let schemaTokens = 0;
  let schemaToolCount = 0;
  let activePulse = null;
  let lastSyncFlashMs = 0;
  const metricsStore = createMetricsStore({ dataDir });

  function addSampleToBreakdown(winKey, toolName, ms, isOk, tsIso, action = "") {
    const acc = breakdownAcc[winKey];
    if (!acc) return;
    acc.totalCalls += 1;
    if (!isOk) acc.errCount += 1;
    if (ms < 50) acc.ultraFastCalls += 1;
    if (ms < 200) acc.fastCalls += 1;

    const dom = classifyTelemetryDomain(toolName, action);
    const db = acc.domains[dom];
    if (db) {
      db.calls += 1;
      if (!isOk) db.errCount += 1;
      db.totalMs += ms;
      db.lastMs = ms;
      if (tsIso) db.lastTs = tsIso;
    }
    if (toolName) {
      let tb = acc.tools.get(toolName);
      if (!tb) {
        tb = { calls: 0, errCount: 0, totalMs: 0, lastMs: 0 };
        acc.tools.set(toolName, tb);
      }
      tb.calls += 1;
      if (!isOk) tb.errCount += 1;
      tb.totalMs += ms;
      tb.lastMs = ms;
    }
  }

  function recordLiveBreakdownSample(toolName, ms, isOk, tsIso, epochMs = Date.now(), action = "") {
    const curKey = localDayKey(epochMs);
    if (curKey !== activeTodayKey) {
      activeTodayKey = curKey;
      breakdownAcc.today = createWindowBreakdownAcc();
    }
    addSampleToBreakdown("today", toolName, ms, isOk, tsIso, action);
    addSampleToBreakdown("24h", toolName, ms, isOk, tsIso, action);
    addSampleToBreakdown("30d", toolName, ms, isOk, tsIso, action);
    addSampleToBreakdown("session", toolName, ms, isOk, tsIso, action);

    const slotStart = Math.floor(epochMs / 300_000) * 300_000;
    let slot = sessionFiveMinSlots.get(slotStart);
    if (!slot) {
      slot = { calls: 0, err: 0, totalMs: 0 };
      sessionFiveMinSlots.set(slotStart, slot);
      if (sessionFiveMinSlots.size > 48) {
        const oldest = [...sessionFiveMinSlots.keys()].sort((a, b) => a - b)[0];
        sessionFiveMinSlots.delete(oldest);
      }
    }
    slot.calls += 1;
    if (!isOk) slot.err += 1;
    slot.totalMs += ms;
  }

  function serializeWindowBreakdown(acc) {
    const domains = {};
    for (const k of DOMAIN_KEYS) {
      const b = acc.domains[k];
      domains[k] = {
        calls: b.calls,
        errCount: b.errCount,
        avgMs: b.calls > 0 ? Math.round(b.totalMs / b.calls) : 0,
        lastMs: b.lastMs,
        lastTs: b.lastTs
      };
    }
    const tools = [...acc.tools.entries()]
      .map(([tool, t]) => ({
        tool,
        domain: classifyTelemetryDomain(tool),
        calls: t.calls,
        errCount: t.errCount,
        avgMs: t.calls > 0 ? Math.round(t.totalMs / t.calls) : 0,
        lastMs: t.lastMs
      }))
      .sort((a, b) => (b.calls - a.calls) || (a.avgMs - b.avgMs))
      .slice(0, 16);
    const smoothCalls = Math.max(0, acc.fastCalls - acc.ultraFastCalls);
    const heavyCalls = Math.max(0, acc.totalCalls - acc.fastCalls);
    return {
      totalCalls: acc.totalCalls,
      errCount: acc.errCount,
      ultraFastCalls: acc.ultraFastCalls,
      smoothCalls,
      heavyCalls,
      fastCalls: acc.fastCalls,
      fastPct: acc.totalCalls > 0 ? Math.round((acc.fastCalls / acc.totalCalls) * 100) : 100,
      domains,
      tools
    };
  }

  function buildSessionFiveMinSeries(nowMs = Date.now()) {
    const curSlot = Math.floor(nowMs / 300_000) * 300_000;
    const p2 = (n) => (n < 10 ? `0${n}` : String(n));
    const out = [];
    for (let i = 11; i >= 0; i--) {
      const slotMs = curSlot - i * 300_000;
      const d = new Date(slotMs);
      const s = sessionFiveMinSlots.get(slotMs);
      out.push({
        ts: slotMs,
        label: `${p2(d.getHours())}:${p2(d.getMinutes())}`,
        calls: s ? s.calls : 0,
        err: s ? s.err : 0,
        avgMs: s && s.calls > 0 ? Math.round(s.totalMs / s.calls) : 0
      });
    }
    return out;
  }

  function getDomainStats() {
    return serializeWindowBreakdown(breakdownAcc["24h"]).domains;
  }

  function getCallBreakdown(nowMs = Date.now()) {
    return {
      today: serializeWindowBreakdown(breakdownAcc.today),
      "24h": serializeWindowBreakdown(breakdownAcc["24h"]),
      "30d": serializeWindowBreakdown(breakdownAcc["30d"]),
      session: {
        ...serializeWindowBreakdown(breakdownAcc.session),
        series: buildSessionFiveMinSeries(nowMs)
      }
    };
  }

  const CQRS_FACADES = new Set([
    "fs_read", "fs_edit", "fs_search", "exec_run", "git_inspect", "git_action",
    "code_intel", "desktop_observe", "desktop_act", "memory_recall", "memory_write",
    "agent_dispatch", "task_query", "vault_query", "vault_proxy"
  ]);

  const ACTION_ZH = {
    script: "脚本运行",
    shell: "命令行执行",
    checks: "批量构建校验",
    diagnostics: "代码静态诊断",
    terminal: "交互终端会话",
    process: "进程与端口管理",
    web_fetch: "网页内容抓取",
    read_file: "读取单文件",
    batch_read: "批量读取文件",
    list_dir: "浏览目录列表",
    read_document: "解析文档内容",
    edit_file: "精准修改代码",
    write_file: "创建或覆盖文件",
    batch_edit: "批量修改多文件",
    ast_rewrite: "语法树重构",
    list_windows: "扫描桌面窗口",
    window_state: "截取窗口画面",
    desktop_state: "截取全屏画面",
    ocr_find: "离线屏幕识字",
    ui_tree: "提取窗口控件树",
    find_image: "图像模板匹配",
    vision_inspect: "桌面视觉分析",
    bring_to_front: "唤醒置顶窗口",
    click: "模拟鼠标点击",
    type_text: "自动输入文本",
    hotkey: "发送快捷键",
    grep: "代码全文检索",
    find_files: "查找目标文件",
    everything: "全盘毫秒秒搜",
    docs: "向量语义搜文档",
    batch: "批量联合检索",
    outline: "提取代码大纲",
    batch_outline: "批量提取大纲",
    graph: "追踪调用图谱",
    ast_search: "匹配语法树结构",
    doctor: "环境健康全面体检",
    containers: "巡检容器状态",
    recall: "检索历史记忆",
    remember: "保存重要记忆",
    list_servers: "查询扩展服务",
    render_artifact: "渲染矢量图表",
    status: "状态检查",
    diff: "代码差异比对",
    diff_stat: "改动统计概览",
    log: "提交历史记录"
  };

  function formatAuditDetailSummary(toolName, detailObj) {
    if (!detailObj || typeof detailObj !== "object") return "";
    const rawPath = detailObj.filePath || detailObj.resolved || detailObj.repoDir || detailObj.dirPath || detailObj.rootDir || detailObj.workspaceDir || "";
    if (typeof rawPath === "string" && rawPath.trim()) {
      const parts = rawPath.replace(/\\/g, "/").split("/").filter(Boolean);
      return parts.slice(-2).join("/");
    }
    if (typeof detailObj.url === "string" && detailObj.url) return detailObj.url.slice(0, 64);
    if (typeof detailObj.query === "string" && detailObj.query) return detailObj.query.slice(0, 48);
    if (typeof detailObj.command === "string" && detailObj.command) return detailObj.command.replace(/\s+/g, " ").trim().slice(0, 56);
    if (typeof detailObj.action === "string" && detailObj.action) {
      return ACTION_ZH[detailObj.action] || "";
    }
    if (typeof detailObj.mode === "string" && detailObj.mode) {
      return ACTION_ZH[detailObj.mode] || "";
    }
    return "";
  }

  function hydrateFromAuditSqlite() {
    if (!dataDir) return;
    const dbFile = path.join(dataDir, "hub-audit.sqlite");
    if (!fs.existsSync(dbFile)) return;
    let db = null;
    try {
      db = new DatabaseSync(dbFile, { readOnly: true });
      const nowMs = Date.now();
      const cutoff30d = nowMs - 30 * 24 * 3600 * 1000;
      const cutoff24h = nowMs - 24 * 3600 * 1000;
      const todayStart = new Date(nowMs);
      todayStart.setHours(0, 0, 0, 0);
      const todayStartMs = todayStart.getTime();

      const rows = db.prepare(
        "SELECT id, ts, epoch_ms, tool, ok, duration_ms, detail_json FROM audit_events WHERE epoch_ms >= ? ORDER BY id DESC LIMIT 12000"
      ).all(cutoff30d);
      if (!Array.isArray(rows) || !rows.length) return;

      const parsed = rows.map((r) => {
        let detail = {};
        try { detail = JSON.parse(r.detail_json || "{}"); } catch {}
        return {
          id: Number(r.id) || 0,
          ts: String(r.ts || ""),
          epochMs: Number(r.epoch_ms) || Date.parse(r.ts || "") || 0,
          tool: String(r.tool || ""),
          ok: Number(r.ok) !== 0,
          ms: Math.max(0, Math.round(Number(r.duration_ms) || 0)),
          detail
        };
      });

      // Deduplicate CQRS facade + inner delegated tool pair recorded at the same completion instant
      const dedupedDesc = [];
      for (let i = 0; i < parsed.length; i++) {
        const cur = parsed[i];
        const next = parsed[i + 1];
        if (next && Math.abs(cur.epochMs - next.epochMs) <= 80 && Math.abs(cur.ms - next.ms) <= 40) {
          const curIsFacade = CQRS_FACADES.has(cur.tool);
          const nextIsFacade = CQRS_FACADES.has(next.tool);
          if (curIsFacade && !nextIsFacade) {
            dedupedDesc.push({ ...cur, detail: { ...next.detail, ...cur.detail } });
            i += 1;
            continue;
          }
          if (nextIsFacade && !curIsFacade) {
            dedupedDesc.push({ ...next, detail: { ...cur.detail, ...next.detail } });
            i += 1;
            continue;
          }
        }
        dedupedDesc.push(cur);
      }

      const asc = [...dedupedDesc].reverse();
      for (const item of asc) {
        const act = String(item.detail?.action || "").trim();
        addSampleToBreakdown("30d", item.tool, item.ms, item.ok, item.ts, act);
        if (item.epochMs >= cutoff24h) {
          addSampleToBreakdown("24h", item.tool, item.ms, item.ok, item.ts, act);
        }
        if (item.epochMs >= todayStartMs) {
          addSampleToBreakdown("today", item.tool, item.ms, item.ok, item.ts, act);
        }
      }
      for (const item of asc.slice(-MAX_HISTORY_RING)) {
        historyRing.push({ ts: item.ts, tsMs: item.epochMs, tool: item.tool, ms: item.ms, ok: item.ok });
      }
      for (const item of dedupedDesc.slice(0, MAX_RECENT_ACTIVITY)) {
        const summary = formatAuditDetailSummary(item.tool, item.detail);
        const det = item.detail || {};
        recentActivity.push({
          callId: `hist_${item.id}`,
          ts: item.ts,
          tsMs: item.epochMs,
          toolName: item.tool,
          intent: sanitizeSummary(det.intent || det._intent || "", 48),
          stepBadge: sanitizeSummary(det.stepBadge || det._step || "", 16),
          projectName: sanitizeSummary(det.projectName || "", 40),
          argsSummary: summary,
          ok: item.ok,
          durationMs: item.ms,
          errorSummary: item.ok ? "" : "执行未通过",
          resultSummary: summary,
          inTokens: 0,
          outTokens: 0,
          savedTokens: 0
        });
      }
    } catch {
      // Ignore optional hydration errors on locked/corrupt DB
    } finally {
      try { db?.close(); } catch {}
    }
  }

  if (dataDir) {
    hydrateFromAuditSqlite();
    process.once("beforeExit", () => { try { metricsStore.flush(); } catch {} });
  }
  const PULSE_SCENES = new Set(["code", "vision", "search", "sync", "think", "ok", "err"]);
  const PULSE_PHASES = new Set(["start", "update", "end", "flash"]);

  function getWindowStats(nowMs = Date.now()) {
    return metricsStore.getWindows(nowMs, {
      totalCalls,
      errCount,
      inTokens: totalInTokens,
      outTokens: totalOutTokens,
      savedTokens: totalSavedTokens,
      imageCount: totalImages,
      avgMs: totalCalls > 0 ? Math.round(totalDurationMs / totalCalls) : 0
    });
  }

  function getActivePulse(now = Date.now()) {
    if (!activePulse) return null;
    if (now >= activePulse.expiresAt) { activePulse = null; return null; }
    return { ...activePulse, elapsedMs: Math.max(0, now - activePulse.startedMs) };
  }

  function recordPulse(raw = {}) {
    const obj = (raw && typeof raw === "object") ? raw : {};
    const now = Date.now();
    const rawPhase = String(obj.phase || "flash").trim().toLowerCase();
    const phase = PULSE_PHASES.has(rawPhase) ? rawPhase : "flash";
    const rawScene = String(obj.scene || "think").trim().toLowerCase();
    const scene = PULSE_SCENES.has(rawScene) ? rawScene : "think";
    const source = sanitizeSummary(obj.source || "local", 24) || "local";
    const label = sanitizeSummary(obj.label || "", 40);
    const detail = sanitizeSummary(obj.detail || "", 80);
    const inTokens = Math.max(0, Math.round(Number(obj.inTokens) || 0));
    const outTokens = Math.max(0, Math.round(Number(obj.outTokens) || 0));
    const durationMs = Math.max(0, Math.round(Number(obj.durationMs) || 0));
    const ok = obj.ok !== false;

    if (phase === "flash" && scene === "sync") {
      if (now - lastSyncFlashMs < 350) return null;
      lastSyncFlashMs = now;
    }

    if (phase === "end") {
      const prev = activePulse;
      activePulse = null;
      const evt = {
        phase: "end",
        id: String(obj.id || prev?.id || ""),
        source: obj.source ? source : (prev?.source || source),
        scene: obj.scene ? scene : (prev?.scene || scene),
        label: label || prev?.label || "完成",
        detail,
        ok,
        inTokens,
        outTokens,
        durationMs: durationMs || (prev ? Math.max(0, now - prev.startedMs) : 0)
      };
      emitLiveEvent("pulse", evt);
      return evt;
    }

    if (phase === "start" || phase === "update") {
      const ttlMs = Math.max(500, Math.min(240000, Math.round(Number(obj.ttlMs) || 12000)));
      const startedMs = (phase === "update" && activePulse && (!obj.id || obj.id === activePulse.id))
        ? activePulse.startedMs
        : now;
      activePulse = {
        id: String(obj.id || activePulse?.id || `p_${now}`),
        source,
        scene,
        label: label || (scene === "think" ? "思考中" : "执行中"),
        detail,
        inTokens,
        outTokens,
        startedMs,
        ttlMs,
        expiresAt: now + ttlMs
      };
      const evt = { phase, ...activePulse, elapsedMs: Math.max(0, now - startedMs) };
      emitLiveEvent("pulse", evt);
      return evt;
    }

    const ttlMs = Math.max(400, Math.min(4000, Math.round(Number(obj.ttlMs) || 1100)));
    const evt = { phase: "flash", source, scene, label: label || "脉冲", detail, ok, inTokens, outTokens, durationMs, ttlMs };
    emitLiveEvent("pulse", evt);
    return evt;
  }

  function recordSchemaSnapshot({ toolCount = 0, schemaTokens: nextTokens = 0 } = {}) {
    const tc = Math.max(0, Math.round(Number(toolCount) || 0));
    const st = Math.max(0, Math.round(Number(nextTokens) || 0));
    if (tc === schemaToolCount && st === schemaTokens) return;
    schemaToolCount = tc;
    schemaTokens = st;
    emitLiveEvent("schema_update", { schemaToolCount, schemaTokens });
  }

  function getTokenStats() {
    const topTools = [...toolStats.entries()]
      .map(([tool, st]) => ({
        tool,
        count: st.count,
        inTokens: st.inTokens || 0,
        outTokens: st.outTokens || 0,
        totalTokens: st.totalTokens || 0,
        avgTokens: st.count > 0 ? Math.round((st.totalTokens || 0) / st.count) : 0,
        avgMs: st.count > 0 ? Math.round(st.totalMs / st.count) : 0,
        errCount: st.errCount
      }))
      .sort((a, b) => (b.totalTokens - a.totalTokens) || (b.count - a.count))
      .slice(0, 6);
    return {
      totalTokens: totalInTokens + totalOutTokens,
      inTokens: totalInTokens,
      outTokens: totalOutTokens,
      savedTokens: totalSavedTokens,
      schemaTokens,
      schemaToolCount,
      imageCount: totalImages,
      recent: speedRing.slice(-36).map((x) => ({
        ts: x.ts,
        tool: x.tool,
        inTok: x.inTok || 0,
        outTok: x.outTok || 0,
        savedTok: x.savedTok || 0,
        ok: x.ok
      })),
      topTools
    };
  }

  function emitLiveEvent(type, payload = {}) {
    if (!liveEventListeners.size) return;
    const evt = { type, ts: new Date().toISOString(), ...payload };
    for (const fn of liveEventListeners) {
      try { fn(evt); } catch {}
    }
  }

  function sanitizeSummary(raw, maxLen = 200) {
    if (!raw) return "";
    const cleaned = String(raw).replace(/\r\n/g, "\n").trim();
    if (!cleaned) return "";
    const safe = redactSecrets(cleaned, { enabled: getConfig()?.secretShield !== false }).text;
    return safe.length > maxLen ? safe.slice(0, maxLen - 1) + "…" : safe;
  }

  function getSpeedStats() {
    const n = speedRing.length;
    const buckets = [
      { label: "<50ms", count: 0 },
      { label: "50-200ms", count: 0 },
      { label: "0.2-1s", count: 0 },
      { label: ">1s", count: 0 }
    ];
    for (const x of speedRing) {
      if (x.ms < 50) buckets[0].count += 1;
      else if (x.ms < 200) buckets[1].count += 1;
      else if (x.ms < 1000) buckets[2].count += 1;
      else buckets[3].count += 1;
    }
    const toolBreakdown = [...toolStats.entries()]
      .map(([tool, st]) => ({
        tool,
        count: st.count,
        errCount: st.errCount,
        avgMs: st.count > 0 ? Math.round(st.totalMs / st.count) : 0,
        maxMs: st.maxMs,
        lastMs: st.lastMs
      }))
      .sort((a, b) => (b.count - a.count) || (b.avgMs - a.avgMs))
      .slice(0, 8);
    if (n === 0) {
      return { totalCalls, errCount, lastMs: 0, p50Ms: 0, p95Ms: 0, recentMs: [], toolBreakdown, buckets };
    }
    const sorted = speedRing.map((x) => x.ms).sort((a, b) => a - b);
    const p50Ms = sorted[Math.floor((n - 1) * 0.5)];
    const p95Ms = sorted[Math.min(n - 1, Math.floor(n * 0.95))];
    const lastMs = speedRing[n - 1].ms;
    return {
      totalCalls,
      errCount,
      lastMs,
      p50Ms,
      p95Ms,
      recentMs: speedRing.slice(-48),
      toolBreakdown,
      buckets
    };
  }

  function getCompactExternalMcp() {
    try {
      const list = mcpHub?.listServers?.() || [];
      return list.map((s) => ({
        id: s.id,
        enabled: Boolean(s.enabled),
        mode: s.mode || "catalog",
        connected: Boolean(s.connected),
        toolCount: Number(s.toolCount) || 0,
        toolsSource: s.toolsSource || "none",
        circuitOpen: Boolean(s.circuitOpen)
      }));
    } catch {
      return [];
    }
  }

  function summarizeLiveArgs(toolName, toolArgs) {
    if (!toolArgs || typeof toolArgs !== "object") return "";
    const pick = (v, max = 90) => {
      if (v === undefined || v === null) return "";
      const s = String(v).replace(/\s+/g, " ").trim();
      return s.length > max ? s.slice(0, max - 1) + "…" : s;
    };
    let raw = "";
    if (toolName === "dispatch_agent") {
      raw = [pick(toolArgs.action || "list", 20), toolArgs.agent ? `→ ${pick(toolArgs.agent, 24)}` : "", toolArgs.prompt ? `"${pick(toolArgs.prompt, 80)}"` : ""].filter(Boolean).join(" ");
    } else if (toolName === "dispatch_antigravity" || toolName === "dispatch_gemini_cli") {
      raw = pick(toolArgs.prompt, 95);
    } else if (toolName === "run_shell") {
      raw = pick(toolArgs.command, 95);
    } else if (toolName === "run_script") {
      raw = `${pick(toolArgs.runtime, 12)} ${pick(toolArgs.code, 75)}`.trim();
    } else if (toolName === "code_mode") {
      raw = `JS (${String(toolArgs.code || "").length}B, max ${toolArgs.maxCalls || 25} calls)`;
    } else if (toolName === "ast_grep") {
      raw = `${pick(toolArgs.action || "search", 12)} · ${pick(toolArgs.language, 12)} · ${pick(toolArgs.pattern, 55)}`;
    } else if (toolName === "data_query") {
      raw = pick(toolArgs.sql, 95);
    } else if (toolName === "code_graph") {
      raw = `${pick(toolArgs.action || "overview", 12)}${toolArgs.symbol ? ` · ${pick(toolArgs.symbol, 45)}` : ""}`;
    } else if (toolName === "web_fetch") {
      raw = `${String(toolArgs.method || "GET").toUpperCase()} ${pick(toolArgs.url, 80)}`;
    } else if (toolName === "doc_search") {
      raw = `"${pick(toolArgs.query, 45)}" in ${pick(toolArgs.rootDir, 40)}`;
    } else if (toolName === "local_skills") {
      raw = `${pick(toolArgs.action || "search", 10)}${toolArgs.name || toolArgs.query ? ` · ${pick(toolArgs.name || toolArgs.query, 55)}` : ""}`;
    } else if (toolArgs.filePath || toolArgs.dirPath || toolArgs.rootDir || toolArgs.repoDir || toolArgs.workspaceDir) {
      raw = pick(toolArgs.filePath || toolArgs.dirPath || toolArgs.rootDir || toolArgs.repoDir || toolArgs.workspaceDir, 95);
    } else if (toolArgs.url) {
      raw = pick(toolArgs.url, 95);
    } else if (toolArgs.command) {
      raw = pick(toolArgs.command, 88);
    } else if (toolArgs.action || toolArgs.mode) {
      const actKey = String(toolArgs.action || toolArgs.mode || "");
      const actZh = ACTION_ZH[actKey] || actKey.replace(/_/g, " ");
      const target = pick(toolArgs.title_contains || toolArgs.server || toolArgs.tool || toolArgs.query || toolArgs.id || toolArgs.taskId || "", 56);
      raw = target ? `${actZh} · ${target}` : actZh;
    } else {
      raw = "";
    }
    return raw ? redactSecrets(raw, { enabled: getConfig()?.secretShield !== false }).text : "";
  }

  function recordClientPresence(clientId, _principal, event, toolName = null) {
    const id = String(clientId || "legacy").trim() || "legacy";
    if ((event === "connect" || event === "tool_start") && typeof onClientActivity === "function") {
      try { onClientActivity(id, event, toolName); } catch {}
    }
  }

  let callSeq = 0;

  function reapStaleInFlight(now = Date.now()) {
    for (const [id, entry] of inFlightCalls.entries()) {
      const started = Number(entry?.startedMs) || 0;
      if (!id || !started || (now - started) > 15 * 60 * 1000) {
        inFlightCalls.delete(id);
      }
    }
  }

  function recordCallStart({ callId, clientId, principal, toolName, args, argsSummary, intent = "", stepBadge = "", projectName = "", startedMs } = {}) {
    reapStaleInFlight();
    const id = String(callId || `call_${++callSeq}_${Date.now().toString(36)}`);
    const start = Number(startedMs) > 0 ? Number(startedMs) : Date.now();
    const summary = typeof argsSummary === "string" ? argsSummary : summarizeLiveArgs(toolName, args);
    const safeIntent = sanitizeSummary(intent, 48);
    const safeStep = sanitizeSummary(stepBadge, 16);
    const safeProj = sanitizeSummary(projectName, 40);
    const action = String(args?.action || "").trim();
    const domain = classifyTelemetryDomain(toolName, action);
    inFlightCalls.set(id, {
      callId: id,
      toolName,
      action,
      domain,
      argsSummary: summary,
      intent: safeIntent,
      stepBadge: safeStep,
      projectName: safeProj,
      startedMs: start,
      progressTail: ""
    });
    recordClientPresence(clientId, principal, "tool_start", toolName);
    emitLiveEvent("call_start", {
      callId: id,
      toolName,
      action,
      domain,
      argsSummary: summary,
      intent: safeIntent,
      stepBadge: safeStep,
      projectName: safeProj,
      startedMs: start,
      elapsedMs: 0,
      progressTail: ""
    });
    return id;
  }

  function recordCallProgress(callId, progressTail) {
    const entry = inFlightCalls.get(callId);
    if (!entry) return;
    const safeTail = sanitizeSummary(progressTail, 160);
    if (!safeTail || entry.progressTail === safeTail) return;
    entry.progressTail = safeTail;
    emitLiveEvent("call_progress", {
      callId,
      toolName: entry.toolName,
      progressTail: safeTail,
      elapsedMs: Math.max(0, Date.now() - entry.startedMs)
    });
  }

  function recordCallEnd({
    callId,
    clientId,
    principal,
    toolName,
    argsSummary,
    ok,
    durationMs,
    redactedCount = 0,
    errorSummary = "",
    resultSummary = "",
    intent = "",
    stepBadge = "",
    projectName = "",
    inTokens = 0,
    outTokens = 0,
    savedTokens = 0,
    imageCount = 0
  }) {
    const prevInFlight = inFlightCalls.get(callId);
    inFlightCalls.delete(callId);
    const action = String(prevInFlight?.action || "").trim();
    const domain = prevInFlight?.domain || classifyTelemetryDomain(toolName, action);
    const ts = new Date().toISOString();
    const isOk = Boolean(ok);
    const ms = Math.max(0, Math.round(Number(durationMs) || 0));
    const inTok = Math.max(0, Math.round(Number(inTokens) || 0));
    const outTok = Math.max(0, Math.round(Number(outTokens) || 0));
    const savedTok = Math.max(0, Math.round(Number(savedTokens) || 0));
    const imgs = Math.max(0, Math.round(Number(imageCount) || 0));
    if (!isOk) recordClientPresence(clientId, principal, "tool_error", toolName);

    const nowMs = Date.now();
    totalCalls += 1;
    if (!isOk) errCount += 1;
    totalDurationMs += ms;
    totalInTokens += inTok;
    totalOutTokens += outTok;
    totalSavedTokens += savedTok;
    totalImages += imgs;
    recordLiveBreakdownSample(toolName, ms, isOk, ts, nowMs, action);
    metricsStore.record({
      tsMs: nowMs,
      ok: isOk,
      durationMs: ms,
      inTokens: inTok,
      outTokens: outTok,
      savedTokens: savedTok,
      imageCount: imgs
    });
    speedRing.push({ ts, tsMs: nowMs, tool: toolName, ms, ok: isOk, inTok, outTok, savedTok });
    if (speedRing.length > MAX_SPEED_RING) speedRing.shift();
    historyRing.push({ ts, tsMs: nowMs, tool: toolName, ms, ok: isOk });
    if (historyRing.length > MAX_HISTORY_RING) historyRing.shift();

    if (toolName) {
      let tsEntry = toolStats.get(toolName);
      if (!tsEntry) {
        if (toolStats.size >= MAX_TOOL_STATS) {
          let evictKey = null;
          let minCount = Infinity;
          for (const [k, v] of toolStats.entries()) {
            if (v.count < minCount) { minCount = v.count; evictKey = k; }
          }
          if (evictKey !== null) toolStats.delete(evictKey);
        }
        tsEntry = { count: 0, errCount: 0, totalMs: 0, maxMs: 0, lastMs: 0, inTokens: 0, outTokens: 0, totalTokens: 0 };
        toolStats.set(toolName, tsEntry);
      }
      tsEntry.count += 1;
      if (!isOk) tsEntry.errCount += 1;
      tsEntry.totalMs += ms;
      if (ms > tsEntry.maxMs) tsEntry.maxMs = ms;
      tsEntry.lastMs = ms;
      tsEntry.inTokens += inTok;
      tsEntry.outTokens += outTok;
      tsEntry.totalTokens += inTok + outTok;
    }

    const safeErr = sanitizeSummary(errorSummary, 200);
    const safeRes = sanitizeSummary(resultSummary, 200);
    const item = { callId, ts, tsMs: nowMs, toolName, action, domain, argsSummary, intent: sanitizeSummary(intent, 48), stepBadge: sanitizeSummary(stepBadge, 16), projectName: sanitizeSummary(projectName, 40), ok: isOk, durationMs: ms, errorSummary: safeErr, resultSummary: safeRes, inTokens: inTok, outTokens: outTok, savedTokens: savedTok };
    recentActivity.unshift(item);
    if (recentActivity.length > MAX_RECENT_ACTIVITY) recentActivity.length = MAX_RECENT_ACTIVITY;

    emitLiveEvent("call_end", { ...item, redactedCount, speedStats: getSpeedStats(), tokenStats: getTokenStats(), windowStats: getWindowStats(), domainStats: getDomainStats(), callBreakdown: getCallBreakdown(nowMs) });
  }

  function getLiveSnapshot(range = "today") {
    const cfg = getConfig();
    const now = Date.now();
    const cutoffMs = range === "session" ? sessionStartedMs : (range === "24h" ? now - 86_400_000 : (range === "30d" ? now - 30 * 86_400_000 : (() => { const d = new Date(now); d.setHours(0, 0, 0, 0); return d.getTime(); })()));
    const tsOf = (x) => Number(x?.tsMs) || Date.parse(x?.ts || "") || 0;
    const inFlight = [...inFlightCalls.values()].map((c) => ({
      callId: c.callId, toolName: c.toolName, argsSummary: c.argsSummary, intent: c.intent || "", stepBadge: c.stepBadge || "", projectName: c.projectName || "", startedMs: c.startedMs, elapsedMs: Math.max(0, now - c.startedMs), progressTail: c.progressTail || ""
    }));
    const allTasks = listLiveTasks(25);
    return {
      ts: new Date(now).toISOString(),
      sessionStartedMs,
      activeRange: range,
      rangeCutoffMs: cutoffMs,
      uptimeSec: Math.floor(process.uptime()),
      inFlight,
      recentActivity: recentActivity.filter((r) => tsOf(r) >= cutoffMs).slice(0, 160),
      historyMs: historyRing.filter((h) => tsOf(h) >= cutoffMs).slice(-160),
      domainStats: getDomainStats(),
      callBreakdown: getCallBreakdown(now),
      tasks: allTasks,
      runningTasksCount: allTasks.filter((t) => t.status === "running").length,
      activeLocks: resourceLocker.getLocks(),
      pauseWrites: Boolean(cfg.pauseWrites),
      securityProfile: cfg.securityProfile || "power",
      tunnel: getTunnelStatus(),
      externalMcp: getCompactExternalMcp(),
      speedStats: getSpeedStats(),
      tokenStats: getTokenStats(),
      windowStats: getWindowStats(now),
      activePulse: getActivePulse(now)
    };
  }

  function buildHealthMatrix() {
    const cfg = getConfig();
    const effectiveGroups = normalizeToolGroups(cfg.enabledToolGroups) || ALL_TOOL_GROUP_NAMES;
    const secProfile = String(cfg.securityProfile || "power").toLowerCase();
    const readOnly = Boolean(cfg.readOnlyMode || secProfile === "readonly");
    const noShell = Boolean(cfg.disableShell || secProfile === "standard" || secProfile === "readonly");
    const paused = Boolean(cfg.pauseWrites);
    const devtoolsStatus = getDevtoolsStatus();
    const pyOk = Boolean(cfg.pythonPath && fs.existsSync(cfg.pythonPath));
    const rgPath = resolveRipgrepPath(cfg.rgPath || "");
    const agentsList = Object.values(buildAgentRegistry().entries);
    const enabledAgents = agentsList.filter((a) => a.enabled);
    const readyAgents = enabledAgents.filter((a) => a.installed);
    const missingEnabledAgents = enabledAgents.filter((a) => !a.installed);
    const extServers = mcpHub.listServers();
    const extEnabled = extServers.filter((s) => s.enabled !== false);
    const extConnected = extEnabled.filter((s) => s.connected);
    const tunnel = getTunnelStatus();

    const subsystems = [
      { id: "mcp_server", name: "MCP 主服务 / HTTP", status: "ok", detail: `127.0.0.1:${cfg.port || 28790} · ${resolveEffectiveAuthMode(cfg)}${cfg.publicDomain ? ` · ${cfg.publicDomain}` : ""}`, reason: "正在监听并接受客户端连接" },
      { id: "tunnel", name: "公网隧道穿透", status: tunnel.status === "online" ? "ok" : (tunnel.status === "local" ? "off" : "warn"), detail: tunnel.publicDomain ? `https://${tunnel.publicDomain} (${tunnel.status})` : tunnel.mode, reason: tunnel.status === "local" ? "当前仅本机回环模式（未启用公网穿透）" : `连接数: ${tunnel.readyConnections || 0}` },
      { id: "agents", name: "本机多智能体 (dispatch_agent)", status: missingEnabledAgents.length ? "warn" : (readyAgents.length ? "ok" : "off"), detail: `${readyAgents.length} 就绪 / ${enabledAgents.length} 已开启 / 共 ${agentsList.length}`, reason: missingEnabledAgents.length ? `已开启但未找到可执行文件: ${missingEnabledAgents.map((a) => a.id).join(", ")}` : (readyAgents.length ? `可派活: ${readyAgents.map((a) => a.id).join(", ")}` : "尚未开启任何 CLI 智能体") },
      { id: "win32", name: "Win32 常驻桌面自动化", status: canUseWin32DesktopFallback() ? "ok" : "warn", detail: canUseWin32DesktopFallback() ? `Win32 常驻 Worker (${idempotentWin32Count} 幂等动作)` : "不可用", reason: canUseWin32DesktopFallback() ? "已启用 win32-desktop.ps1 常驻 Worker（窗口/截图/点击/键鼠/剪贴板/OCR/模板匹配就绪）" : "缺少 win32-desktop.ps1 或非 Windows" },
      { id: "devtools", name: "浏览器 DevTools 桥", status: devtoolsStatus?.connected || devtoolsStatus?.chromeExists ? "ok" : "off", detail: devtoolsStatus?.connected ? `已连接 (${devtoolsStatus.attachMode || "CDP"}${devtoolsStatus.attachedUrl ? ` · ${devtoolsStatus.attachedUrl}` : ""})` : (devtoolsStatus?.configuredAutoConnect ? "按需连接 (优先日常 Chrome)" : "按需连接 (待机)"), reason: devtoolsStatus?.lastError ? `上次连接异常: ${devtoolsStatus.lastError}` : "首次调用 browser_devtools 时自动探测本机 Chrome/Edge 调试端口" },
      { id: "python", name: "Python 脚本与视觉运行环境", status: pyOk ? "ok" : "warn", detail: pyOk ? cfg.pythonPath : "未配置 .venv", reason: pyOk ? "run_script(python) 可正常执行" : "pythonPath 不存在，Python 脚本可能回退系统 python 或失败" },
      { id: "ripgrep", name: "高速全文检索 (ripgrep)", status: rgPath ? "ok" : "warn", detail: rgPath ? "原生 rg 已就绪" : "纯 Node.js 回退模式", reason: rgPath || "未找到 rg 可执行文件，grep_search 自动降级为纯 Node 实现" },
      { id: "vision", name: "视觉识别兜底代理", status: cfg.visionFallbackUrl ? "ok" : "off", detail: cfg.visionFallbackUrl || "未配置", reason: cfg.visionFallbackUrl ? `模型: ${(cfg.visionFallbackModels || []).join(", ") || "default"}` : "未配置 visionFallbackUrl，vision_inspect 仅依赖默认链路" },
      { id: "mcp_hub", name: "外部 MCP 聚合 (mcp_hub)", status: extEnabled.length === 0 ? "off" : (extConnected.length === extEnabled.length ? "ok" : "warn"), detail: extEnabled.length ? `${extConnected.length}/${extEnabled.length} 已连接` : "未配置外部 MCP", reason: extEnabled.length && extConnected.length < extEnabled.length ? `未连接: ${extEnabled.filter((s) => !s.connected).map((s) => s.id).join(", ")}` : (extEnabled.length ? "全部外部 MCP 正常" : "可在面板配置外部 MCP") }
    ];

    const groupMeta = {
      core: { label: "核心文件与代码检索", desc: "读写改码、目录、搜索、大纲、批量操作" },
      git: { label: "Git 与项目引导", desc: "git_inspect / git_action / project_bootstrap" },
      exec: { label: "命令与终端执行", desc: "run_shell / run_script / run_checks / terminal_session" },
      agents: { label: "多智能体派活", desc: "dispatch_agent / agy / gemini / 任务队列管理" },
      memory: { label: "跨端共享记忆", desc: "local_memory / Antigravity 会话读取" },
      desktop: { label: "桌面操控与视觉 OCR", desc: "窗口控制、点击输入、OCR、识图" },
      browser: { label: "浏览器自动化", desc: "browser_devtools / browser_ask_user" },
      mcp_hub: { label: "外部 MCP 聚合", desc: "mcp_hub 桥接其它本地/HTTP MCP" }
    };

    let totalTools = 0;
    let loadedTools = 0;
    const groups = ALL_TOOL_GROUP_NAMES.map((g) => {
      const tools = TOOL_GROUPS[g] || [];
      totalTools += tools.length;
      const groupEnabled = effectiveGroups.includes(g);
      let status = groupEnabled ? "ok" : "off";
      let reason = groupEnabled ? "已加载" : "已在工具组裁剪中关闭（未向客户端暴露）";
      if (groupEnabled) {
        loadedTools += tools.length;
        if (paused && ["exec", "agents", "desktop", "browser", "mcp_hub"].includes(g)) {
          status = "warn";
          reason = "已加载，但当前处于「紧急暂停写入 (423)」熔断状态";
        } else if (g === "exec" && noShell) {
          status = "warn";
          reason = `已加载，但当前策略 (${secProfile}${cfg.disableShell ? "/disableShell" : ""}) 已拦截命令执行`;
        } else if (g === "desktop" && !canUseWin32DesktopFallback()) {
          status = "warn";
          reason = "已加载，但缺少 win32-desktop.ps1（桌面操作不可用）";
        } else if (readOnly && ["desktop", "browser"].includes(g)) {
          status = "warn";
          reason = "已加载，但只读模式会拦截写入/点击操作";
        }
      }
      return { id: g, label: groupMeta[g]?.label || g, desc: groupMeta[g]?.desc || "", enabled: groupEnabled, status, reason, toolCount: tools.length, tools };
    });

    return {
      summary: {
        totalTools,
        loadedTools,
        unloadedTools: totalTools - loadedTools,
        okSubsystems: subsystems.filter((s) => s.status === "ok").length,
        warnSubsystems: subsystems.filter((s) => s.status === "warn").length,
        totalSubsystems: subsystems.length
      },
      subsystems,
      groups
    };
  }

  return {
    emitLiveEvent,
    summarizeLiveArgs,
    recordClientPresence,
    recordCallStart,
    recordCallProgress,
    recordCallEnd,
    recordSchemaSnapshot,
    recordPulse,
    getSpeedStats,
    getTokenStats,
    getWindowStats,
    flushMetrics: () => metricsStore.flush(),
    getLiveSnapshot,
    buildHealthMatrix,
    subscribeLive: (fn) => {
      liveEventListeners.add(fn);
      return () => liveEventListeners.delete(fn);
    }
  };
}
