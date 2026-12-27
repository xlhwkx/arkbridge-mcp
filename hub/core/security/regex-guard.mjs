// ---- Regex ReDoS Guard (rejects catastrophic nested quantifiers before JS RegExp execution) ----
const REDOS_OVERLAP_ALT_RE = /\(([^()|]+)\|(\1)\)(?:[+*]|\{\d+(?:,\d*)?\})/;
const SAFE_BOUNDED_QUANT_MAX = 10;

export function assertSafeRegex(pattern, { maxLength = 300 } = {}) {
  const s = String(pattern || "");
  if (s.length > maxLength) {
    throw new Error(`Unsafe regex rejected: length ${s.length} exceeds limit (${maxLength}).`);
  }
  if (REDOS_OVERLAP_ALT_RE.test(s)) {
    throw new Error("Unsafe regex rejected: nested quantifiers or overlapping repetition can cause catastrophic backtracking (ReDoS). Simplify the pattern.");
  }
  const stack = [];
  let inCharClass = false;
  const readQuantifier = (idx) => {
    let ch = s[idx];
    if (ch === "+" || ch === "*") {
      let next = idx + 1;
      if (s[next] === "?") next++;
      return { repeating: true, unbounded: true, max: Infinity, next };
    }
    if (ch === "{") {
      const m = s.slice(idx).match(/^\{(\d+)(?:,(\d*))?\}\??/);
      if (m) {
        const min = Number(m[1]);
        const max = m[2] === undefined ? min : (m[2] === "" ? Infinity : Number(m[2]));
        const unbounded = !Number.isFinite(max) || max > SAFE_BOUNDED_QUANT_MAX;
        return { repeating: max >= 2, unbounded, max, next: idx + m[0].length };
      }
    }
    return { repeating: false, unbounded: false, max: 1, next: idx };
  };
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\") { i++; continue; }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      continue;
    }
    if (ch === "[") { inCharClass = true; continue; }
    if (ch === "(") {
      stack.push({ hasUnbounded: false, hasBounded: false, boundedDepth: 0, start: i });
      continue;
    }
    if (ch === ")" && stack.length > 0) {
      const grp = stack.pop();
      const q = readQuantifier(i + 1);
      if (q.repeating) {
        // Unbounded or large-bound outer quantifier with ANY inner quantifier -> ReDoS risk
        // Small-bounded outer quantifier with unbounded inner quantifier or multi-level nesting -> ReDoS risk
        if (
          (q.unbounded && (grp.hasUnbounded || grp.hasBounded)) ||
          (!q.unbounded && (grp.hasUnbounded || grp.boundedDepth >= 1))
        ) {
          throw new Error("Unsafe regex rejected: nested quantifiers can cause catastrophic backtracking (ReDoS). Simplify the pattern.");
        }
        const body = s.slice(grp.start + 1, i).replace(/^\?(?::|=|!|<=|<!|<[^>]+>)/, "");
        if (body.includes("|")) {
          // Split on top-level '|' (ignoring pipes inside [...] or nested (...))
          const topAlts = [];
          let curAlt = "";
          let inCls = false;
          let nest = 0;
          for (let k = 0; k < body.length; k++) {
            const c = body[k];
            if (c === "\\") { curAlt += c + (body[k + 1] || ""); k++; continue; }
            if (inCls) {
              curAlt += c;
              if (c === "]") inCls = false;
              continue;
            }
            if (c === "[") { inCls = true; curAlt += c; continue; }
            if (c === "(") { nest++; curAlt += c; continue; }
            if (c === ")") { nest = Math.max(0, nest - 1); curAlt += c; continue; }
            if (c === "|" && nest === 0) {
              topAlts.push(curAlt);
              curAlt = "";
              continue;
            }
            curAlt += c;
          }
          topAlts.push(curAlt);
          const alts = topAlts.filter(Boolean);
          const classifyLiteral = (ch) => {
            if (/[A-Za-z]/.test(ch)) return { kind: "literal", ch, tag: "ALPHA" };
            if (/[0-9]/.test(ch)) return { kind: "literal", ch, tag: "DIGIT" };
            if (ch === "_") return { kind: "literal", ch, tag: "UNDERSCORE" };
            if (/\s/.test(ch)) return { kind: "literal", ch, tag: "SPACE" };
            return { kind: "literal", ch, tag: "OTHER" };
          };
          const firstCharSet = (alt) => {
            if (!alt) return null;
            if (alt === ".") return { kind: "any" };
            if (alt === "\\w") return { kind: "class", tags: new Set(["ALPHA", "DIGIT", "UNDERSCORE"]) };
            if (alt === "\\d") return { kind: "class", tags: new Set(["DIGIT"]) };
            if (alt === "\\s") return { kind: "class", tags: new Set(["SPACE"]) };
            if (alt === "\\W") return { kind: "class", tags: new Set(["SPACE", "OTHER"]) };
            if (alt === "\\D") return { kind: "class", tags: new Set(["ALPHA", "UNDERSCORE", "SPACE", "OTHER"]) };
            if (alt === "\\S") return { kind: "class", tags: new Set(["ALPHA", "DIGIT", "UNDERSCORE", "OTHER"]) };
            if (alt.startsWith("[")) {
              const closeIdx = alt.indexOf("]");
              if (closeIdx > 1) {
                const inner = alt.slice(1, closeIdx);
                if (inner.startsWith("^")) return { kind: "any" };
                const tags = new Set();
                if (/a-z|A-Z|\\w|[A-Za-z]/.test(inner)) tags.add("ALPHA");
                if (/0-9|\\d|\d/.test(inner)) tags.add("DIGIT");
                if (/\\s|\s|\\t|\\r|\\n/.test(inner)) tags.add("SPACE");
                if (inner.includes("_") || /\\w/.test(inner)) tags.add("UNDERSCORE");
                return tags.size ? { kind: "class", tags } : { kind: "class", tags: new Set(["OTHER"]) };
              }
            }
            if (alt.startsWith("\\") && alt.length === 2) {
              const escMap = { r: "\r", n: "\n", t: "\t", f: "\f", v: "\v" };
              const ch = Object.prototype.hasOwnProperty.call(escMap, alt[1]) ? escMap[alt[1]] : alt[1];
              return classifyLiteral(ch);
            }
            if (alt.length === 1) return classifyLiteral(alt[0]);
            return null;
          };
          const setsOverlap = (s1, s2) => {
            if (!s1 || !s2) return false;
            if (s1.kind === "any" || s2.kind === "any") return true;
            if (s1.kind === "literal" && s2.kind === "literal") return s1.ch === s2.ch;
            if (s1.kind === "class" && s2.kind === "literal") return s1.tags.has(s2.tag);
            if (s1.kind === "literal" && s2.kind === "class") return s2.tags.has(s1.tag);
            if (s1.kind === "class" && s2.kind === "class") {
              for (const tag of s1.tags) if (s2.tags.has(tag)) return true;
            }
            return false;
          };
          for (let a = 0; a < alts.length; a++) {
            for (let b = a + 1; b < alts.length; b++) {
              const overlapPlain = !/[()[\]\\]/.test(alts[a]) && !/[()[\]\\]/.test(alts[b]) &&
                (alts[a] === alts[b] || alts[a].startsWith(alts[b]) || alts[b].startsWith(alts[a]));
              const overlapExact = alts[a] === alts[b];
              const singleToken = (x) => /^(?:\\.|\[[^\]]+\]|[^()|])$/.test(x);
              const overlapClass = singleToken(alts[a]) && singleToken(alts[b]) && setsOverlap(firstCharSet(alts[a]), firstCharSet(alts[b]));
              if (overlapExact || overlapPlain || overlapClass) {
                throw new Error("Unsafe regex rejected: overlapping alternation under repetition can cause catastrophic backtracking (ReDoS). Simplify the pattern.");
              }
            }
          }
        }
        if (stack.length > 0) {
          const parent = stack[stack.length - 1];
          if (q.unbounded) parent.hasUnbounded = true;
          else {
            parent.hasBounded = true;
            parent.boundedDepth = Math.max(parent.boundedDepth, (grp.hasBounded ? 1 : 0));
          }
        }
        i = q.next - 1;
      } else if (stack.length > 0) {
        const parent = stack[stack.length - 1];
        if (grp.hasUnbounded) parent.hasUnbounded = true;
        if (grp.hasBounded) parent.hasBounded = true;
        parent.boundedDepth = Math.max(parent.boundedDepth, grp.boundedDepth);
      }
      continue;
    }
    if (stack.length > 0 && (ch === "+" || ch === "*" || ch === "{")) {
      const q = readQuantifier(i);
      if (q.repeating) {
        const cur = stack[stack.length - 1];
        if (q.unbounded) cur.hasUnbounded = true;
        else cur.hasBounded = true;
        i = q.next - 1;
      }
    }
  }
}
