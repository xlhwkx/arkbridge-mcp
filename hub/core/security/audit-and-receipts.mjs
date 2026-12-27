import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { redactSecrets, redactDeep } from "./secret-shield.mjs";

const CASE_INSENSITIVE = process.platform === "win32" || process.platform === "darwin";

// ---- Structured JSONL Audit Logger (with Secret Shield + auto-rotation) ----

export function createAuditLogger({ dataDir, maxBytes = 5 * 1024 * 1024, getSecretShieldEnabled = () => true } = {}) {
  const jsonlPath = path.join(dataDir, "audit.jsonl");
  fs.mkdirSync(dataDir, { recursive: true });

  let currentBytes = 0;
  try {
    currentBytes = fs.statSync(jsonlPath).size;
  } catch {
    currentBytes = 0;
  }

  function rotateIfNeeded(incomingBytes) {
    if (currentBytes + incomingBytes < maxBytes) return;
    try {
      const bak = `${jsonlPath}.1`;
      try { fs.rmSync(bak, { force: true }); } catch {}
      fs.renameSync(jsonlPath, bak);
    } catch {}
    currentBytes = 0;
  }

  function log(tool, detail, meta = {}) {
    const shieldOn = Boolean(getSecretShieldEnabled());
    const safeDetail = typeof detail === "string"
      ? redactSecrets(detail, { enabled: shieldOn }).text.slice(0, 1200)
      : redactDeep(detail ?? null, { enabled: shieldOn }).value;

    const entry = {
      ts: new Date().toISOString(),
      tool: String(tool || "unknown"),
      ok: meta.ok !== false,
      durationMs: typeof meta.durationMs === "number" ? meta.durationMs : undefined,
      principal: meta.principal || undefined,
      redactedCount: meta.redactedCount || 0,
      blockedBy: meta.blockedBy || undefined,
      detail: safeDetail
    };

    try {
      const line = JSON.stringify(entry) + "\n";
      const lineBytes = Buffer.byteLength(line, "utf8");
      rotateIfNeeded(lineBytes);
      fs.appendFileSync(jsonlPath, line, "utf8");
      currentBytes += lineBytes;
    } catch {}

    return entry;
  }

  function readRecent({ limit = 100, tool = "", onlyErrors = false } = {}) {
    const cap = Math.max(1, Math.min(500, Number(limit) || 100));
    if (!fs.existsSync(jsonlPath)) return [];
    try {
      const st = fs.statSync(jsonlPath);
      const readLen = Math.min(st.size, 512 * 1024);
      const start = Math.max(0, st.size - readLen);
      const fd = fs.openSync(jsonlPath, "r");
      const buf = Buffer.alloc(readLen);
      let bytesRead = 0;
      try {
        bytesRead = fs.readSync(fd, buf, 0, readLen, start);
      } finally {
        fs.closeSync(fd);
      }
      const raw = buf.subarray(0, bytesRead).toString("utf8");
      const lines = raw.split(/\r?\n/).filter(Boolean);
      if (start > 0 && lines.length > 0) lines.shift(); // drop partial first line

      const toolFilter = String(tool || "").trim().toLowerCase();
      const entries = [];
      for (let i = lines.length - 1; i >= 0 && entries.length < cap; i--) {
        try {
          const obj = JSON.parse(lines[i]);
          if (onlyErrors && obj.ok !== false) continue;
          if (toolFilter && !String(obj.tool || "").toLowerCase().includes(toolFilter)) continue;
          entries.push(obj);
        } catch {}
      }
      return entries;
    } catch {
      return [];
    }
  }

  return { jsonlPath, log, readRecent };
}

// ---- Write Idempotency & File Receipts Ledger (guards cloud retries against double-appends) ----

function sha256Buffer(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function createFileReceiptLedger({ dataDir, maxBytes = 5 * 1024 * 1024, dedupeWindowMs = 60_000 } = {}) {
  const receiptsPath = path.join(dataDir, "file-receipts.jsonl");
  fs.mkdirSync(dataDir, { recursive: true });
  const recentByKey = new Map();
  const MAX_MEM_KEYS = 300;
  const maxWindowMs = Math.max(dedupeWindowMs, 300_000);

  try {
    if (fs.existsSync(receiptsPath)) {
      const lines = fs.readFileSync(receiptsPath, "utf8").split(/\r?\n/).filter(Boolean);
      const now = Date.now();
      for (const line of lines.slice(-MAX_MEM_KEYS)) {
        try {
          const rec = JSON.parse(line);
          const atMs = Date.parse(rec?.ts || "");
          if (rec?.key && Number.isFinite(atMs) && now - atMs <= maxWindowMs) {
            recentByKey.set(rec.key, { atMs, receipt: rec });
          }
        } catch {}
      }
    }
  } catch {}

  function pruneMem() {
    const now = Date.now();
    for (const [k, rec] of recentByKey) {
      if (now - rec.atMs > Math.max(dedupeWindowMs, 300_000)) recentByKey.delete(k);
    }
    while (recentByKey.size > MAX_MEM_KEYS) {
      const oldest = recentByKey.keys().next().value;
      if (oldest === undefined) break;
      recentByKey.delete(oldest);
    }
  }

  function computeFileSha256(filePath) {
    try {
      if (!fs.existsSync(filePath)) return null;
      return sha256Buffer(fs.readFileSync(filePath));
    } catch {
      return null;
    }
  }

  function makeDedupeKey({ op, filePath, payloadHash, idempotencyKey }) {
    const normFile = CASE_INSENSITIVE ? path.resolve(filePath).toLowerCase() : path.resolve(filePath);
    if (idempotencyKey) return `idem:${op}:${normFile}:${String(idempotencyKey).slice(0, 128)}`;
    return `auto:${op}:${normFile}:${payloadHash}`;
  }

  function checkDuplicate({ op, filePath, payload, idempotencyKey = "" }) {
    pruneMem();
    const payloadHash = sha256Buffer(Buffer.from(String(payload ?? ""), "utf8"));
    const key = makeDedupeKey({ op, filePath, payloadHash, idempotencyKey });
    const prev = recentByKey.get(key);
    if (!prev) return { duplicate: false, key, payloadHash };
    const windowLimit = idempotencyKey ? 300_000 : dedupeWindowMs;
    if (Date.now() - prev.atMs > windowLimit) return { duplicate: false, key, payloadHash };
    if (idempotencyKey && prev.receipt?.payloadHash && prev.receipt.payloadHash !== payloadHash) {
      return { duplicate: false, conflict: true, key, payloadHash, priorReceipt: prev.receipt };
    }
    // Only deduplicate if the file still matches the post-write SHA-256 of the prior receipt
    const curSha = computeFileSha256(filePath);
    if (curSha && prev.receipt.sha256After && curSha === prev.receipt.sha256After) {
      return { duplicate: true, key, payloadHash, priorReceipt: prev.receipt };
    }
    return { duplicate: false, key, payloadHash };
  }

  function record({ op, filePath, sha256Before, sha256After, bytesBefore, bytesAfter, changed, key, payloadHash }) {
    const receipt = {
      id: `rcpt_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`,
      ts: new Date().toISOString(),
      op,
      filePath,
      sha256Before: sha256Before || null,
      sha256After: sha256After || null,
      bytesBefore: bytesBefore ?? 0,
      bytesAfter: bytesAfter ?? 0,
      changed: Boolean(changed),
      key: key || null,
      payloadHash
    };
    if (key) recentByKey.set(key, { atMs: Date.now(), receipt });
    try {
      if (fs.existsSync(receiptsPath) && fs.statSync(receiptsPath).size > maxBytes) {
        const bak = `${receiptsPath}.1`;
        try { fs.rmSync(bak, { force: true }); } catch {}
        fs.renameSync(receiptsPath, bak);
      }
      fs.appendFileSync(receiptsPath, JSON.stringify(receipt) + "\n", "utf8");
    } catch {}
    return receipt;
  }

  return { receiptsPath, computeFileSha256, checkDuplicate, record };
}
