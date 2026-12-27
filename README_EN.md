<div align="center">
  <img src="./assets/logo.svg" width="96" height="96" alt="ArkBridge MCP Logo" />
  <h1>ArkBridge MCP</h1>
  <p><strong>Clean-Room Dual-Era (MCP 2026-07-28 + 2025-03-26) Local Execution Microkernel &amp; Companion Workbench for Gemini Web, Claude, Cursor &amp; AI Agents</strong></p>
  <p><a href="https://xlhwkx.github.io/arkbridge-mcp/"><strong>Official Website</strong></a> &nbsp;|&nbsp; <a href="https://github.com/xlhwkx/arkbridge-mcp/releases"><strong>GitHub Releases</strong></a> &nbsp;|&nbsp; <a href="./README.md">简体中文</a> &nbsp;|&nbsp; <strong>English</strong></p>
  <p>
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-22C55E.svg" alt="Apache-2.0" /></a>
    <img src="https://img.shields.io/badge/Node.js-%3E%3D22.5%20(24%20LTS)-6366F1.svg" alt="Node >=22.5" />
    <img src="https://img.shields.io/badge/MCP-2026--07--28%20%7C%202025--03--26-38BDF8.svg" alt="MCP Dual-Era" />
    <a href="./README.md">简体中文文档</a>
  </p>
</div>

![ArkBridge Architecture](./assets/architecture.svg)

## Live Workbench Preview (ArkBridge Studio)

| 12-Module Constellation Stage (English) | Bilingual 1-Click Toggle (简体中文) |
| :---: | :---: |
| ![ArkBridge Studio Overview EN](./assets/studio-overview-en.png) | ![ArkBridge Studio Overview ZH](./assets/studio-overview-zh.png) |

<details>
<summary>Expand: Zero-Knowledge Vault &amp; Reversible Privacy Masking Lab</summary>

![ArkBridge Privacy & Security Lab](./assets/studio-privacy-lab.png)

</details>

**ArkBridge MCP (`arkbridge-mcp`)** is a clean-room, **Apache-2.0** local AI execution microkernel and companion workbench. Within a single zero-trust boundary, it connects cloud and desktop AI agents (Google Gemini Web, Claude, Cursor, Windsurf, Gemini CLI, Antigravity) to local repositories, pre-warmed PowerShell &amp; Python pools, a QuickJS WebAssembly `code_mode` sandbox, an AES-256-GCM zero-knowledge credential vault, Android/Root real-device automation, and a native Windows `.NET 10` desktop engine (FlaUI UIA3, offline WinRT OCR, widescreen ArkBridge Studio, and built-in GitHub Releases hot auto-updater).

## Key Capabilities

1. **Dual-Era MCP Host (`2026-07-28` + `2025-03-26`) &amp; 7-Stage Onion Middleware**
   - Supports stateless single-round-trip `server/discover`, **SEP-2243** header guards, **SEP-2549** cache hints, and **SEP-414** W3C `traceparent` tracing alongside classic `initialize` Streamable HTTP and `--stdio`.
   - Every call traverses: `W3C Trace` -> `Two-Boundary Credential Strip` -> `Principal × Action × Resource Policy` -> `Resource Mutex` -> `<0.3ms Pooled Lease` -> `SecretShield Redaction` -> `NIST AU-3 SQLite WAL Audit`.
2. **22 CQRS Read/Write Domain Facades &amp; High-Fidelity Lossless ACI (v1.5)**
   - Separates pure read-only queries (`readOnlyHint: true`, zero confirmation friction, ~72% schema token reduction) from mutations, paired with an OpenAPI/Gemini union schema sanitizer.
   - **Lossless ACI**: `Hashline` anchored edits (`fs_read(hashline=true)` + `fs_edit(action="edit_hashline")` with drift relocation), SQLite L0/L1 directory sidecars, instant post-edit syntax diagnostics (`node --check`, Python `ast.parse`, JSON/delimiter balance), SHA-256 read delta caching, `Error-First` failure distillation backed by an on-demand SQLite FTS5 BM25 spill store (`search_output` / `read_output`), and incremental `<UI_DIFF>` trees.
3. **Bidirectional Nerve, Project Semantic Memory Loop &amp; 3-Tier Multi-Agent Switch**
   - Anti-compaction project anchors (`[ARKBRIDGE_CONTEXT]`), `session_commit` semantic memory loop, and live desktop-to-agent steering annotations.
   - **3-Tier User-Sovereign Switch**: *Single-Agent Standard* (1x quota) / *Web Multi-Agent Collaboration* (`repo_pack(mode="subagent_brief")`, 0 external local CLI quota) / *Local Multi-Model Swarm* (opt-in Claude/Codex/Antigravity/Gemini CLI with external sibling Git Worktree verification gates and a SQLite ROI ledger), complete with **Live Subagent Wave sensing** in ArkBridge Studio.
4. **Desktop &amp; Android/Root Visual Grounding + Zero-Knowledge Vault**
   - `desktop_observe` / `desktop_act` (FlaUI UIA3, WinRT OCR, OmniParser/OpenCV Set-of-Mark visual grounding) and `android_observe` / `android_act` (ADB/Root pruned accessibility trees, visual grounding, clipboard Unicode input, element polling, and atomic batch actions).
   - `vault_query` / `vault_proxy` (AES-256-GCM encrypted secrets injected only to allowlisted HTTPS hosts with SSRF protection and HMAC-SHA256 receipts) + deterministic in-RAM reversible privacy masking (`{{ARK_MASK_*}}`).
   - **6 Built-In Default-On Lazy Enhancements** (`lazyOnDemand: true`, zero idle RAM) + 11 curated domain presets + `<1ms` zero-restart `*.plugin.mjs` hot-reloading.

## Cross-Platform Matrix

| Capability | Windows 10 / 11 | macOS / Linux | Notes |
| :--- | :---: | :---: | :--- |
| Dual-Era MCP Microkernel (HTTP &amp; `--stdio`) | Full | Full | Node.js `>= 22.5` (Node 24 LTS recommended) |
| **Browser ArkBridge Studio (`127.0.0.1:28791/studio`)** | Full | Full | **Auto-detected Bilingual UI (`en` / `zh-CN`) + 1-click zero-reload topbar toggle**, Constellation stage, Multi-Agent Switch, Privacy Lab |
| Lossless ACI v1.5 / Code Intel / QuickJS / DuckDB / Memory | Full | Full | Tree-sitter/AST, LSP bridge, SQLite WAL + `sqlite-vec` |
| Zero-Knowledge Vault &amp; Reversible Privacy Masking | Full | Full | AES-256-GCM vault + SHA-256 hash-chained evidence bundles |
| Android / Root Real-Device Automation | Full | Full | Via local ADB over USB or Wi-Fi |
| Native `.NET 10` Studio Shell / UIA3 / WinRT OCR / Auto-Updater | Native | Graceful Fallback | Automatically falls back to browser Studio when native binaries are absent |

## Quick Start

### Option A: Zero-Clone via `npx`

```bash
# Stdio transport (Claude Desktop, Cursor, Windsurf, Gemini CLI)
npx -y arkbridge-mcp --stdio

# Streamable HTTP (:28790) + Browser Studio Workbench (:28791/studio)
npx -y arkbridge-mcp
```

### Option B: Full Repository Clone (Blue-Green Daemon, Tunnel Supervisor &amp; Windows Native HUD)

```bash
git clone https://github.com/xlhwkx/arkbridge-mcp.git
cd arkbridge-mcp/hub
npm ci
cp config.example.json config.json

npm start          # HTTP microkernel + Studio (:28790 & :28791/studio)
npm run daemon     # Blue-Green supervisor + Cloudflare Tunnel watchdog
npm test           # Run full automated test suite
```

## License

Licensed under the [Apache License, Version 2.0](./LICENSE).
