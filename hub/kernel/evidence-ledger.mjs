// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";

// ArkBridge Microkernel — Tamper-Evident SHA-256 Hash-Linked Audit Evidence Bundle
// Serializes SQLite WAL audit records into a portable cryptographic hash chain so any
// modified, deleted, or reordered audit entry is deterministically detected offline.

const GENESIS_PREV_HASH = "0".repeat(64);

function sha256Hex(payload) {
  return crypto.createHash("sha256").update(String(payload), "utf8").digest("hex");
}

function canonicalDetailString(detail) {
  if (typeof detail === "string") return detail;
  if (!detail || typeof detail !== "object") return JSON.stringify(detail ?? null);
  const sorted = {};
  for (const key of Object.keys(detail).sort()) {
    sorted[key] = detail[key];
  }
  return JSON.stringify(sorted);
}

function computeChainHash({ index, prevHash, ts, tool, principal, ok, durationMs, blockedBy, redactedCount, detailHash }) {
  return sha256Hex([
    index,
    prevHash,
    ts,
    tool,
    principal,
    ok ? 1 : 0,
    durationMs,
    blockedBy,
    redactedCount,
    detailHash
  ].join("|"));
}

export function exportEvidenceBundle({
  auditRows = [],
  serverName = "arkbridge-mcp",
  serverVersion = "1.0.0"
} = {}) {
  // Order chronologically (oldest -> newest) for forward-append hash linking
  const ordered = [...(Array.isArray(auditRows) ? auditRows : [])].sort((a, b) => {
    const ea = Number(a?.epochMs ?? a?.epoch_ms ?? 0);
    const eb = Number(b?.epochMs ?? b?.epoch_ms ?? 0);
    if (ea !== eb) return ea - eb;
    return Number(a?.id ?? 0) - Number(b?.id ?? 0);
  });

  let prevHash = GENESIS_PREV_HASH;
  const entries = ordered.map((row, idx) => {
    const ts = String(row.ts || "");
    const tool = String(row.tool || "unknown");
    const principal = String(row.principal || "local");
    const ok = row.ok !== false && row.ok !== 0;
    const durationMs = Math.max(0, Number(row.durationMs ?? row.duration_ms ?? 0));
    const blockedBy = String(row.blockedBy ?? row.blocked_by ?? "");
    const redactedCount = Math.max(0, Number(row.redactedCount ?? row.redacted_count ?? 0));
    const rawDetail = row.detail !== undefined
      ? row.detail
      : (typeof row.detail_json === "string" ? JSON.parse(row.detail_json || "{}") : {});
    const detailHash = sha256Hex(canonicalDetailString(rawDetail));
    const entryHash = computeChainHash({
      index: idx,
      prevHash,
      ts,
      tool,
      principal,
      ok,
      durationMs,
      blockedBy,
      redactedCount,
      detailHash
    });
    const item = {
      index: idx,
      ts,
      tool,
      principal,
      ok,
      durationMs,
      blockedBy,
      redactedCount,
      detail: rawDetail,
      detailHash,
      prevHash,
      entryHash
    };
    prevHash = entryHash;
    return item;
  });

  return {
    schema: "arkbridge.evidence.v1",
    serverName,
    serverVersion,
    exportedAt: new Date().toISOString(),
    entryCount: entries.length,
    genesisHash: GENESIS_PREV_HASH,
    rootChainHash: prevHash,
    entries
  };
}

export function verifyEvidenceBundle(bundle) {
  if (!bundle || typeof bundle !== "object" || bundle.schema !== "arkbridge.evidence.v1" || !Array.isArray(bundle.entries)) {
    return { valid: false, error: "Malformed evidence bundle header or missing entries array.", failedIndex: -1 };
  }
  let prevHash = GENESIS_PREV_HASH;
  for (let i = 0; i < bundle.entries.length; i++) {
    const e = bundle.entries[i];
    if (!e || e.index !== i || e.prevHash !== prevHash) {
      return { valid: false, error: `Chain continuity broken at entry[${i}].`, failedIndex: i };
    }
    const expectedDetailHash = sha256Hex(canonicalDetailString(e.detail));
    if (e.detailHash !== expectedDetailHash) {
      return { valid: false, error: `Detail payload tampered at entry[${i}].`, failedIndex: i };
    }
    const expectedEntryHash = computeChainHash({
      index: i,
      prevHash,
      ts: String(e.ts || ""),
      tool: String(e.tool || ""),
      principal: String(e.principal || ""),
      ok: Boolean(e.ok),
      durationMs: Number(e.durationMs || 0),
      blockedBy: String(e.blockedBy || ""),
      redactedCount: Number(e.redactedCount || 0),
      detailHash: expectedDetailHash
    });
    if (e.entryHash !== expectedEntryHash) {
      return { valid: false, error: `Entry hash mismatch at entry[${i}].`, failedIndex: i };
    }
    prevHash = expectedEntryHash;
  }
  if (bundle.rootChainHash !== prevHash || bundle.entryCount !== bundle.entries.length) {
    return { valid: false, error: "Root chain hash or entry count mismatch (truncation detected).", failedIndex: bundle.entries.length };
  }
  return {
    valid: true,
    entryCount: bundle.entries.length,
    rootChainHash: prevHash
  };
}
