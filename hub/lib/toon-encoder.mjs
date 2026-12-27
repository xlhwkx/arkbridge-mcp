// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0

// Clean-room Shape-Gated TOON (Token-Oriented Object Notation) Serializer & JSON Field Projector.
// 1. projectJsonFields: deterministic dot-path / field-list projection (--want / _want) that strips
//    unneeded keys from tool JSON payloads before entering the LLM context window.
// 2. encodeShapeGatedToon: encodes uniform object arrays as header-declared tabular blocks
//    (`items[N]{col1,col2}:`) ONLY when tabular uniformity >= 75% AND encoded size beats compact JSON
//    by at least (1 - ratioThreshold), guaranteeing zero token inflation on irregular nested payloads.

function isPlainObject(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

export function parseWantSpec(wantRaw) {
  if (!wantRaw) return [];
  const list = Array.isArray(wantRaw)
    ? wantRaw
    : String(wantRaw).split(",");
  return list
    .map((s) => String(s || "").trim())
    .filter(Boolean)
    .map((p) => p.split(".").map((seg) => seg.trim()).filter(Boolean))
    .filter((segs) => segs.length > 0);
}

function projectByPaths(node, pathList) {
  if (node === null || node === undefined || typeof node !== "object") return node;
  if (Array.isArray(node)) {
    return node.map((item) => projectByPaths(item, pathList));
  }

  const directKeys = new Set();
  const childMap = new Map();
  for (const segs of pathList) {
    if (segs.length === 1) {
      directKeys.add(segs[0]);
    } else if (segs.length > 1) {
      const [head, ...rest] = segs;
      if (!childMap.has(head)) childMap.set(head, []);
      childMap.get(head).push(rest);
    }
  }

  const out = {};
  for (const key of Object.keys(node)) {
    if (directKeys.has(key)) {
      out[key] = node[key];
    } else if (childMap.has(key)) {
      out[key] = projectByPaths(node[key], childMap.get(key));
    }
  }

  // Fallback: if caller passed leaf field names (e.g. "ref,text,center") against an envelope
  // `{ ok: true, count: 12, nodes: [{ ref, text, center, ... }] }`, project matching child arrays!
  if (Object.keys(out).length === 0 && directKeys.size > 0 && childMap.size === 0) {
    let matchedChildArray = false;
    const envelope = {};
    for (const [k, v] of Object.entries(node)) {
      if (Array.isArray(v) && v.length > 0 && isPlainObject(v[0])) {
        const projectedArr = v.map((el) => projectByPaths(el, pathList));
        if (projectedArr.some((el) => isPlainObject(el) && Object.keys(el).length > 0)) {
          envelope[k] = projectedArr;
          matchedChildArray = true;
        }
      } else if (typeof v !== "object" || v === null) {
        envelope[k] = v;
      }
    }
    if (matchedChildArray) return envelope;
  }

  return out;
}

export function projectJsonFields(value, wantSpec) {
  const paths = parseWantSpec(wantSpec);
  if (!paths.length || value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  return projectByPaths(value, paths);
}

function formatToonCell(val) {
  if (val === null || val === undefined) return "";
  if (typeof val === "boolean" || typeof val === "number") return String(val);
  if (Array.isArray(val) && val.every((x) => typeof x === "number" || typeof x === "string" || typeof x === "boolean")) {
    const joined = `[${val.join(";")}]`;
    return /[,:\n\r"]/.test(joined) ? JSON.stringify(joined) : joined;
  }
  const str = typeof val === "string" ? val : JSON.stringify(val);
  if (str === "") return '""';
  if (/[,|\n\r"\t]|^\s|\s$/.test(str)) {
    return JSON.stringify(str);
  }
  return str;
}

function analyzeUniformArray(arr, minRows = 3) {
  if (!Array.isArray(arr) || arr.length < minRows) return null;
  if (!arr.every((item) => isPlainObject(item))) return null;

  const keyCounts = new Map();
  const orderedKeys = [];
  for (const row of arr) {
    const keys = Object.keys(row);
    if (keys.length === 0 || keys.length > 24) return null;
    for (const k of keys) {
      const v = row[k];
      // Disallow deeply nested sub-objects in tabular columns (compact arrays of primitives are fine)
      if (isPlainObject(v) && Object.keys(v).length > 3) return null;
      if (Array.isArray(v) && v.some((el) => isPlainObject(el))) return null;
      if (!keyCounts.has(k)) {
        keyCounts.set(k, 0);
        orderedKeys.push(k);
      }
      keyCounts.set(k, keyCounts.get(k) + 1);
    }
  }
  if (!orderedKeys.length) return null;

  // Verify tabular uniformity: average fill rate across columns must be >= 0.75
  let totalFilled = 0;
  for (const cnt of keyCounts.values()) totalFilled += cnt;
  const fillRate = totalFilled / (arr.length * orderedKeys.length);
  if (fillRate < 0.75) return null;

  return orderedKeys;
}

function renderToonTable(name, arr, columns, indent = "") {
  const header = `${indent}${name}[${arr.length}]{${columns.join(",")}}:`;
  const rows = arr.map((row) => {
    const cells = columns.map((col) => formatToonCell(row[col]));
    return `${indent}  ${cells.join(",")}`;
  });
  return `${header}\n${rows.join("\n")}`;
}

export function encodeShapeGatedToon(value, { ratioThreshold = 0.88, minRows = 3 } = {}) {
  if (value === null || value === undefined || typeof value !== "object") {
    const raw = JSON.stringify(value);
    return { encoded: raw, usedToon: false, beforeChars: raw.length, afterChars: raw.length, savedPct: 0 };
  }

  const compactJson = JSON.stringify(value);
  let candidateToon = null;

  if (Array.isArray(value)) {
    const cols = analyzeUniformArray(value, minRows);
    if (cols) {
      candidateToon = renderToonTable("items", value, cols);
    }
  } else if (isPlainObject(value)) {
    const lines = [];
    let tabularCount = 0;
    let supported = true;

    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (v === null || typeof v === "boolean" || typeof v === "number" || typeof v === "string") {
        lines.push(`${k}: ${formatToonCell(v)}`);
      } else if (Array.isArray(v)) {
        if (v.length === 0) {
          lines.push(`${k}[0]:`);
        } else {
          const cols = analyzeUniformArray(v, minRows);
          if (cols) {
            lines.push(renderToonTable(k, v, cols));
            tabularCount += 1;
          } else if (v.every((x) => typeof x !== "object" || x === null)) {
            lines.push(`${k}[${v.length}]: ${v.map(formatToonCell).join(",")}`);
          } else {
            lines.push(`${k}: ${JSON.stringify(v)}`);
          }
        }
      } else if (isPlainObject(v)) {
        const subEntries = Object.entries(v);
        if (subEntries.length <= 8 && subEntries.every(([, sv]) => typeof sv !== "object" || sv === null)) {
          lines.push(`${k}:`);
          for (const [sk, sv] of subEntries) {
            lines.push(`  ${sk}: ${formatToonCell(sv)}`);
          }
        } else {
          lines.push(`${k}: ${JSON.stringify(v)}`);
        }
      } else {
        supported = false;
        break;
      }
    }

    if (supported && tabularCount > 0) {
      candidateToon = lines.join("\n");
    }
  }

  if (candidateToon && candidateToon.length <= Math.floor(compactJson.length * ratioThreshold)) {
    const savedChars = compactJson.length - candidateToon.length;
    const savedPct = Math.round((savedChars / Math.max(1, compactJson.length)) * 100);
    return {
      encoded: candidateToon,
      usedToon: true,
      beforeChars: compactJson.length,
      afterChars: candidateToon.length,
      savedPct
    };
  }

  return {
    encoded: compactJson,
    usedToon: false,
    beforeChars: compactJson.length,
    afterChars: compactJson.length,
    savedPct: 0
  };
}
