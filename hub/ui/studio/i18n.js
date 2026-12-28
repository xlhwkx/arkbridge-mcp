// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
(function () {
  "use strict";

  const STORAGE_KEY = "arkbridge_lang";
  const CHANNEL_NAME = "arkbridge_i18n";

  function normalizeLang(val, fallback) {
    if (!val) return fallback;
    const s = String(val).trim().toLowerCase();
    if (s === "zh" || s.startsWith("zh-") || s.startsWith("zh_")) return "zh-CN";
    if (s === "en" || s.startsWith("en-") || s.startsWith("en_")) return "en";
    return fallback;
  }

  function detectInitialLang() {
    try {
      const q = new URLSearchParams(location.search).get("lang");
      const fromQ = normalizeLang(q, "");
      if (fromQ) return fromQ;
    } catch {}
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      const fromSaved = normalizeLang(saved, "");
      if (fromSaved) return fromSaved;
    } catch {}
    try {
      const nav = (navigator.languages && navigator.languages[0]) || navigator.language || "zh-CN";
      return normalizeLang(nav, "en");
    } catch {
      return "zh-CN";
    }
  }

  // Ultra-compact micro-copy strictly budgeted for 368x38 Dynamic Island capsule
  const ISLAND_ZH_EN = {
    "ArkBridge 灵动岛": "ArkBridge Island",
    "按住拖拽位置 · 点周期切今日/24h/30天/本次 · 单击看最近调用 · 双击图标打开工作台 · 右键菜单":
      "Drag to move · Click range to cycle Today/24h/30d/Run · Click for last call · Double-click icon for Studio · Right-click menu",
    "点击切换统计周期：今日 / 近24h / 近30天 / 本次": "Cycle range: Today / 24h / 30d / Run",
    "周期内工具调用总次数": "Total tool calls in range",
    "工具调用成功率": "Tool call success rate",
    "周期内异常调用次数": "Failed calls in range",
    "平均响应耗时": "Avg response latency",
    "本次启动中位响应耗时": "Session median (P50) latency",
    "本地": "Local",
    "本地直连运行中": "Local Direct",
    "今日": "Today",
    "30天": "30d",
    "本次": "Run",
    "次": "calls",
    "异常": "err",
    "最近": "Last",
    "暂无调用记录": "No calls yet",
    "执行中": "Running",
    "调用完成": "Done",
    "完成": "Done",
    "执行完成": "Done",
    "执行失败": "Failed",
    "状态同步": "Synced",
    "后台任务": "Task",
    "本地能力": "Local Tool",
    "文件读取": "Read File",
    "文件检索": "Search",
    "文件修改": "Edit File",
    "文件写入": "Write File",
    "文件编辑": "Edit File",
    "批量读取": "Batch Read",
    "批量编辑": "Batch Edit",
    "全文搜索": "Code Search",
    "查找文件": "Find Files",
    "代码仓状态": "Git Status",
    "代码仓变更": "Git Action",
    "终端与脚本": "Shell & Script",
    "系统终端": "Shell",
    "脚本执行": "Script",
    "后台进程": "Processes",
    "代码结构分析": "Code Intel",
    "沙盒编排": "Code Mode",
    "数据查询": "Data Query",
    "桌面视觉观察": "UI Observe",
    "桌面键鼠控制": "UI Control",
    "浏览器联动": "Browser",
    "网页抓取": "Web Fetch",
    "记忆检索": "Memory Read",
    "记忆写入": "Memory Save",
    "凭据代填": "Vault Proxy",
    "扩展服务桥接": "Extension"
  };

  // Comprehensive exact dictionary across Studio, Stage, Charts, Drawer, Onboarding, Telemetry & Nerve
  const EXACT_ZH_EN = {
    "活跃会话状态雷达": "Active Session Radar",
    "活跃会话雷达": "Session Radar",
    "默认会话": "Default Session",
    "待命中": "Standby",
    "本轮已结束": "Round finished",
    "本轮已结束 · 待续": "Round done · Awaiting next",
    "任务已彻底结束": "Task fully finished",
    "展开或收起近期已退场会话": "Expand or collapse recently retired sessions",
    "近期已退场会话": "Recently retired sessions",
    "收起 ▴": "Collapse ▴",
    "当前暂无活跃会话，在网页 AI 发起任务后将自动分轨追踪轮次与完成状态": "No active sessions yet. Tasks started from Web AI will be tracked here by round and completion state.",
    "ArkBridge 工作台": "ArkBridge Studio",
    "ArkBridge 灵动岛": "ArkBridge Island",
    "主导航": "Primary navigation",
    "概览": "Overview",
    "能力库": "Capabilities",
    "隐私与安全": "Privacy & Security",
    "点击打开连接向导或切换域名模式": "Open connection guide or switch domain mode",
    "本地直连运行中": "Local Direct",
    "本地直连": "Local Direct",
    "本机直连已就绪": "Local Direct Ready",
    "本机高速直连已就绪": "Local Direct Ready",
    "公网已连通": "Tunnel Online",
    "公网与本机双向畅通": "Tunnel & Local Live",
    "正在连接公网...": "Connecting tunnel...",
    "已开启开机自动运行": "Autostart enabled",
    "后台连接守护运行中": "Background watchdog active",
    "外观主题切换": "Switch theme",
    "外观主题": "Appearance",
    "浅色外观": "Light",
    "深色外观": "Dark",
    "跟随系统": "System",
    "跟随系统外观": "System theme",
    "新外观": "new theme",
    "检查 GitHub 新版本更新": "Check GitHub for updates",
    "检查更新": "Check updates",
    "版本更新中心": "Release Update Center",
    "连接 GitHub Releases 官方源": "Connected to official GitHub Releases",
    "发现可用新版本": "New release available",
    "正在连接 GitHub 检查新版本...": "Checking GitHub Releases for updates...",
    "正在校验远端版本标签与签名清单，请稍候": "Verifying remote release tags and SHA-256 manifest...",
    "当前运行版本": "Current Version",
    "最新正式版本": "Latest Release",
    "SHA-256 官方校验保护": "SHA-256 Verified Package",
    "蓝绿 0ms 无感热切换": "0ms Blue-Green Hot Swap",
    "本次更新亮点": "What's New in This Release",
    "本地配置、SQLite 审计记录与加密保险箱 100% 原地保留，异常自动回滚": "Local config, SQLite audit logs & encrypted vault stay 100% intact with auto-rollback.",
    "查看 GitHub 发行页": "View on GitHub Releases",
    "稍后再说": "Maybe Later",
    "立即无感热更新": "Install & Hot-Reload Now",
    "正在执行安全热更新...": "Applying zero-downtime hot update...",
    "1. 拉取发行资产包": "1. Download Release Zip",
    "2. SHA-256 签名核验": "2. Verify SHA-256 Digest",
    "3. 白名单安全热替换": "3. Safe Whitelist Replace",
    "4. 蓝绿无感热重载": "4. Blue-Green Hot Reload",
    "更新完成，正在刷新工作台...": "Update complete! Refreshing Studio...",
    "当前已是最新正式版": "You're on the Latest Release",
    "本机运行代码与 GitHub 最新正式发行版完全同步": "Your local runtime is fully synced with the latest official GitHub release.",
    "重新检查": "Check Again",
    "知道了": "Got It",
    "性能优化、稳定性加固与工作台交互体验升级。": "Performance optimizations, reliability hardening, and Studio UX refinements.",
    "网络请求异常": "Network request error",
    "打开 GitHub 开源仓库": "Open GitHub repository",
    "GitHub 仓库": "GitHub repository",
    "正在检查 GitHub 新版本...": "Checking GitHub releases...",
    "检查更新失败，请稍后重试": "Update check failed, please retry",
    "自动更新失败": "Auto-update failed",
    "窗口控制": "Window controls",
    "最小化": "Minimize",
    "最大化": "Maximize",
    "向下还原": "Restore",
    "关闭窗口": "Close window",
    "编辑抽屉": "Detail drawer",
    "设置": "Settings",
    "关闭": "Close",
    "ArkBridge 运行环境检测与网页连接向导": "ArkBridge Environment Check & Web Connection Guide",

    "统计周期切换": "Switch time range",
    "统计周期": "Range",
    "今日": "Today",
    "近 24 小时": "24h",
    "近 30 天": "30d",
    "30天": "30d",
    "本次启动": "Session",
    "本次": "Session",
    "今日调用总次数": "Calls Today",
    "调用总次数": "Total Calls",
    "随时响应新调用": "Ready for incoming calls",
    "等待新的工具调用": "Waiting for tool calls",
    "调用成功与异常": "Success & Errors",
    "成功率": "Success Rate",
    "全部成功": "All succeeded",
    "运行稳定无报错": "Healthy · Zero errors",
    "零异常": "0 errors",
    "异常": "Errors",
    "平均响应耗时": "Avg Latency",
    "等待产生调用记录": "Waiting for call activity",
    "等待产生耗时记录": "Waiting for latency samples",
    "等待产生工具调用记录": "Waiting for tool call activity",
    "等待产生响应耗时样本": "Waiting for response latency samples",
    "当前统计周期内暂无工具调用记录": "No tool calls recorded in this time window",
    "最活跃能力模块": "Top Module",
    "按真实调用次数统计": "Ranked by verified invocations",
    "今日调用频次走势": "Today's Call Volume",
    "近 24 小时调用频次走势": "24h Call Volume",
    "近 30 天调用频次走势": "30-Day Call Volume",
    "本次启动调用频次走势": "Session Call Volume",
    "按时段精确统计": "Aggregated by time bucket",
    "响应耗时走势": "Latency Breakdown",
    "今日响应耗时走势": "Today's Latency Breakdown",
    "近 24 小时响应耗时走势": "24h Latency Breakdown",
    "近 30 天响应耗时走势": "30-Day Latency Breakdown",
    "本次启动响应耗时走势": "Session Latency Breakdown",
    "按响应快慢分段统计": "Grouped by response speed tier",
    "按日均耗分布": "Daily avg latency",
    "近 24h 按小时均耗": "24h hourly avg",
    "近 24h 逐次耗时": "24h per-call latency",
    "今日按小时均耗": "Today hourly avg",
    "今日逐次耗时": "Today per-call latency",
    "本次启动逐次耗时": "Session per-call latency",
    "今日暂无工具执行记录": "No tool executions recorded today",
    "近 24 小时暂无工具执行记录": "No tool executions in the last 24h",
    "近 30 天暂无工具执行记录": "No tool executions in the last 30 days",
    "本次启动暂无工具执行记录": "No tool executions in this session yet",
    "按日分布": "Daily",
    "按小时分布": "Hourly",
    "每 5 分钟分布": "5-min bins",
    "按日调用频次": "Daily call volume",
    "按小时调用频次": "Hourly call volume",
    "每 5 分钟频次": "5-min call volume",
    "近 60 分钟 · 每 5 分钟聚焦": "Last 60m · 5-min buckets",
    "今日活跃时段聚焦": "Today active hours",
    "当日": "Day",
    "该时段": "Slot",
    "极速": "Fast",
    "流畅": "Good",
    "偏慢": "Slow",
    "长耗时": "Heavy",
    "极速 <50ms": "Fast <50ms",
    "流畅 50-200ms": "Good 50-200ms",
    "长耗时 ≥200ms": "Heavy >=200ms",
    "待命": "Standby",
    "连接正常 · 随时响应调用": "Connected · Ready for calls",
    "12 项能力在线": "12 modules online",
    "12 项能力待命中": "12 modules standing by",
    "本地能力": "Local Capability",
    "内置能力": "Built-in",
    "正在写入变更": "Writing changes",
    "正在读取数据": "Reading data",
    "正在本机写入变更": "Applying local changes",
    "正在本机读取数据": "Reading local data",
    "写入中": "Writing",
    "读取中": "Reading",
    "刚刚完成": "Just finished",
    "刚刚执行完成": "Just completed",
    "调用未通过": "Call failed",
    "最新未通过": "Latest failed",
    "最新完成": "Latest done",
    "未通过": "Failed",
    "已停用": "Paused",
    "已在能力库暂停该模块": "Module paused in Capabilities",
    "模块当前处于停用状态": "This capability module is currently paused",
    "可在顶部能力库随时重新开启": "Re-enable anytime in Capabilities",

    "实时执行动态": "Live Execution Stream",
    "实时同步": "Live Sync",
    "当前目录": "Workspace",
    "连接状态": "Connection",
    "网页对话协同": "Web Session",
    "本地通道运行正常，随时接收网页端工具请求": "Local bridge healthy · Ready for web agent calls",
    "就绪待唤醒": "Ready",
    "对话调用中": "Active Call",
    "网页对话已联动": "Web Linked",
    "待唤醒 · 久未调用": "Idle · Awaiting @gh",
    "在网页输入框发送 @gh 加指令，即可直接调用本机能力": "Type @gh with your prompt in web chat to invoke local tools",
    "长对话后若网页端未调起工具，发送 @gh 即可重新挂载": "If long chat drops tool binding, send @gh to re-attach instantly",
    "复制 @gh": "Copy @gh",
    "近期改动": "Touched",
    "正在执行": "Running",
    "执行完成": "Completed",
    "最新": "Latest",
    "展开全文": "Expand",
    "收起详情": "Collapse",
    "点击展开或收起完整内容": "Click to expand or collapse full details",
    "等待调用": "Awaiting calls",
    "本机工作区": "Local Workspace",
    "智能体开始调用后，将在此实时展示每一步执行意图、目标文件与耗时":
      "Live step intents, target files, and latencies will stream here once the agent starts calling tools",
    "并行分析中": "Parallel analysis",
    "多路子智能体交叉核对中": "Subagents cross-checking in parallel",
    "多智能体并行协同中": "Multi-agent wave running",
    "并行助手": "Worker",
    "协同分析": "Collaborative analysis",
    "并行分析": "Parallel check",
    "多智能体并行协同": "Multi-agent wave",
    "云端与本机态势实时同步": "Cloud & local wave synced live",
    "协同运行中": "Wave Active",
    "刚刚": "Just now",

    "文件与文档读写": "Files & Docs",
    "文件读写": "Files & Docs",
    "代码读写 · 批量修改 · 文档转写": "Read/Write · Batch · Docs",
    "按行或符号精准读取源码，支持原子级多文件批改与 PDF、Office 文档解析":
      "Read source by line or symbol, apply atomic multi-file edits with syntax checks, and parse PDF/Office docs.",
    "浏览本机目录、精准修改代码、批量读写文件与解析办公文档":
      "Browse local folders, edit code with instant syntax verification, batch read/write files, and parse documents.",
    "包含：文件读取 · 批量修改 · 文档转写": "Read · Batch Edit · Docs",
    "读取文件": "Read File",
    "批量编辑": "Batch Edit",
    "目录管理": "Directories",
    "文档解析": "Doc Parser",

    "全盘与语义检索": "Fast Search",
    "全盘检索": "Fast Search",
    "全文搜索 · 全盘查找 · 文档检索": "Ripgrep · Disk · Docs",
    "毫秒级正则全文检索、Windows 全盘文件名秒搜与本地知识库混合语义搜索":
      "Sub-second ripgrep code search, instant PC-wide filename lookup, and BM25 + vector doc search.",
    "代码库高速全文检索、本机全盘快速查找与文档内容检索":
      "High-speed regex search across repositories, instant PC-wide file lookup, and knowledge doc search.",
    "包含：全文搜索 · 全盘秒搜 · 知识检索": "Grep · Disk Find · Docs",
    "全文搜索": "Regex Grep",
    "全盘查找": "Disk Find",
    "文档检索": "Doc Search",
    "批量查询": "Batch Search",

    "代码版本控制": "Git Control",
    "版本控制": "Git & VCS",
    "改动差异 · 分支提交 · 远端同步": "Diff · Commit · Sync",
    "只读状态与改动差异对比、提交历史追溯，以及暂存、提交、分支切换与远端推送":
      "Inspect repo status, unified diffs, and commit logs, or stage, commit, switch branches, and push safely.",
    "查看仓库改动差异、提交历史记录、切换分支与远端同步":
      "Inspect working tree diffs and commit history, manage branches, and sync with remote repositories.",
    "包含：仓库状态 · 差异对比 · 提交推送": "Status · Diff · Commit",
    "状态差异": "Status & Diff",
    "提交记录": "Commit Log",
    "分支与推送": "Branch & Push",

    "代码智能与图谱": "Code Graph",
    "代码图谱": "Code Graph",
    "语法大纲 · 调用图谱 · 仓库摘要": "AST · Call Graph · Pack",
    "提取类与函数结构大纲、增量构建函数调用影响链、语法树模式匹配与全仓打包":
      "Extract symbol outlines, trace caller/callee impact graphs, run AST pattern queries, and pack repo skeletons.",
    "代码结构分析": "Code Intelligence",
    "提取函数与类结构大纲、追踪调用关系与生成仓库结构摘要":
      "Extract class/function outlines, trace call dependencies, query LSP semantics, and pack repo summaries.",
    "包含：符号大纲 · 调用图谱 · 全仓摘要": "Outline · Graph · Digest",
    "结构大纲": "AST Outline",
    "调用关系": "Call Graph",
    "语法匹配": "AST Match",
    "全仓摘要": "Repo Pack",

    "终端与沙盒编排": "Shell & VM",
    "终端编排": "Shell & VM",
    "预热命令 · 脚本终端 · 组合编排": "Shell · Scripts · WASM",
    "常驻预热终端与 Node/Python 脚本运行、并发类型诊断、持久会话及安全沙盒编排":
      "Run commands in warm PowerShell/Node/Python pools, concurrent build checks, persistent REPLs, and QuickJS code_mode.",
    "终端与脚本运行": "Shell & Script Execution",
    "执行本机命令行、运行本地脚本、交互终端与多步任务组合":
      "Execute local shell commands, Node/Python scripts, persistent REPL terminals, and multi-tool WASM pipelines.",
    "包含：系统终端 · 脚本运行 · 沙盒编排": "Shell · Script · CodeMode",
    "终端命令": "Shell",
    "本地脚本": "Scripts",
    "交互终端": "Terminal",
    "组合执行": "Code Mode",

    "数据分析与图表": "Data & SQL",
    "数据分析": "Analytics",
    "本地 SQL · 表格统计 · 图表渲染": "DuckDB · Parquet · Charts",
    "直接对本地 CSV、JSON、Parquet 与 SQLite 执行高速聚合分析并导出矢量图表":
      "Run read-only DuckDB SQL analytics over local CSV, JSON, Parquet, and SQLite files, and render Mermaid/Typst.",
    "直接对本地表格与数据库运行统计分析查询，生成流程图与文档":
      "Query local spreadsheets and SQLite/Parquet datasets with SQL aggregations, and render vector diagrams.",
    "包含：表格查询 · 聚合统计 · 矢量渲染": "DuckDB · Stats · Diagrams",
    "本地数据查询": "DuckDB SQL",
    "统计聚合": "Aggregations",
    "图表生成": "Diagrams",

    "桌面视觉与操控": "Desktop UI",
    "桌面视觉": "Desktop UI",
    "窗口截图 · 控件识别 · 键鼠控制": "Capture · UIA3 · Control",
    "读取窗口列表与高清截图、提取原生控件树与离线中英文字定位，驱动键鼠交互":
      "Capture windows, inspect native UIA3 accessibility trees, run offline OCR & visual grounding, and drive UI actions.",
    "截取电脑窗口画面、识别界面控件、离线中英识字与键鼠自动化":
      "Capture desktop windows, detect UI controls and offline text coordinates, and automate mouse/keyboard actions.",
    "包含：窗口观测 · 文字定位 · 键鼠操控": "Capture · OCR · Actions",
    "窗口截图": "Screenshots",
    "控件识别": "UI Grounding",
    "离线识字": "Offline OCR",
    "键鼠控制": "UI Actions",

    "浏览器与网页抓取": "Browser CDP",
    "网页操控": "Browser CDP",
    "页面联动 · 元素快照 · 动态抓取": "CDP · UI Audit · Fetch",
    "直连本机浏览器页面元素、控制台与网络请求，支持表单自动化填写与动态网页提取":
      "Inspect live Chrome/Edge DOM, console, and network via CDP, run multi-viewport UI audits, and fetch web pages.",
    "联动本地浏览器标签页、提取页面内容、填表点击与网页正文抓取":
      "Automate Chrome/Edge tabs, run headless multi-viewport layout audits, interact with forms, and extract clean Markdown.",
    "包含：页面快照 · 表单操作 · 网页提取": "DOM · UI Audit · Fetch",
    "页面联动": "CDP Bridge",
    "页面快照": "Snapshots",
    "网络请求": "Network",
    "网页抓取": "Web Fetch",

    "长效记忆与技能": "Memory & SOP",
    "长效记忆": "Memory",
    "长期记忆 · 经验沉淀 · 技能手册": "Vector Memory · Skills",
    "跨会话保存与混合检索项目长期经验记忆，自动发现并按需读取本地专业技能文档":
      "Persist and recall project memories via FTS5 + sqlite-vec hybrid search, and load local SKILL.md guides.",
    "长期记忆与技能": "Memory & Local Skills",
    "跨对话检索项目经验与个人偏好，沉淀常用约定与读取技能手册":
      "Recall project conventions and historical context across sessions, and browse local SKILL.md SOP packages.",
    "包含：记忆检索 · 经验写入 · 本地技能": "Recall · Save · Skills",
    "记忆检索": "Hybrid Recall",
    "经验保存": "Memory Save",
    "技能手册": "Local Skills",

    "智能体与定时调度": "Multi-Agent",
    "智能体调度": "Agents",
    "多智能体 · 后台任务 · 定时触发": "Subagents · Tasks · Cron",
    "异步派发与轮询本地命令行协作任务、追踪后台长耗时作业，管理本地持久化定时计划":
      "Orchestrate web and local subagents with Git Worktree gates, track background jobs, and run local schedules.",
    "调度本机编程助手并行协同执行，查看后台进度与管理定时任务":
      "Coordinate parallel subagents, monitor background task logs, and manage interval or file-watch automations.",
    "包含：协作派发 · 任务追踪 · 定时计划": "Waves · Tasks · Cron",
    "多助手协同": "Multi-Agent",
    "任务进度": "Task Queue",
    "定时执行": "Scheduler",

    "系统巡检与音视频": "Host & Media",
    "系统音视频": "System & AV",
    "主机体检 · 容器诊断 · 离线转写": "Doctor · Docker · Whisper",
    "采集磁盘、端口、进程与工具链健康状态，查看容器日志，支持本地离线音视频转字幕":
      "Inspect disk, ports, processes, toolchains, and Docker/Podman logs, plus offline faster-whisper transcription.",
    "检查磁盘端口与运行进程、诊断环境健康状态及音视频离线转文字":
      "Inspect host resources, listening ports, and containers, run 360 health checks, and transcribe audio/video offline.",
    "包含：主机体检 · 环境诊断 · 音视频转写": "Host · Doctor · Whisper",
    "主机体检": "Host Inspect",
    "环境诊断": "Health Doctor",
    "离线转文字": "Transcribe",

    "凭据金库与扩展桥": "Vault & Hub",
    "金库与扩展": "Vault & Hub",
    "安全代填 · 密钥隔离 · 扩展连接": "AES Vault · MCP Bridge",
    "本地加密保管接口密钥并按白名单域名安全代填，统一桥接与按需调用外部扩展服务":
      "Inject AES-256-GCM encrypted API keys only to allowlisted hosts without exposing plaintext, and bridge external MCPs.",
    "密钥保险箱与扩展": "Secret Vault & Extensions",
    "本机加密保存接口密钥并按白名单自动代填，按需连接第三方扩展服务":
      "Store API credentials encrypted on disk for zero-knowledge HTTPS injection, and connect external MCP servers on demand.",
    "包含：凭据查询 · 安全代填 · 扩展桥接": "Vault · Proxy · MCP Hub",
    "密钥保险箱": "Secret Vault",
    "安全代填": "Auth Proxy",
    "扩展服务": "Extensions",

    "核心能力": "Core Modules",
    "多智能体协同": "Multi-Agent",
    "本地技能": "Local Skills",
    "标准": "Std",
    "网页": "Web",
    "本机": "CLI",
    "可按需独立开启或关闭各项能力，修改后立即生效": "Toggle individual capability modules on or off instantly",
    "一键全部启用": "Enable All",
    "全量模块在线": "All modules active",
    "已开启": "Enabled",
    "已关闭": "Disabled",
    "已启用": "Enabled",
    "未开启": "Disabled",

    "单智能体模式": "Single-Agent Mode",
    "单智能体标准模式": "Single-Agent Mode",
    "默认 · 无额外消耗": "Default · Zero extra quota",
    "单智能体模式 · 无额外消耗": "Single-Agent · Zero extra quota",
    "由单个智能体直接响应并完成任务，速度最快，不会产生任何额外额度消耗。":
      "One agent handles tasks directly with fastest response and zero additional quota overhead.",
    "无额外额度开销 · 适合日常修改与常规操作": "No extra quota cost · Ideal for daily edits & quick lookups",
    "网页多智能体协同": "Web Multi-Agent",
    "网页多智能体已开启": "Web Multi-Agent Active",
    "推荐 · 仅用网页额度": "Recommended · Web quota only",
    "处理复杂任务时自动分出多个网页助手并行查找与交叉核对，不消耗本机其他软件额度。":
      "Spawns parallel web subagents for deep research and cross-checks using only web chat quota—zero local CLI drain.",
    "约增加 1–2 倍网页对话量 · 适合大型分析与对比": "~1-2x extra web chat turns · Ideal for audits & multi-angle reviews",
    "本机多模型协同": "Local Multi-Model",
    "本机多模型已开启": "Local Multi-Model Active",
    "联动本机助手": "Uses local coding CLIs",
    "联合电脑上已安装的其他编程助手共同审阅或分工处理，发挥不同模型的互补优势。":
      "Coordinates installed local coding CLIs for heterogeneous cross-review or isolated Git Worktree builds.",
    "按下方开启项消耗对应本机助手额度": "Uses quota only from local CLIs enabled below",
    "由您决定是否开启多智能体协作，按任务难度自主平衡效果与额度":
      "You control when multi-agent collaboration runs—balance depth vs. quota on demand",
    "本机其他助手零消耗": "Zero local CLI quota drain",
    "多智能体协同模式": "Multi-Agent Collaboration Mode",
    "使用中": "Active",
    "切换": "Select",
    "本机编程助手": "Local Coding Assistants",
    "仅调用已开启项": "Only enabled CLIs can run",
    "当前已锁定 · 不消耗本机额度": "Locked · Zero local CLI quota used",
    "Claude 编程助手": "Claude Code CLI",
    "适合代码交叉审阅与复杂重构": "Cross-model code review & complex refactors",
    "Codex 编程助手": "OpenAI Codex CLI",
    "适合边界逻辑核对与问题复核": "Edge-case logic verification & bug audits",
    "Antigravity 助手": "Antigravity Agent",
    "适合后台长任务异步协助": "Asynchronous long-horizon background tasks",
    "Gemini 本地助手": "Gemini Local CLI",
    "适合本地项目快速批量排查": "Fast batch repository scanning & triage",
    "电脑已就绪": "Installed & Ready",
    "未检测到安装": "Not detected",
    "验证并应用": "Verify & Apply",
    "放弃": "Discard",
    "协同效果统计": "Collaboration Impact",
    "使用过程中自动记录": "Recorded automatically during runs",
    "累计协同次数": "Total Waves",
    "平均单次耗时": "Avg Duration",
    "协助发现问题": "Issues Caught",
    "单智能体": "Single",
    "网页协同": "Web Wave",
    "本机协同": "Local CLI",
    "并行查找": "Parallel Scout",
    "独立复核": "Cross-Review",
    "协同处理": "Isolated Build",
    "方案评估": "Architecture",
    "并行协作": "Collaboration",
    "开启多智能体协同后，实际协作记录会显示在这里":
      "Completed multi-agent collaboration waves and findings will appear here",

    "平台内置增强服务已默认开启，用到时自动按需唤醒，平时不占用系统资源":
      "Built-in enhancements are enabled by default and wake lazily on demand with zero idle memory",
    "+ 添加自定义扩展": "+ Add Custom Extension",
    "添加自定义扩展": "Add Custom Extension",
    "添加自定义扩展服务": "Add Custom Extension Server",
    "官方内置增强 · 按需唤醒": "Built-in Enhancement · Lazy on demand",
    "自定义扩展服务": "Custom Extension Server",
    "自定义接入": "Custom",
    "按需唤醒": "On-Demand",
    "自定义接入的扩展服务，支持按需调用与统一安全保护。":
      "User-configured external MCP service protected by ArkBridge security middleware.",
    "网页浏览器自动化": "Playwright Browser Automation",
    "跨页面自动导航、智能填写表单、元素截图与端到端交互验证":
      "Headless or headed multi-page navigation, form filling, element screenshots, and E2E testing.",
    "自动填表": "Form Fill",
    "页面交互": "Page Actions",
    "元素截图": "Captures",
    "开源框架最新文档": "Up-to-Date Framework Docs",
    "实时拉取主流开发框架最新官方接口文档与示例，消除旧版本误差":
      "Fetch version-accurate official API documentation and code examples to eliminate outdated hallucinations.",
    "官方文档": "Official Docs",
    "新版接口": "Latest APIs",
    "代码示例": "Examples",
    "代码语义重构助手": "Semantic Code Refactoring (Serena)",
    "跨文件精准定位函数与类定义、追踪引用关系与工程级安全重构":
      "Language-server powered go-to-definition, cross-file reference tracking, and project-wide refactoring.",
    "定义定位": "Definitions",
    "引用追踪": "References",
    "安全重命名": "Safe Rename",
    "多数据库统一查询": "Unified Database Inspector (DBHub)",
    "统一连接常见关系型数据库，支持表结构浏览与只读安全查询":
      "Inspect schemas and run safe queries across PostgreSQL, MySQL, SQLite, and SQL Server.",
    "表结构浏览": "Schemas",
    "安全只读": "Safe Query",
    "跨库查询": "Multi-DB",
    "全盘文件毫秒秒搜": "Instant PC-Wide File Search",
    "基于本地系统索引瞬时定位电脑任意位置文件，告别漫长目录遍历":
      "Locate files anywhere on disk in milliseconds via native NTFS/OS indexing without slow directory walks.",
    "毫秒定位": "Sub-ms",
    "全盘索引": "OS Index",
    "按名速查": "Instant Find",
    "屏幕视觉控件解析": "Visual UI Element Grounding",
    "智能识别复杂软件画面中的按钮与图标，提取精准点击交互位置":
      "Detect interactive icons and buttons inside custom-drawn, DirectX, or Canvas windows with exact coordinates.",
    "图标识别": "Icon Detect",
    "坐标提取": "Bounding Boxes",
    "复杂界面": "Custom UIs",
    "网页正文提取": "Web Content Fetcher",
    "抓取网页并转换为干净易读的正文排版，方便智能体快速阅读外部参考资料。":
      "Fetch web pages and convert HTML into clean, structured Markdown for fast agent reading.",
    "时区与时间换算": "Time & Timezone Converter",
    "提供全球标准时区查询、夏令时识别与跨时区精确时间换算。":
      "Query global IANA timezones, DST rules, and accurate cross-timezone conversions.",
    "仓库历史深检": "Git History Deep Inspector",
    "提供跨分支提交检索、文件历史追溯与结构化代码差异对比增强。":
      "Cross-branch commit search, file blame/history tracing, and structured diff inspection.",
    "多目录文件参考": "Reference Directory Reader",
    "按需挂载额外的标准文件目录参考通道，与核心文件模块互补使用。":
      "Mount isolated reference directories via the official MCP filesystem server.",
    "多步结构化推理": "Sequential Thinking Scratchpad",
    "把复杂问题拆解为可回溯、可修正的分步推理链条，提升复杂方案严密性。":
      "Break complex engineering problems into revisable, step-by-step reasoning chains.",
    "实体关系知识图谱": "Entity Knowledge Graph",
    "用节点和关系网长期记住项目中的关键人物、模块与概念关联。":
      "Persist entities, module dependencies, and domain relationships in a queryable graph.",
    "服务唯一标识（英文或数字）": "Service ID (letters, digits, hyphens)",
    "例如 playwright": "e.g. playwright",
    "唤醒与运行策略": "Startup Policy",
    "按需自动唤醒（空闲零内存，推荐）": "Wake lazily on demand (0 idle RAM, recommended)",
    "后台常驻运行": "Keep warm in background",
    "本地启动命令（每行一个参数）或远程 HTTP 地址": "Local launch command (one arg per line) or remote HTTP URL",
    "保存并立即生效": "Save & Enable",
    "移除": "Remove",

    "集中查阅个人全局与项目专属技能手册，点击左侧条目即可排版精读":
      "Browse personal global and workspace SKILL.md playbooks in a clean, formatted reader",
    "技能来源筛选": "Filter skills by source",
    "搜索技能名称或用途...": "Search skill name or purpose...",
    "清空搜索": "Clear search",
    "个人": "Personal",
    "项目": "Workspace",
    "个人技能": "Personal Skill",
    "项目技能": "Workspace Skill",
    "个人通用工作流指南": "Personal reusable workflow guide",
    "项目专属规范指南": "Workspace-specific engineering SOP",
    "未找到匹配的技能条目": "No matching skills found",
    "技能说明手册": "Skill Playbook",
    "从左侧选择任意技能即可阅读排版后的详细说明": "Select any skill on the left to read its formatted guide",
    "复制名称": "Copy Name",
    "已复制技能名称": "Skill name copied",
    "正在读取本地技能手册...": "Loading local skill guide...",
    "暂无技能正文内容": "This skill file has no body content",
    "暂无技能说明内容": "No skill content available",

    "当前运行权限级别": "Permission Profile",
    "支持随时一键无感切换": "Live switch · No restart",
    "已开启紧急暂停写入锁": "Emergency write freeze (423)",
    "主动隐私防线状态": "Active Privacy Guards",
    "敏感目录与明文抹除双重在线": "Path lock & redaction active",
    "建议保持路径与密钥抹除开启": "Keep path & secret guards on",
    "隐私脱敏统计": "Reversible Masking",
    "可在右侧预览效果并随时开启": "Preview & toggle on the right",
    "原生常驻就绪": "Native warm ready",
    "毫秒级响应": "Sub-ms latency",
    "已配置开机后台自动运行": "Background autostart active",
    "本机加密保存 · 明文不出本机": "AES-256-GCM · Local only",
    "三级运行权限模式": "Permission Profiles",
    "即时生效": "Live Effect",
    "运行权限模式": "Permission profile",
    "生效中": "Active",
    "只读保护模式": "Read-Only Guard",
    "只读保护": "Read-Only",
    "零修改风险": "Zero write risk",
    "仅允许浏览代码、全文检索与桌面观察，禁止一切写入和命令运行":
      "Allows code reading, search, and UI observation only; blocks all file edits and shell commands.",
    "日常标准模式": "Standard Balanced",
    "日常标准": "Standard",
    "平衡推荐": "Balanced",
    "允许在授权目录内读写编辑与安全构建，高危破坏性系统指令受控拦截":
      "Allows file edits and safe builds inside authorized directories while blocking destructive system commands.",
    "完全掌控模式": "Full Power Mode",
    "完全掌控": "Full Power",
    "全能力解锁": "Full local control",
    "开放全部文件、常驻脚本、桌面操控与浏览器自动化能力，配合脱敏护盾":
      "Unlocks full filesystem, warm scripts, desktop UIA3, and browser automation protected by SecretShield.",
    "主动安全与系统运行开关": "Active Security & System Switches",
    "修改后立即生效": "Changes take effect immediately",
    "紧急暂停一切写入": "Emergency Freeze All Writes (HTTP 423)",
    "开启后瞬间冻结所有文件修改、删除与脚本命令执行，仅保留安全只读浏览。":
      "Instantly blocks all file edits, deletions, and command execution, leaving only safe read-only tools.",
    "敏感隐私目录保护": "Sensitive Credential Directory Guard",
    "自动拦截对系统私钥、浏览器密码库与云账号凭据的越权读取请求。":
      "Automatically blocks unauthorized reads targeting SSH/GPG keys, browser password DBs, and cloud credentials.",
    "返回文本密钥自动抹除": "Outbound SecretShield Redaction",
    "工具输出离开本机前自动扫描并抹除意外打印的令牌、私钥与数据库连接密码。":
      "Scans and scrubs accidentally printed API tokens, private keys, and DB passwords before responses leave device.",
    "开机自动后台静默启动": "Silent Background Launch at Login",
    "登录电脑后在后台自动启动本地服务与连接通道，无需每次手动打开。":
      "Automatically starts ArkBridge daemon and tunnel in the background when you sign in.",
    "默认受保护的高敏隐私范围": "Protected High-Sensitivity Credential Zones",
    "默认重点保护": "Always Guarded",
    "SSH 与 GPG 私钥库": "SSH & GPG Private Keys",
    "浏览器密码与登录态": "Browser Passwords & Cookies",
    "云厂商与容器凭据": "Cloud & Container Credentials",
    "环境变量密钥清单": "Dotenv & Secret Configs",
    "系统账户与证书存储": "OS Account & Cert Stores",
    "SAM · Windows 凭据库": "SAM · Windows Credential Vault",
    "本地密钥保险箱": "Zero-Knowledge Secret Vault",
    "AES-256-GCM 本地加密库": "AES-256-GCM Encrypted Store",
    "隐私脱敏预览": "Reversible Masking Lab",
    "全局双向脱敏已开启": "Bidirectional masking active",
    "全局开关未开启": "Global masking off",
    "双向隐私脱敏开关": "Toggle bidirectional privacy masking",
    "+ 存入新密钥": "+ Store New Secret",
    "发往云端大模型前自动将密钥、连接串与隐私邮箱替换为可逆占位符；当大模型传回占位符调用本机工具时，在本地内存中毫秒级无损还原，真实明文永不出境。":
      "Replaces outbound keys, DSNs, and emails with reversible {{ARK_MASK_*}} placeholders in RAM, and seamlessly restores them locally when passed back into tool calls.",
    "测试样本：": "Sample:",
    "接口密钥与邮箱": "API Keys & Email",
    "数据库连接密码": "Database DSN",
    "云平台访问令牌": "Cloud Access Key",
    "本机原始敏感内容（输入或粘贴测试）": "Local Raw Sensitive Input (type or paste to test)",
    "仅驻留本地内存": "Stays in local RAM",
    "云端大模型实际可见的脱敏文本": "Sanitized Text Seen by Cloud LLM",
    "已剥离敏感明文": "Plaintext stripped",
    "正在生成实时脱敏对照结果...": "Generating live masking preview...",
    "内存往返无损还原校验通过：占位符可 100% 精确还原为原始密钥":
      "Round-trip verification passed: placeholders restore 100% losslessly in local RAM",
    "正在执行往返还原一致性校验...": "Verifying lossless round-trip restoration...",
    "提示：当前样本未触发敏感特征占位符": "Note: current sample contains no sensitive token patterns",
    "0 字节明文外泄": "0 Bytes Leaked",
    "将第三方平台接口令牌（如 GitHub、阿里云、OpenAI 等）以 AES-256-GCM 高强度加密保存在本机，仅在请求你授权的白名单域名时由本地网关自动注入请求头，大模型全程只用别名、看不见任何密钥字符。":
      "Encrypts third-party API tokens on disk with AES-256-GCM and injects them only into allowlisted HTTPS hosts—LLMs use aliases and never see raw secrets.",
    "第一步": "Step 1",
    "设置好记的密钥别名": "Create a clean alias",
    "例如 github_pat": "e.g. github_pat",
    "第二步": "Step 2",
    "锁定允许发送的域名": "Lock allowed HTTPS domains",
    "防止密钥发往陌生站点": "Blocks exfiltration to unknown hosts",
    "第三步": "Step 3",
    "网关后台自动代填鉴权": "Proxy injects header locally",
    "大模型零明文完成调用": "Zero plaintext in LLM context",
    "已加密锁定": "AES-256 Locked",
    "白名单域名：": "Allowed domains: ",
    "未限制": "Unrestricted",
    "移除此密钥": "Delete secret",
    "本地密钥保险箱当前为空": "Secret Vault is currently empty",
    "存入外部接口密钥或绑定系统环境变量后，智能体即可通过别名安全调用第三方接口，彻底杜绝在聊天窗口粘贴明文密钥。":
      "Store an API token or bind an environment variable so agents can call external APIs by alias without pasting secrets in chat.",
    "+ 立即存入第一枚密钥": "+ Store First Secret",
    "存入本地加密密钥": "Store Encrypted Secret",
    "密钥引用别名（供智能体安全调用）": "Credential Alias (used by agents)",
    "例如 github_token": "e.g. github_token",
    "密钥明文内容（加密落盘后永不可逆向查看）": "Secret Value (write-only AES-256-GCM encrypted)",
    "粘贴密钥，或留空改从本机环境变量读取": "Paste secret, or leave blank to import from host env var",
    "或绑定本机环境变量名（选填）": "Or Bind Host Environment Variable (optional)",
    "例如 GITHUB_TOKEN": "e.g. GITHUB_TOKEN",
    "授权白名单域名（仅允许向这些域名注入密钥，逗号分隔）": "Allowed HTTPS Domains (comma-separated)",
    "AES-256 加密存入本机": "Encrypt & Save Locally",

    "连接向导": "Connection Guide",
    "完成后进入工作台": "Finish setup to enter Studio",
    "环境检测": "1. Health Check",
    "连接方式": "2. Tunnel Mode",
    "配对验收": "3. Pair & Verify",
    "运行环境检测": "Local Runtime Health Check",
    "正在扫描...": "Scanning...",
    "正在检测...": "Checking...",
    "检测中": "Checking",
    "修复中...": "Fixing...",
    "正常": "Ready",
    "已重新检测": "Re-checked",
    "重新检测": "Re-check",
    "下一步": "Next",
    "上一步": "Back",
    "请先修复异常项": "Fix required items first",
    "本机核心服务": "Local Core Microkernel",
    "端口 :28790 运行正常": "Port :28790 listening & healthy",
    "公网隧道组件": "Cloudflare Tunnel Agent",
    "cloudflared 已就绪": "cloudflared binary ready",
    "cloudflared 公网穿透组件已就绪": "cloudflared tunnel agent ready",
    "未检测到 cloudflared": "cloudflared not found",
    "一键安装": "Auto-Install",
    "本地高速搜索": "Native Fast Search (ripgrep)",
    "高速搜索组件已就绪": "Native ripgrep ready",
    "当前使用内置搜索": "Using built-in Node fallback",
    "隐私安全防线": "Privacy & Security Shield",
    "密钥脱敏与目录隔离已开启": "SecretShield & PathGuard active",
    "部分安全开关未开启": "Some safety guards disabled",
    "一键开启": "Enable Guards",
    "选择公网连接方式": "Choose Remote HTTPS Tunnel Mode",
    "公网已在线": "Tunnel Online",
    "二选一": "Pick One",
    "免费 · 免注册": "Free · Zero Signup",
    "当前在线": "Live Now",
    "我没有个人域名": "Quick Ephemeral HTTPS URL",
    "自动分配免费 HTTPS 地址，即开即用（重启后需重新复制）。":
      "Instantly provisions a free trycloudflare.com HTTPS endpoint (URL rotates on daemon restart).",
    "正在分配...": "Provisioning...",
    "使用免费通道": "Use Free Quick Tunnel",
    "永久固定 · 推荐": "Permanent · Recommended",
    "我有自有域名": "Custom Cloudflare Named Domain",
    "绑定你的 Cloudflare 域名，电脑重启地址永久不变。":
      "Binds your own Cloudflare domain so your Gemini Web connector URL never changes across reboots.",
    "输入域名，如 mcp.example.com": "Enter domain, e.g. mcp.example.com",
    "正在启用...": "Activating...",
    "使用固定域名": "Use Custom Domain",
    "正在连接...": "Connecting...",
    "接入 Gemini 网页版": "Connect to Gemini Web",
    "复制": "Copy",
    "已复制": "Copied",
    "更换": "Rotate",
    "更换中...": "Rotating...",
    "HTTPS 地址就绪": "HTTPS Endpoint Ready",
    "本地地址": "Local Endpoint",
    "正在分配公网 HTTPS 地址，请稍候...": "Provisioning public HTTPS URL, please wait...",
    "已复制连接地址": "Endpoint URL copied",
    "复制地址": "Copy URL",
    "第 1 步": "Step 1",
    "打开工具菜单": "Open Tools Menu",
    "点击 Gemini 输入框下方": "Click below the Gemini prompt box:",
    "+ / 工具": "+ / Tools",
    "第 2 步": "Step 2",
    "粘贴连接地址": "Paste MCP Endpoint",
    "添加自定义 MCP 并粘贴上方地址": "Add custom MCP server and paste the URL above",
    "第 3 步": "Step 3",
    "勾选开关即用": "Enable Connector",
    "勾选刚添加的开关，整场对话生效": "Toggle the connector on to activate for your chat",
    "正在测试本机与公网连接...": "Verifying local & public HTTPS handshake...",
    "连接正常": "Handshake Verified",
    "点击右下角「立即验收」测试连接是否畅通": "Click 'Verify Now' below to test end-to-end connectivity",
    "待验收": "Pending Check",
    "已复制测试提问，可粘贴到 Gemini 发送": "Sample prompt copied—paste into Gemini to test",
    "正在验收...": "Verifying...",
    "重新验收": "Re-verify",
    "立即验收": "Verify Now",
    "开始使用": "Enter Studio",
    "桌面与系统巡检": "Desktop & Host Check",
    "项目代码秒搜": "Instant Repo Scan",
    "本地脚本实测": "Warm Script Benchmark",
    "帮我看看现在电脑桌面上打开了哪些软件窗口，并巡检一下本机磁盘剩余空间和主要监听端口":
      "List currently open desktop windows and inspect local disk free space and active listening ports",
    "帮我快速扫描本机 D 盘项目目录的核心文件结构，总结技术栈与模块分工":
      "Quickly scan my local project directory structure and summarize its tech stack and module boundaries",
    "帮我在本机运行一段 Node 测试脚本，测量当前 CPU 与磁盘读写响应耗时":
      "Run a short local Node benchmark script to measure CPU and disk I/O latency",
    "跨文件并行分析与交叉核对": "Cross-file parallel analysis & review",
    "极速 &lt;50ms": "Fast <50ms",
    "· 已收到网页端实时调用": "· Live web call verified",
    "RTK 省 ~0": "RTK saved ~0",
    "已自动安装好 cloudflared 公网连接组件": "Installed cloudflared tunnel agent automatically",
    "自动安装未成功，请检查网络连接后重试": "Auto-install failed; please check network and retry",
    "已自动安装高速搜索组件": "Installed fast search engine (ripgrep) automatically",
    "自动安装未成功，将继续使用内置搜索功能（不影响正常连接）": "Using built-in Node search fallback (connection unaffected)",

    "读取文件与目录": "Read Files & Folders",
    "编辑与保存文件": "Edit & Save Files",
    "管理文件与目录": "Manage Files",
    "搜索文件与代码": "Search Code & Files",
    "运行脚本或命令": "Run Shell & Scripts",
    "查看版本库状态": "Inspect Git Status",
    "执行版本库同步": "Run Git Action",
    "分析代码结构": "Analyze Code Structure",
    "运行组合脚本": "Run Sandbox Pipeline",
    "分析本地数据表": "Query Local Data",
    "渲染矢量图表文档": "Render Diagram",
    "整理项目全貌摘要": "Pack Repo Digest",
    "查看主机运行状态": "Inspect Host Status",
    "观察桌面窗口画面": "Observe Desktop UI",
    "执行桌面键鼠操作": "Control Desktop UI",
    "操控浏览器页面": "Automate Browser",
    "抓取网页正文内容": "Fetch Web Page",
    "派发智能体协同任务": "Dispatch Subagents",
    "检查后台任务进度": "Check Background Tasks",
    "检索长效记忆": "Recall Memory",
    "保存重要记忆": "Save Memory",
    "读取本地技能手册": "Read Local Skill",
    "桥接外部扩展服务": "Call Extension MCP",
    "查询保险箱条目": "Query Secret Vault",
    "安全代填接口请求": "Vault Auth Proxy",
    "运行环境健康自检": "Run DevOps Doctor",
    "管理定时自动任务": "Manage Scheduler",
    "音视频离线转文字": "Transcribe Media",
    "全盘快速搜索文件": "Instant Disk Find",
    "搜索项目文档": "Search Docs",
    "分析函数调用图谱": "Trace Call Graph",
    "匹配语法树结构": "AST Pattern Match",
    "解析办公与PDF文档": "Parse Office/PDF",
    "读取文件内容": "Read file",
    "读取单文件": "Read file",
    "批量读取文件": "Batch read files",
    "浏览文件夹": "List folder",
    "浏览目录列表": "List directory",
    "浏览目录结构": "List directory tree",
    "解析文档内容": "Parse document",
    "解析本地文档": "Parse local document",
    "修改文件内容": "Edit file",
    "精准修改代码": "Edit code",
    "编辑代码文件": "Edit code file",
    "创建新文件": "Create file",
    "创建本地文件": "Create local file",
    "创建或覆盖文件": "Write file",
    "批量修改代码": "Batch edit code",
    "批量修改多文件": "Multi-file edit",
    "语法树重构": "AST refactor",
    "执行语法树结构重构": "Run AST refactor",
    "按符号替换代码": "Edit symbol",
    "跨文件安全重命名符号": "Rename symbol across files",
    "运行本地脚本": "Run local script",
    "脚本运行": "Run script",
    "执行系统命令": "Run shell command",
    "命令行执行": "Execute command",
    "执行本地终端命令": "Run terminal command",
    "执行批量构建校验": "Run build checks",
    "批量构建校验": "Batch build check",
    "并发执行质量检查": "Run parallel checks",
    "代码静态诊断": "Static diagnostics",
    "运行静态类型与语法诊断": "Run type & syntax diagnostics",
    "运行 Python 脚本验证": "Run Python script",
    "运行 Node 验证脚本": "Run Node script",
    "操作交互终端": "Interactive terminal",
    "交互终端会话": "Terminal session",
    "进程与端口管理": "Processes & ports",
    "检查本地进程与端口": "Inspect processes & ports",
    "网页内容抓取": "Fetch web page",
    "抓取网页参考数据": "Fetch web reference",
    "全文检索代码": "Search code",
    "代码全文检索": "Search code",
    "按文件名检索": "Find files by name",
    "查找目标文件": "Find files",
    "全盘毫秒秒搜": "Instant disk search",
    "向量语义搜文档": "Semantic doc search",
    "检索知识文档": "Search knowledge docs",
    "批量联合检索": "Batch search",
    "提取代码大纲": "Extract outline",
    "批量提取大纲": "Batch outlines",
    "追踪调用图谱": "Trace call graph",
    "分析代码符号与调用图": "Analyze symbols & call graph",
    "构建 PageRank 仓库核心骨架图": "Build PageRank repo map",
    "提取仓库 AST 签名骨架": "Extract repo AST skeleton",
    "打包项目上下文摘要": "Pack project context brief",
    "调用外部扩展能力": "Call external MCP",
    "查询扩展服务": "List extensions",
    "查看精选外部 MCP 预设目录": "Browse MCP presets",
    "检索联邦 MCP 工具": "Search federated MCP tools",
    "执行桌面视觉操作": "Desktop UI action",
    "执行本地助手能力": "Run local capability",
    "扫描桌面窗口": "List desktop windows",
    "截取窗口画面": "Capture window",
    "截取全屏画面": "Capture desktop",
    "离线屏幕识字": "Offline screen OCR",
    "定位屏幕文字坐标": "Locate screen text via OCR",
    "提取窗口控件树": "Extract UI control tree",
    "图像模板匹配": "Template image match",
    "桌面视觉分析": "Desktop visual inspect",
    "视觉定位桌面控件与文字坐标": "Visual UI grounding",
    "视觉审阅桌面界面截图": "Visual screenshot review",
    "观测桌面窗口状态": "Observe desktop windows",
    "唤醒置顶窗口": "Focus window",
    "模拟鼠标点击": "Simulate click",
    "自动输入文本": "Type text",
    "发送快捷键": "Send hotkey",
    "执行界面几何溢出与布局体检": "Multi-viewport UI layout audit",
    "视觉定位真机界面图标与文字": "Android visual UI grounding",
    "探测在线 Android 真机设备": "Detect Android devices",
    "提取真机屏幕无障碍控件树": "Android accessibility snapshot",
    "真机多步原子操作": "Android batch actions",
    "点击操作": "Tap element",
    "环境健康全面体检": "360 Health check",
    "执行本地环境全面体检": "Run full environment doctor",
    "巡检容器状态": "Inspect containers",
    "巡检本地容器运行状态": "Inspect local containers",
    "查看容器运行日志": "Read container logs",
    "巡检主机磁盘剩余空间": "Check disk space",
    "巡检本机活跃监听端口": "Check listening ports",
    "查看本机运行进程列表": "List running processes",
    "检查本地开发工具链版本": "Check local toolchains",
    "巡检主机运行状态": "Inspect host overview",
    "检索历史记忆": "Recall memory",
    "检索项目本地记忆": "Recall project memory",
    "保存项目本地记忆": "Save project memory",
    "渲染矢量图表": "Render diagram",
    "状态检查": "Status check",
    "状态查询": "Status query",
    "检查 Git 仓库状态": "Check Git status",
    "代码差异比对": "Git diff",
    "核对 Git 代码改动差异": "Inspect Git diff",
    "改动统计概览": "Diff summary",
    "提交历史记录": "Commit history",
    "查阅 Git 提交历史": "Read Git log",
    "暂存已修改文件": "Stage modified files",
    "推送提交至远端仓库": "Push commits to remote",
    "执行沙盒组合编排脚本": "Run QuickJS code_mode script",
    "运行本地数据统计查询": "Run DuckDB SQL query",
    "调度本地编程助手协同任务": "Dispatch subagent task",
    "查询后台任务执行进度": "Query background task",
    "配置本地定时自动化任务": "Configure local schedule",
    "查阅本地技能参考手册": "Read local SKILL.md",
    "查询密钥保险箱白名单": "Query vault allowlist",
    "通过保险箱安全代填请求": "Send vault-authenticated request",
    "BM25 检索大输出溢出片段": "BM25 search spilled output",
    "按行切片读取溢出输出": "Read spilled output slice",

    "状态已刷新": "Status refreshed",
    "已切换为顶部灵动岛胶囊": "Switched to Dynamic Island pill",
    "请在桌面端窗口中使用切换": "Available inside the desktop app window",
    "请先完成当前连接向导": "Please complete the connection guide first",
    "请先完成 3 步引导验收": "Please complete the 3-step setup guide first",
    "配置完成，欢迎使用 ArkBridge": "Setup complete — welcome to ArkBridge",
    "已自动修复": "Auto-repaired successfully",
    "已开启全部安全防线": "All security guards enabled",
    "已开启敏感目录保护与出境密钥自动抹除防线": "PathGuard & SecretShield enabled",
    "自动安装失败，请检查网络连接": "Auto-install failed; please check network connection",
    "当前连接无需验证码": "No PIN required for current connection mode",
    "请先输入你的自有域名": "Please enter your custom domain first",
    "已启用免费 HTTPS 通道": "Free quick HTTPS tunnel enabled",
    "已选择免费通道，进入配对验收": "Quick tunnel selected — verify pairing next",
    "连接验收通过！": "End-to-end connection verified!",
    "连接未通过，请返回检查环境": "Verification failed — please check previous step",
    "已切换为「单智能体模式」（无额外额度消耗）": "Switched to Single-Agent Mode (0 extra quota)",
    "已开启「网页多智能体协同」（仅使用当前网页额度）": "Enabled Web Multi-Agent (uses web chat quota only)",
    "已开启「本机多模型协同」": "Enabled Local Multi-Model Collaboration",
    "协同模式已更新": "Collaboration mode updated",
    "切换未成功": "Failed to switch mode",
    "已开启该本机编程助手": "Local coding assistant enabled",
    "已关闭该本机编程助手": "Local coding assistant disabled",
    "验证通过，已应用协作改动": "Verification passed — changes applied",
    "已放弃并清理该协作改动": "Discarded isolated worktree changes",
    "操作未完成": "Operation did not complete",
    "已重新启用全部 12 大核心能力模块": "All 12 core capability modules enabled",
    "核心能力模块开关已即时同步": "Capability module state updated live",
    "切换扩展服务未成功": "Failed to toggle extension server",
    "已重新握手该扩展服务": "Extension server reconnected",
    "已停用并移除该扩展服务": "Extension server removed",
    "运行权限级别已切换生效": "Permission profile updated live",
    "主动安全防线设置已更新": "Security guard settings updated",
    "已开启开机后台静默启动": "Background autostart enabled",
    "已关闭开机自动启动": "Background autostart disabled",
    "修改系统计划任务未成功": "Failed to update OS autostart task",
    "已开启全局双向隐私脱敏保护": "Bidirectional privacy masking enabled",
    "已关闭全局双向隐私脱敏": "Bidirectional privacy masking disabled",
    "已复制 @gh，粘贴到网页输入框即可重新唤醒": "Copied @gh — paste in web chat to re-attach",
    "复制未成功，请直接选中文字复制": "Copy failed — please select and copy text manually",
    "已从本机保险箱移除该密钥": "Secret removed from local vault",
    "请填写启动命令或远程服务地址": "Please provide a launch command or remote URL",
    "扩展服务已保存并纳入目录": "Custom extension saved and registered",
    "保存未成功": "Save failed",
    "密钥已加密存入本机保险箱": "Secret encrypted and stored in local vault",
    "存入失败": "Failed to store secret",

    "隧道状态": "Tunnel status",
    "本地": "Local",
    "点击重连外部 MCP": "Reconnect external MCP servers",
    "复制直连端点": "Copy direct endpoint",
    "窗口置顶": "Always on top",
    "取消置顶": "Unpin window",
    "缩回右侧边": "Collapse to right edge",
    "主视图": "Main views",
    "总览": "Overview",
    "日志": "Logs",
    "核心指标": "Key metrics",
    "总调用": "Calls",
    "0 错误": "0 err",
    "Token 用量": "Tokens",
    "入 0 · 出 0": "In 0 · Out 0",
    "P50 延迟": "P50 Latency",
    "Token 用量趋势": "Token usage trend",
    "Token 消耗": "Tokens",
    "入参": "In",
    "返回": "Out",
    "本地 MCP 上下文估算": "Estimated MCP context tokens",
    "延迟趋势": "Latency Trend",
    "近 0 次 · 末次 —": "Last 0 · Latest —",
    "多维工具剖析": "Tool Breakdown",
    "工具剖析": "Breakdown",
    "按 Token": "Tokens",
    "按耗时": "Latency",
    "延迟分布": "Buckets",
    "调用热度": "Activity Pulse",
    "近 24 次脉搏": "Last 24 calls",
    "最近执行": "Recent Calls",
    "点击重连实时流": "Reconnect live SSE stream",
    "重连": "Reconnect",
    "重连中": "Connecting",
    "已离线": "Offline",
    "全部": "All",
    "错误": "Errors",
    "清空当前列表": "Clear current list",
    "清空": "Clear",
    "搜索工具名、参数或结果...": "Search tool, args, or output...",
    "暂无执行记录": "No activity yet",
    "暂无错误记录": "No error records",
    "无匹配搜索结果": "No matching records",
    "直连端点": "Direct Endpoint",
    "复制 OAuth": "Copy OAuth",
    "换新 PIN": "Rotate PIN",
    "吊销 Token": "Revoke Tokens",
    "外部 MCP": "External MCP",
    "检测中...": "Checking...",
    "未配置外部 MCP": "No external MCP configured",
    "按需": "Lazy",
    "直连": "Direct",
    "离线": "Offline",
    "按需工具组（关即省上下文 Token）": "Tool Groups (disable unused to save context)",
    "桌面视觉 (desktop · ~2.8k)": "Desktop Vision (desktop · ~2.8k)",
    "浏览器桥 (browser · ~530)": "Browser Bridge (browser · ~530)",
    "共享记忆 (memory · ~390)": "Shared Memory (memory · ~390)",
    "路径权限 · 允许任意路径": "Path Access · Allow all paths",
    "输入目录路径，如 C:\\workspace\\my-app": "Add allowed directory, e.g. C:\\workspace\\my-app",
    "添加": "Add",
    "未配置白名单目录": "No allowlisted directories",
    "深色": "Dark",
    "浅色": "Light",
    "窗口与停靠": "Window & Docking",
    "鼠标移入右侧自动展开": "Auto-expand on right edge hover",
    "首次活动自动弹出": "Auto-open on first tool call",
    "右侧等高停靠抽屉": "Right-edge docked drawer",
    "打开面板": "Open Drawer",
    "就绪": "Ready",
    "暂停写入 (423)": "Pause Writes (423)",
    "恢复写入": "Resume Writes",
    "终止": "Stop",
    "终止任务": "Stop task",
    "占用": "Lock",
    "释放": "Unlock",
    "均耗时": "Avg",
    "成功": "OK",
    "失败": "Failed",
    "完成": "Done",
    "等待首次 MCP Token 采样": "Waiting for first MCP call sample",
    "等待首次工具调用": "Waiting for first tool call",
    "暂无工具 Token 统计": "No tool token stats yet",
    "暂无工具耗时统计": "No tool latency stats yet",
    "暂无延迟分布数据": "No latency distribution data yet",
    "空闲槽位": "Idle slot",
    "暂无可复制内容": "Nothing to copy",
    "连接中": "Connecting",
    "隧道断": "Tunnel down",
    "重连完成": "Reconnected",
    "重连失败": "Reconnect failed",
    "策略更新失败": "Policy update failed",
    "已添加目录": "Directory added",
    "已移除目录": "Directory removed",
    "已复制直连端点": "Direct endpoint copied",
    "已复制直连链接": "Direct URL copied",
    "已复制 OAuth 端点": "OAuth endpoint copied",
    "已换新 PIN": "OAuth PIN rotated",
    "已吊销全部 Token": "All OAuth tokens revoked",
    "已暂停远程写入 (423)": "Writes paused (HTTP 423)",
    "已恢复写入": "Writes resumed",
    "已允许任意路径": "Unrestricted path access enabled",
    "已开启白名单限制": "Directory allowlist enforced",
    "已更新工具组（秒级热生效）": "Tool groups updated live",
    "已保存弹窗设置": "Auto-open preference saved",
    "已打开右侧抽屉": "Docked drawer opened",
    "打开失败": "Failed to open window",
    "已发送终止信号": "Stop signal sent",
    "终止失败": "Stop failed",
    "任务已终止": "Task terminated",
    "已释放独占锁": "Resource locks released",
    "已清空当前显示": "Feed cleared",
    "已开启鼠标移入右侧展开": "Right-edge hover expand enabled",
    "已改为仅点击右侧把手展开": "Switched to click-to-expand handle",
    "安全热更新未完成": "Hot update did not complete",
    "自动更新中断，当前运行环境完好无损": "Update interrupted — your running environment is untouched",
    "重试热更新": "Retry Update",
    "网络请求异常": "Network request error",
    "自动更新失败": "Auto-update failed"
  };

  const REGEX_ZH_EN = [
    [/^下载更新包失败[：:]\s*(.+)$/, (_, m) => "Failed to download release archive: " + m],
    [/^下载 SHA256SUMS\.txt 失败[：:]\s*(.+)$/, (_, m) => "Failed to download SHA256SUMS.txt: " + m],
    [/^解压更新包失败[：:]\s*(.+)$/, (_, m) => "Failed to extract release archive: " + m],
    [/^公网与本机双向畅通\s*·\s*(\d+)\s*路并发$/, (_, n) => "Tunnel & Local Live · " + n + " mux"],
    [/^点击打开连接设置或切换域名模式[（(](.+)[）)]$/, (_, g) => "Open connection guide or domain mode (" + trSegment(g, false) + ")"],
    [/^公网已连通\s*\((.+)\)$/, (_, d) => "Online (" + d + ")"],
    [/^已连通\s*\((.+)\)$/, (_, d) => "Connected (" + d + ")"],
    [/^远程通道在线\s*\((\d+)\)$/, (_, n) => "Tunnel online (" + n + ")"],
    [/^实时流:\s*(.+)$/, (_, s) => "Live stream: " + s],
    [/^已切换为(.+)$/, (_, m) => "Switched to " + trSegment(m, false)],
    [/^今日调用总次数$/, () => "Calls Today"],
    [/^近 24 小时调用总次数$/, () => "Calls (24h)"],
    [/^近 30 天调用总次数$/, () => "Calls (30d)"],
    [/^本次启动调用总次数$/, () => "Session Calls"],
    [/^(.+)平均响应耗时$/, (_, r) => trSegment(r.trim(), true) + " avg latency"],
    [/^当前并发执行\s*(\d+)\s*项$/, (_, n) => n + (Number(n) === 1 ? " call running" : " calls running")],
    [/^当前(?:有)?\s*(\d+)\s*路子智能体正在并行协同$/, (_, n) => n + (Number(n) === 1 ? " subagent running in parallel" : " subagents running in parallel")],
    [/^(\d+)\s*路子智能体(?:协同中|运行中)$/, (_, n) => n + (Number(n) === 1 ? " subagent active" : " subagents active")],
    [/^(\d+)\s*路子智能体协同\s*·\s*(.+)$/, (_, n, t) => n + " subagents · " + trSegment(t, false)],
    [/^已完成\s*(\d+)\s*路(?:子智能体)?协同$/, (_, n) => "Completed " + n + "-agent wave"],
    [/^(\d+)\s*路并行$/, (_, n) => n + " parallel"],
    [/^最高单日\s*([\d,]+)\s*次\s*·\s*活跃\s*(\d+)\s*天$/, (_, p, d) => "Peak " + p + "/day · Active " + d + "d"],
    [/^最高单时\s*([\d,]+)\s*次\s*·\s*本次启动\s*([\d,]+)\s*次$/, (_, p, s) => "Peak " + p + "/hr · Session " + s],
    [/^累计已响应\s*([\d,]+)\s*次工具请求$/, (_, n) => "Handled " + n + " tool requests"],
    [/^全部成功\s*·\s*0\s*次异常$/, () => "All ok · 0 err"],
    [/^成功\s*([\d,]+)\s*次\s*·\s*异常\s*([\d,]+)\s*次$/, (_, ok, err) => ok + " ok · " + err + " err"],
    [/^([\d,]+)\s*次成功\s*·\s*([\d,]+)\s*次异常$/, (_, ok, err) => ok + " ok · " + err + " err"],
    [/^([\d,]+)\s*次异常$/, (_, n) => n + (Number(n) === 1 ? " error" : " errors")],
    [/^异常\s*([\d,]+)$/, (_, n) => n + " err"],
    [/^极速\(<200ms\)占\s*(\d+)%\s*·\s*最近\s*(.+)$/, (_, pct, ms) => "<200ms " + pct + "% · " + ms],
    [/^(今日|24h|30天|30d|本次)调用\s*([\d,]+)\s*次\s*·\s*占全部\s*(\d+)%$/, (_, r, n, pct) => trSegment(r, true) + " " + n + " · " + pct + "%"],
    [/^(今日|近 24 小时|近 30 天|本次启动)尚未触发工具$/, (_, r) => "No calls (" + trSegment(r, true) + ")"],
    [/^(今日|近 24 小时|近 30 天|本次启动)调用频次走势$/, (_, r) => "Call Volume (" + trSegment(r, true) + ")"],
    [/^峰值\s*([\d,]+)\s*次\s*·\s*(.+)$/, (_, n, rest) => "Peak " + n + " · " + trCompound(rest, false)],
    [/^(今日|近 24 小时|近 30 天|本次启动)暂无工具调用频次记录$/, (_, r) => "No call volume data (" + trSegment(r, true) + ")"],
    [/^(今日|近 24 小时|近 30 天|本次启动)暂无响应耗时样本$/, (_, r) => "No latency samples (" + trSegment(r, true) + ")"],
    [/^中位\s*([^·]+)\s*·\s*均值\s*([^·]+)$/, (_, p, a) => "P50 " + p.trim() + " · Avg " + a.trim()],
    [/^中位\s*([^·]+)$/, (_, p) => "P50 " + p.trim()],
    [/^均值\s*([^·]+)$/, (_, a) => "Avg " + a.trim()],
    [/^占比\s*(\d+)%\s*·\s*(.+)$/, (_, pct, rest) => pct + "% · " + trCompound(rest, false)],
    [/^近\s*([\d.]+(?:ms|s|m))$/, (_, ms) => "last " + ms],
    [/^已耗时\s*([^·]+)$/, (_, t) => t.trim() + " elapsed"],
    [/^耗时\s*([^·]+)$/, (_, t) => t.trim()],
    [/^最近[：:]\s*(.+)$/, (_, rest) => "Last: " + trCompound(rest, false)],
    [/^(今日|24h|30天|30d|本次)已使用\s*(\d+)\/(\d+)\s*项$/, (_, r, a, b) => trSegment(r, true) + " " + a + "/" + b + " used"],
    [/^已开启\s*(\d+)\/(\d+)\s*项$/, (_, a, b) => a + "/" + b + " enabled"],
    [/^(今日|24h|30天|30d|本次)已调用\s*([\d,]+)\s*次\s*·\s*成功率\s*([\d.]+)%$/, (_, r, n, pct) => trSegment(r, true) + " " + n + " calls · " + pct + "% ok"],
    [/^(今日|24h|30天|30d|本次)\s+([\d,]+)\s*次调用\s*·\s*成功率\s*([\d.]+)%$/, (_, r, n, pct) => trSegment(r, true) + " " + n + " calls · " + pct + "% ok"],
    [/^连接正常\s*·\s*(今日|24h|30天|30d|本次)已响应\s*([\d,]+)\s*次调用$/, (_, r, n) => "Connected · " + n + " calls (" + trSegment(r, true) + ")"],
    [/^刚刚完成[：:]\s*(.+)（耗时\s*(.+)）$/, (_, l, t) => "Done: " + trCompound(l, false) + " (" + t + ")"],
    [/^调用未通过[：:]\s*(.+)（耗时\s*(.+)）$/, (_, l, t) => "Failed: " + trCompound(l, false) + " (" + t + ")"],
    [/^最新完成[：:]\s*(.+)（耗时\s*(.+)）$/, (_, l, t) => "Latest: " + trCompound(l, false) + " (" + t + ")"],
    [/^最新未通过[：:]\s*(.+)（耗时\s*(.+)）$/, (_, l, t) => "Latest failed: " + trCompound(l, false) + " (" + t + ")"],
    [/^并行执行中[：:]\s*(\d+)\s*项能力\s*·\s*(\d+)\s*个任务$/, (_, m, n) => "Parallel: " + m + " modules · " + n + " tasks"],
    [/^(.+)\s+等\s+(\d+)\s*项并发运行$/, (_, names, n) => names.split(/\s*\/\s*/).map((s) => trSegment(s.trim(), false)).join(" / ") + " · " + n + " active"],
    [/^(\d+)\s*并发$/, (_, n) => n + " active"],
    [/^(\d+)\s*路并发\s*·\s*已耗时\s*(.+)$/, (_, n, t) => n + " parallel · " + t],
    [/^调用\s*([\d,]+)\s*次\s*·\s*占比\s*(\d+)%\s*·\s*平均耗时\s*(.+)\s*·\s*异常\s*(\d+)\s*次$/, (_, c, p, ms, e) => c + " calls · " + p + "% · avg " + ms + " · " + e + " err"],
    [/^([\d,]+)\s*次\s*·\s*(\d+)%\s*·\s*均\s*(.+)$/, (_, c, p, ms) => c + " · " + p + "% · avg " + ms],
    [/^(.+)\s*·\s*(当日|该时段)调用\s*([\d,]+)\s*次\s*\(成功\s*([\d,]+)\s*次\s*·\s*均耗\s*(.+)\)$/, (_, l, _u, c, ok, ms) => l + " · " + c + " calls (" + ok + " ok · avg " + ms + ")"],
    [/^(.+)\s*·\s*均耗\s*(.+)\s*\(([\d,]+)\s*次\)$/, (_, l, ms, c) => l + " · avg " + ms + " (" + c + " calls)"],
    [/^参数设置\s*·\s*(.+)$/, (_, id) => "Settings · " + id],
    [/^含\s*(\d+)\s*张图\s*·\s*MCP\s*上下文估算$/, (_, n) => n + " images · MCP context est."],
    [/^重连\s+(.+)$/, (_, l) => "Reconnect " + l],
    [/^已连\s*\((\d+)\s*工具\)$/, (_, n) => "Connected (" + n + " tools)"],
    [/^正在重连\s+(.+)\.\.\.$/, (_, id) => "Reconnecting " + id + "..."],
    [/^Token:\s*入\s*~(.+)\s*·\s*出\s*~(.+)$/, (_, a, b) => "Token: In ~" + a + " · Out ~" + b],
    [/^共\s*~(.+)\s*\(入\s*(.+)\s*·\s*出\s*(.+)\)$/, (_, tot, a, b) => "Total ~" + tot + " (In " + a + " · Out " + b + ")"],
    [/^环境重新检测完成[：:]\s*(\d+)\/(\d+)\s*项正常$/, (_, ok, n) => "Health check complete: " + ok + "/" + n + " healthy"],
    [/^已启用固定域名\s+(.+)$/, (_, d) => "Pinned domain enabled: " + d],
    [/^已设置域名\s+(.+)$/, (_, d) => "Custom domain saved: " + d],
    [/^已更换验证码[：:]\s*(.+)$/, (_, p) => "PIN rotated: " + p],
    [/^已开启增强服务[：:]\s*(.+)$/, (_, n) => "Extension enabled: " + trSegment(n, false)],
    [/^已关闭增强服务[：:]\s*(.+)$/, (_, n) => "Extension disabled: " + trSegment(n, false)],
    [/^请求未成功\s*\((\d+)\)$/, (_, s) => "Request failed (" + s + ")"],
    [/^外观主题[：:]\s*(.+)（点击切换）$/, (_, n) => "Theme: " + trSegment(n, false) + " (click to cycle)"],
    [/^(\d+)\s*项能力在线$/, (_, n) => n + " modules online"],
    [/^(\d+)\s*项能力待命中$/, (_, n) => n + " modules standby"],
    [/^待唤醒\s*·\s*(\d+)\s*分钟未调用$/, (_, m) => "Idle · " + m + "m ago"],
    [/^正在执行[：:]\s*(.+)$/, (_, rest) => "Running: " + trCompound(rest, false)],
    [/^正在并行协同[：:]\s*(.+)$/, (_, rest) => "Parallel wave: " + trCompound(rest, false)],
    [/^最新完成[：:]\s*(.+)$/, (_, rest) => "Latest: " + trCompound(rest, false)],
    [/^最新进展[：:]\s*(.+)$/, (_, rest) => "Progress: " + trCompound(rest, false)],
    [/^正在执行\s*(\d+)\s*项$/, (_, n) => n + " running"],
    [/^最近\s*(\d+)\s*步记录$/, (_, n) => "Last " + n + (Number(n) === 1 ? " step" : " steps")],
    [/^(今日|24h|30天|30d|本次)\s+([\d,]+)\s*条记录$/, (_, r, n) => trSegment(r, false) + " · " + n + (Number(n) === 1 ? " entry" : " entries")],
    [/^(今日|24h|30天|30d|本次)暂无记录$/, (_, r) => trSegment(r, false) + " · 0 entries"],
    [/^中位\s*(.+)$/, (_, v) => "Median " + v.trim()],
    [/^均值\s*(.+)$/, (_, v) => "Avg " + v.trim()],
    [/^峰值\s*([\d,]+)\s*次$/, (_, n) => "Peak " + n],
    [/^已启用\s*(\d+)\s*\/\s*(\d+)$/, (_, a, b) => a + " / " + b + " enabled"],
    [/^(\d+)\s*\/\s*(\d+)\s*正常(.*)$/, (_, a, b, tail) => a + " / " + b + " healthy" + (tail.includes("已刷新") ? " · Refreshed" : "")],
    [/^(\d+)\s*\/\s*3\s*开启$/, (_, a) => a + " / 3 active"],
    [/^全局已启用\s*·\s*已还原\s*([\d,]+)\s*处$/, (_, n) => "Active · " + n + " restored"],
    [/^近\s*30\s*天(?:累计响应|调用)\s*([\d,]+)\s*次$/, (_, n) => n + " calls in 30d"],
    [/^平均耗时\s*([^·]+)$/, (_, ms) => "Avg " + ms.trim()],
    [/^均\s*([^·]+)$/, (_, ms) => "avg " + ms.trim()],
    [/^已授权\s*(\d+)\s*项本机助手$/, (_, n) => n + " local CLIs authorized"],
    [/^有\s*(\d+)\s*项独立协作改动待确认$/, (_, n) => n + " isolated worktree changes pending review"],
    [/^开启(.+)$/, (_, name) => "Toggle " + trSegment(name, false)],
    [/^(.+)开关$/, (_, name) => trSegment(name, false) + " toggle"],
    [/^共\s*(\d+)\s*项技能$/, (_, n) => n + (Number(n) === 1 ? " skill" : " skills")],
    [/^全部\s*\((\d+)\)$/, (_, n) => "All (" + n + ")"],
    [/^个人\s*\((\d+)\)$/, (_, n) => "Personal (" + n + ")"],
    [/^项目\s*\((\d+)\)$/, (_, n) => "Workspace (" + n + ")"],
    [/^([\d,]+)\s*枚密钥$/, (_, n) => n + (Number(n) === 1 ? " secret" : " secrets")],
    [/^验证码\s+(.+)$/, (_, p) => "PIN " + p],
    [/^已复制验证码\s+(.+)$/, (_, p) => "Copied PIN " + p],
    [/^测试提问[：:]\s*(.+)$/, (_, l) => "Test prompt: " + trSegment(l, false)],
    [/^本机\s*(\d+ms)(.*)$/, (_, ms, tail) => "Local " + ms + trCompound(tail, false)],
    [/^端口\s*:(\d+)\s*运行正常$/, (_, p) => "Port :" + p + " listening & healthy"],
    [/^RTK\s*省\s*(.+)$/, (_, s) => "RTK saved " + s],
    [/^·\s*(.+)$/, (_, rest) => "· " + trCompound(rest, false)],
    [/^已收到网页端实时调用$/, () => "Live web call verified"],

    [/^浏览目录\s+(.+)$/, (_, p) => "List dir " + p],
    [/^批量读取\s*(\d+)\s*个源码文件$/, (_, n) => "Batch read " + n + " files"],
    [/^解析文档\s+(.+)$/, (_, p) => "Parse doc " + p],
    [/^读取\s+(.+)\s+\((\d+-\d+)行\)$/, (_, p, r) => "Read " + p + " (L" + r + ")"],
    [/^读取\s+(.+)$/, (_, p) => "Read " + p],
    [/^写入文件\s+(.+)$/, (_, p) => "Write " + p],
    [/^批量修改\s*(\d+)\s*处代码$/, (_, n) => "Batch edit " + n + " hunks"],
    [/^替换符号\s+(.+)$/, (_, s) => "Edit symbol " + s],
    [/^跨文件重命名符号\s+(.+)$/, (_, s) => "Rename symbol " + s],
    [/^修改\s+(.+)$/, (_, p) => "Edit " + p],
    [/^查找文件\s+(.+)$/, (_, q) => "Find files " + q],
    [/^检索文档\s+(.+)$/, (_, q) => "Search docs " + q],
    [/^全文检索\s+(.+)$/, (_, q) => "Grep " + q],
    [/^提交:\s*(.+)$/, (_, m) => "Commit: " + m],
    [/^采集\s+(.+)\s+窗口状态$/, (_, w) => "Capture window " + w],
    [/^桌面交互\s*\((.+)\)$/, (_, a) => "Desktop UI (" + a + ")"],
    [/^诊断真机应用\s+(.+)$/, (_, p) => "Diagnose app " + p],
    [/^精准读取符号\s+(.+)$/, (_, s) => "Read symbol " + s],
    [/^装载 MCP 预设\s+(.+)$/, (_, p) => "Configure preset " + p],
    [/^检索外部工具\s+(.+)$/, (_, q) => "Search external tools " + q],
    [/^离线转写音视频\s+(.+)$/, (_, p) => "Transcribe " + p],

    [/^隧道\s*(\d+)$/, (_, n) => "Tunnel " + n],
    [/^缓存\s*(\d+)\s*工具$/, (_, n) => n + " cached tools"],
    [/^(.+)\s+按需$/, (_, l) => l + " (lazy)"],
    [/^(.+)\s+离线$/, (_, l) => l + " (offline)"],
    [/^(\d+)\s*错误$/, (_, n) => n + " err"],
    [/^错误\s*(\d+)$/, (_, n) => "err " + n],
    [/^入\s*(.+)\s*·\s*出\s*(.+)$/, (_, a, b) => "In " + a + " · Out " + b],
    [/^省\s*(.+)$/, (_, s) => "Saved " + s],
    [/^共\s*~?(.+)$/, (_, s) => "Total ~" + s],
    [/^运行\s*(.+)$/, (_, u) => "Up " + u],
    [/^近\s*(\d+)\s*次\s*·\s*末次\s*(.+)$/, (_, n, l) => "Last " + n + " · Latest " + l],
    [/^最近\s*(\d+)\s*次强度$/, (_, n) => "Last " + n + " calls"],
    [/^参数:\s*([\s\S]*)$/, (_, s) => "Args: " + s],
    [/^错误:\s*([\s\S]*)$/, (_, s) => "Error: " + s],
    [/^结果:\s*([\s\S]*)$/, (_, s) => "Output: " + s],
    [/^(今日|24h|30天|30d|本次)\s+([\d,]+)\s*次$/, (_, r, n) => trSegment(r, true) + " " + n],
    [/^([\d,]+)次\s*·\s*(.+)$/, (_, n, rest) => n + "x · " + trCompound(rest, false)],

    [/^([\d,]+)\s*次$/, (_, n) => n + (Number(n) === 1 ? " call" : " calls")],
    [/^([\d,]+)\s*处$/, (_, n) => n],
    [/^(\d+)\s*(?:秒前|s前)$/, (_, n) => n + "s ago"],
    [/^(\d+)\s*(?:分钟前|m前)$/, (_, n) => n + "m ago"],
    [/^(\d+)\s*(?:小时前|h前)$/, (_, n) => n + "h ago"],
    [/^(\d+)\s*(?:天前|d前)$/, (_, n) => n + "d ago"]
  ];

  function hasCjk(s) {
    return /[\u4e00-\u9fff]/.test(s);
  }

  function trSegment(trimmed, isIsland) {
    if (!trimmed || !hasCjk(trimmed)) return trimmed;
    if (isIsland && Object.prototype.hasOwnProperty.call(ISLAND_ZH_EN, trimmed)) {
      return ISLAND_ZH_EN[trimmed];
    }
    if (Object.prototype.hasOwnProperty.call(EXACT_ZH_EN, trimmed)) {
      return EXACT_ZH_EN[trimmed];
    }
    if (!isIsland && Object.prototype.hasOwnProperty.call(ISLAND_ZH_EN, trimmed)) {
      return ISLAND_ZH_EN[trimmed];
    }
    for (let i = 0; i < REGEX_ZH_EN.length; i++) {
      const rule = REGEX_ZH_EN[i];
      const m = trimmed.match(rule[0]);
      if (m) return rule[1](...m);
    }
    return trimmed;
  }

  function trCompound(raw, isIsland) {
    if (!raw || typeof raw !== "string") return raw;
    if (!hasCjk(raw)) return raw;
    const lead = raw.match(/^\s*/)[0];
    const trail = raw.match(/\s*$/)[0];
    const core = raw.slice(lead.length, raw.length - trail.length);
    if (!core) return raw;

    const direct = trSegment(core, isIsland);
    if (direct !== core) return lead + direct + trail;

    if (core.includes(" · ")) {
      const parts = core.split(" · ");
      let changed = false;
      const mapped = parts.map((p) => {
        const next = trCompound(p, isIsland);
        if (next !== p) changed = true;
        return next;
      });
      if (changed) return lead + mapped.join(" · ") + trail;
    }

    const stepMatch = core.match(/^(.+?)(\s*\(\d+\/\d+\))$/);
    if (stepMatch) {
      const headTr = trSegment(stepMatch[1].trim(), isIsland);
      if (headTr !== stepMatch[1].trim()) return lead + headTr + stepMatch[2] + trail;
    }

    return raw;
  }

  let currentLang = detectInitialLang();
  let bc = null;
  try {
    if (typeof BroadcastChannel === "function") {
      bc = new BroadcastChannel(CHANNEL_NAME);
    }
  } catch {}

  const listeners = new Set();
  let observer = null;
  let applying = false;
  let rafPending = false;

  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "TEXTAREA", "NOSCRIPT"]);

  function shouldSkipElement(el) {
    if (!el || el.nodeType !== 1) return false;
    if (SKIP_TAGS.has(el.tagName)) return true;
    if (el.id === "lblLangToggle") return true;
    if (el.closest && el.closest(".skills-reader, #privacyRawInput, #privacyMaskedOutput")) return true;
    return false;
  }

  function syncTopbarToggleDom() {
    if (typeof document === "undefined") return;
    document.documentElement.setAttribute("lang", currentLang);
    const isStudioPage = Boolean(document.getElementById("appTopbar"));
    if (isStudioPage) {
      document.title = currentLang === "en" ? "ArkBridge Studio" : "ArkBridge 工作台";
    }
    const lbl = document.getElementById("lblLangToggle");
    if (lbl) lbl.textContent = currentLang === "en" ? "中文" : "EN";
    const btn = document.getElementById("btnLangToggle");
    if (btn) {
      const tip = currentLang === "en" ? "切换为简体中文" : "Switch to English";
      btn.setAttribute("title", tip);
      btn.setAttribute("aria-label", tip);
    }
  }

  function processElementAttrs(el, isEn, isIsland) {
    if (!el || el.nodeType !== 1 || el.id === "btnLangToggle") return;
    const attrs = ["title", "placeholder", "aria-label"];
    for (let i = 0; i < attrs.length; i++) {
      const attr = attrs[i];
      const val = el.getAttribute(attr);
      if (!val) continue;
      if (!el.__arkAttrZh) el.__arkAttrZh = {};
      if (isEn) {
        if (hasCjk(val)) {
          el.__arkAttrZh[attr] = val;
          const next = trCompound(val, isIsland);
          if (next !== val) el.setAttribute(attr, next);
        }
      } else if (el.__arkAttrZh[attr] && val !== el.__arkAttrZh[attr]) {
        el.setAttribute(attr, el.__arkAttrZh[attr]);
      }
    }
  }

  function applyDom(rootNode) {
    if (typeof document === "undefined") return;
    const root = rootNode || document.body;
    if (!root) return;
    if (applying) return;
    applying = true;
    if (observer) observer.disconnect();
    try {
      syncTopbarToggleDom();
      const isEn = currentLang === "en";
      const isIsland = Boolean(document.getElementById("islandRoot"));

      if (root.nodeType === 1) processElementAttrs(root, isEn, isIsland);
      const elems = root.querySelectorAll ? root.querySelectorAll("[title],[placeholder],[aria-label]") : [];
      for (let i = 0; i < elems.length; i++) {
        if (!shouldSkipElement(elems[i])) processElementAttrs(elems[i], isEn, isIsland);
      }

      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
      let node;
      while ((node = walker.nextNode())) {
        const parent = node.parentElement;
        if (!parent || shouldSkipElement(parent)) continue;
        const cur = node.nodeValue;
        if (!cur || !cur.trim()) continue;
        if (isEn) {
          if (hasCjk(cur)) {
            if (parent.classList && parent.classList.contains("log-detail-text") && (cur.includes("\\") || cur.includes("/") || cur.length > 90)) {
              continue;
            }
            node.__arkZh = cur;
            const next = trCompound(cur, isIsland);
            if (next !== cur) node.nodeValue = next;
          }
        } else if (node.__arkZh && cur !== node.__arkZh) {
          node.nodeValue = node.__arkZh;
        }
      }
    } finally {
      applying = false;
      if (observer && document.body) {
        observer.observe(document.body, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
          attributeFilter: ["title", "placeholder", "aria-label"]
        });
      }
    }
  }

  function scheduleApplyDom() {
    if (applying || rafPending) return;
    rafPending = true;
    const run = () => {
      rafPending = false;
      applyDom(document.body);
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else setTimeout(run, 16);
  }

  function notifyNativeShell(lang) {
    try {
      if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === "function") {
        window.chrome.webview.postMessage({ type: "setLang", lang });
      }
    } catch {}
  }

  function setLocale(nextLang, opts) {
    const options = opts || {};
    const norm = normalizeLang(nextLang, "zh-CN");
    const changed = norm !== currentLang;
    currentLang = norm;
    if (options.saveLocal !== false) {
      try { localStorage.setItem(STORAGE_KEY, currentLang); } catch {}
    }
    if (options.broadcast !== false && bc) {
      try { bc.postMessage({ type: "lang", lang: currentLang }); } catch {}
    }
    if (options.notifyNative !== false) {
      notifyNativeShell(currentLang);
    }
    syncTopbarToggleDom();
    if (changed || options.forceRender) {
      listeners.forEach((fn) => {
        try { fn(currentLang); } catch {}
      });
      if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
        try { window.dispatchEvent(new CustomEvent("ark:langchange", { detail: { lang: currentLang } })); } catch {}
      }
    }
    applyDom(document.body);
    return currentLang;
  }

  function toggleLocale() {
    return setLocale(currentLang === "en" ? "zh-CN" : "en", {
      saveLocal: true,
      broadcast: true,
      notifyNative: true,
      forceRender: true
    });
  }

  function initDomObserver() {
    if (typeof document === "undefined" || !document.body) return;
    if (!observer && typeof MutationObserver === "function") {
      observer = new MutationObserver(() => {
        if (!applying && currentLang === "en") scheduleApplyDom();
      });
    }
    applyDom(document.body);
    notifyNativeShell(currentLang);
  }

  if (typeof window !== "undefined") {
    window.addEventListener("storage", (e) => {
      if (e && e.key === STORAGE_KEY && e.newValue) {
        const next = normalizeLang(e.newValue, "");
        if (next && next !== currentLang) {
          setLocale(next, { saveLocal: false, broadcast: false, notifyNative: true, forceRender: true });
        }
      }
    });
    if (bc) {
      bc.onmessage = (ev) => {
        const next = normalizeLang(ev?.data?.lang, "");
        if (next && next !== currentLang) {
          setLocale(next, { saveLocal: false, broadcast: false, notifyNative: true, forceRender: true });
        }
      };
    }
    if (typeof document !== "undefined") {
      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", initDomObserver, { once: true });
      } else {
        setTimeout(initDomObserver, 0);
      }
    }

    window.ArkI18n = {
      getLocale: () => currentLang,
      isEn: () => currentLang === "en",
      setLocale,
      toggleLocale,
      tr: (s, isIsland) => (currentLang === "en" ? trCompound(String(s ?? ""), Boolean(isIsland)) : String(s ?? "")),
      trEn: (s, isIsland) => trCompound(String(s ?? ""), Boolean(isIsland)),
      applyDom,
      onChange: (fn) => {
        if (typeof fn === "function") listeners.add(fn);
        return () => listeners.delete(fn);
      }
    };
  }
})();
