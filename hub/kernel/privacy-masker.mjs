// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";

// ArkBridge Microkernel — Reversible Privacy Placeholder Masking Engine
// Replaces sensitive secrets & PII in outbound tool results with deterministic in-memory
// placeholders `{{ARK_MASK_<KIND>_<8HEX>}}` before data leaves the machine, and transparently
// restores those placeholders inside inbound tool arguments when the model calls subsequent tools.
// Raw values exist ONLY in volatile RAM (never written to disk).

const PLACEHOLDER_RE = /\{\{ARK_MASK_([A-Z0-9_]+)_([0-9a-f]{8})\}\}/g;

const MASK_PATTERNS = [
  { kind: "PEM_KEY", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]+?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
  { kind: "GITHUB_PAT", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,255}\b|\bgithub_pat_[A-Za-z0-9_]{40,255}\b/g },
  { kind: "OPENAI_KEY", re: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{24,200}\b/g },
  { kind: "ANTHROPIC_KEY", re: /\bsk-ant-[A-Za-z0-9_-]{24,200}\b/g },
  { kind: "GOOGLE_KEY", re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { kind: "AWS_KEY", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { kind: "JWT", re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,}\b/g },
  { kind: "EMAIL", re: /\b[A-Za-z0-9._%+-]{2,64}@(?!example\.com\b|localhost\b|users\.noreply\.github\.com\b)[A-Za-z0-9.-]+\.[A-Za-z]{2,12}\b/g }
];

export function createPrivacyMasker({ maxEntries = 2048 } = {}) {
  const sessionSalt = crypto.randomBytes(16).toString("hex");
  const tokenToValue = new Map(); // placeholder -> { raw, kind, preview, hits }
  const valueToToken = new Map(); // raw -> placeholder
  let maskedTotal = 0;
  let restoredTotal = 0;
  const recentEvents = [];

  function mintPlaceholder(kind, rawValue) {
    const existing = valueToToken.get(rawValue);
    if (existing) {
      const rec = tokenToValue.get(existing);
      if (rec) rec.hits += 1;
      return existing;
    }
    while (tokenToValue.size >= maxEntries) {
      const oldestPlaceholder = tokenToValue.keys().next().value;
      if (!oldestPlaceholder) break;
      const oldRec = tokenToValue.get(oldestPlaceholder);
      tokenToValue.delete(oldestPlaceholder);
      if (oldRec) valueToToken.delete(oldRec.raw);
    }
    const digest = crypto.createHmac("sha256", sessionSalt).update(`${kind}:${rawValue}`).digest("hex").slice(0, 8);
    const placeholder = `{{ARK_MASK_${kind}_${digest}}}`;
    const preview = rawValue.length > 8
      ? `${rawValue.slice(0, 3)}***(${rawValue.length} chars)`
      : `***(${rawValue.length} chars)`;
    tokenToValue.set(placeholder, { raw: rawValue, kind, preview, hits: 1 });
    valueToToken.set(rawValue, placeholder);
    return placeholder;
  }

  function maskText(input, { includePii = true, customWords = [], recordStats = true } = {}) {
    if (typeof input !== "string" || input.length < 6) {
      return { text: String(input ?? ""), count: 0, replacements: [] };
    }
    let out = input;
    let count = 0;
    const replacements = [];

    for (const word of Array.isArray(customWords) ? customWords : []) {
      const clean = String(word || "").trim();
      if (clean.length >= 4 && out.includes(clean)) {
        const ph = mintPlaceholder("CUSTOM", clean);
        out = out.split(clean).join(ph);
        count += 1;
        replacements.push({ kind: "CUSTOM", placeholder: ph, length: clean.length });
      }
    }

    for (const rule of MASK_PATTERNS) {
      if (rule.kind === "EMAIL" && !includePii) continue;
      out = out.replace(rule.re, (matched) => {
        if (matched.startsWith("{{ARK_MASK_")) return matched;
        const ph = mintPlaceholder(rule.kind, matched);
        count += 1;
        replacements.push({ kind: rule.kind, placeholder: ph, length: matched.length });
        return ph;
      });
    }

    if (recordStats && count > 0) {
      maskedTotal += count;
      recentEvents.unshift({
        ts: new Date().toISOString(),
        direction: "outbound_mask",
        count,
        kinds: [...new Set(replacements.map((r) => r.kind))]
      });
      if (recentEvents.length > 40) recentEvents.length = 40;
    }

    return { text: out, count, replacements };
  }

  function maskMcpResult(result, opts = {}) {
    if (!result || !Array.isArray(result.content)) {
      return { result, maskedCount: 0 };
    }
    let maskedCount = 0;
    const content = result.content.map((block) => {
      if (block?.type === "text" && typeof block.text === "string") {
        const m = maskText(block.text, opts);
        maskedCount += m.count;
        return m.count > 0 ? { ...block, text: m.text } : block;
      }
      return block;
    });
    return {
      result: maskedCount > 0 ? { ...result, content } : result,
      maskedCount
    };
  }

  function unmaskString(str, { recordStats = true } = {}) {
    if (typeof str !== "string" || !str.includes("{{ARK_MASK_")) {
      return { text: str, restored: 0 };
    }
    let restored = 0;
    const text = str.replace(PLACEHOLDER_RE, (full) => {
      const rec = tokenToValue.get(full);
      if (!rec) return full;
      restored += 1;
      return rec.raw;
    });
    if (recordStats && restored > 0) {
      restoredTotal += restored;
      recentEvents.unshift({
        ts: new Date().toISOString(),
        direction: "inbound_restore",
        count: restored
      });
      if (recentEvents.length > 40) recentEvents.length = 40;
    }
    return { text, restored };
  }

  function unmaskValueDeep(val, opts = {}) {
    if (typeof val === "string") {
      return unmaskString(val, opts);
    }
    if (Array.isArray(val)) {
      let total = 0;
      const arr = val.map((item) => {
        const r = unmaskValueDeep(item, opts);
        total += r.restored;
        return r.value ?? r.text;
      });
      return { value: arr, restored: total };
    }
    if (val && typeof val === "object") {
      let total = 0;
      const obj = {};
      for (const [k, v] of Object.entries(val)) {
        const r = unmaskValueDeep(v, opts);
        total += r.restored;
        obj[k] = r.value !== undefined ? r.value : r.text;
      }
      return { value: obj, restored: total };
    }
    return { value: val, restored: 0 };
  }

  function previewMasking(sampleText, opts = {}) {
    const masked = maskText(String(sampleText || ""), { ...opts, recordStats: false });
    const roundTrip = unmaskString(masked.text, { recordStats: false });
    return {
      ok: true,
      originalLength: String(sampleText || "").length,
      maskedText: masked.text,
      maskedCount: masked.count,
      replacements: masked.replacements,
      roundTripExact: roundTrip.text === String(sampleText || "")
    };
  }

  function getStats() {
    return {
      maskedTotal,
      restoredTotal,
      activePlaceholders: tokenToValue.size,
      entries: [...tokenToValue.entries()].slice(-30).map(([placeholder, info]) => ({
        placeholder,
        kind: info.kind,
        preview: info.preview,
        hits: info.hits
      })),
      recentEvents: recentEvents.slice(0, 20)
    };
  }

  return {
    maskText,
    maskMcpResult,
    unmaskString,
    unmaskArgs: (args) => unmaskValueDeep(args || {}),
    previewMasking,
    getStats
  };
}
