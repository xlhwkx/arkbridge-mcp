// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
// Skill Markdown Renderer Module (extracted from studio.js for maintainability)
(function (global) {
  "use strict";

  const esc = (s) => String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

  function stripSkillFrontmatter(raw) {
    const txt = String(raw || "").replace(/^\uFEFF/, "");
    const m = txt.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n*/);
    return m ? txt.slice(m[0].length).trim() : txt.trim();
  }

  function formatInlineSkillMd(line) {
    let s = esc(line);
    s = s.replace(/`([^`]+)`/g, '<code class="sk-inline-code">$1</code>');
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    return s;
  }

  function renderSkillDocHtml(rawText) {
    const cleaned = stripSkillFrontmatter(rawText);
    if (!cleaned) return '<div class="empty-hint">暂无技能说明内容</div>';
    const lines = cleaned.split(/\r?\n/);
    const out = [];
    let inCode = false;
    let codeBuf = [];
    let listBuf = [];

    const flushList = () => {
      if (listBuf.length) {
        out.push(`<ul class="sk-md-list">${listBuf.join("")}</ul>`);
        listBuf = [];
      }
    };

    for (const rawLn of lines) {
      const ln = rawLn.trimEnd();
      if (ln.trim().startsWith("```")) {
        flushList();
        if (!inCode) {
          inCode = true;
          codeBuf = [];
        } else {
          inCode = false;
          out.push(`<pre class="sk-md-pre"><code>${esc(codeBuf.join("\n"))}</code></pre>`);
          codeBuf = [];
        }
        continue;
      }
      if (inCode) {
        codeBuf.push(rawLn);
        continue;
      }
      const trimmed = ln.trim();
      if (!trimmed) {
        flushList();
        continue;
      }
      const h3 = trimmed.match(/^###+\s+(.+)$/);
      if (h3) {
        flushList();
        out.push(`<h4 class="sk-md-h3">${formatInlineSkillMd(h3[1])}</h4>`);
        continue;
      }
      const h2 = trimmed.match(/^##\s+(.+)$/);
      if (h2) {
        flushList();
        out.push(`<h3 class="sk-md-h2">${formatInlineSkillMd(h2[1])}</h3>`);
        continue;
      }
      const h1 = trimmed.match(/^#\s+(.+)$/);
      if (h1) {
        flushList();
        out.push(`<h2 class="sk-md-h1">${formatInlineSkillMd(h1[1])}</h2>`);
        continue;
      }
      const li = trimmed.match(/^(?:[-*]|\d+\.)\s+(.+)$/);
      if (li) {
        listBuf.push(`<li>${formatInlineSkillMd(li[1])}</li>`);
        continue;
      }
      flushList();
      out.push(`<p class="sk-md-p">${formatInlineSkillMd(trimmed)}</p>`);
    }
    flushList();
    if (inCode && codeBuf.length) {
      out.push(`<pre class="sk-md-pre"><code>${esc(codeBuf.join("\n"))}</code></pre>`);
    }
    return out.join("");
  }

  global.StudioMarkdown = {
    stripSkillFrontmatter,
    formatInlineSkillMd,
    renderSkillDocHtml
  };
})(window);
