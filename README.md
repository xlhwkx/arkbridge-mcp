<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="ArkBridge MCP Logo" />
  <h1>ArkBridge MCP</h1>
  <p><strong>面向 Gemini Web、Claude、Cursor 与现代 AI Agent 的双代际（MCP 2026-07-28 + 2025-03-26）本地执行微内核与可视化协同工作台</strong></p>
  <p><a href="https://xlhwkx.github.io/arkbridge-mcp/"><strong>官方网站 (Website)</strong></a> &nbsp;|&nbsp; <a href="https://github.com/xlhwkx/arkbridge-mcp/releases"><strong>GitHub Releases</strong></a> &nbsp;|&nbsp; <strong>简体中文</strong> &nbsp;|&nbsp; <a href="./README_EN.md">English</a></p>
  <p>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-22C55E.svg" alt="Apache-2.0" /></a>
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22.5%20(24%20LTS)-6366F1.svg" alt="Node >=22.5" />
    <img src="https://img.shields.io/badge/MCP-2026--07--28%20%7C%202025--03--26-38BDF8.svg" alt="MCP Dual-Era" />
    <a href="./README_EN.md">English Documentation</a>
  </p>
</div>

![ArkBridge Architecture](./assets/architecture.svg)

## 实机工作台预览（ArkBridge Studio）

| 12 模块对称星图舞台（简体中文） | 顶栏一键无刷新切换（English Mode） |
| :---: | :---: |
| ![ArkBridge Studio Overview ZH](./assets/studio-overview-zh.png) | ![ArkBridge Studio Overview EN](./assets/studio-overview-en.png) |

<details>
<summary>点击查看：零知识凭据金库与可逆隐私脱敏演练台</summary>

![ArkBridge Privacy & Security Lab](./assets/studio-privacy-lab.png)

</details>

**ArkBridge MCP (`arkbridge-mcp`)** 是一套从零构建（Clean-Room 0-to-1）、基于 **Apache-2.0** 协议开源的本地 AI 执行微内核与桌面协同工作台。它在同一个零信任安全边界内，将云端与桌面大模型（Google Gemini Web、Claude、Cursor、Windsurf、Gemini CLI、Antigravity）无缝连接到本地代码仓库、常驻预热 PowerShell/Python 进程池、QuickJS WebAssembly 沙箱、零知识加密凭据金库、Android/Root 真机自动化以及 Windows `.NET 10` 原生桌面引擎（FlaUI UIA3 + WinRT 离线中英 OCR + ArkBridge Studio 可视化工作台与 GitHub Releases 一键热更新）。

## 为什么选择 ArkBridge MCP？

| 核心痛点 | 传统散装 MCP 组合 | ArkBridge MCP 微内核方案 |
| :--- | :--- | :--- |
| **工具过多导致上下文爆炸与掉线** | 挂载数十个细粒度工具占满数万 Schema Token，联合类型易触发网页会话断连 | **22 个 CQRS 读写分离门面**（省约 72% Schema 开销，纯读工具自动免确认弹窗）+ **OpenAPI/Gemini Schema 净化器** |
| **改码盲改、长日志刷屏、重复读文件** | 写入后无语法反馈，测试输出几万字挤爆上下文 | **无损高保真 ACI**：`Hashline` 行锚点防漂移编辑（`edit_hashline`）、L0/L1 目录侧车摘要、即时语法诊断、SHA-256 增量读、`Error-First` 报错帧蒸馏与 SQLite FTS5 溢出检索 |
| **长对话压缩后丢失项目约束与进度** | 上下文压缩后忘记目录规范，用户无法中途无感纠偏 | **双向神经中枢 (Nerve) + 项目语义记忆环**：自动唤醒项目经验锚点（`[ARKBRIDGE_CONTEXT]`、`session_commit`），支持从本地工作台实时下达插队批注 |
| **多智能体协同失控或偷跑外部额度** | 要么单线程慢，要么后台私自调起外部 CLI 消耗额外订阅额度 | **用户主权三档协同开关**：单智能体 / 网页多智能体协同（0 本机外部消耗）/ 本机多模型协同（Git Worktree 隔离验证门禁）+ **工作台实时子智能体态势感知** |
| **API 密钥明文暴露给大模型** | 环境变量或配置文件中的 Token 直接进入模型上下文 | **零知识凭据金库 (`vault_proxy`) + 可逆隐私掩码**：AES-256-GCM 磁盘加密、域名白名单代填与 `{{ARK_MASK_*}}` 内存无感还原 |

## 核心架构能力

1. **双代际 MCP 协议栈（Dual-Era `2026-07-28` + `2025-03-26`）**
   - 原生支持 **MCP `2026-07-28`** 无状态单次往返发现（`server/discover`）、**SEP-2243** 路由请求头校验、**SEP-2549** 目录缓存提示以及 **SEP-414** W3C `traceparent` 全链路追踪；同时完整兼容经典 `initialize` Streamable HTTP 与 `--stdio`。
2. **7 阶段洋葱圈安全中间件与蓝绿零停机热切换**
   - 每次调用依次穿过：`W3C 追踪与延迟直方图` -> `双边界凭据隔离` -> `Principal × Action × Resource 鉴权` -> `细粒度资源互斥锁` -> `<0.3ms 热实例池执行` -> `SecretShield 输出脱敏` -> `NIST AU-3 SQLite WAL 审计落盘`。
   - `run-all.mjs` 内置蓝绿双工进程热切换（`.reload-signal`）与独立公网隧道守护，内核升级期间连接零中断。
3. **无损高保真 Agent-Computer Interface（Lossless ACI v1.5）**
   - **即时语法诊断与窗口回显**：`fs_edit` 修改后毫秒级运行 `node --check` / Python `ast.parse` / JSON 与括号平衡校验，直接返回修改定位窗口。
   - **SHA-256 增量读与 FTS5 溢出检索**：未改动文件二次读取仅返回轻量未变更凭证；超长命令输出自动折叠并建立 SQLite FTS5 BM25 索引（`fs_read(action="search_output" | "read_output")` 随时无损取回原文）。
   - **增量 `<UI_DIFF>` 视觉树差分**：桌面与 Android 连续观察仅推送新增、移除或状态变化的交互节点。
4. **用户可控三档多智能体协同与实时控制台感知（v1.6）**
   - **单智能体模式**（默认，零额外消耗）、**网页多智能体协同**（通过 `repo_pack(mode="subagent_brief")` 生成高信噪比 AST 骨架与 Git Diff 简报，仅使用当前网页对话额度，严锁本机外部 CLI）、**本机多模型协同**（按用户勾选联动 Claude / Codex / Antigravity / Gemini CLI，支持外部兄弟目录 Git Worktree 沙箱验证门禁与 SQLite 实证效果统计）。
   - **云端/本机子智能体实时波次感知**：当网页端或本机启动多路子智能体并行协同时，ArkBridge 工作台（星图舞台、概览执行轨、多智能体协同页）实时点亮并行路数、各子智能体分工与秒表计时。
5. **跨端视觉接地：Windows `.NET 10` 桌面引擎 + Android / Root 真机控制**
   - **桌面端（`desktop_observe` / `desktop_act`）**：FlaUI UIA3 原生控件树、离线 WinRT 中英 OCR、OmniParser/OpenCV Set-of-Mark 视觉接地（支持 DirectX/Canvas/自绘窗口）及双击 Esc 紧急制动。
   - **Android 端（`android_observe` / `android_act`）**：免确认只读设备巡检、剪枝无障碍控件树、Canvas/游戏视觉接地、中文剪贴板无损输入、元素轮询等待（告别盲 `sleep`）与单次往返批量动作序列。
6. **开箱即用的扩展能力库与零重启插件 SDK**
   - 内置 **6 项默认启用、按需懒加载（0 闲置内存）的官方增强服务**（网页抓取 `fetch`、时区换算 `time`、仓库深检 `git_mcp`、结构化推理 `sequential_thinking`、知识图谱 `memory_graph`、跨目录参考 `filesystem_ref`）及 **11 项专业领域一键预设**（DBHub、Serena LSP、Ghidra、JADX、ILSpy、Godot、Blender、ComfyUI 等）。
   - 放入 `*.plugin.mjs` 即可 `<1ms` 零重启热挂载新工具。

## 跨平台能力矩阵

| 功能模块 | Windows 10 / 11 | macOS / Linux | 说明 |
| :--- | :---: | :---: | :--- |
| 双代际 MCP 微内核（Streamable HTTP & `--stdio`） | 完整支持 | 完整支持 | Node.js `>= 22.5`（推荐 Node 24 LTS） |
| **浏览器版 ArkBridge Studio 工作台（`:28791/studio`）** | 完整支持 | 完整支持 | **中英双语自动识别 + 顶栏一键无刷新切换（`中 / EN`）**，含概览星图、能力库、三档多智能体开关、隐私演练台 |
| 无损 ACI v1.5 / 代码智能 / QuickJS `code_mode` / DuckDB | 完整支持 | 完整支持 | 含 AST 大纲、LSP 桥接、SQLite WAL + `sqlite-vec` 记忆 |
| 零知识凭据金库（`vault_proxy`）与可逆隐私掩码 | 完整支持 | 完整支持 | AES-256-GCM 本地加密 + SHA-256 链式审计证据包 |
| Android / Root 真机观察与原子控制 | 完整支持 | 完整支持 | 通过本机 ADB 连接 USB / Wi-Fi 设备 |
| `.NET 10` 原生桌面工作台 / WinRT OCR / UIA3 / 自动热更新 | 原生内置 | 自动优雅降级 | 非 Windows 环境或 `npx` 轻量模式下自动使用浏览器工作台 |

## 30 秒快速开始

### 方式一：`npx` 零克隆直接接入（Claude Desktop / Cursor / Gemini CLI）

```bash
# 标准 Stdio 模式一键启动
npx -y arkbridge-mcp --stdio

# 或启动本地 HTTP 微内核 + 浏览器可视化工作台 (127.0.0.1:28790 & 127.0.0.1:28791/studio)
npx -y arkbridge-mcp
```

在任意 MCP 客户端配置中添加：

```json
{
  "mcpServers": {
    "arkbridge": {
      "command": "npx",
      "args": ["-y", "arkbridge-mcp", "--stdio"]
    }
  }
}
```

### 方式二：完整源码克隆（含公网隧道守护、内置自动更新与 Windows `.NET 10` 原生桌面工作台）

```bash
git clone https://github.com/xlhwkx/arkbridge-mcp.git
cd arkbridge-mcp/hub
npm ci
cp config.example.json config.json

# 启动微内核 + ArkBridge Studio 可视化工作台 (127.0.0.1:28791/studio)
npm start

# 或启动蓝绿热重载守护进程（含 Cloudflare Tunnel 自动保活，可直接挂载到 Gemini Web）
npm run daemon

# Windows 用户可直接双击或运行原生桌面工作台
./bin/hub-panel.exe
```

### 运行自动化验证套件

```bash
cd hub && npm test
```

## 零核心改动插件扩展（Drop-In Plugin SDK）

无需修改微内核代码，在 `hub/plugins/` 或 `<DATA_DIR>/plugins/` 下新建 `hello.plugin.mjs` 即可零重启热挂载：

```javascript
import { defineHubPlugin, z } from "../core/plugin-loader.mjs";

export default defineHubPlugin({
  id: "hello-pack",
  version: "1.0.0",
  description: "Example zero-restart hot-reload plugin",
  tools: [
    {
      name: "hello_ping",
      group: "mcp_hub",
      readOnly: true,
      exposeInCqrs: true,
      description: "Pure read-only health ping",
      schema: { target: z.string().optional() },
      handler: async ({ target = "ArkBridge" }) => ({ ok: true, greeting: `Hello, ${target}!` })
    }
  ]
});
```

详细架构设计请参阅 [ARCHITECTURE.md](./ARCHITECTURE.md)，更新记录请参阅 [CHANGELOG.md](./CHANGELOG.md)，安全策略请参阅 [SECURITY.md](./SECURITY.md)，插件开发指南请参阅 [hub/plugins/README.md](./hub/plugins/README.md)。

## 开源许可

本项目基于 [Apache License 2.0](./LICENSE) 许可协议开源。
