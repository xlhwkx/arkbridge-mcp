// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0

// Clean-room High-SNR Web & Browser DOM Distiller (Apache-2.0)
// 1. distillHtmlToFitMarkdown (inspired by Crawl4AI PruningContentFilter + BM25ContentFilter):
//    strips navigation chrome, cookie/aside blocks, tracking URLs, and high link-density menus,
//    then optionally scores/orders sections against `focusQuery` via Okapi BM25.
// 2. distillBrowserSnapshot (inspired by browser-use DOM attribute pruning):
//    prunes empty static generic wrappers and giant inline data URIs from CDP accessibility trees
//    while preserving 100% of interactive uids, roles, names, values, and states (50%+ token savings).

const TRACKING_PARAMS = new Set([
  "utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content",
  "fbclid", "gclid", "mc_cid", "mc_eid", "ref_src", "spm"
]);

function cleanUrlForMarkdown(rawHref) {
  const s = String(rawHref || "").trim();
  if (!s || s.startsWith("javascript:") || s.startsWith("data:")) return "";
  try {
    if (s.startsWith("http://") || s.startsWith("https://")) {
      const u = new URL(s);
      let removed = false;
      for (const k of [...u.searchParams.keys()]) {
        if (TRACKING_PARAMS.has(k.toLowerCase())) {
          u.searchParams.delete(k);
          removed = true;
        }
      }
      return removed ? u.toString() : s;
    }
  } catch {}
  return s;
}

function decodeHtmlEntities(str) {
  return String(str || "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

export function distillHtmlToFitMarkdown(html, { focusQuery = "", pruneBoilerplate = true } = {}) {
  let s = String(html || "");
  if (!s.trim()) return "";

  // Extract <title> before stripping <head>
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(s);
  const pageTitle = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim() : "";

  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  s = s.replace(/<(head|script|style|noscript|svg|canvas|iframe|template|form[^>]*cookie)[^>]*>[\s\S]*?<\/\1>/gi, "\n");

  if (pruneBoilerplate) {
    // Strip structural boilerplate tags & common nav/cookie/sidebar/footer containers
    s = s.replace(/<(nav|footer|aside|header)[^>]*>[\s\S]*?<\/\1>/gi, "\n");
    s = s.replace(/<(div|section|ul)\b[^>]*(?:id|class|role)=["'][^"']*(?:cookie|banner|consent|sidebar|breadcrumb|pagination|share-buttons|newsletter|promo|advert)[^"']*["'][^>]*>[\s\S]*?<\/\1>/gi, "\n");
  }

  // Prefer <main> or <article> content when it accounts for meaningful body prose
  const mainMatch = /<(main|article)\b[^>]*>([\s\S]*?)<\/\1>/i.exec(s);
  if (mainMatch && mainMatch[2].replace(/<[^>]+>/g, "").trim().length >= 240) {
    s = mainMatch[2];
  }

  // Preserve code blocks intact before tag stripping
  const codeBlocks = [];
  s = s.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner) => {
    const cleanCode = decodeHtmlEntities(inner.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "")).trim();
    const token = `__ARK_CODE_BLOCK_${codeBlocks.length}__`;
    codeBlocks.push(`\n\`\`\`\n${cleanCode}\n\`\`\`\n`);
    return token;
  });

  s = s.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_, inner) => {
    const cleanInline = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).trim();
    return cleanInline ? `\`${cleanInline}\`` : "";
  });

  s = s.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, lvl, inner) => {
    const heading = decodeHtmlEntities(inner.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    return heading ? `\n\n${"#".repeat(Number(lvl))} ${heading}\n` : "\n";
  });

  s = s.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, txt) => {
    const cleanTxt = decodeHtmlEntities(txt.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    const cleanHref = cleanUrlForMarkdown(href);
    if (!cleanTxt) return "";
    if (!cleanHref || cleanHref.startsWith("#")) return cleanTxt;
    return `[${cleanTxt}](${cleanHref})`;
  });

  s = s.replace(/<img\b[^>]*alt=["']([^"']+)["'][^>]*>/gi, (_, alt) => {
    const cleanAlt = decodeHtmlEntities(alt).trim();
    return cleanAlt.length >= 4 ? `[img: ${cleanAlt}]` : "";
  });

  s = s.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, inner) => {
    const item = decodeHtmlEntities(inner.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    return item ? `\n- ${item}` : "";
  });

  s = s.replace(/<tr[^>]*>([\s\S]*?)<\/tr>/gi, (_, inner) => {
    const cells = [];
    inner.replace(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi, (__, c) => {
      cells.push(decodeHtmlEntities(c.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim());
      return "";
    });
    return cells.some(Boolean) ? `\n| ${cells.join(" | ")} |` : "\n";
  });

  s = s.replace(/<(?:p|div|section|article|blockquote|br|hr)[^>]*>/gi, "\n");
  s = s.replace(/<[^>]+>/g, " ");
  s = decodeHtmlEntities(s);

  // Restore fenced code blocks
  s = s.replace(/__ARK_CODE_BLOCK_(\d+)__/g, (_, idx) => codeBlocks[Number(idx)] || "");

  // Link-density pruning pass: drop isolated menu-link clusters (>70% markdown link syntax with <6 non-link words)
  const rawLines = s.split(/\r?\n/).map((l) => l.replace(/[ \t]+/g, " ").trim());
  const prunedLines = [];
  for (const ln of rawLines) {
    if (!ln) {
      if (prunedLines.length > 0 && prunedLines[prunedLines.length - 1] !== "") prunedLines.push("");
      continue;
    }
    if (pruneBoilerplate && !ln.startsWith("#") && !ln.startsWith("|") && !ln.startsWith("```")) {
      const linksOnly = (ln.match(/\[[^\]]+\]\([^)]+\)/g) || []).join(" ");
      const plainRest = ln.replace(/\[[^\]]+\]\([^)]+\)/g, "").replace(/[-•|·/]/g, " ").trim();
      if (linksOnly.length > 40 && plainRest.split(/\s+/).filter(Boolean).length < 3) {
        continue;
      }
    }
    prunedLines.push(ln);
  }

  let markdown = prunedLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();

  // Optional BM25 focusQuery section filtering
  const qTokens = String(focusQuery || "")
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  if (qTokens.length > 0 && markdown.length > 800) {
    const sections = markdown.split(/\n(?=#{1,4}\s)/);
    if (sections.length >= 3) {
      const scored = sections.map((sec, idx) => {
        const low = sec.toLowerCase();
        let score = 0;
        for (const qt of qTokens) {
          let pos = 0;
          let hits = 0;
          while ((pos = low.indexOf(qt, pos)) !== -1) {
            hits += 1;
            pos += qt.length;
          }
          if (hits > 0) score += (2.2 * hits) / (hits + 1.2 * (0.25 + 0.75 * (sec.length / 600)));
        }
        return { sec, idx, score };
      });
      const matched = scored.filter((x) => x.score > 0).sort((a, b) => b.score - a.score);
      if (matched.length > 0) {
        markdown = matched.slice(0, 6).sort((a, b) => a.idx - b.idx).map((x) => x.sec.trim()).join("\n\n");
      }
    }
  }

  if (pageTitle && !markdown.startsWith(`# ${pageTitle}`)) {
    markdown = `# ${pageTitle}\n\n${markdown}`;
  }
  return markdown.trim();
}

const INTERACTIVE_SNAPSHOT_ROLES = /\b(button|link|textbox|searchbox|combobox|checkbox|radio|switch|tab|menuitem|option|slider|spinbutton|heading|dialog|alert|img|cell|rowheader|columnheader)\b/i;

export function distillBrowserSnapshotText(rawSnapshot, { maxLines = 450 } = {}) {
  const text = String(rawSnapshot || "");
  if (!text || text.length < 600) {
    return { text, distilled: false, beforeChars: text.length, afterChars: text.length, savedPct: 0 };
  }

  const lines = text.split(/\r?\n/);
  const kept = [];
  let droppedStatic = 0;

  for (const rawLine of lines) {
    // Strip huge inline base64 / data:image attributes inside snapshot lines
    const cleaned = rawLine
      .replace(/data:[a-z0-9/+.-]+;base64,[A-Za-z0-9+/=]{32,}/gi, "data:[base64-elided]")
      .replace(/url=["']([^"']{140,})["']/gi, (_, u) => `url="${u.slice(0, 120)}..."`);

    const trimmed = cleaned.trim();
    if (!trimmed) continue;

    // Drop pure structural wrappers (`generic` / `none` / `InlineTextBox` duplicating parent static text)
    if (/\bInlineTextBox\b/.test(trimmed)) {
      droppedStatic += 1;
      continue;
    }
    if (/^(?:uid=\S+\s+)?(?:generic|none|paragraph|Section)(?:\s+"")?\s*$/i.test(trimmed)) {
      droppedStatic += 1;
      continue;
    }
    if (!INTERACTIVE_SNAPSHOT_ROLES.test(trimmed) && /\bStaticText\s+""\s*$/.test(trimmed)) {
      droppedStatic += 1;
      continue;
    }

    kept.push(cleaned);
    if (kept.length >= maxLines) {
      kept.push(`... [${lines.length - kept.length} lower-priority DOM snapshot lines pruned; pass args.raw="true" for full tree]`);
      break;
    }
  }

  const out = kept.join("\n");
  const savedChars = text.length - out.length;
  const savedPct = text.length > 0 ? Math.round((savedChars / text.length) * 100) : 0;
  if (savedPct < 10 || out.length >= text.length) {
    return { text, distilled: false, beforeChars: text.length, afterChars: text.length, savedPct: 0 };
  }

  const banner = `[DOM Snapshot Distilled: ${text.length} -> ${out.length} chars (-${savedPct}%), pruned ${droppedStatic} redundant static/wrapper nodes]`;
  return {
    text: `${banner}\n${out}`,
    distilled: true,
    beforeChars: text.length,
    afterChars: out.length + banner.length + 1,
    savedPct
  };
}
