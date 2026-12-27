/* Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0 */
(function () {
  const REPO_URL = "https://github.com/xlhwkx/arkbridge-mcp";
  const I18N = {
    zh: {
      nav_pillars: "核心架构",
      nav_showcase: "工作台预览",
      nav_facades: "22 门面矩阵",
      nav_quickstart: "快速接入",
      btn_download_top: "下载 v1.0.0",
      hero_badge: "Apache-2.0 开源 · v1.0.0 正式发布 · 双代际 MCP (2026-07-28 + 2025-03-26)",
      hero_title_1: "连接云端与桌面 AI 的",
      hero_title_2: "零信任本地执行微内核与可视化工作台",
      hero_sub: "在单一安全边界内将 Gemini Web、Claude、Cursor、Windsurf 与 CLI 智能体无缝接入本地代码库、常驻预热进程池、QuickJS WASM 沙箱、零知识加密金库以及 Windows .NET 10 桌面与 Android/Root 真机。",
      btn_copy: "复制",
      btn_copied: "已复制",
      btn_win_dl: "下载 Windows 原生工作台 (.zip)",
      btn_github: "查看 GitHub 仓库",
      kpi_1_val: "22 门面 (-72%)",
      kpi_1_lbl: "CQRS 读写分离目录，纯读工具零确认弹窗",
      kpi_2_val: "< 0.3 ms",
      kpi_2_lbl: "热编译 McpServer 租约池 + 常驻 Shell/Python 预热池",
      kpi_3_val: "7 阶段防线",
      kpi_3_lbl: "双边界凭据剥离、AES-256-GCM 金库与可逆隐私掩码",
      kpi_4_val: "0 ms 零断连",
      kpi_4_lbl: "蓝绿双工进程热切换 + GitHub Releases SHA-256 自更新",
      sc_title: "实机工作台与五层微内核拓扑",
      sc_sub: "内置零全局滚动桌面工作台（支持中英双语顶栏一键切换、实时会话雷达与一键热更新）",
      sc_tab_stage: "12 模块对称星图舞台",
      sc_tab_privacy: "零知识金库与可逆脱敏演练台",
      sc_tab_arch: "5 层双代际微内核架构图",
      sc_cap_stage: "实时点亮活跃工具光纤轨迹、分项目会话轮次雷达以及一键语言/主题/热更新控制。",
      sc_cap_privacy: "AES-256-GCM 本地加密凭据金库（仅代填白名单 HTTPS 域名）与 {{ARK_MASK_*}} 内存无感可逆脱敏。",
      sc_cap_arch: "从双代际协议接入、7 阶段洋葱圈安全管线、目录转换器到热插拔插件与原生执行引擎的五层微内核。",
      pl_title: "六大工程级差异化支柱",
      pl_sub: "专为高频真实研发与跨端自动化打造，拒绝散装脚本拼接与上下文爆炸",
      p1_t: "双代际 MCP 协议栈 (2026-07-28 + 2025-03-26)",
      p1_d: "原生支持无状态单次往返 server/discover、SEP-2243 路由校验、SEP-2549 缓存提示与 W3C traceparent 追踪，同时兼容经典 Streamable HTTP 与 --stdio。",
      p2_t: "高保真无损 ACI 与 Hashline 防漂移改码",
      p2_d: "支持行哈希锚点编辑 (edit_hashline ±5 行漂移自定位)、零本地模型依赖的 SQLite L0/L1 目录侧车摘要、大文件符号地图、Error-First 报错帧优先蒸馏与 FTS5 溢出检索。",
      p3_t: "双向神经中枢与项目语义记忆闭环",
      p3_d: "自动维护抗上下文压缩锚点 ([ARKBRIDGE_CONTEXT]) 与 session_commit 项目经验唤醒，支持从桌面工作台实时向运行中的 AI 下达插队纠偏批注。",
      p4_t: "用户主权三档多智能体协同开关",
      p4_d: "自由切换单智能体 (0 额外消耗)、网页多智能体协同 (subagent_brief 锁死本机外部 CLI 防偷跑额度) 与本机多模型协同 (外部兄弟目录 Git Worktree 验证门禁)。",
      p5_t: "Windows .NET 10 桌面 + Android/Root 真机视觉接地",
      p5_d: "桌面端内置 FlaUI UIA3 控件树、离线 WinRT 中英 OCR 与 Set-of-Mark 视觉检测；安卓端支持剪枝无障碍树、元素轮询等待（告别盲 sleep）与单次往返批量动作。",
      p6_t: "零重启热插件 SDK 与内置 GitHub 自动更新",
      p6_d: "放入 *.plugin.mjs 即可 <1ms 零重启热挂载；内置 GitHub Releases ETag 检查、SHA-256 校验、白名单热替换、失败自动回滚与蓝绿零停机升级。",
      fc_title: "CQRS 读写分离核心工具矩阵",
      fc_sub: "将 60+ 原子能力收敛为高内聚读写分离门面，大幅压缩上下文占用并消除只读确认打断",
      fc_all: "全部门面 (22)",
      fc_ro: "纯读免确认 (12)",
      fc_rw: "受控变更与执行 (10)",
      fc_search_ph: "搜索工具名称或能力...",
      tag_ro: "纯读免确认",
      tag_rw: "受控执行",
      qs_title: "30 秒快速接入",
      qs_sub: "支持 npx 零克隆即开即用，或完整克隆启用蓝绿热重载守护与网页端公网隧道",
      qs_tab_npx: "1. npx 零克隆启动",
      qs_tab_json: "2. MCP 客户端配置",
      qs_tab_full: "3. 源码克隆与蓝绿守护",
      ft_copy: "基于 Apache-2.0 许可协议开源 · Clean-Room 0-to-1 微内核架构"
    },
    en: {
      nav_pillars: "Architecture",
      nav_showcase: "Workbench",
      nav_facades: "22 CQRS Facades",
      nav_quickstart: "Quick Start",
      btn_download_top: "Download v1.0.0",
      hero_badge: "Apache-2.0 Open Source · v1.0.0 Release · Dual-Era MCP (2026-07-28 + 2025-03-26)",
      hero_title_1: "Zero-Trust Local Execution Microkernel &",
      hero_title_2: "Visual Workbench for Cloud & Desktop AI",
      hero_sub: "Connect Gemini Web, Claude, Cursor, Windsurf, and CLI agents to local repositories, warm shell/Python pools, QuickJS WASM, an AES-256-GCM zero-knowledge vault, Windows .NET 10 UIA3/OCR, and Android/Root devices within one security boundary.",
      btn_copy: "Copy",
      btn_copied: "Copied",
      btn_win_dl: "Download Windows Studio (.zip)",
      btn_github: "View on GitHub",
      kpi_1_val: "22 Facades (-72%)",
      kpi_1_lbl: "CQRS read/write split catalog; zero prompts on read-only tools",
      kpi_2_val: "< 0.3 ms",
      kpi_2_lbl: "Pooled McpServer lease acquire + pre-warmed Shell/Python pools",
      kpi_3_val: "7-Stage Onion",
      kpi_3_lbl: "Two-boundary token strip, AES-256-GCM vault & reversible masking",
      kpi_4_val: "0 ms Outage",
      kpi_4_lbl: "Blue-Green worker hot-swap + SHA-256 GitHub Releases auto-updater",
      sc_title: "Live Studio Workbench & 5-Layer Microkernel",
      sc_sub: "Zero-scroll companion workbench with instant bilingual toggle, live session radar, and 1-click hot updates",
      sc_tab_stage: "12-Module Constellation Stage",
      sc_tab_privacy: "Zero-Knowledge Vault & Privacy Lab",
      sc_tab_arch: "5-Layer Microkernel Topology",
      sc_cap_stage: "Real-time optical fiber telemetry, per-project session round radar, and 1-click language, theme, and hot-update controls.",
      sc_cap_privacy: "AES-256-GCM encrypted local credential vault (injected only to allowlisted HTTPS domains) + in-RAM {{ARK_MASK_*}} reversible masking.",
      sc_cap_arch: "Clean-room 5-layer topology spanning Dual-Era ingress, 7-stage onion security, catalog transforms, hot plugins, and warm native engines.",
      pl_title: "Six Core Engineering Pillars",
      pl_sub: "Built for high-frequency software engineering and cross-device automation without context bloat",
      p1_t: "Dual-Era MCP Host (2026-07-28 + 2025-03-26)",
      p1_d: "Stateless 1-RTT server/discover, SEP-2243 routing guards, SEP-2549 cache hints, and W3C traceparent alongside classic Streamable HTTP and --stdio.",
      p2_t: "High-Fidelity Lossless ACI & Hashline Edits",
      p2_d: "Drift-tolerant line-hash anchored edits (edit_hashline), zero-VLM SQLite L0/L1 directory sidecars, large-file symbol maps, Error-First failure distillation, and FTS5 spill search.",
      p3_t: "Bidirectional Nerve & Semantic Memory Loop",
      p3_d: "Compaction-proof [ARKBRIDGE_CONTEXT] anchors, session_commit semantic memory recall, and real-time operator steering directives from ArkBridge Studio.",
      p4_t: "User-Sovereign 3-Tier Multi-Agent Switch",
      p4_d: "Switch between Single-Agent (1x), Web Multi-Agent (subagent_brief with 0 local external CLI quota drain), and Local Multi-Model Swarm (isolated Git Worktree verification gates).",
      p5_t: "Windows .NET 10 + Android/Root Visual Grounding",
      p5_d: "FlaUI UIA3 trees, offline WinRT ZH/EN OCR, and Set-of-Mark grounding on desktop; pruned ADB/Root accessibility trees, element polling, and atomic batch actions on Android.",
      p6_t: "Zero-Restart Plugin SDK & GitHub Hot Auto-Updater",
      p6_d: "Drop in *.plugin.mjs for <1ms hot mounting; built-in GitHub Releases ETag check, SHA-256 verification, code-whitelist hot-swap, automatic rollback, and Blue-Green reload.",
      fc_title: "22 CQRS Read/Write Domain Facades",
      fc_sub: "Consolidates 60+ atomic capabilities into cohesive read/write facades to slash schema tokens and confirmation friction",
      fc_all: "All Facades (22)",
      fc_ro: "Read-Only · Zero Prompt (12)",
      fc_rw: "Guarded Write & Exec (10)",
      fc_search_ph: "Filter tools by name or capability...",
      tag_ro: "Read-Only",
      tag_rw: "Guarded",
      qs_title: "30-Second Quick Start",
      qs_sub: "Run instantly via npx with zero clone, or clone the full repository for Blue-Green daemon & Web AI tunnel supervision",
      qs_tab_npx: "1. Zero-Clone via npx",
      qs_tab_json: "2. MCP Client JSON",
      qs_tab_full: "3. Full Clone & Daemon",
      ft_copy: "Open Source under Apache-2.0 License · Clean-Room 0-to-1 Microkernel"
    }
  };

  const FACADES = [
    { name: "fs_read", mode: "ro", zh: "按行/符号读取源码、Hashline 行锚点、L0/L1 目录侧车、PDF/Office 解析与 FTS5 溢出检索", en: "Line/symbol reader, Hashline anchors, L0/L1 dir sidecars, PDF/Office parser & FTS5 spill slice" },
    { name: "fs_search", mode: "ro", zh: "Ripgrep 全文/正则检索、Glob 找文件、Everything 全盘秒搜、批量并发查询与混合文档检索", en: "Ripgrep text/regex, glob file finder, Everything PC-wide search, batch queries & hybrid doc search" },
    { name: "code_intel", mode: "ro", zh: "多语言 AST 符号大纲、调用依赖影响图 (code_graph)、AST 模式检索与按需懒加载 LSP 诊断", en: "Multi-language AST outline, call/impact graph, AST pattern search & lazy LSP definition/diagnostics" },
    { name: "git_inspect", mode: "ro", zh: "免确认 Git 状态、Diff 统计、单文件补丁对比与提交历史巡检", en: "Zero-prompt Git status, diff_stat, file diff & commit history inspector" },
    { name: "data_query", mode: "ro", zh: "基于沙箱锁定的本地 CSV/JSONL/Parquet/SQLite 只读 DuckDB SQL 分析引擎", en: "Sandboxed read-only DuckDB SQL analytics over local CSV, JSONL, Parquet & SQLite files" },
    { name: "memory_recall", mode: "ro", zh: "SQLite WAL + FTS5 + sqlite-vec 双时态项目语义记忆混合检索", en: "Bi-temporal hybrid semantic memory retrieval via SQLite WAL + FTS5 + sqlite-vec" },
    { name: "system_inspect", mode: "ro", zh: "免 Shell 极速本机巡检：端口监听、进程、磁盘空间、工具链与计划任务", en: "Zero-shell host telemetry: listening ports, processes, disk space, toolchains & services" },
    { name: "desktop_observe", mode: "ro", zh: "Windows 窗口列表、截图、FlaUI UIA3 控件树、离线中英 OCR 与 Set-of-Mark 视觉接地", en: "Windows window state, FlaUI UIA3 tree, offline WinRT OCR & Set-of-Mark visual grounding" },
    { name: "android_observe", mode: "ro", zh: "USB/Wi-Fi 安卓与 Root 真机巡检、剪枝无障碍树、Canvas 视觉接地与崩溃日志诊断", en: "USB/Wi-Fi Android & Root inventory, pruned accessibility tree, visual grounding & logcat diagnose" },
    { name: "devops_doctor", mode: "ro", zh: "360 度微内核健康评分、SQLite 完整性校验、Docker/Podman 容器与日志巡检", en: "360-degree microkernel health score, SQLite WAL quick_check & container/WSL inspector" },
    { name: "vault_query", mode: "ro", zh: "零知识加密凭据金库只读别名与白名单域名核验（绝不暴露明文密钥）", en: "Zero-knowledge credential vault alias & allowlisted domain inspector (never reveals secrets)" },
    { name: "task_query", mode: "ro", zh: "后台异步任务状态、多智能体 Worktree 列表与实证 ROI 账本查询", en: "Background task status, isolated Git Worktree inventory & multi-agent ROI ledger query" },
    { name: "fs_edit", mode: "rw", zh: "Checkpoint 自动备份、Hashline 防漂移编辑、60 处原子批改、跨文件安全重命名与即时语法诊断", en: "Checkpoint-backed edit_file, drift-proof edit_hashline, 60-hunk batch_edit, safe rename & instant syntax check" },
    { name: "exec_run", mode: "rw", zh: "常驻预热 PowerShell/Node/Python 执行、Error-First 报错蒸馏、持久 REPL 终端与 Typst/Mermaid 渲染", en: "Pre-warmed PowerShell/Node/Python runner, Error-First failure distillation, REPL & artifact rendering" },
    { name: "git_action", mode: "rw", zh: "参数化防注入 Git 暂存、提交、分支切换与系统代理感知推送", en: "Structured injection-safe Git add, commit, branch, stash & proxy-aware push/pull" },
    { name: "code_mode", mode: "rw", zh: "QuickJS WebAssembly 隔离沙箱内编排多步工具循环、分支过滤与并发聚合", en: "QuickJS WebAssembly sandbox for multi-tool loops, branching & parallel composition in 1 round-trip" },
    { name: "memory_write", mode: "rw", zh: "持久化项目架构约定、session_commit 经验沉淀与旧实体事实自动迭代", en: "Persist project conventions, session_commit learnings & auto-superseding bi-temporal memories" },
    { name: "desktop_act", mode: "rw", zh: "Windows 桌面点击、拖拽、剪贴板键入、OCR/模板定位点击、UIA3 控件调用与双击 Esc 急停", en: "Windows click, drag, Unicode input, OCR/template click, UIA3 invoke & Double-Esc emergency stop" },
    { name: "android_act", mode: "rw", zh: "按设备隔离锁定的安卓真机点击、元素轮询等待 (wait_for)、中文无损输入与单次往返批量动作", en: "Per-device locked Android tap, wait_for element polling, Unicode paste & 1-RTT batch_actions" },
    { name: "browser_devtools", mode: "rw", zh: "常驻热浏览器多视口几何溢出与对齐审计 (ui_audit) 及标签页隔离 CDP 自动化", en: "Warm headless multi-viewport UI geometry/overflow audit (ui_audit) & tab-isolated CDP automation" },
    { name: "agent_dispatch", mode: "rw", zh: "三档多智能体调度、外部兄弟目录 Git Worktree 验证门禁与工作台实时子智能体波次感知", en: "3-tier subagent dispatch, sibling Git Worktree verification gate & live Studio wave telemetry" },
    { name: "vault_proxy", mode: "rw", zh: "AES-256-GCM 零知识凭据写入与白名单 HTTPS 代填请求（附带防 SSRF 与 HMAC 回执）", en: "AES-256-GCM secret storage & allowlisted HTTPS credential-injecting proxy with HMAC receipts" }
  ];

  const CODE_SNIPPETS = {
    npx: "# Run via Stdio (Claude Desktop / Cursor / Windsurf / Gemini CLI)\nnpx -y arkbridge-mcp --stdio\n\n# Or launch Dual-Era HTTP Microkernel (:28790) + ArkBridge Studio (:28791/studio)\nnpx -y arkbridge-mcp",
    json: "{\n  \"mcpServers\": {\n    \"arkbridge\": {\n      \"command\": \"npx\",\n      \"args\": [\"-y\", \"arkbridge-mcp\", \"--stdio\"]\n    }\n  }\n}",
    full: "git clone " + REPO_URL + ".git\ncd arkbridge-mcp/hub\nnpm ci\ncp config.example.json config.json\n\n# Launch Blue-Green zero-downtime supervisor + Web AI Tunnel Watchdog\nnpm run daemon\n\n# (Windows) Launch native .NET 10 ArkBridge Studio desktop app\n./bin/hub-panel.exe"
  };

  let lang = "zh";
  try {
    const q = new URLSearchParams(location.search).get("lang");
    const saved = localStorage.getItem("ark_site_lang");
    if (q === "en" || q === "zh") lang = q;
    else if (saved === "en" || saved === "zh") lang = saved;
    else if (navigator.language && !navigator.language.toLowerCase().startsWith("zh")) lang = "en";
  } catch {}

  let theme = "dark";
  try {
    const savedTheme = localStorage.getItem("ark_site_theme");
    if (savedTheme === "light" || savedTheme === "dark") theme = savedTheme;
  } catch {}

  let activeShowcase = "stage";
  let activeFilter = "all";
  let activeCodeTab = "npx";

  function applyTheme() {
    document.documentElement.setAttribute("data-theme", theme);
    try { localStorage.setItem("ark_site_theme", theme); } catch {}
  }

  function renderShowcase() {
    const dict = I18N[lang];
    const img = document.getElementById("showcaseImg");
    const cap = document.getElementById("showcaseCaption");
    const urlEl = document.getElementById("showcaseUrl");
    if (!img || !cap) return;
    if (activeShowcase === "stage") {
      img.src = lang === "en" ? "./assets/studio-overview-en.png" : "./assets/studio-overview-zh.png";
      img.alt = dict.sc_tab_stage;
      cap.textContent = dict.sc_cap_stage;
      if (urlEl) urlEl.textContent = "127.0.0.1:28791/studio — ArkBridge Studio";
    } else if (activeShowcase === "privacy") {
      img.src = "./assets/studio-privacy-lab.png";
      img.alt = dict.sc_tab_privacy;
      cap.textContent = dict.sc_cap_privacy;
      if (urlEl) urlEl.textContent = "127.0.0.1:28791/studio#privacy — Zero-Knowledge Vault & Privacy Lab";
    } else {
      img.src = "./assets/architecture.svg";
      img.alt = dict.sc_tab_arch;
      cap.textContent = dict.sc_cap_arch;
      if (urlEl) urlEl.textContent = "arkbridge://architecture — 5-Layer Clean-Room Microkernel";
    }
    document.querySelectorAll("[data-sc-tab]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-sc-tab") === activeShowcase);
    });
  }

  function renderFacades() {
    const dict = I18N[lang];
    const grid = document.getElementById("facadeGrid");
    const q = (document.getElementById("facadeSearch")?.value || "").trim().toLowerCase();
    if (!grid) return;
    const list = FACADES.filter((f) => {
      if (activeFilter !== "all" && f.mode !== activeFilter) return false;
      if (!q) return true;
      return f.name.includes(q) || f.zh.toLowerCase().includes(q) || f.en.toLowerCase().includes(q);
    });
    grid.innerHTML = list.map((f) => {
      const desc = lang === "en" ? f.en : f.zh;
      const badge = f.mode === "ro" ? dict.tag_ro : dict.tag_rw;
      return '<div class="facade-card">' +
        '<div class="facade-top">' +
          '<span class="facade-name">' + f.name + '</span>' +
          '<span class="mode-tag ' + f.mode + '">' + badge + '</span>' +
        '</div>' +
        '<p class="facade-desc">' + desc + '</p>' +
      '</div>';
    }).join("");
    document.querySelectorAll("[data-fc-filter]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-fc-filter") === activeFilter);
    });
  }

  function renderCode() {
    const pre = document.getElementById("quickCodePre");
    if (pre) pre.textContent = CODE_SNIPPETS[activeCodeTab] || CODE_SNIPPETS.npx;
    document.querySelectorAll("[data-code-tab]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-code-tab") === activeCodeTab);
    });
  }

  function applyLang() {
    const dict = I18N[lang];
    document.documentElement.setAttribute("lang", lang === "en" ? "en" : "zh-CN");
    document.title = lang === "en"
      ? "ArkBridge MCP — Dual-Era Local AI Execution Microkernel & Studio Workbench"
      : "ArkBridge MCP — 双代际本地 AI 执行微内核与可视化协同工作台";
    document.querySelectorAll("[data-i18n]").forEach((el) => {
      const k = el.getAttribute("data-i18n");
      if (dict[k]) el.textContent = dict[k];
    });
    const searchEl = document.getElementById("facadeSearch");
    if (searchEl) searchEl.setAttribute("placeholder", dict.fc_search_ph);
    const langBtn = document.getElementById("btnLang");
    if (langBtn) langBtn.textContent = lang === "en" ? "简体中文" : "EN";
    try { localStorage.setItem("ark_site_lang", lang); } catch {}
    renderShowcase();
    renderFacades();
    renderCode();
  }

  function copyText(text, btn) {
    const dict = I18N[lang];
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(() => {});
    }
    if (btn) {
      const prev = btn.textContent;
      btn.textContent = dict.btn_copied;
      setTimeout(() => { btn.textContent = prev; }, 1600);
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    applyTheme();
    applyLang();

    document.getElementById("btnLang")?.addEventListener("click", () => {
      lang = lang === "en" ? "zh" : "en";
      applyLang();
    });

    document.getElementById("btnTheme")?.addEventListener("click", () => {
      theme = theme === "dark" ? "light" : "dark";
      applyTheme();
    });

    document.getElementById("btnCopyHero")?.addEventListener("click", (e) => {
      copyText("npx -y arkbridge-mcp", e.currentTarget);
    });

    document.getElementById("btnCopyCode")?.addEventListener("click", (e) => {
      copyText(CODE_SNIPPETS[activeCodeTab] || "", e.currentTarget);
    });

    document.querySelectorAll("[data-sc-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeShowcase = btn.getAttribute("data-sc-tab") || "stage";
        renderShowcase();
      });
    });

    document.querySelectorAll("[data-fc-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeFilter = btn.getAttribute("data-fc-filter") || "all";
        renderFacades();
      });
    });

    document.getElementById("facadeSearch")?.addEventListener("input", renderFacades);

    document.querySelectorAll("[data-code-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        activeCodeTab = btn.getAttribute("data-code-tab") || "npx";
        renderCode();
      });
    });
  });
})();
