// ArkBridge Workbench — 12-Module Symmetrical Constellation Stage, 12 Real-Time Scenario VFX Engine & 1:1 Responsive Charts
(function (root) {
  "use strict";

  const esc = (s) => String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

  // 12 True Architectural Capability Modules (2x3 Left Wing <-> Central Energy Core <-> 2x3 Right Wing)
  // Coordinate Space: 1200 x 492 (cx = 600, cy = 246, pod = 224 x 144) — Zero fiber crossings, 100% 4-quadrant mirror symmetry
  const DOMAIN_PODS = [
    // ==================== LEFT WING: 6 Engineering, Code, Execution & Data Modules ====================
    {
      id: "fs",
      wing: "left",
      tier: "outer",
      vfxKind: "io-wave",
      label: "文件与文档读写",
      shortLabel: "文件读写",
      desc: "代码读写 · 批量修改 · 文档转写",
      detail: "按行或符号精准读取源码，支持原子级多文件批改与 PDF、Office 文档解析",
      toolsHint: "包含：文件读取 · 批量修改 · 文档转写",
      x: 8,
      y: 12,
      portX: 232,
      portY: 116,
      laneY: 163,
      junctionX: 470,
      coreX: 531,
      coreY: 226,
      delay: "0s",
      iconPath: "M3 5.5A1.5 1.5 0 0 1 4.5 4h3.1l1.6 1.8h5.3A1.5 1.5 0 0 1 16 7.3v6.2a1.5 1.5 0 0 1-1.5 1.5h-10A1.5 1.5 0 0 1 3 13.5v-8z"
    },
    {
      id: "search",
      wing: "left",
      tier: "inner",
      vfxKind: "radar",
      label: "全盘与语义检索",
      shortLabel: "全盘检索",
      desc: "全文搜索 · 全盘查找 · 文档检索",
      detail: "毫秒级正则全文检索、Windows 全盘文件名秒搜与本地知识库混合语义搜索",
      toolsHint: "包含：全文搜索 · 全盘秒搜 · 知识检索",
      x: 246,
      y: 12,
      portX: 470,
      portY: 84,
      coreX: 536,
      coreY: 210,
      delay: "-0.3s",
      iconPath: "M8.5 3.5a5 5 0 1 0 0 10 5 5 0 0 0 0-10zM12.2 12.2L16 16"
    },
    {
      id: "git",
      wing: "left",
      tier: "outer",
      vfxKind: "synapse",
      label: "代码版本控制",
      shortLabel: "版本控制",
      desc: "改动差异 · 分支提交 · 远端同步",
      detail: "只读状态与改动差异对比、提交历史追溯，以及暂存、提交、分支切换与远端推送",
      toolsHint: "包含：仓库状态 · 差异对比 · 提交推送",
      x: 8,
      y: 174,
      portX: 232,
      portY: 206,
      laneY: 168,
      junctionX: 470,
      coreX: 528,
      coreY: 238,
      delay: "-0.6s",
      iconPath: "M5 4.5a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6zm0 6.8a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6zm9-3.4a1.8 1.8 0 1 0 0 3.6 1.8 1.8 0 0 0 0-3.6zM5 8.1v3.2m7.2-1.6H8.5c-1.8 0-3.5-1-3.5-2.2"
    },
    {
      id: "code",
      wing: "left",
      tier: "inner",
      vfxKind: "synapse",
      label: "代码智能与图谱",
      shortLabel: "代码图谱",
      desc: "语法大纲 · 调用图谱 · 仓库摘要",
      detail: "提取类与函数结构大纲、增量构建函数调用影响链、语法树模式匹配与全仓打包",
      toolsHint: "包含：符号大纲 · 调用图谱 · 全仓摘要",
      x: 246,
      y: 174,
      portX: 470,
      portY: 246,
      coreX: 526,
      coreY: 246,
      delay: "-0.9s",
      iconPath: "M6.5 6L2.8 9.5 6.5 13M12.5 6l3.7 3.5-3.7 3.5M10.5 4.5l-2 10"
    },
    {
      id: "exec",
      wing: "left",
      tier: "outer",
      vfxKind: "fusion",
      label: "终端与沙盒编排",
      shortLabel: "终端编排",
      desc: "预热命令 · 脚本终端 · 组合编排",
      detail: "常驻预热终端与 Node/Python 脚本运行、并发类型诊断、持久会话及安全沙盒编排",
      toolsHint: "包含：系统终端 · 脚本运行 · 沙盒编排",
      x: 8,
      y: 336,
      portX: 232,
      portY: 376,
      laneY: 327,
      junctionX: 470,
      coreX: 531,
      coreY: 266,
      delay: "-1.2s",
      iconPath: "M3.5 5.5L8 9.5l-4.5 4M9.5 13.5h6"
    },
    {
      id: "data",
      wing: "left",
      tier: "inner",
      vfxKind: "crystal",
      label: "数据分析与图表",
      shortLabel: "数据分析",
      desc: "本地 SQL · 表格统计 · 图表渲染",
      detail: "直接对本地 CSV、JSON、Parquet 与 SQLite 执行高速聚合分析并导出矢量图表",
      toolsHint: "包含：表格查询 · 聚合统计 · 矢量渲染",
      x: 246,
      y: 336,
      portX: 470,
      portY: 408,
      coreX: 536,
      coreY: 282,
      delay: "-1.5s",
      iconPath: "M4 14.5V9m5.5 5.5V4.5M15 14.5V7"
    },

    // ==================== RIGHT WING: 6 Perception, Browser, Agents, Memory, System & Security Modules ====================
    {
      id: "desktop",
      wing: "right",
      tier: "inner",
      vfxKind: "scanline",
      label: "桌面视觉与操控",
      shortLabel: "桌面视觉",
      desc: "窗口截图 · 控件识别 · 键鼠控制",
      detail: "读取窗口列表与高清截图、提取原生控件树与离线中英文字定位，驱动键鼠交互",
      toolsHint: "包含：窗口观测 · 文字定位 · 键鼠操控",
      x: 730,
      y: 12,
      portX: 730,
      portY: 84,
      coreX: 664,
      coreY: 210,
      delay: "-0.2s",
      iconPath: "M2.2 9.5S5.3 4.5 9.5 4.5s7.3 5 7.3 5-3.1 5-7.3 5-7.3-5-7.3-5zm7.3 2.2a2.2 2.2 0 1 0 0-4.4 2.2 2.2 0 0 0 0 4.4z"
    },
    {
      id: "browser",
      wing: "right",
      tier: "outer",
      vfxKind: "scanline",
      label: "浏览器与网页抓取",
      shortLabel: "网页操控",
      desc: "页面联动 · 元素快照 · 动态抓取",
      detail: "直连本机浏览器页面元素、控制台与网络请求，支持表单自动化填写与动态网页提取",
      toolsHint: "包含：页面快照 · 表单操作 · 网页提取",
      x: 968,
      y: 12,
      portX: 968,
      portY: 116,
      laneY: 163,
      junctionX: 730,
      coreX: 669,
      coreY: 226,
      delay: "-0.5s",
      iconPath: "M9.5 2.5a7 7 0 1 0 0 14 7 7 0 0 0 0-14zm-6.6 7h13.2M9.5 2.7c2 2 3 4.3 3 6.8s-1 4.8-3 6.8c-2-2-3-4.3-3-6.8s1-4.8 3-6.8z"
    },
    {
      id: "memory",
      wing: "right",
      tier: "inner",
      vfxKind: "crystal",
      label: "长效记忆与技能",
      shortLabel: "长效记忆",
      desc: "长期记忆 · 经验沉淀 · 技能手册",
      detail: "跨会话保存与混合检索项目长期经验记忆，自动发现并按需读取本地专业技能文档",
      toolsHint: "包含：记忆检索 · 经验写入 · 本地技能",
      x: 730,
      y: 174,
      portX: 730,
      portY: 246,
      coreX: 674,
      coreY: 246,
      delay: "-0.8s",
      iconPath: "M9.5 3C5.9 3 3 4.3 3 6v7c0 1.7 2.9 3 6.5 3s6.5-1.3 6.5-3V6c0-1.7-2.9-3-6.5-3zm-6.5 3.2c0 1.6 2.9 2.8 6.5 2.8s6.5-1.2 6.5-2.8M3 9.7c0 1.6 2.9 2.8 6.5 2.8s6.5-1.2 6.5-2.8"
    },
    {
      id: "agents",
      wing: "right",
      tier: "outer",
      vfxKind: "orbit",
      label: "智能体与定时调度",
      shortLabel: "智能体调度",
      desc: "多智能体 · 后台任务 · 定时触发",
      detail: "异步派发与轮询本地命令行协作任务、追踪后台长耗时作业，管理本地持久化定时计划",
      toolsHint: "包含：协作派发 · 任务追踪 · 定时计划",
      x: 968,
      y: 174,
      portX: 968,
      portY: 206,
      laneY: 168,
      junctionX: 730,
      coreX: 672,
      coreY: 238,
      delay: "-1.1s",
      iconPath: "M9.5 3.8l1.6 4.1 4.1 1.6-4.1 1.6-1.6 4.1-1.6-4.1-4.1-1.6 4.1-1.6 1.6-4.1z"
    },
    {
      id: "system",
      wing: "right",
      tier: "inner",
      vfxKind: "radar",
      label: "系统巡检与音视频",
      shortLabel: "系统音视频",
      desc: "主机体检 · 容器诊断 · 离线转写",
      detail: "采集磁盘、端口、进程与工具链健康状态，查看容器日志，支持本地离线音视频转字幕",
      toolsHint: "包含：主机体检 · 环境诊断 · 音视频转写",
      x: 730,
      y: 336,
      portX: 730,
      portY: 408,
      coreX: 664,
      coreY: 282,
      delay: "-1.4s",
      iconPath: "M3 9.5h2.6l1.8-4.2 3.1 8.4 2.1-4.2H16"
    },
    {
      id: "security",
      wing: "right",
      tier: "outer",
      vfxKind: "shield",
      label: "凭据金库与扩展桥",
      shortLabel: "金库与扩展",
      desc: "安全代填 · 密钥隔离 · 扩展连接",
      detail: "本地加密保管接口密钥并按白名单域名安全代填，统一桥接与按需调用外部扩展服务",
      toolsHint: "包含：凭据查询 · 安全代填 · 扩展桥接",
      x: 968,
      y: 336,
      portX: 968,
      portY: 376,
      laneY: 327,
      junctionX: 730,
      coreX: 669,
      coreY: 266,
      delay: "-1.7s",
      iconPath: "M9.5 2.8L15 5v4.3c0 3.5-2.3 6.3-5.5 7.4-3.2-1.1-5.5-3.9-5.5-7.4V5l5.5-2.2z"
    }
  ];

  const DOMAIN_TITLE_MAP = Object.fromEntries(DOMAIN_PODS.map((p) => [p.id, p.label]));
  const DOMAIN_SHORT_MAP = Object.fromEntries(DOMAIN_PODS.map((p) => [p.id, p.shortLabel]));

  const READ_FLOW_RE = /^(fs_read|read_file|batch_read|list_dir|read_document|fs_search|grep_search|find_files|everything_search|batch_search|doc_search|git_inspect|code_intel|repo_pack|code_outline|batch_outline|code_graph|ast_grep|data_query|system_inspect|devops_doctor|desktop_observe|android_observe|task_query|memory_recall|local_skills|vault_query)$/i;

  function classifyDomain(toolName, action = "") {
    const t = String(toolName || "").trim();
    const act = String(action || "").trim().toLowerCase();
    if (!t) return "fs";
    if (/^exec_run$/i.test(t)) {
      if (act === "web_fetch") return "browser";
      if (act === "render_artifact") return "data";
    }
    if (/^(fs_search|grep_search|find_files|find_by_name|everything_search|batch_search|doc_search)$/i.test(t)) return "search";
    if (/^(fs_read|fs_edit|fs_manage|read_file|write_file|edit_file|batch_read|batch_edit|list_dir|read_document|payload_spill_query)$/i.test(t)) return "fs";
    if (/^(git_|project_bootstrap)/i.test(t)) return "git";
    if (/^(code_intel|repo_pack|code_outline|batch_outline|read_symbol|edit_symbol|lsp_query|rename_symbol|code_graph|ast_)/i.test(t)) return "code";
    if (/^(data_query|render_artifact)$/i.test(t)) return "data";
    if (/^(exec_run|code_mode|run_shell|run_script|run_checks|project_diagnostics|terminal_|manage_process|run_pipeline)/i.test(t)) return "exec";
    if (/^(desktop_|vision_|android_)/i.test(t)) return "desktop";
    if (/^(browser_|web_fetch)/i.test(t)) return "browser";
    if (/^(agent_dispatch|task_query|local_scheduler|dispatch_|list_tasks|get_task_status|wait_task|cancel_task)/i.test(t)) return "agents";
    if (/^(memory_|local_memory|local_skills|list_antigravity_conversations|read_conversation_transcript)/i.test(t)) return "memory";
    if (/^(system_inspect|devops_doctor|media_transcribe)/i.test(t)) return "system";
    if (/^(vault_|mcp_hub|mcp_ext_|tool_router)/i.test(t)) return "security";
    return "security";
  }

  function classifyFlowDirection(toolName) {
    return READ_FLOW_RE.test(String(toolName || "").trim()) ? "in" : "out";
  }



  // Non-crossing symmetrical S-curve & optical corridor routing from Core -> Pod Port
  function buildFiberPath(pod) {
    if (pod.tier === "inner") {
      const dx = pod.portX - pod.coreX;
      const c1x = pod.coreX + dx * 0.44;
      const c2x = pod.coreX + dx * 0.58;
      return `M ${pod.coreX} ${pod.coreY} C ${c1x.toFixed(1)} ${pod.coreY}, ${c2x.toFixed(1)} ${pod.portY}, ${pod.portX} ${pod.portY}`;
    }
    const sign = pod.wing === "left" ? -1 : 1;
    const jx = pod.junctionX;
    const ly = pod.laneY;
    const dxCore = jx - pod.coreX;
    const c1x = pod.coreX + dxCore * 0.46;
    const c2x = pod.coreX + dxCore * 0.68;
    const exitX = pod.portX - sign * 18;
    const turnC1x = pod.portX - sign * 8;
    const turnC2x = pod.portX - sign * 7;
    return [
      `M ${pod.coreX} ${pod.coreY}`,
      `C ${c1x.toFixed(1)} ${pod.coreY}, ${c2x.toFixed(1)} ${ly}, ${jx} ${ly}`,
      `L ${exitX} ${ly}`,
      `C ${turnC1x} ${ly}, ${turnC2x} ${pod.portY}, ${pod.portX} ${pod.portY}`
    ].join(" ");
  }

  // Build specialized per-module SVG VFX overlay inside each 198x68 pod
  function buildPodScenarioOverlay(pod, podW, podH) {
    if (pod.vfxKind === "radar") {
      // VFX 2: Sonar Radar Sweep Cone + Expanding Ring around icon center (24, 24)
      return `
        <g class="pod-vfx-layer vfx-radar-group" pointer-events="none">
          <circle class="vfx-radar-ring" cx="24" cy="24" r="14" fill="none" />
          <g class="vfx-radar-cone" transform="translate(24, 24)">
            <path d="M 0 0 L 0 -17 A 17 17 0 0 1 14.7 -8.5 Z" fill="var(--cyan)" fill-opacity="0.34" />
          </g>
        </g>
      `;
    }
    if (pod.vfxKind === "scanline") {
      // VFX 4: Optical Laser Scanline + 4 Viewfinder Reticle Corners
      return `
        <g class="pod-vfx-layer vfx-scan-group" pointer-events="none">
          <path class="vfx-reticle" d="M 5 13 V 5 H 13 M ${podW - 13} 5 H ${podW - 5} V 13 M 5 ${podH - 13} V ${podH - 5} H 13 M ${podW - 13} ${podH - 5} H ${podW - 5} V ${podH - 13}" fill="none" />
          <line class="vfx-scan-beam" x1="6" y1="10" x2="${podW - 6}" y2="10" />
        </g>
      `;
    }
    if (pod.vfxKind === "synapse") {
      // VFX 6: AST / Git Topology Synapse Nodes pulsing on right corner
      return `
        <g class="pod-vfx-layer vfx-synapse-group" pointer-events="none" transform="translate(${podW - 38}, 34)">
          <line x1="4" y1="6" x2="14" y2="2" stroke="var(--cyan)" stroke-width="1.1" stroke-opacity="0.65" />
          <line x1="14" y1="2" x2="24" y2="8" stroke="var(--accent-2)" stroke-width="1.1" stroke-opacity="0.65" />
          <circle class="syn-dot d1" cx="4" cy="6" r="2" />
          <circle class="syn-dot d2" cx="14" cy="2" r="2.2" />
          <circle class="syn-dot d3" cx="24" cy="8" r="2" />
        </g>
      `;
    }
    if (pod.vfxKind === "crystal") {
      // VFX 11: Memory / Data Crystal Lattice Pulse
      return `
        <g class="pod-vfx-layer vfx-crystal-group" pointer-events="none" transform="translate(24, 24)">
          <polygon class="vfx-crystal-diamond" points="0,-16 16,0 0,16 -16,0" fill="none" />
        </g>
      `;
    }
    if (pod.vfxKind === "fusion") {
      // VFX 3: Sandbox Fusion Energy Ring around icon
      return `
        <g class="pod-vfx-layer vfx-fusion-group" pointer-events="none" transform="translate(24, 24)">
          <circle class="vfx-fusion-arc" cx="0" cy="0" r="16" fill="none" stroke-dasharray="14 11" />
        </g>
      `;
    }
    // VFX 1 / 5 / 7: Atomic Write Impact Ripple Ring
    return `
      <g class="pod-vfx-layer vfx-impact-group" pointer-events="none">
        <rect class="pod-impact-ring" x="-3" y="-3" width="${podW + 6}" height="${podH + 6}" rx="14" fill="none" />
      </g>
    `;
  }

  function isEnLocale() {
    try {
      return Boolean(root.ArkI18n && typeof root.ArkI18n.getLocale === "function" && root.ArkI18n.getLocale() === "en");
    } catch {
      return false;
    }
  }

  function trStage(raw) {
    const s = String(raw ?? "");
    if (!s) return "";
    if (!isEnLocale()) return s;
    try {
      return root.ArkI18n.tr(s, false);
    } catch {
      return s;
    }
  }

  // Visual-width aware SVG text truncator (CJK/fullwidth = 1.0u, ASCII/halfwidth = 0.56u)
  function fitSvgPodText(raw, maxUnits = 12.6) {
    const clean = trStage(raw).replace(/\s+/g, " ").trim();
    if (!clean) return "";
    let units = 0;
    const chars = Array.from(clean);
    for (const ch of chars) {
      units += (ch.codePointAt(0) || 0) > 0x2e7f ? 1.0 : 0.56;
    }
    if (units <= maxUnits) return clean;
    const budget = Math.max(1.2, maxUnits - 0.85);
    let acc = 0;
    let out = "";
    for (const ch of chars) {
      const w = (ch.codePointAt(0) || 0) > 0x2e7f ? 1.0 : 0.56;
      if (acc + w > budget) break;
      out += ch;
      acc += w;
    }
    if (!/[\u4e00-\u9fff]/.test(out)) {
      const sp = out.lastIndexOf(" ");
      if (sp >= Math.floor(out.length * 0.55)) {
        out = out.slice(0, sp);
      }
    }
    return `${out.trimEnd()}…`;
  }

  function setAttrIfChanged(el, name, val) {
    if (!el) return;
    const str = String(val);
    if (el.getAttribute(name) !== str) el.setAttribute(name, str);
  }

  function setTextIfChanged(el, val) {
    if (!el) return;
    const str = String(val ?? "");
    if (el.textContent !== str) el.textContent = str;
  }

  function setClampedSvgText(el, raw, maxUnits, maxPx) {
    if (!el) return "";
    const full = trStage(raw).replace(/\s+/g, " ").trim();
    const cacheKey = `${isEnLocale() ? "en" : "zh"}|${maxUnits}|${maxPx}|${full}`;
    if (el.__arkSvgKey === cacheKey) return full;
    el.__arkSvgKey = cacheKey;
    let txt = fitSvgPodText(full, maxUnits);
    if (el.textContent !== txt) el.textContent = txt;
    if (maxPx > 0 && typeof el.getComputedTextLength === "function") {
      try {
        let guard = 0;
        while (txt.length > 2 && el.getComputedTextLength() > maxPx && guard < 42) {
          const stem = txt.endsWith("…") ? txt.slice(0, -2) : txt.slice(0, -1);
          txt = `${stem.trimEnd()}…`;
          el.textContent = txt;
          guard++;
        }
      } catch {}
    }
    return full;
  }

  function fmtCompactCount(n) {
    const v = Math.max(0, Math.round(Number(n) || 0));
    if (isEnLocale()) {
      if (v >= 1000000) return `${(v / 1000000).toFixed(1).replace(/\.0$/, "")}M`;
      if (v >= 1000) return `${(v / 1000).toFixed(1).replace(/\.0$/, "")}k`;
      return String(v);
    }
    if (v >= 100000) return `${Math.round(v / 10000)}万`;
    if (v >= 10000) return `${(v / 10000).toFixed(1).replace(/\.0$/, "")}万`;
    if (v >= 1000) return `${(v / 1000).toFixed(1).replace(/\.0$/, "")}k`;
    return String(v);
  }

  // Split text cleanly across up to 3 full-width SVG detail lines inside each 224x144 pod
  function splitSvgPodLines(raw, lineUnits = 18.8, maxLines = 3) {
    const clean = trStage(raw).replace(/\s+/g, " ").trim();
    if (!clean) return ["", "", ""];
    const isLatin = !/[\u4e00-\u9fff]/.test(clean) && clean.includes(" ");
    const chars = Array.from(clean);
    const out = [];
    let idx = 0;
    for (let lineIdx = 0; lineIdx < maxLines && idx < chars.length; lineIdx++) {
      if (lineIdx === maxLines - 1) {
        out.push(fitSvgPodText(chars.slice(idx).join("").trimStart(), lineUnits));
        break;
      }
      let acc = 0;
      let buf = "";
      const startIdx = idx;
      let lastSpaceIdx = -1;
      let lastSpaceBufLen = 0;
      while (idx < chars.length) {
        const ch = chars[idx];
        const w = (ch.codePointAt(0) || 0) > 0x2e7f ? 1.0 : 0.56;
        if (acc + w > lineUnits) break;
        if (isLatin && ch === " ") {
          lastSpaceIdx = idx;
          lastSpaceBufLen = buf.length;
        }
        buf += ch;
        acc += w;
        idx++;
      }
      if (isLatin && idx < chars.length && chars[idx] !== " " && lastSpaceIdx > startIdx && lastSpaceBufLen >= Math.floor(buf.length * 0.45)) {
        buf = buf.slice(0, lastSpaceBufLen);
        idx = lastSpaceIdx + 1;
      }
      out.push(buf.trimEnd());
      while (idx < chars.length && chars[idx] === " ") idx++;
    }
    while (out.length < 3) out.push("");
    return out;
  }

  function buildInitialStageHtml() {
    const podW = 224;
    const podH = 144;
    const barMaxW = podW - 24;

    const fibers = DOMAIN_PODS.map((pod) => {
      const d = buildFiberPath(pod);
      return `
        <g class="fiber-group" data-fiber="${pod.id}" data-wing="${pod.wing}" data-flow="in" data-speed="smooth">
          <path class="fiber-track" d="${d}" pathLength="100" fill="none" />
          <path class="fiber-ambient" d="${d}" pathLength="100" fill="none" />
          <path class="fiber-comet-glow" d="${d}" pathLength="100" fill="none" />
          <path class="fiber-comet-core" d="${d}" pathLength="100" fill="none" />
          <circle class="fiber-port" cx="${pod.portX}" cy="${pod.portY}" r="3.2" />
        </g>
      `;
    }).join("");

    const pods = DOMAIN_PODS.map((pod) => {
      const [d1, d2] = splitSvgPodLines(pod.detail || pod.desc, 18.8, 2);
      const d3 = fitSvgPodText(pod.toolsHint || "", 18.8);
      return `
      <g class="pod-node" data-pod="${pod.id}" data-vfx="${pod.vfxKind}" data-flow="in" transform="translate(${pod.x}, ${pod.y})">
        <rect class="pod-halo" x="-2" y="-2" width="${podW + 4}" height="${podH + 4}" rx="14" fill="none" />
        <rect class="pod-bg" x="0" y="0" width="${podW}" height="${podH}" rx="12.5" />
        <rect class="pod-ico-box" x="11" y="11" width="32" height="32" rx="9" />
        <g transform="translate(17.5, 17.5)">
          <path class="pod-ico-path" d="${pod.iconPath}" fill="none" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
        </g>
        ${buildPodScenarioOverlay(pod, podW, podH)}
        <g clip-path="url(#arkPodTitleClip)">
          <text class="pod-title" x="50" y="19" dominant-baseline="central">${esc(fitSvgPodText(pod.label, 8.2))}</text>
        </g>
        <g clip-path="url(#arkPodStateClip)">
          <text class="pod-state num" data-pod-state="${pod.id}" x="${podW - 11}" y="19" text-anchor="end" dominant-baseline="central">待命</text>
        </g>
        <g clip-path="url(#arkPodSubClip)">
          <text class="pod-sub num" data-pod-sub="${pod.id}" x="50" y="36.5" dominant-baseline="central">${esc(fitSvgPodText(pod.desc, 16.0))}</text>
        </g>
        <rect class="pod-detail-bg" x="10" y="50" width="${podW - 20}" height="74" rx="7.5" />
        <g clip-path="url(#arkPodMetaClip)">
          <text class="pod-meta num" data-pod-meta="${pod.id}" x="17" y="65" dominant-baseline="central">${esc(d1)}</text>
          <text class="pod-meta pod-meta-2 num" data-pod-meta2="${pod.id}" x="17" y="85" dominant-baseline="central">${esc(d2)}</text>
          <text class="pod-meta pod-meta-3 num" data-pod-meta3="${pod.id}" x="17" y="106" dominant-baseline="central">${esc(d3)}</text>
        </g>
        <rect x="12" y="${podH - 11}" width="${barMaxW}" height="3.8" rx="1.9" fill="var(--bar-track)" />
        <rect class="pod-bar-fill" data-pod-bar="${pod.id}" x="12" y="${podH - 11}" width="0" height="3.8" rx="1.9" data-maxw="${barMaxW}" />
      </g>
    `;
    }).join("");

    // Hexagon points for r=54 Privacy Shield Forcefield (VFX 5)
    const hexPts = "0,-54 46.8,-27 46.8,27 0,54 -46.8,27 -46.8,-27";
    const hexOuterPts = "0,-66 57.2,-33 57.2,33 0,66 -57.2,33 -57.2,-33";

    return `
      <div class="live-stage is-idle" id="arkLiveStageRoot" data-tunnel="local" data-combo="normal" data-shield="off" data-fusion="off">
        <div class="stage-top">
          <div class="stage-status">
            <span class="pulse-dot ok" id="stagePulseDot"></span>
            <span class="stage-headline" id="stageHeadline">连接正常 · 随时响应调用</span>
            <span class="stage-timer mono num hidden" id="stageTimerChip">0ms</span>
          </div>
          <div class="stage-actions">
            <span class="stage-tag" id="stageTunnelTag">本机直连已就绪</span>
            <span class="stage-tag subtle num" id="stageActiveDomainTag">12 项能力在线</span>
          </div>
        </div>

        <div class="optical-wrap">
          <svg class="optical-svg" viewBox="0 0 1200 492" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
            <defs>
              <pattern id="arkDotPattern" width="20" height="20" patternUnits="userSpaceOnUse">
                <circle cx="2" cy="2" r="1" fill="var(--stage-dot)" />
              </pattern>
              <radialGradient id="arkReactorHalo" cx="50%" cy="50%" r="50%">
                <stop offset="0%" stop-color="#7E6DF2" stop-opacity="0.32" />
                <stop offset="34%" stop-color="#F26D76" stop-opacity="0.18" />
                <stop offset="66%" stop-color="#2EC1BC" stop-opacity="0.10" />
                <stop offset="100%" stop-color="#2EC1BC" stop-opacity="0" />
              </radialGradient>
              <linearGradient id="arkPrismRing" x1="-64" y1="-64" x2="64" y2="64" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stop-color="#7E6DF2" />
                <stop offset="25%" stop-color="#B56CE0" />
                <stop offset="50%" stop-color="#F26D76" />
                <stop offset="75%" stop-color="#F6A254" />
                <stop offset="100%" stop-color="#2EC1BC" />
              </linearGradient>
              <linearGradient id="arkPrismRingRev" x1="56" y1="-56" x2="-56" y2="56" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stop-color="#2EC1BC" />
                <stop offset="35%" stop-color="#41B0E6" />
                <stop offset="70%" stop-color="#7E6DF2" />
                <stop offset="100%" stop-color="#F26D76" />
              </linearGradient>
              <linearGradient id="arkStageLogoLeft" x1="26" y1="212" x2="180" y2="48" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stop-color="#7E6DF2" />
                <stop offset="28%" stop-color="#B56CE0" />
                <stop offset="52%" stop-color="#F26D76" />
                <stop offset="76%" stop-color="#F6A254" />
                <stop offset="100%" stop-color="#4EC88C" />
              </linearGradient>
              <linearGradient id="arkStageLogoRight" x1="84" y1="212" x2="230" y2="48" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stop-color="#5D84F6" />
                <stop offset="30%" stop-color="#DF6A8A" />
                <stop offset="54%" stop-color="#F69558" />
                <stop offset="76%" stop-color="#ECC94B" />
                <stop offset="100%" stop-color="#2EC1BC" />
              </linearGradient>
              <linearGradient id="arkStageLogoUp" x1="42" y1="184" x2="214" y2="184" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stop-color="#7B70EE" />
                <stop offset="30%" stop-color="#9E82E2" />
                <stop offset="54%" stop-color="#D2BC96" />
                <stop offset="78%" stop-color="#58C88E" />
                <stop offset="100%" stop-color="#2EC1BC" />
              </linearGradient>
              <linearGradient id="arkStageLogoLow" x1="80" y1="204" x2="176" y2="204" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stop-color="#5D84F6" />
                <stop offset="50%" stop-color="#41B0E6" />
                <stop offset="100%" stop-color="#2EC1BC" />
              </linearGradient>
              <linearGradient id="arkStageLogoCore" x1="26" y1="212" x2="230" y2="48" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stop-color="#E4DCFF" stop-opacity="0.78" />
                <stop offset="36%" stop-color="#FFD8DF" stop-opacity="0.78" />
                <stop offset="68%" stop-color="#FFF2CC" stop-opacity="0.78" />
                <stop offset="100%" stop-color="#CCFBF4" stop-opacity="0.78" />
              </linearGradient>
              <linearGradient id="arkFiberPrismLeft" x1="536" y1="246" x2="8" y2="246" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stop-color="#7E6DF2" />
                <stop offset="26%" stop-color="#B56CE0" />
                <stop offset="52%" stop-color="#F26D76" />
                <stop offset="76%" stop-color="#F6A254" />
                <stop offset="100%" stop-color="#2EC1BC" />
              </linearGradient>
              <linearGradient id="arkFiberPrismRight" x1="664" y1="246" x2="1192" y2="246" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stop-color="#7E6DF2" />
                <stop offset="26%" stop-color="#B56CE0" />
                <stop offset="52%" stop-color="#F26D76" />
                <stop offset="76%" stop-color="#F6A254" />
                <stop offset="100%" stop-color="#2EC1BC" />
              </linearGradient>
              <linearGradient id="arkPodPrismStroke" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stop-color="#7E6DF2" />
                <stop offset="34%" stop-color="#F26D76" />
                <stop offset="68%" stop-color="#F6A254" />
                <stop offset="100%" stop-color="#2EC1BC" />
              </linearGradient>
              <linearGradient id="arkCometGradLeft" x1="536" y1="246" x2="8" y2="246" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stop-color="#7E6DF2" />
                <stop offset="28%" stop-color="#5D84F6" />
                <stop offset="56%" stop-color="#B56CE0" />
                <stop offset="80%" stop-color="#2EC1BC" />
                <stop offset="100%" stop-color="#4EC88C" />
              </linearGradient>
              <linearGradient id="arkCometGradRight" x1="664" y1="246" x2="1192" y2="246" gradientUnits="userSpaceOnUse">
                <stop offset="0%" stop-color="#7E6DF2" />
                <stop offset="28%" stop-color="#5D84F6" />
                <stop offset="56%" stop-color="#B56CE0" />
                <stop offset="80%" stop-color="#2EC1BC" />
                <stop offset="100%" stop-color="#4EC88C" />
              </linearGradient>
              <linearGradient id="arkWriteAmberGrad" x1="0%" y1="0%" x2="100%" y2="0%">
                <stop offset="0%" stop-color="#F26D76" />
                <stop offset="36%" stop-color="#F6A254" />
                <stop offset="70%" stop-color="#ECC94B" />
                <stop offset="100%" stop-color="#B56CE0" />
              </linearGradient>
              <clipPath id="arkPodTitleClip" clipPathUnits="userSpaceOnUse">
                <rect x="49" y="6" width="102" height="24" />
              </clipPath>
              <clipPath id="arkPodStateClip" clipPathUnits="userSpaceOnUse">
                <rect x="152" y="6" width="63" height="24" />
              </clipPath>
              <clipPath id="arkPodSubClip" clipPathUnits="userSpaceOnUse">
                <rect x="49" y="26" width="166" height="21" />
              </clipPath>
              <clipPath id="arkPodMetaClip" clipPathUnits="userSpaceOnUse">
                <rect x="14" y="51" width="196" height="71" />
              </clipPath>
            </defs>

            <rect x="4" y="4" width="1192" height="484" rx="12" fill="url(#arkDotPattern)" />

            ${fibers}
            ${pods}

            <!-- Central ArkBridge Symmetrical Energy Reactor + 12-Scenario VFX Core (600, 246) -->
            <g transform="translate(600, 246)">
              <circle cx="0" cy="0" r="118" fill="url(#arkReactorHalo)" />

              <!-- VFX 12: Tunnel Edge Heartbeat Base Ring -->
              <circle class="reactor-tunnel-ring" id="arkTunnelRing" cx="0" cy="0" r="82" fill="none" stroke-dasharray="10 8" />

              <!-- VFX 9: High-Combo Harmonic Resonance Ring -->
              <circle class="reactor-combo-ring" id="arkComboRing" cx="0" cy="0" r="77" fill="none" />

              <circle class="reactor-dial" cx="0" cy="0" r="72" fill="none" stroke="var(--track-stroke)" stroke-width="2" stroke-dasharray="1.6 6.4" />
              <circle class="reactor-arc-outer" cx="0" cy="0" r="61" fill="none" stroke="url(#arkPrismRing)" stroke-opacity="0.62" stroke-width="1.9" stroke-linecap="round" stroke-dasharray="48 68 24 52" />

              <!-- VFX 3: Sandbox Dual-Helix Fusion Arcs (lights up on exec_run / code_mode) -->
              <g class="reactor-fusion-coil" id="arkFusionCoil">
                <circle cx="0" cy="0" r="56" fill="none" stroke="url(#arkWriteAmberGrad)" stroke-width="2.1" stroke-linecap="round" stroke-dasharray="22 36 14 36" />
              </g>

              <!-- VFX 5: Hexagonal SecretShield Privacy Forcefield -->
              <g class="reactor-hex-shield" id="arkHexShield">
                <polygon class="hex-inner" points="${hexPts}" fill="none" />
                <polygon class="hex-outer" points="${hexOuterPts}" fill="none" />
              </g>

              <!-- VFX 7: Multi-Agent / Concurrent Orbiting Sub-Satellites -->
              <g class="reactor-orbit-group" id="arkOrbitSatellites" data-sat-count="0">
                <circle class="orbit-track" cx="0" cy="0" r="66" fill="none" />
                <g class="orbit-rotator r1"><circle class="orbit-sat s1" cx="0" cy="-66" r="3.1" /></g>
                <g class="orbit-rotator r2"><circle class="orbit-sat s2" cx="66" cy="0" r="2.8" /></g>
                <g class="orbit-rotator r3"><circle class="orbit-sat s3" cx="0" cy="66" r="2.8" /></g>
                <g class="orbit-rotator r4"><circle class="orbit-sat s4" cx="-66" cy="0" r="2.6" /></g>
              </g>

              <circle class="reactor-arc-inner" cx="0" cy="0" r="47" fill="none" stroke="url(#arkPrismRingRev)" stroke-opacity="0.54" stroke-width="1.5" stroke-linecap="round" stroke-dasharray="26 51" />
              <circle class="reactor-sonar" cx="0" cy="0" r="38" fill="none" stroke="url(#arkPrismRing)" stroke-width="1.6" />
              <circle class="reactor-sonar s2" cx="0" cy="0" r="38" fill="none" stroke="url(#arkPrismRingRev)" stroke-width="1.25" />

              <circle class="reactor-core-bg" cx="0" cy="0" r="37" fill="var(--node-fill)" stroke="url(#arkPrismRing)" stroke-width="2.2" />
              <circle cx="0" cy="0" r="30" fill="none" stroke="url(#arkPrismRingRev)" stroke-opacity="0.28" stroke-width="1" />
              <g class="reactor-logo">
                <g transform="translate(-23, -24) scale(0.18)" fill="none" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M 86 210 L 30 210 C 48 164 74 92 96 54 C 104 40 122 40 130 54 C 146 84 162 148 170 210 L 226 210" stroke="url(#arkStageLogoLeft)" stroke-width="21" />
                  <path d="M 226 210 C 208 164 182 92 160 54 C 152 40 134 40 126 54 C 110 84 94 148 86 210" stroke="url(#arkStageLogoRight)" stroke-width="21" />
                  <path d="M 42 184 Q 128 110 214 184" stroke="url(#arkStageLogoUp)" stroke-width="18" />
                  <path d="M 82 204 Q 128 144 174 204" stroke="url(#arkStageLogoLow)" stroke-width="18" />
                  <path d="M 86 210 L 30 210 C 48 164 74 92 96 54 C 104 40 122 40 130 54 C 146 84 162 148 170 210 L 226 210" stroke="url(#arkStageLogoCore)" stroke-width="7" />
                  <path d="M 226 210 C 208 164 182 92 160 54 C 152 40 134 40 126 54 C 110 84 94 148 86 210" stroke="url(#arkStageLogoCore)" stroke-width="7" />
                  <path d="M 42 184 Q 128 110 214 184" stroke="url(#arkStageLogoCore)" stroke-width="6" />
                  <path d="M 82 204 Q 128 144 174 204" stroke="url(#arkStageLogoCore)" stroke-width="6" />
                </g>
              </g>

              <text x="0" y="106" text-anchor="middle" fill="var(--fg)" font-size="14" font-weight="700">ArkBridge</text>
              <text id="stageCenterSub" class="num" x="0" y="126" text-anchor="middle" fill="var(--muted)" font-size="11.5">12 项能力待命中</text>
            </g>
          </svg>
        </div>
      </div>
    `;
  }

  // Persistent in-place DOM update: zero SVG recreation, 60fps uninterrupted animations across all 12 scenario VFX!
  function mountOrUpdateStage(hostEl, {
    tunnelOnline = false,
    tunnelState = "local",
    tunnelLabel = "本机高速直连已就绪",
    rangeShort = "今日",
    activeModuleCount = 12,
    totalModuleCount = 12,
    disabledModules = [],
    activeItem = null,
    activeItems = null,
    echoItem = null,
    echoItems = null,
    lastItem = null,
    inFlightCount = 0,
    comboCount = 0,
    shieldActive = false,
    domainStats = {},
    totalCalls = 0,
    okPct = 100,
    fmtMs = (v) => `${Math.round(v || 0)}ms`
  } = {}) {
    if (!hostEl) return;
    if (!hostEl.querySelector("#arkLiveStageRoot")) {
      hostEl.innerHTML = buildInitialStageHtml();
    }

    const stageRoot = hostEl.querySelector("#arkLiveStageRoot");
    const dotEl = hostEl.querySelector("#stagePulseDot");
    const headEl = hostEl.querySelector("#stageHeadline");
    const timerEl = hostEl.querySelector("#stageTimerChip");
    const tunEl = hostEl.querySelector("#stageTunnelTag");
    const domTagEl = hostEl.querySelector("#stageActiveDomainTag");
    const centerSubEl = hostEl.querySelector("#stageCenterSub");
    const orbitGroup = hostEl.querySelector("#arkOrbitSatellites");

    const disabledSet = new Set(Array.isArray(disabledModules) ? disabledModules : []);
    const busyList = Array.isArray(activeItems) && activeItems.length > 0
      ? activeItems
      : (activeItem ? [activeItem] : []);
    const echoList = Array.isArray(echoItems) && echoItems.length > 0
      ? echoItems
      : (echoItem ? [echoItem] : []);
    const busyByDomain = new Map();
    for (const it of busyList) {
      if (it && it.domain && !busyByDomain.has(it.domain)) busyByDomain.set(it.domain, it);
    }
    const echoByDomain = new Map();
    for (const it of echoList) {
      if (it && it.domain && !echoByDomain.has(it.domain)) echoByDomain.set(it.domain, it);
    }

    const isBusy = busyByDomain.size > 0;
    const isEcho = !isBusy && echoByDomain.size > 0;
    const primaryBusy = busyList[0] || activeItem || null;
    const primaryEcho = echoList[echoList.length - 1] || echoItem || null;
    const echoOk = primaryEcho ? primaryEcho.ok !== false : true;
    const focusItem = isBusy ? primaryBusy : (isEcho ? primaryEcho : null);
    const focusDomain = focusItem ? focusItem.domain : "";
    const focusTool = focusItem ? (focusItem.toolName || "") : "";
    const focusFlow = focusItem?.flow || classifyFlowDirection(focusTool);
    const focusSpeed = focusItem?.speedTier || "smooth";
    const shieldTriggered = Boolean(
      shieldActive ||
      busyList.some((x) => x?.redactedCount > 0 || x?.domain === "security") ||
      echoList.some((x) => x?.redactedCount > 0 || x?.domain === "security")
    );
    const fusionTriggered = Boolean(busyByDomain.has("exec"));
    const highCombo = comboCount >= 3 || busyByDomain.size >= 2;

    let stageClass = "live-stage is-idle";
    let accentColor = "var(--accent)";
    if (isBusy) {
      stageClass = "live-stage is-busy";
      accentColor = focusFlow === "out" ? "var(--amber)" : "var(--cyan)";
    } else if (isEcho) {
      stageClass = echoOk ? "live-stage is-echo" : "live-stage is-err";
      if (!echoOk) accentColor = "var(--red)";
      else if (shieldTriggered) accentColor = "#a855f7";
      else if (focusFlow === "out") accentColor = "var(--amber)";
      else if (focusSpeed === "ultra") accentColor = "var(--cyan)";
      else accentColor = "var(--green)";
    }
    if (stageRoot.className !== stageClass) stageRoot.className = stageClass;
    if (stageRoot.__arkAccent !== accentColor) {
      stageRoot.__arkAccent = accentColor;
      stageRoot.style.setProperty("--stage-accent", accentColor);
    }
    setAttrIfChanged(stageRoot, "data-tunnel", tunnelOnline ? "online" : (tunnelState === "connecting" ? "connecting" : "local"));
    setAttrIfChanged(stageRoot, "data-combo", highCombo ? "high" : "normal");
    setAttrIfChanged(stageRoot, "data-shield", shieldTriggered ? "on" : "off");
    setAttrIfChanged(stageRoot, "data-fusion", fusionTriggered ? "on" : "off");
    setAttrIfChanged(stageRoot, "data-active-domains", String(busyByDomain.size));

    const satCount = Math.min(4, Math.max(
      inFlightCount,
      busyByDomain.size,
      (busyByDomain.has("agents") || echoByDomain.has("agents")) ? 2 : 0,
      highCombo && (isBusy || isEcho) ? Math.min(3, Math.floor(comboCount / 2)) : 0
    ));
    if (orbitGroup) {
      setAttrIfChanged(orbitGroup, "data-sat-count", String(satCount));
    }

    const nextDotClass = `pulse-dot ${isBusy ? "busy" : (isEcho && !echoOk ? "err" : "ok")}`;
    if (dotEl.className !== nextDotClass) dotEl.className = nextDotClass;

    if (isBusy) {
      if (busyByDomain.size > 1) {
        const totalActiveTasks = Math.max(inFlightCount, busyByDomain.size);
        const busyNames = Array.from(busyByDomain.keys()).map((d) => trStage(DOMAIN_SHORT_MAP[d] || "本地能力"));
        setTextIfChanged(headEl, trStage(`并行执行中：${busyByDomain.size} 项能力 · ${totalActiveTasks} 个任务`));
        timerEl.classList.remove("hidden");
        setAttrIfChanged(timerEl, "data-stage-started", String(primaryBusy.startedMs || Date.now()));
        setTextIfChanged(timerEl, primaryBusy.elapsedText || "0ms");
        setTextIfChanged(centerSubEl, trStage(`${busyNames.slice(0, 2).join(" / ")} 等 ${busyByDomain.size} 项并发运行`));
      } else {
        setTextIfChanged(headEl, trStage(`正在执行：${primaryBusy.labelZh}`));
        timerEl.classList.remove("hidden");
        setAttrIfChanged(timerEl, "data-stage-started", String(primaryBusy.startedMs || Date.now()));
        setTextIfChanged(timerEl, primaryBusy.elapsedText || "0ms");
        setTextIfChanged(centerSubEl, trStage(`${DOMAIN_SHORT_MAP[focusDomain] || "本地能力"} · ${focusFlow === "out" ? "正在写入变更" : "正在读取数据"}`));
      }
    } else if (isEcho) {
      setTextIfChanged(headEl, trStage(`${echoOk ? "刚刚完成" : "调用未通过"}：${primaryEcho.labelZh}（耗时 ${primaryEcho.durationText}）`));
      timerEl.classList.add("hidden");
      if (timerEl.hasAttribute("data-stage-started")) timerEl.removeAttribute("data-stage-started");
      setTextIfChanged(centerSubEl, trStage(`${rangeShort}已调用 ${totalCalls} 次 · 成功率 ${okPct}%`));
    } else {
      if (lastItem && lastItem.labelZh) {
        const lastPrefix = lastItem.ok === false ? "最新未通过" : "最新完成";
        setTextIfChanged(headEl, trStage(`${lastPrefix}：${lastItem.labelZh}（耗时 ${lastItem.durationText || "0ms"}）`));
      } else {
        setTextIfChanged(headEl, trStage(totalCalls > 0
          ? `连接正常 · ${rangeShort}已响应 ${totalCalls} 次调用`
          : "连接正常 · 随时响应调用"));
      }
      timerEl.classList.add("hidden");
      if (timerEl.hasAttribute("data-stage-started")) timerEl.removeAttribute("data-stage-started");
      setTextIfChanged(centerSubEl, trStage(totalCalls > 0
        ? `${rangeShort} ${totalCalls} 次调用 · 成功率 ${okPct}%`
        : "12 项能力待命中"));
    }

    setTextIfChanged(tunEl, trStage(tunnelLabel));
    const nextTunColor = tunnelOnline ? "var(--green)" : "var(--fg-2)";
    if (tunEl.style.color !== nextTunColor) tunEl.style.color = nextTunColor;
    const activeDomCount = DOMAIN_PODS.filter((p) => (Number(domainStats?.[p.id]?.calls) || 0) > 0).length;
    setTextIfChanged(domTagEl, trStage(activeDomCount > 0
      ? `${rangeShort}已使用 ${activeDomCount}/${totalModuleCount} 项`
      : (activeModuleCount < totalModuleCount ? `已开启 ${activeModuleCount}/${totalModuleCount} 项` : `${totalModuleCount} 项能力在线`)));

    let maxCalls = 1;
    let sumDomainCalls = 0;
    for (const pod of DOMAIN_PODS) {
      const c = Number(domainStats?.[pod.id]?.calls) || 0;
      sumDomainCalls += c;
      if (c > maxCalls) maxCalls = c;
    }
    const shareBase = Math.max(1, totalCalls || sumDomainCalls);
    const isEn = isEnLocale();
    const metaUnits = isEn ? 21.5 : 18.8;
    const subUnits = isEn ? 18.5 : 16.0;

    for (const pod of DOMAIN_PODS) {
      const st = domainStats?.[pod.id] || { calls: 0, errCount: 0, avgMs: 0, lastMs: 0 };
      const calls = Number(st.calls) || 0;
      const errCount = Number(st.errCount) || 0;
      const isOff = disabledSet.has(pod.id);
      const podBusy = !isOff ? (busyByDomain.get(pod.id) || null) : null;
      const podEcho = (!isOff && !podBusy) ? (echoByDomain.get(pod.id) || null) : null;
      const isPodBusy = Boolean(podBusy);
      const isPodEcho = Boolean(podEcho);
      const podEchoOk = podEcho ? podEcho.ok !== false : true;
      const podFlow = podBusy?.flow || podEcho?.flow || "in";
      const podSpeed = podBusy?.speedTier || podEcho?.speedTier || "smooth";

      let mode = "idle";
      if (isOff) mode = "off";
      else if (isPodBusy) mode = "busy";
      else if (isPodEcho) mode = podEchoOk ? "echo" : "err";
      else if (calls > 0) mode = "warm";

      const podEl = hostEl.querySelector(`[data-pod="${pod.id}"]`);
      const fiberEl = hostEl.querySelector(`[data-fiber="${pod.id}"]`);
      const titleEl = podEl ? podEl.querySelector(".pod-title") : null;
      const stateEl = hostEl.querySelector(`[data-pod-state="${pod.id}"]`);
      const subEl = hostEl.querySelector(`[data-pod-sub="${pod.id}"]`);
      const metaEl = hostEl.querySelector(`[data-pod-meta="${pod.id}"]`);
      const meta2El = hostEl.querySelector(`[data-pod-meta2="${pod.id}"]`);
      const meta3El = hostEl.querySelector(`[data-pod-meta3="${pod.id}"]`);
      const barEl = hostEl.querySelector(`[data-pod-bar="${pod.id}"]`);

      if (podEl) {
        setAttrIfChanged(podEl, "data-mode", mode);
        setAttrIfChanged(podEl, "data-flow", (isPodBusy || isPodEcho) ? podFlow : "in");
      }
      if (fiberEl) {
        setAttrIfChanged(fiberEl, "data-mode", mode);
        setAttrIfChanged(fiberEl, "data-flow", (isPodBusy || isPodEcho) ? podFlow : "in");
        setAttrIfChanged(fiberEl, "data-speed", (isPodBusy || isPodEcho) ? podSpeed : "smooth");
      }

      if (titleEl) {
        setClampedSvgText(titleEl, pod.label, isEn ? 10.5 : 8.2, 100);
      }

      if (stateEl) {
        let rawState = "待命";
        if (isOff) {
          rawState = "已停用";
        } else if (isPodBusy) {
          rawState = (podBusy.count || 1) > 1
            ? `${podBusy.count} 并发`
            : (podFlow === "out" ? "写入中" : "读取中");
        } else if (isPodEcho) {
          rawState = podEchoOk ? `${fmtCompactCount(calls)} 次` : "异常";
        } else if (calls > 0) {
          rawState = `${fmtCompactCount(calls)} 次`;
        }
        setClampedSvgText(stateEl, rawState, isEn ? 7.2 : 5.8, 61);
      }

      if (subEl) {
        let rawSub = pod.desc;
        if (isOff) {
          rawSub = "已在能力库暂停该模块";
        } else if (calls > 0) {
          const sharePct = Math.max(1, Math.min(100, Math.round((calls / shareBase) * 100)));
          const msText = st.avgMs > 0 ? `均 ${fmtMs(st.avgMs)}` : `近 ${fmtMs(st.lastMs)}`;
          const okText = errCount > 0 ? `异常 ${fmtCompactCount(errCount)}` : "零异常";
          rawSub = `占比 ${sharePct}% · ${msText} · ${okText}`;
        }
        setClampedSvgText(subEl, rawSub, subUnits, 163);
      }

      if (metaEl) {
        let line1 = "";
        let line2 = "";
        let line3 = "";
        let fullMeta = trStage(pod.detail || pod.desc);
        if (isOff) {
          line1 = "模块当前处于停用状态";
          line2 = "可在顶部能力库随时重新开启";
          line3 = pod.toolsHint || "";
          fullMeta = `${trStage(line1)} · ${trStage(line2)}`;
        } else if (isPodBusy) {
          fullMeta = trStage(podBusy.labelZh);
          [line1, line2, line3] = splitSvgPodLines(fullMeta, metaUnits, 3);
          if (!line3) {
            const statusTail = (podBusy.count || 1) > 1
              ? `${podBusy.count} 路并发 · 已耗时 ${podBusy.elapsedText || "0ms"}`
              : `${podFlow === "out" ? "正在本机写入变更" : "正在本机读取数据"} · 已耗时 ${podBusy.elapsedText || "0ms"}`;
            if (!line2) line2 = statusTail;
            else line3 = statusTail;
          }
        } else if (isPodEcho) {
          fullMeta = `${trStage(podEcho.labelZh)} · ${podEcho.durationText}`;
          [line1, line2] = splitSvgPodLines(podEcho.labelZh, metaUnits, 2);
          line3 = `${podEchoOk ? "刚刚执行完成" : "调用未通过"} · 耗时 ${podEcho.durationText}`;
        } else {
          [line1, line2] = splitSvgPodLines(pod.detail || pod.desc, metaUnits, 2);
          if (lastItem && lastItem.domain === pod.id && lastItem.shortIntent) {
            line3 = `最近：${lastItem.shortIntent} · ${lastItem.durationText || "0ms"}`;
          } else {
            line3 = pod.toolsHint || "";
          }
        }
        setClampedSvgText(metaEl, line1, metaUnits, 192);
        if (meta2El) setClampedSvgText(meta2El, line2, metaUnits, 192);
        if (meta3El) setClampedSvgText(meta3El, line3, metaUnits, 192);
        if (podEl) setAttrIfChanged(podEl, "data-full-meta", fullMeta);
      }

      if (barEl) {
        const maxW = Number(barEl.getAttribute("data-maxw")) || 174;
        const ratio = isOff ? 0 : (isPodBusy ? 1 : (calls > 0 ? Math.max(0.12, calls / maxCalls) : 0));
        setAttrIfChanged(barEl, "width", (maxW * ratio).toFixed(1));
      }
    }
  }

  // Ranked Per-Tool Call Leaderboard (Structured sleek row pills, proportional 6px bars)
  function renderToolCallRanking(tools = [], {
    totalCalls = 0,
    emptyText = "当前统计周期内暂无工具调用记录",
    friendlyToolName = (n) => n,
    fmtMs = (v) => `${Math.round(v || 0)}ms`
  } = {}) {
    const list = Array.isArray(tools) ? tools.filter((t) => (Number(t?.calls) || 0) > 0).slice(0, 10) : [];
    if (!list.length) {
      return `<div class="rank-empty">${esc(emptyText)}</div>`;
    }
    const maxCalls = Math.max(1, ...list.map((t) => Number(t.calls) || 0));
    const sumList = list.reduce((s, t) => s + (Number(t.calls) || 0), 0);
    const denom = Math.max(1, totalCalls || sumList);

    return `<div class="tool-rank-list">${list.map((item, idx) => {
      const calls = Number(item.calls) || 0;
      const err = Number(item.errCount) || 0;
      const avgMs = Number(item.avgMs) || 0;
      const sharePct = Math.max(1, Math.min(100, Math.round((calls / denom) * 100)));
      const barPct = Math.max(7, Math.round((calls / maxCalls) * 100));
      const zh = friendlyToolName(item.tool);
      const domId = item.domain || classifyDomain(item.tool);
      const domZh = DOMAIN_SHORT_MAP[domId] || DOMAIN_TITLE_MAP[domId] || "内置能力";
      const barTone = err > 0 && err / calls > 0.25 ? "warn" : (idx === 0 ? "top" : "norm");

      return `
        <div class="rank-row" title="${esc(zh)} (${esc(domZh)})：调用 ${calls} 次 · 占比 ${sharePct}% · 平均耗时 ${fmtMs(avgMs)}${err > 0 ? ` · 异常 ${err} 次` : ""}">
          <span class="rank-idx num ${idx < 3 ? "hot" : ""}">${idx + 1}</span>
          <div class="rank-main">
            <div class="rank-top">
              <div class="rank-name-wrap">
                <span class="rank-name">${esc(zh)}</span>
                <span class="rank-dom">${esc(domZh)}</span>
              </div>
              <span class="rank-stats num"><b>${calls} 次</b> · ${sharePct}% · 均 ${esc(fmtMs(avgMs))}</span>
            </div>
            <div class="rank-track">
              <div class="rank-fill ${barTone}" style="width:${barPct}%"></div>
            </div>
          </div>
        </div>
      `;
    }).join("")}</div>`;
  }

  // Fritsch-Carlson Monotone Cubic Hermite Spline (zero baseline overshoot!)
  function buildMonotoneCubicPath(pts) {
    const n = pts.length;
    if (n === 0) return "";
    if (n === 1) return `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
    if (n === 2) return `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)} L ${pts[1].x.toFixed(1)} ${pts[1].y.toFixed(1)}`;

    const dx = [];
    const dy = [];
    const m = [];
    for (let i = 0; i < n - 1; i++) {
      const h = Math.max(0.001, pts[i + 1].x - pts[i].x);
      dx.push(h);
      dy.push(pts[i + 1].y - pts[i].y);
      m.push(dy[i] / h);
    }

    const tangents = [m[0]];
    for (let i = 1; i < n - 1; i++) {
      if (m[i - 1] * m[i] <= 0) {
        tangents.push(0);
      } else {
        tangents.push((m[i - 1] + m[i]) / 2);
      }
    }
    tangents.push(m[n - 2]);

    for (let i = 0; i < n - 1; i++) {
      if (m[i] === 0) {
        tangents[i] = 0;
        tangents[i + 1] = 0;
      } else {
        const a = tangents[i] / m[i];
        const b = tangents[i + 1] / m[i];
        const s = a * a + b * b;
        if (s > 9) {
          const tau = 3 / Math.sqrt(s);
          tangents[i] = tau * a * m[i];
          tangents[i + 1] = tau * b * m[i];
        }
      }
    }

    let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
    for (let i = 0; i < n - 1; i++) {
      const h = dx[i] / 3;
      const cp1x = pts[i].x + h;
      const cp1y = pts[i].y + tangents[i] * h;
      const cp2x = pts[i + 1].x - h;
      const cp2y = pts[i + 1].y - tangents[i + 1] * h;
      d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${pts[i + 1].x.toFixed(1)} ${pts[i + 1].y.toFixed(1)}`;
    }
    return d;
  }

  // ==================== HIGH-CLARITY 1:1 NATIVE-PIXEL CHART ENGINE ====================
  // 1) Volume Equalizer Column + Trend Spline Chart ("volume" mode — 调用频次走势)
  // 2) 3-Zone Perceptual Non-Linear Speed Spectrum & Multi-Color Capsule Chart ("latency" mode — 响应耗时走势)

  function buildXAxisTicks(series, pts, W, H) {
    const n = series.length;
    const tickCount = W >= 620 && n >= 10 ? 7 : (W >= 380 && n >= 8 ? 5 : Math.min(n, 3));
    if (tickCount <= 1) {
      const lbl = series[0]?.label || "";
      return lbl
        ? `<text x="${pts[0].x.toFixed(1)}" y="${H - 5}" text-anchor="middle" fill="var(--muted)" font-size="10.2" class="mono num">${esc(lbl)}</text>`
        : "";
    }
    const tickIndices = [];
    for (let t = 0; t < tickCount; t++) {
      const idx = Math.round((t / (tickCount - 1)) * (n - 1));
      if (!tickIndices.includes(idx)) tickIndices.push(idx);
    }
    return tickIndices.map((idx, pos) => {
      const lbl = series[idx]?.label || "";
      if (!lbl) return "";
      const p = pts[idx];
      const anchor = pos === 0 ? "start" : (pos === tickIndices.length - 1 ? "end" : "middle");
      const tone = pos === tickIndices.length - 1 ? "var(--fg-2)" : "var(--muted)";
      return `<text x="${p.x.toFixed(1)}" y="${H - 5}" text-anchor="${anchor}" fill="${tone}" font-size="10.2" class="mono num">${esc(lbl)}</text>`;
    }).join("");
  }

  function renderVolumeColumnChart(normalized, {
    W,
    H,
    color = "var(--accent)",
    gradId = "arkVolGrad",
    emptyText = "等待产生工具调用记录",
    formatVal = (v) => `${Math.round(v)}次`
  }) {
    const padL = 12;
    const padR = 48;
    const padT = 20;
    const padB = 22;
    const plotW = Math.max(120, W - padL - padR);
    const plotH = Math.max(64, H - padT - padB);
    const baseY = padT + plotH;
    const midY = padT + plotH / 2;

    const grid =
      `<line x1="${padL}" y1="${padT}" x2="${W - padR}" y2="${padT}" stroke="var(--line-2)" stroke-dasharray="3 3" />` +
      `<line x1="${padL}" y1="${midY.toFixed(1)}" x2="${W - padR}" y2="${midY.toFixed(1)}" stroke="var(--line-2)" stroke-dasharray="3 3" />` +
      `<line x1="${padL}" y1="${baseY}" x2="${W - padR}" y2="${baseY}" stroke="var(--line)" />`;

    const hasNonZero = normalized.some((d) => d.value > 0);
    if (!normalized.length || !hasNonZero) {
      return {
        html: `<div class="chart-body"><svg class="wide-chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">${grid}` +
          `<text x="${(padL + plotW / 2).toFixed(1)}" y="${(midY + 4).toFixed(1)}" text-anchor="middle" fill="var(--muted)" font-size="12">${esc(emptyText)}</text></svg></div>`,
        points: [],
        viewW: W,
        viewH: H
      };
    }

    const series = normalized.length === 1 ? [normalized[0], normalized[0]] : normalized;
    const rawMax = Math.max(...series.map((d) => d.value));
    const maxVal = Math.max(1, rawMax * 1.14);
    const n = series.length;
    const slotPitch = plotW / Math.max(1, n);
    const barW = Math.max(6, Math.min(22, slotPitch * 0.62));

    const pts = series.map((d, idx) => {
      const x = n === 1 ? padL + plotW / 2 : padL + slotPitch * (idx + 0.5);
      const ratio = d.value > 0 ? Math.max(0.09, d.value / maxVal) : 0;
      const y = baseY - ratio * plotH;
      return {
        idx,
        x,
        y,
        value: d.value,
        label: d.label,
        meta: d.meta,
        formatted: formatVal(d.value),
        toneColor: d.value >= rawMax * 0.75 ? "#818cf8" : color
      };
    });

    // Structured equalizer background slot tracks + bold luminous active columns
    const columnsSvg = pts.map((p) => {
      const bx = p.x - barW / 2;
      const trackRect = `<rect x="${bx.toFixed(1)}" y="${padT}" width="${barW.toFixed(1)}" height="${plotH}" rx="${Math.min(4, barW / 2).toFixed(1)}" fill="var(--bar-track)" fill-opacity="0.34" />`;
      if (p.value <= 0) {
        return trackRect + `<rect x="${bx.toFixed(1)}" y="${(baseY - 2.2).toFixed(1)}" width="${barW.toFixed(1)}" height="2.2" rx="1.1" fill="var(--muted)" fill-opacity="0.28" />`;
      }
      const bh = Math.max(5, baseY - p.y);
      const isPeak = p.value === rawMax;
      const barFill = isPeak ? `url(#${esc(gradId)}_peak)` : `url(#${esc(gradId)}_bar)`;
      const capColor = isPeak ? "#38bdf8" : "#a5b4fc";
      return (
        trackRect +
        `<rect x="${bx.toFixed(1)}" y="${p.y.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="${Math.min(4, barW / 2).toFixed(1)}" fill="${barFill}" />` +
        `<rect x="${bx.toFixed(1)}" y="${p.y.toFixed(1)}" width="${barW.toFixed(1)}" height="2.6" rx="1.3" fill="${capColor}" />`
      );
    }).join("");

    // Direct numeric callout badges above top active bars (anti-collision spaced)
    const rankedActive = [...pts]
      .filter((p) => p.value > 0)
      .sort((a, b) => b.value - a.value || b.idx - a.idx);
    const placedXs = [];
    const badges = [];
    const maxBadges = W >= 620 ? 6 : 4;
    for (const p of rankedActive) {
      if (badges.length >= maxBadges) break;
      if (placedXs.some((px) => Math.abs(px - p.x) < 28)) continue;
      placedXs.push(p.x);
      const by = Math.max(12, p.y - 5);
      const isPeak = p.value === rawMax;
      const bx = Math.max(20, Math.min(W - padR - 16, p.x));
      badges.push(
        `<text x="${bx.toFixed(1)}" y="${by.toFixed(1)}" text-anchor="middle" fill="${isPeak ? "var(--cyan)" : "var(--fg)"}" font-size="10.2" font-weight="700" class="mono num">${esc(fmtCompactCount(p.value))}</text>`
      );
    }

    const lineD = buildMonotoneCubicPath(pts);
    const yTicks =
      `<text x="${W - 4}" y="${padT + 4}" text-anchor="end" fill="var(--fg-2)" font-size="10.2" class="mono num">${esc(fmtCompactCount(rawMax))}</text>` +
      `<text x="${W - 4}" y="${(midY + 3.5).toFixed(1)}" text-anchor="end" fill="var(--muted)" font-size="10.2" class="mono num">${esc(fmtCompactCount(Math.max(1, Math.round(rawMax / 2))))}</text>` +
      `<text x="${W - 4}" y="${baseY + 3.5}" text-anchor="end" fill="var(--faint)" font-size="10.2" class="mono num">0</text>`;

    const xTicks = buildXAxisTicks(series, pts, W, H);
    const hitRects = pts.map((p) => {
      const rx = Math.max(padL, p.x - slotPitch / 2);
      const rw = Math.min(W - padR - rx, Math.max(8, slotPitch));
      return `<rect class="chart-hit" data-idx="${p.idx}" x="${rx.toFixed(1)}" y="${padT}" width="${rw.toFixed(1)}" height="${plotH}" fill="transparent" />`;
    }).join("");

    const svg = `
      <div class="chart-body" data-chart-id="${esc(gradId)}">
        <svg class="wide-chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
          <defs>
            <linearGradient id="${esc(gradId)}_bar" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#818cf8" stop-opacity="0.92" />
              <stop offset="100%" stop-color="#4f46e5" stop-opacity="0.30" />
            </linearGradient>
            <linearGradient id="${esc(gradId)}_peak" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.96" />
              <stop offset="100%" stop-color="#6366f1" stop-opacity="0.36" />
            </linearGradient>
          </defs>
          ${grid}
          ${columnsSvg}
          <path d="${lineD}" fill="none" stroke="#a5b4fc" stroke-opacity="0.58" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
          ${badges.join("")}
          ${yTicks}
          ${xTicks}
          <line class="chart-cursor hidden" x1="0" y1="${padT}" x2="0" y2="${baseY}" stroke="var(--fg)" stroke-opacity="0.32" stroke-dasharray="2 2" />
          <circle class="chart-focus hidden" cx="0" cy="0" r="4" fill="var(--surface)" stroke="var(--cyan)" stroke-width="2.2" />
          ${hitRects}
        </svg>
        <div class="chart-tip hidden"></div>
      </div>
    `;
    return { html: svg, points: pts, viewW: W, viewH: H };
  }

  // 3-Zone Perceptual Non-Linear Speed Spectrum Chart ("latency" mode — 响应耗时走势)
  // Zone 1 (<50ms Emerald 极速): 0%..34% height | Zone 2 (50-200ms Cyan 流畅): 34%..67% | Zone 3 (>=200ms Amber/Coral 长耗时): 67%..97% (log10)
  function mapLatencyToRatio(ms, maxCeilMs) {
    const v = Math.max(0, Number(ms) || 0);
    if (v <= 0) return 0;
    if (v < 50) {
      return 0.10 + (v / 50) * 0.24; // 10% -> 34% (even 2ms is clearly visible!)
    }
    if (v < 200) {
      return 0.34 + ((v - 50) / 150) * 0.33; // 34% -> 67%
    }
    const ceil = Math.max(1000, maxCeilMs);
    const logSpan = Math.max(0.3, Math.log10(ceil / 200));
    const logPos = Math.min(1, Math.max(0, Math.log10(v / 200) / logSpan));
    return 0.67 + logPos * 0.30; // 67% -> 97%
  }

  function latencyTierColor(ms) {
    if (ms < 50) return { hex: "#22c55e", grad: "ultra", label: "极速" };
    if (ms < 200) return { hex: "#38bdf8", grad: "smooth", label: "流畅" };
    if (ms < 1000) return { hex: "#f59e0b", grad: "heavy", label: "偏慢" };
    return { hex: "#f97316", grad: "long", label: "长耗时" };
  }

  function renderLatencySpectrumChart(normalized, {
    W,
    H,
    gradId = "arkLatSpec",
    refValue = 0,
    refLabel = "",
    emptyText = "等待产生响应耗时样本",
    formatVal = (v) => `${Math.round(v)}ms`
  }) {
    const padL = 10;
    const padR = 50;
    const padT = 16;
    const padB = 22;
    const plotW = Math.max(120, W - padL - padR);
    const plotH = Math.max(66, H - padT - padB);
    const baseY = padT + plotH;

    const y50 = baseY - 0.34 * plotH;
    const y200 = baseY - 0.67 * plotH;

    // Shaded 3-tier perceptual performance zones (Emerald <50ms, Cyan 50-200ms, Amber >=200ms)
    const zonesSvg =
      `<rect x="${padL}" y="${padT}" width="${plotW}" height="${(y200 - padT).toFixed(1)}" rx="3" fill="#f59e0b" fill-opacity="0.045" />` +
      `<rect x="${padL}" y="${y200.toFixed(1)}" width="${plotW}" height="${(y50 - y200).toFixed(1)}" fill="#38bdf8" fill-opacity="0.04" />` +
      `<rect x="${padL}" y="${y50.toFixed(1)}" width="${plotW}" height="${(baseY - y50).toFixed(1)}" rx="3" fill="#22c55e" fill-opacity="0.055" />` +
      `<line x1="${padL}" y1="${padT}" x2="${W - padR}" y2="${padT}" stroke="var(--line-2)" stroke-dasharray="2 4" />` +
      `<line x1="${padL}" y1="${y200.toFixed(1)}" x2="${W - padR}" y2="${y200.toFixed(1)}" stroke="#f59e0b" stroke-opacity="0.34" stroke-dasharray="4 3" />` +
      `<line x1="${padL}" y1="${y50.toFixed(1)}" x2="${W - padR}" y2="${y50.toFixed(1)}" stroke="#22c55e" stroke-opacity="0.38" stroke-dasharray="4 3" />` +
      `<line x1="${padL}" y1="${baseY}" x2="${W - padR}" y2="${baseY}" stroke="var(--line)" />`;

    const activeSamples = normalized.filter((d) => d.value > 0);
    if (!activeSamples.length) {
      return {
        html: `<div class="chart-body"><svg class="wide-chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">${zonesSvg}` +
          `<text x="${(padL + plotW / 2).toFixed(1)}" y="${(padT + plotH / 2 + 4).toFixed(1)}" text-anchor="middle" fill="var(--muted)" font-size="12">${esc(emptyText)}</text></svg></div>`,
        points: [],
        viewW: W,
        viewH: H
      };
    }

    const series = activeSamples.length === 1 ? [activeSamples[0], activeSamples[0]] : activeSamples;
    const rawMax = Math.max(...series.map((d) => d.value));
    const maxCeil = Math.max(1000, rawMax * 1.15);
    const topTickLabel = rawMax >= 220 ? formatVal(rawMax) : "1.0s";
    const n = series.length;
    const slotPitch = plotW / Math.max(1, n);
    const barW = Math.max(4.5, Math.min(14, slotPitch * 0.50));

    const pts = series.map((d, idx) => {
      const x = n === 1 ? padL + plotW / 2 : padL + slotPitch * (idx + 0.5);
      const ratio = mapLatencyToRatio(d.value, maxCeil);
      const y = baseY - ratio * plotH;
      const tier = latencyTierColor(d.value);
      return {
        idx,
        x,
        y,
        value: d.value,
        label: d.label,
        meta: `${tier.label} · ${d.meta || d.label || ""}`.replace(/\s*·\s*$/, ""),
        formatted: formatVal(d.value),
        tier
      };
    });

    // Multi-color lollipop capsule pulse columns + glowing crown nodes
    const capsulesSvg = pts.map((p, idx) => {
      const bh = Math.max(5, baseY - p.y);
      const bx = p.x - barW / 2;
      const isLast = idx === n - 1;
      return (
        `<rect x="${bx.toFixed(1)}" y="${p.y.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="${(barW / 2).toFixed(1)}" fill="url(#${esc(gradId)}_${p.tier.grad})" />` +
        (isLast ? `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="6.2" fill="${p.tier.hex}" fill-opacity="0.26" />` : "") +
        `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${isLast ? "3.3" : "2.5"}" fill="${p.tier.hex}" stroke="var(--surface)" stroke-width="1.1" />`
      );
    }).join("");

    const lineD = buildMonotoneCubicPath(pts);

    // Median / Reference guide on the same perceptual scale
    let refLineSvg = "";
    if (refValue > 0) {
      const ry = baseY - mapLatencyToRatio(refValue, maxCeil) * plotH;
      const rTier = latencyTierColor(refValue);
      refLineSvg =
        `<line x1="${padL}" y1="${ry.toFixed(1)}" x2="${W - padR}" y2="${ry.toFixed(1)}" stroke="${rTier.hex}" stroke-opacity="0.62" stroke-width="1.15" stroke-dasharray="3 3" />` +
        (refLabel ? `<text x="${padL + 5}" y="${Math.max(padT + 10, ry - 3.5).toFixed(1)}" fill="${rTier.hex}" font-size="10" font-weight="700" class="mono num">${esc(trStage(refLabel))}</text>` : "");
    }

    // Highlight latest & fastest/peak call values directly
    const lastPt = pts[n - 1];
    let peakPt = pts[0];
    for (const p of pts) {
      if (p.value > peakPt.value) peakPt = p;
    }
    const lastCallX = Math.max(36, Math.min(W - padR, lastPt.x));
    let calloutsSvg = `<text x="${lastCallX.toFixed(1)}" y="${Math.max(11, lastPt.y - 7).toFixed(1)}" text-anchor="end" fill="${lastPt.tier.hex}" font-size="10" font-weight="700" class="mono num">${esc(lastPt.formatted)}</text>`;
    if (peakPt && Math.abs(peakPt.x - lastPt.x) >= 38) {
      const peakCallX = Math.max(22, Math.min(W - padR - 18, peakPt.x));
      calloutsSvg += `<text x="${peakCallX.toFixed(1)}" y="${Math.max(11, peakPt.y - 6).toFixed(1)}" text-anchor="middle" fill="${peakPt.tier.hex}" font-size="9.8" font-weight="700" class="mono num">${esc(peakPt.formatted)}</text>`;
    }

    const yTicks =
      `<text x="${W - 4}" y="${padT + 4}" text-anchor="end" fill="#f59e0b" font-size="10" class="mono num">${esc(topTickLabel)}</text>` +
      `<text x="${W - 4}" y="${(y200 + 3.5).toFixed(1)}" text-anchor="end" fill="#38bdf8" font-size="10" class="mono num">200ms</text>` +
      `<text x="${W - 4}" y="${(y50 + 3.5).toFixed(1)}" text-anchor="end" fill="#22c55e" font-size="10" class="mono num">50ms</text>` +
      `<text x="${W - 4}" y="${baseY + 3.5}" text-anchor="end" fill="var(--faint)" font-size="10" class="mono num">0</text>`;

    const xTicks = buildXAxisTicks(series, pts, W, H);
    const hitRects = pts.map((p) => {
      const rx = Math.max(padL, p.x - slotPitch / 2);
      const rw = Math.min(W - padR - rx, Math.max(7, slotPitch));
      return `<rect class="chart-hit" data-idx="${p.idx}" x="${rx.toFixed(1)}" y="${padT}" width="${rw.toFixed(1)}" height="${plotH}" fill="transparent" />`;
    }).join("");

    const svg = `
      <div class="chart-body" data-chart-id="${esc(gradId)}">
        <svg class="wide-chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet">
          <defs>
            <linearGradient id="${esc(gradId)}_ultra" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#22c55e" stop-opacity="0.88" />
              <stop offset="100%" stop-color="#22c55e" stop-opacity="0.16" />
            </linearGradient>
            <linearGradient id="${esc(gradId)}_smooth" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#38bdf8" stop-opacity="0.88" />
              <stop offset="100%" stop-color="#38bdf8" stop-opacity="0.16" />
            </linearGradient>
            <linearGradient id="${esc(gradId)}_heavy" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#f59e0b" stop-opacity="0.90" />
              <stop offset="100%" stop-color="#f59e0b" stop-opacity="0.18" />
            </linearGradient>
            <linearGradient id="${esc(gradId)}_long" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#f97316" stop-opacity="0.92" />
              <stop offset="100%" stop-color="#ef4444" stop-opacity="0.20" />
            </linearGradient>
          </defs>
          ${zonesSvg}
          ${refLineSvg}
          <path d="${lineD}" fill="none" stroke="var(--fg)" stroke-opacity="0.24" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" />
          ${capsulesSvg}
          ${calloutsSvg}
          ${yTicks}
          ${xTicks}
          <line class="chart-cursor hidden" x1="0" y1="${padT}" x2="0" y2="${baseY}" stroke="var(--fg)" stroke-opacity="0.34" stroke-dasharray="2 2" />
          <circle class="chart-focus hidden" cx="0" cy="0" r="4.2" fill="var(--surface)" stroke="var(--cyan)" stroke-width="2.2" />
          ${hitRects}
        </svg>
        <div class="chart-tip hidden"></div>
      </div>
    `;
    return { html: svg, points: pts, viewW: W, viewH: H };
  }

  // Unified dispatcher (maintains 100% API compatibility with renderSmoothAreaChart)
  function renderSmoothAreaChart(items, opts = {}) {
    const W = Math.max(240, Math.round(Number(opts.width) || 440));
    const H = Math.max(116, Math.round(Number(opts.height) || 178));
    const maxItems = opts.mode === "latency" ? 28 : 30;
    const normalized = (Array.isArray(items) ? items : []).map((it) =>
      typeof it === "object" && it !== null
        ? { value: Math.max(0, Number(it.value) || 0), label: String(it.label || ""), meta: String(it.meta || "") }
        : { value: Math.max(0, Number(it) || 0), label: "", meta: "" }
    ).slice(-maxItems);

    if (opts.mode === "latency" || opts.showBars === false) {
      return renderLatencySpectrumChart(normalized, { ...opts, W, H });
    }
    return renderVolumeColumnChart(normalized, { ...opts, W, H });
  }

  function bindChartHover(containerEl, points, viewW = 440, viewH = 178) {
    if (!containerEl || !Array.isArray(points) || !points.length) return;
    const svgEl = containerEl.querySelector("svg");
    const tipEl = containerEl.querySelector(".chart-tip");
    const curEl = containerEl.querySelector(".chart-cursor");
    const focEl = containerEl.querySelector(".chart-focus");
    if (!svgEl || !tipEl) return;

    const hide = () => {
      tipEl.classList.add("hidden");
      if (curEl) curEl.classList.add("hidden");
      if (focEl) focEl.classList.add("hidden");
    };

    svgEl.addEventListener("mouseleave", hide);
    svgEl.addEventListener("mousemove", (e) => {
      const hit = e.target.closest(".chart-hit");
      if (!hit) return;
      const idx = Number(hit.getAttribute("data-idx"));
      const pt = points[idx];
      if (!pt) return;

      if (curEl) {
        curEl.setAttribute("x1", pt.x.toFixed(1));
        curEl.setAttribute("x2", pt.x.toFixed(1));
        curEl.classList.remove("hidden");
      }
      if (focEl) {
        focEl.setAttribute("cx", pt.x.toFixed(1));
        focEl.setAttribute("cy", pt.y.toFixed(1));
        if (pt.tier?.hex) focEl.setAttribute("stroke", pt.tier.hex);
        focEl.classList.remove("hidden");
      }

      const pctX = Math.min(85, Math.max(15, (pt.x / viewW) * 100));
      const pctY = Math.max(18, (pt.y / viewH) * 100);
      tipEl.style.left = `${pctX.toFixed(1)}%`;
      tipEl.style.top = `${pctY.toFixed(1)}%`;
      tipEl.innerHTML = `<span class="tip-val num">${esc(pt.formatted)}</span>` +
        (pt.meta ? `<span class="tip-sub">${esc(pt.meta)}</span>` : (pt.label ? `<span class="tip-sub">${esc(pt.label)}</span>` : ""));
      tipEl.classList.remove("hidden");
    });
  }

  // Mounts a responsive 1:1 native-pixel SVG chart and auto-rerenders on container resize
  const observedContainers = new WeakSet();
  let sharedResizeObserver = null;
  if (typeof ResizeObserver === "function") {
    sharedResizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        const host = entry.target;
        const spec = host?.__arkChartSpec;
        if (!spec) continue;
        const w = Math.round(entry.contentRect?.width || host.clientWidth || 0);
        const h = Math.round(entry.contentRect?.height || host.clientHeight || 0);
        if (w < 120 || h < 80) continue;
        if (Math.abs(w - (spec.lastW || 0)) < 4 && Math.abs(h - (spec.lastH || 0)) < 4) continue;
        spec.lastW = w;
        spec.lastH = h;
        const out = renderSmoothAreaChart(spec.items, { ...spec.opts, width: w, height: h });
        host.innerHTML = out.html;
        bindChartHover(host.querySelector(".chart-body"), out.points, out.viewW, out.viewH);
      }
    });
  }

  function mountResponsiveChart(hostEl, items, opts = {}) {
    if (!hostEl) return;
    const rect = hostEl.getBoundingClientRect();
    const w = Math.max(260, Math.round(rect.width || hostEl.clientWidth || 430));
    const h = Math.max(118, Math.round(rect.height || hostEl.clientHeight || 176));
    hostEl.__arkChartSpec = { items, opts, lastW: w, lastH: h };
    const out = renderSmoothAreaChart(items, { ...opts, width: w, height: h });
    hostEl.innerHTML = out.html;
    bindChartHover(hostEl.querySelector(".chart-body"), out.points, out.viewW, out.viewH);
    if (sharedResizeObserver && !observedContainers.has(hostEl)) {
      observedContainers.add(hostEl);
      sharedResizeObserver.observe(hostEl);
    }
  }

  root.StudioStage = {
    DOMAIN_PODS,
    DOMAIN_TITLE_MAP,
    DOMAIN_SHORT_MAP,
    fitSvgPodText,
    splitSvgPodLines,
    fmtCompactCount,
    classifyDomain,
    classifyFlowDirection,
    mountOrUpdateStage,
    renderToolCallRanking,
    renderVolumeColumnChart,
    renderLatencySpectrumChart,
    renderSmoothAreaChart,
    bindChartHover,
    mountResponsiveChart
  };
})(window);
