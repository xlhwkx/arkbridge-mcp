// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
// ArkBridge Studio — Modular Static Catalogs, Presets & Human-Language Formatters
(function (root) {
  "use strict";

  const BUILTIN_GROUPS = [
    { id: "fs", ico: "modFs", title: "文件与文档读写", desc: "浏览本机目录、精准修改代码、批量读写文件与解析办公文档", ops: ["读取文件", "批量编辑", "目录管理", "文档解析"] },
    { id: "search", ico: "modSearch", title: "全盘与语义检索", desc: "代码库高速全文检索、本机全盘快速查找与文档内容检索", ops: ["全文搜索", "全盘查找", "文档检索", "批量查询"] },
    { id: "git", ico: "modGit", title: "代码版本控制", desc: "查看仓库改动差异、提交历史记录、切换分支与远端同步", ops: ["状态差异", "提交记录", "分支与推送"] },
    { id: "code", ico: "modCode", title: "代码结构分析", desc: "提取函数与类结构大纲、追踪调用关系与生成仓库结构摘要", ops: ["结构大纲", "调用关系", "语法匹配", "全仓摘要"] },
    { id: "exec", ico: "modExec", title: "终端与脚本运行", desc: "执行本机命令行、运行本地脚本、交互终端与多步任务组合", ops: ["终端命令", "本地脚本", "交互终端", "组合执行"] },
    { id: "data", ico: "modData", title: "数据分析与图表", desc: "直接对本地表格与数据库运行统计分析查询，生成流程图与文档", ops: ["本地数据查询", "统计聚合", "图表生成"] },
    { id: "desktop", ico: "modDesktop", title: "桌面视觉与操控", desc: "截取电脑窗口画面、识别界面控件、离线中英识字与键鼠自动化", ops: ["窗口截图", "控件识别", "离线识字", "键鼠控制"] },
    { id: "browser", ico: "modBrowser", title: "浏览器与网页抓取", desc: "联动本地浏览器标签页、提取页面内容、填表点击与网页正文抓取", ops: ["页面联动", "页面快照", "网络请求", "网页抓取"] },
    { id: "agents", ico: "modAgents", title: "智能体与定时调度", desc: "调度本机编程助手并行协同执行，查看后台进度与管理定时任务", ops: ["多助手协同", "任务进度", "定时执行"] },
    { id: "memory", ico: "modMemory", title: "长期记忆与技能", desc: "跨对话检索项目经验与个人偏好，沉淀常用约定与读取技能手册", ops: ["记忆检索", "经验保存", "技能手册"] },
    { id: "system", ico: "modSystem", title: "系统巡检与音视频", desc: "检查磁盘端口与运行进程、诊断环境健康状态及音视频离线转文字", ops: ["主机体检", "环境诊断", "离线转文字"] },
    { id: "security", ico: "modSecurity", title: "密钥保险箱与扩展", desc: "本机加密保存接口密钥并按白名单自动代填，按需连接第三方扩展服务", ops: ["密钥保险箱", "安全代填", "扩展服务"] }
  ];

  const ALL_GROUP_IDS = BUILTIN_GROUPS.map((g) => g.id);

  const PRESET_CATALOG = [
    { id: "playwright", ico: "modBrowser", title: "网页浏览器自动化", desc: "跨页面自动导航、智能填写表单、元素截图与端到端交互验证", ops: ["自动填表", "页面交互", "元素截图"] },
    { id: "context7", ico: "modMemory", title: "开源框架最新文档", desc: "实时拉取主流开发框架最新官方接口文档与示例，消除旧版本误差", ops: ["官方文档", "新版接口", "代码示例"] },
    { id: "serena", ico: "modCode", title: "代码语义重构助手", desc: "跨文件精准定位函数与类定义、追踪引用关系与工程级安全重构", ops: ["定义定位", "引用追踪", "安全重命名"] },
    { id: "dbhub", ico: "modData", title: "多数据库统一查询", desc: "统一连接常见关系型数据库，支持表结构浏览与只读安全查询", ops: ["表结构浏览", "安全只读", "跨库查询"] },
    { id: "everything", ico: "modSearch", title: "全盘文件毫秒秒搜", desc: "基于本地系统索引瞬时定位电脑任意位置文件，告别漫长目录遍历", ops: ["毫秒定位", "全盘索引", "按名速查"] },
    { id: "omniparser", ico: "modDesktop", title: "屏幕视觉控件解析", desc: "智能识别复杂软件画面中的按钮与图标，提取精准点击交互位置", ops: ["图标识别", "坐标提取", "复杂界面"] }
  ];

  const PRESET_LABELS = Object.fromEntries(PRESET_CATALOG.map((p) => [p.id, p.title]));

  const ICEBREAKER_PROMPTS = [
    { label: "桌面与系统巡检", text: "帮我看看现在电脑桌面上打开了哪些软件窗口，并巡检一下本机磁盘剩余空间和主要监听端口" },
    { label: "项目代码秒搜", text: "帮我快速扫描当前工作区项目目录的核心文件结构，总结技术栈与模块分工" },
    { label: "本地脚本实测", text: "帮我在本机运行一段 Node 测试脚本，测量当前 CPU 与磁盘读写响应耗时" }
  ];

  const MASK_SAMPLE_PRESETS = {
    keys: "接口密钥: sk-proj-9A8B7C6D5E4F3G2H1I0J_DemoOnlyKey9988\n代码仓库令牌: ghp_1234567890abcdefABCDEF1234567890ab\n团队联系邮箱: lead.architect@arkbridge-team.cn",
    db: "生产数据库连接串: postgresql://prod_admin:S3cr3tP@ssw0rd!@db.internal.example.com:5432/core_ledger\n备用缓存密码: redis://:R3dis_Auth_998877@10.0.4.18:6379/0",
    cloud: "云平台访问凭证: AKIAIOSFODNN7EXAMPLE\n私有签名密钥: wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY\n运维告警邮箱: secops@enterprise-cloud.cn"
  };

  const TOOL_NAME_ZH = {
    fs_read: "读取文件与目录",
    fs_edit: "编辑与保存文件",
    fs_manage: "管理文件与目录",
    fs_search: "搜索文件与代码",
    exec_run: "运行脚本或命令",
    git_inspect: "查看版本库状态",
    git_action: "执行版本库同步",
    code_intel: "分析代码结构",
    code_mode: "运行组合脚本",
    data_query: "分析本地数据表",
    render_artifact: "渲染矢量图表文档",
    repo_pack: "整理项目全貌摘要",
    system_inspect: "查看主机运行状态",
    desktop_observe: "观察桌面窗口画面",
    desktop_act: "执行桌面键鼠操作",
    browser_devtools: "操控浏览器页面",
    web_fetch: "抓取网页正文内容",
    agent_dispatch: "派发智能体协同任务",
    task_query: "检查后台任务进度",
    memory_recall: "检索长效记忆",
    memory_write: "保存重要记忆",
    local_skills: "读取本地技能手册",
    mcp_hub: "桥接外部扩展服务",
    vault_query: "查询保险箱条目",
    vault_proxy: "安全代填接口请求",
    devops_doctor: "运行环境健康自检",
    local_scheduler: "管理定时自动任务",
    media_transcribe: "音视频离线转文字",
    everything_search: "全盘快速搜索文件",
    doc_search: "搜索项目文档",
    code_graph: "分析函数调用图谱",
    ast_grep: "匹配语法树结构",
    read_document: "解析办公与PDF文档",
    read_file: "读取文件内容",
    batch_read: "批量读取文件",
    list_dir: "浏览文件夹",
    edit_file: "修改文件内容",
    write_file: "创建新文件",
    batch_edit: "批量修改代码",
    run_script: "运行本地脚本",
    run_shell: "执行系统命令",
    run_checks: "执行批量构建校验",
    terminal_session: "操作交互终端",
    grep_search: "全文检索代码",
    find_by_name: "按文件名检索"
  };

  function friendlyToolName(raw) {
    const k = String(raw || "").trim();
    if (TOOL_NAME_ZH[k]) return TOOL_NAME_ZH[k];
    if (k.startsWith("mcp_ext_")) return "调用外部扩展能力";
    if (k.startsWith("desktop_")) return "执行桌面视觉操作";
    if (k.startsWith("browser_")) return "操控浏览器页面";
    return "执行本地助手能力";
  }

  function formatAgo(isoStr) {
    if (!isoStr) return "";
    const t = Date.parse(isoStr);
    if (!Number.isFinite(t)) return "";
    const diffSec = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (diffSec < 15) return "刚刚";
    if (diffSec < 60) return `${diffSec}秒前`;
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}分钟前`;
    const d = new Date(t);
    const nowD = new Date();
    const p2 = (n) => (n < 10 ? `0${n}` : String(n));
    const sameDay = d.getFullYear() === nowD.getFullYear() && d.getMonth() === nowD.getMonth() && d.getDate() === nowD.getDate();
    return sameDay
      ? `${p2(d.getHours())}:${p2(d.getMinutes())}`
      : `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
  }

  function computeSpeedTier(durationMs) {
    const ms = Number(durationMs) || 0;
    if (ms < 50) return "ultra";
    if (ms < 200) return "smooth";
    return "heavy";
  }

  const RANGE_LABELS = {
    today: "今日",
    "24h": "近 24 小时",
    "30d": "近 30 天",
    session: "本次启动"
  };

  const RANGE_SHORT = {
    today: "今日",
    "24h": "24h",
    "30d": "30天",
    session: "本次"
  };

  root.StudioPresets = {
    BUILTIN_GROUPS,
    ALL_GROUP_IDS,
    PRESET_CATALOG,
    PRESET_LABELS,
    ICEBREAKER_PROMPTS,
    MASK_SAMPLE_PRESETS,
    TOOL_NAME_ZH,
    RANGE_LABELS,
    RANGE_SHORT,
    friendlyToolName,
    formatAgo,
    computeSpeedTier
  };
})(typeof window !== "undefined" ? window : globalThis);
