import fs from "node:fs";
import path from "node:path";

const STORE_VERSION = 1;
const STORE_FILENAME = "telemetry-metrics.json";
const MAX_RETENTION_DAYS = 31;
const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MAX_AUDIT_BACKFILL_BYTES = 4 * 1024 * 1024;

function pad2(n) {
  return n < 10 ? `0${n}` : String(n);
}

export function getLocalHourKey(tsMs = Date.now()) {
  const d = new Date(tsMs);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}`;
}

export function getLocalDayPrefix(tsMs = Date.now()) {
  const d = new Date(tsMs);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function getLocalHourStartMs(tsMs = Date.now()) {
  const d = new Date(tsMs);
  d.setMinutes(0, 0, 0);
  return d.getTime();
}

function emptyBucket(hourStartMs) {
  return {
    ts: hourStartMs,
    calls: 0,
    err: 0,
    inTok: 0,
    outTok: 0,
    savedTok: 0,
    imgs: 0,
    totalMs: 0
  };
}

function normalizeBucket(raw, fallbackTs) {
  if (!raw || typeof raw !== "object") return emptyBucket(fallbackTs);
  return {
    ts: Number.isFinite(Number(raw.ts)) ? Number(raw.ts) : fallbackTs,
    calls: Math.max(0, Math.round(Number(raw.calls) || 0)),
    err: Math.max(0, Math.round(Number(raw.err) || 0)),
    inTok: Math.max(0, Math.round(Number(raw.inTok) || 0)),
    outTok: Math.max(0, Math.round(Number(raw.outTok) || 0)),
    savedTok: Math.max(0, Math.round(Number(raw.savedTok) || 0)),
    imgs: Math.max(0, Math.round(Number(raw.imgs) || 0)),
    totalMs: Math.max(0, Math.round(Number(raw.totalMs) || 0))
  };
}

function aggregateBuckets(buckets) {
  let totalCalls = 0;
  let errCount = 0;
  let inTokens = 0;
  let outTokens = 0;
  let savedTokens = 0;
  let imageCount = 0;
  let totalMs = 0;
  for (const b of buckets) {
    totalCalls += b.calls;
    errCount += b.err;
    inTokens += b.inTok;
    outTokens += b.outTok;
    savedTokens += b.savedTok;
    imageCount += b.imgs;
    totalMs += b.totalMs;
  }
  const okPct = totalCalls > 0 ? Math.max(0, Math.round(((totalCalls - errCount) / totalCalls) * 100)) : 100;
  const avgMs = totalCalls > 0 ? Math.round(totalMs / totalCalls) : 0;
  return {
    totalCalls,
    errCount,
    okPct,
    inTokens,
    outTokens,
    totalTokens: inTokens + outTokens,
    savedTokens,
    imageCount,
    avgMs
  };
}

export function createMetricsStore({ dataDir = "", flushDebounceMs = 1500, backfillFromAudit = true } = {}) {
  const enabled = Boolean(dataDir && typeof dataDir === "string");
  const filePath = enabled ? path.join(dataDir, STORE_FILENAME) : "";
  const auditJsonlPath = enabled ? path.join(dataDir, "audit.jsonl") : "";
  const hours = new Map();
  let dirty = false;
  let flushTimer = null;

  function prune(nowMs = Date.now()) {
    const cutoffMs = getLocalHourStartMs(nowMs) - MAX_RETENTION_DAYS * DAY_MS;
    let removed = 0;
    for (const [k, b] of hours.entries()) {
      if (!Number.isFinite(b.ts) || b.ts < cutoffMs) {
        hours.delete(k);
        removed += 1;
      }
    }
    if (removed > 0) dirty = true;
    return removed;
  }

  function addSample({
    tsMs = Date.now(),
    ok = true,
    durationMs = 0,
    inTokens = 0,
    outTokens = 0,
    savedTokens = 0,
    imageCount = 0
  }) {
    const t = Number.isFinite(Number(tsMs)) ? Number(tsMs) : Date.now();
    const key = getLocalHourKey(t);
    const hourStartMs = getLocalHourStartMs(t);
    let b = hours.get(key);
    if (!b) {
      b = emptyBucket(hourStartMs);
      hours.set(key, b);
    }
    b.calls += 1;
    if (!ok) b.err += 1;
    b.inTok += Math.max(0, Math.round(Number(inTokens) || 0));
    b.outTok += Math.max(0, Math.round(Number(outTokens) || 0));
    b.savedTok += Math.max(0, Math.round(Number(savedTokens) || 0));
    b.imgs += Math.max(0, Math.round(Number(imageCount) || 0));
    b.totalMs += Math.max(0, Math.round(Number(durationMs) || 0));
    dirty = true;
  }

  function tryBackfillAuditJsonl(nowMs = Date.now()) {
    if (!enabled || !backfillFromAudit || !auditJsonlPath) return 0;
    try {
      if (!fs.existsSync(auditJsonlPath)) return 0;
      const st = fs.statSync(auditJsonlPath);
      if (!st.isFile() || st.size === 0) return 0;
      const readBytes = Math.min(st.size, MAX_AUDIT_BACKFILL_BYTES);
      const startPos = st.size - readBytes;
      const buf = Buffer.alloc(readBytes);
      const fd = fs.openSync(auditJsonlPath, "r");
      let bytesRead = 0;
      try {
        bytesRead = fs.readSync(fd, buf, 0, readBytes, startPos);
      } finally {
        fs.closeSync(fd);
      }
      let text = buf.subarray(0, bytesRead).toString("utf8");
      if (startPos > 0) {
        const nl = text.indexOf("\n");
        if (nl >= 0) text = text.slice(nl + 1);
      }
      const cutoffMs = getLocalHourStartMs(nowMs) - 30 * DAY_MS;
      let count = 0;
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed[0] !== "{") continue;
        try {
          const obj = JSON.parse(trimmed);
          const t = Date.parse(obj.ts || "");
          if (!Number.isFinite(t) || t < cutoffMs) continue;
          addSample({
            tsMs: t,
            ok: obj.ok !== false,
            durationMs: Number(obj.durationMs) || 0
          });
          count += 1;
        } catch {}
      }
      return count;
    } catch {
      return 0;
    }
  }

  function load() {
    if (!enabled) return;
    try {
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
        const rawHours = parsed && typeof parsed.hours === "object" ? parsed.hours : {};
        for (const [k, v] of Object.entries(rawHours)) {
          if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(k)) continue;
          const fallbackTs = Date.parse(`${k}:00:00`);
          hours.set(k, normalizeBucket(v, Number.isFinite(fallbackTs) ? fallbackTs : Date.now()));
        }
        prune();
        return;
      }
    } catch {
      // Corrupted file: start fresh & allow backfill
    }
    const backfilled = tryBackfillAuditJsonl();
    if (backfilled > 0) {
      prune();
      flush();
    }
  }

  function flush() {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!enabled || !dirty) return false;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const obj = {
        version: STORE_VERSION,
        updatedAt: new Date().toISOString(),
        hours: Object.fromEntries([...hours.entries()].sort((a, b) => a[0].localeCompare(b[0])))
      };
      const tmp = `${filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(obj), "utf8");
      fs.renameSync(tmp, filePath);
      dirty = false;
      return true;
    } catch {
      return false;
    }
  }

  function scheduleFlush() {
    if (!enabled || flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flush();
    }, Math.max(100, Number(flushDebounceMs) || 1500));
    flushTimer.unref?.();
  }

  function record(sample) {
    addSample(sample);
    if (hours.size > (MAX_RETENTION_DAYS + 2) * 24) prune();
    scheduleFlush();
  }

  function buildHourlySeries(startHourMs, count) {
    const out = [];
    for (let i = 0; i < count; i++) {
      const slotMs = startHourMs + i * HOUR_MS;
      const key = getLocalHourKey(slotMs);
      const b = hours.get(key);
      const d = new Date(slotMs);
      const label = `${pad2(d.getHours())}:00`;
      const calls = b ? b.calls : 0;
      const err = b ? b.err : 0;
      const tokens = b ? (b.inTok + b.outTok) : 0;
      const savedTokens = b ? b.savedTok : 0;
      const avgMs = b && b.calls > 0 ? Math.round(b.totalMs / b.calls) : 0;
      out.push({ ts: slotMs, label, calls, err, tokens, savedTokens, avgMs });
    }
    return out;
  }

  function buildDailySeries(nowMs, daysCount = 30) {
    const dayMap = new Map();
    for (const [key, b] of hours.entries()) {
      const dayKey = key.slice(0, 10);
      let acc = dayMap.get(dayKey);
      if (!acc) {
        acc = { calls: 0, err: 0, tokens: 0, savedTokens: 0, totalMs: 0 };
        dayMap.set(dayKey, acc);
      }
      acc.calls += b.calls;
      acc.err += b.err;
      acc.tokens += b.inTok + b.outTok;
      acc.savedTokens += b.savedTok;
      acc.totalMs += b.totalMs;
    }
    const endDay = new Date(nowMs);
    endDay.setHours(0, 0, 0, 0);
    const out = [];
    for (let i = daysCount - 1; i >= 0; i--) {
      const d = new Date(endDay.getTime() - i * DAY_MS);
      const dayKey = getLocalDayPrefix(d.getTime());
      const label = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
      const acc = dayMap.get(dayKey);
      out.push({
        ts: d.getTime(),
        label,
        calls: acc ? acc.calls : 0,
        err: acc ? acc.err : 0,
        tokens: acc ? acc.tokens : 0,
        savedTokens: acc ? acc.savedTokens : 0,
        avgMs: acc && acc.calls > 0 ? Math.round(acc.totalMs / acc.calls) : 0
      });
    }
    return out;
  }

  function getWindows(nowMs = Date.now(), sessionStats = null) {
    const todayPrefix = getLocalDayPrefix(nowMs);
    const curHourStart = getLocalHourStartMs(nowMs);
    const cutoff24h = curHourStart - 23 * HOUR_MS;
    const cutoff30d = curHourStart - (30 * 24 - 1) * HOUR_MS;

    const todayBuckets = [];
    const h24Buckets = [];
    const d30Buckets = [];

    for (const [key, b] of hours.entries()) {
      if (key.startsWith(todayPrefix)) todayBuckets.push(b);
      if (b.ts >= cutoff24h) h24Buckets.push(b);
      if (b.ts >= cutoff30d) d30Buckets.push(b);
    }

    const todayMidnight = new Date(nowMs);
    todayMidnight.setHours(0, 0, 0, 0);
    const hoursElapsedToday = Math.max(6, Math.min(24, Math.floor((curHourStart - todayMidnight.getTime()) / HOUR_MS) + 1));
    const todaySeriesStart = curHourStart - (hoursElapsedToday - 1) * HOUR_MS;

    const session = sessionStats ? {
      totalCalls: Math.max(0, Math.round(Number(sessionStats.totalCalls) || 0)),
      errCount: Math.max(0, Math.round(Number(sessionStats.errCount) || 0)),
      okPct: (Number(sessionStats.totalCalls) || 0) > 0
        ? Math.max(0, Math.round(((Number(sessionStats.totalCalls) - (Number(sessionStats.errCount) || 0)) / Number(sessionStats.totalCalls)) * 100))
        : 100,
      inTokens: Math.max(0, Math.round(Number(sessionStats.inTokens) || 0)),
      outTokens: Math.max(0, Math.round(Number(sessionStats.outTokens) || 0)),
      totalTokens: Math.max(0, Math.round((Number(sessionStats.inTokens) || 0) + (Number(sessionStats.outTokens) || 0))),
      savedTokens: Math.max(0, Math.round(Number(sessionStats.savedTokens) || 0)),
      imageCount: Math.max(0, Math.round(Number(sessionStats.imageCount) || 0)),
      avgMs: Math.max(0, Math.round(Number(sessionStats.avgMs) || 0))
    } : aggregateBuckets([]);

    return {
      today: { ...aggregateBuckets(todayBuckets), series: buildHourlySeries(todaySeriesStart, hoursElapsedToday) },
      "24h": { ...aggregateBuckets(h24Buckets), series: buildHourlySeries(cutoff24h, 24) },
      "30d": { ...aggregateBuckets(d30Buckets), series: buildDailySeries(nowMs, 30) },
      session
    };
  }

  load();

  return {
    filePath,
    record,
    flush,
    prune,
    getWindows,
    getBucketCount: () => hours.size
  };
}
