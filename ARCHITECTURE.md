# Architecture Guide (v6.2 Microkernel + CQRS + Zero-Restart Hot-Reload)

Gemini Local Master Hub is structured as a **5-Layer Pluggable Agentic Microkernel** designed for sub-2ms local MCP dispatch, minimal context token footprint, and zero-core-edit capability expansion.

## 1. Five-Layer Microkernel Stack

1. **Layer 1 — Transport & Edge Keepalive (`hub/server.mjs`, `hub/core/tunnel-supervisor.mjs`)**
   - Stateless Streamable HTTP MCP (`POST`, `HEAD`, `DELETE`, `OPTIONS`) + `--stdio` transport.
   - Single-process Cloudflare Tunnel supervisor with `--no-prechecks`, `GODEBUG=tlsmlkem=0`, and **25-second end-to-end public `/health` keepalives** preventing carrier NAT half-open `502` drops.
2. **Layer 2 — Pooled MCP Dispatcher & 22-Tool CQRS Facade (`hub/core/mcp-server-pool.mjs`, `hub/tools/cqrs-facades.mjs`)**
   - Compiled `McpServer` instances are leased from an epoch-versioned per-client LRU pool (`~1.98 ms` warm HTTP round-trip, zero per-request Zod schema recompilation).
   - Remote HTTP defaults to `exposureMode: "cqrs"`, exposing **22 cohesive domain facades** (`12` pure `readOnlyHint: true` query facades for zero confirmation friction + `10` write/execution facades) while keeping all **65 atomic tool names** callable via internal alias routing (`tools/call`, `code_mode`, `run_pipeline`).
3. **Layer 3 — ServiceContainer & Drop-In Plugin SDK (`hub/core/service-container.mjs`, `hub/core/plugin-loader.mjs`)**
   - Organizes internal capabilities into 11 frozen domain namespaces (`env`, `request`, `config`, `security`, `fs`, `exec`, `desktop`, `browser`, `agents`, `memory`, `mcp`).
   - Auto-discovers `*.plugin.mjs` packs in `hub/plugins/` and `<DATA_DIR>/plugins/` with **sub-millisecond mtime hot-reload** (`createHotPluginRegistry`, zero daemon restart), per-plugin fault isolation, dynamic `PolicyEngine` registration, and built-in production plugins (`vault-proxy.plugin.mjs` AES-256-GCM zero-knowledge vault & domain-locked API proxy + `devops-doctor.plugin.mjs` 360-degree Doctor, Docker/WSL inspector & persistent local scheduler).
4. **Layer 4 — Native Execution & Two-Tier Desktop Engine (`hub/core/*-pool.mjs`, `hub/native/*`)**
   - Persistent UTF-8 PowerShell & Python warm worker pools + QuickJS WebAssembly sandbox (`code_mode`).
   - **Tier-1 Primary Desktop Engine**: Precompiled `.NET 10` C# `win32-fast-worker.exe` (Win32 BitBlt, WinRT OCR, FlaUI UIA3 accessibility tree, Skydive click-through overlay, Double-Esc emergency stop).
   - **Tier-2 Zero-Build Fallback**: `hub/win32-desktop.ps1` provides automatic fallback on machines running via `npx` without prebuilt `.NET 10` binaries.
5. **Layer 5 — SQLite WAL Storage & Defense-in-Depth (`hub/core/security/*`, `hub/core/sqlite-audit-store.mjs`, `hub/lib/semantic-memory.mjs`)**
   - `allowedRoots` realpath/8.3/ADS path sandbox, Sensitive Path Guard, Secret Shield output redaction, per-client desktop/browser resource locks, atomic file Checkpoints with `verifyCommand` auto-rollback.
   - Built-in Node 22.5+/24 `node:sqlite` WAL engines for `hub-audit.sqlite` (micro-batched structured audit), `semantic-memory.sqlite` (FTS5 + `sqlite-vec` hybrid recall), and `doc-search.sqlite`.

## 2. Directory Layout

- `hub/server.mjs` — Entrypoint HTTP/stdio server & lifecycle wiring
- `hub/core/` — Microkernel internals (`mcp-server-pool`, `service-container`, `plugin-loader`, `sqlite-audit-store`, `metrics-store`, `tunnel-supervisor`, `task-engine`, `agent-launchers`, `shell-pool`, `python-pool`, `security/*`)
- `hub/lib/` — Domain engines (`file-search`, `ripgrep-search`, `code-outline`, `fs-ops`, `project-ops`, `semantic-memory`, `doc-search`, `winget-bins`, `terminal-sessions`, `vision`)
- `hub/tools/` — CQRS facades (`cqrs-facades.mjs`), atomic tool modules (`core/*`, `desktop/*`, `power/*`), and group registry (`tool-groups.mjs`)
- `hub/plugins/` — Zero-core-edit `*.plugin.mjs` extension directory
- `hub/native/` — `.NET 10` C# projects (`win32-fast-worker` & `hub-panel` WebView2 Dynamic Island)
- `hub/ui/` — Loopback-only Admin Console & Dynamic Island frontend (`<= 960` Core-4 line budget, zero emoji)
- `tests/` — 25 automated test suites (155+ unit, fuzz, security, CQRS, plugin & E2E tests)
