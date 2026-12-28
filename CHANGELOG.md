# Changelog

All notable changes to **ArkBridge MCP** are documented in this file.

## [1.0.3] - 2026-12-28

### Fixed
- **Zero-Bounce In-Place Update Modal & In-Process Zip Extraction (`hub/ui/studio.js`, `hub/lib/auto-updater.mjs`)**: Mounted `.update-dialog` once per open cycle with in-place DOM progress updates so `arkUpdatePop` never re-triggers across progress steps, and replaced external `powershell.exe` zip extraction with native in-process Node `zlib.inflateRawSync` decompression (0 child console spawns, <10ms unzip).

## [1.0.2] - 2026-12-28

### Improved
- **Iridescent Prism Release Update Center Modal (`hub/ui/studio.js`, `hub/ui/studio/modals.css`)**: Replaced the native browser `window.confirm` prompt with a full-themed bilingual Release Update Center dialog featuring a version-transition hero card, SHA-256 verification badge, formatted release highlights, local data preservation guarantee, and a live 4-stage hot-update progress pipeline.

## [1.0.1] - 2026-12-28

### Fixed & Improved
- **Studio Time-Range Synchronization**: Synchronized the Latency Breakdown chart and Live Execution Stream in ArkBridge Studio with the active time-range selector (`today` / `24h` / `30d` / `session`).
- **Storage Pruning & Active Checkpoint Protection (`hub/lib/storage-memory.mjs`)**: Fixed `pruneHubStorage({ dataDir })` directory auto-resolution, added scheduled periodic pruning, and capped `edit_backups/` and `checkpoints/` while preserving backups referenced by active checkpoints.
- **Remote Long-Build Lossless Background Promotion (`hub/tools/core-fs-git-tools.mjs`)**: Routed heavy compiler/package builds and long-timeout invocations through `runManagedSyncProcess` on Windows, capping foreground wait at 50s for remote tunnel clients before lossless `shbg_*` background task promotion.
- **Android Accessibility Coexistence Fallback (`hub/lib/android-bridge.mjs`)**: Handled root `uiautomator dump` conflicts gracefully so `captureAndroidUiSnapshot` falls through directly to zero-conflict `dumpsys activity` View Hierarchy extraction.
- **`system_inspect` Large JSON Truncation Fix (`hub/lib/system-inspect.mjs`)**: Raised warm-shell output budget to 2 MB with PowerShell pre-filtering and `execPowershellAsync` fallback to eliminate 12,800-char middle-truncation JSON parse errors.
- **High-Signal Error Summary & JSON Leaf Distillation (`hub/kernel/middleware-pipeline.mjs`, `hub/lib/aci-enhancer.mjs`, `hub/core/tunnel-supervisor.mjs`)**: Filtered wrapper banners and benign JVM/Node warnings from audit error summaries, parsed `run_checks` failed item details, preserved flat scalar leaf records in `_reversibleJsonDigest`, and kept tunnel heartbeat timestamps fresh across Blue-Green worker reloads.

## [1.7.0] - 2026-12-27

### Added
- **Built-In GitHub Releases Hot Auto-Updater (`hub/lib/auto-updater.mjs`) & Studio Topbar Links**:
  - Added ETag `304`-cached release checking, `SHA256SUMS.txt` package verification, code-whitelist hot replacement preserving `config.json`, `*.sqlite*`, and `vault.enc`, automatic snapshot rollback on reload failure, and zero-downtime Blue-Green hot reload (`/api/studio/update/check` & `/api/studio/update/apply`).
  - Added topbar 1-click **Check/Apply Update** badge (`#btnCheckUpdate`) and **GitHub Repository** jump icon (`#btnGithubRepo` with WebView2 `openExternal` system browser bridge).
- **High-Frequency Tool Reflex Supercharge (Zero-VLM Context & Hashline ACI)**:
  - **Hashline Anchored Edits (`hub/lib/hashline.mjs`)**: `fs_read(hashline=true)` tags lines with `<line>:<3-char-hash>|` anchors; `fs_edit(action="edit_hashline")` performs ±5-line drift relocation with stale-hash protection.
  - **Error-First Log Distillation (`hub/lib/output-compactor.mjs`)**: Failed builds and test runs automatically surface compiler/runtime error frames, first stack trace, and failure tail before compacting noise.
  - **Zero-VLM SQLite L0/L1 Directory Sidecars (`hub/lib/dir-sidecar.mjs`) & Code Symbol Maps**: Automatic `[L0 Directory Digest]` on `list_dir`/`find_files`, >220-line code symbol outlines on `read_file`, `memory_write(action="session_commit")` semantic memory loop, LLM argument alias normalization, `git_action(add, paths=["-A"])` & `fs_search(batch)` rootDir inheritance, and per-device Android ADB mutex locks.

### Removed
- **Dynamic Island Capsule Removed**: Removed `hub/ui/island.*`, `DynamicIslandForm.cs`, and `/island` route to unify desktop and browser UX around `ArkBridge Studio`.

## [1.6.0] - 2026-12-27

### Added
- **User-Controlled 3-Tier Multi-Agent Collaboration Switch (`hub/lib/swarm-orchestrator.mjs`)**:
  - Added user-sovereign modes: `off` (Single-Agent, 0 extra quota), `web_native` (Web Multi-Agent Collaboration via `repo_pack(mode="subagent_brief")`, locking local external CLIs for 0 external subscription drain), and `hybrid_swarm` (opt-in local Claude/Codex/Antigravity/Gemini CLI dispatch).
  - Added Windows-safe external sibling Git Worktree isolation (`verifyAndApplyWorktree`) with mandatory verification command gating and NTFS junction protection, plus a SQLite empirical ROI ledger (`swarm-eval.sqlite`).
  - Added **Live Multi-Agent Wave Console Sensing** (`agent_dispatch(action="wave_start" | "wave_end")` + SSE `swarm_wave` + 240s Dynamic Island pulse) so ArkBridge Studio and Dynamic Island display active cloud and local subagent waves, roles, and live timers in real time.
- **Default-On Lazy Built-In Enhancements & Minimalist Capability Library**:
  - Enabled 6 official enhancement presets (`fetch`, `time`, `git_mcp`, `filesystem_ref`, `sequential_thinking`, `memory_graph`) out of the box with `lazyOnDemand: true` (zero idle RAM).
  - Refactored Studio Capability Library (`多智能体协同`, `扩展服务`, `本地技能`) with minimalist zero-jargon Bento cards and a frontmatter-stripping Markdown skill reader.

## [1.5.0] - 2026-12-26

### Added
- **High-Fidelity Lossless Agent-Computer Interface (`hub/lib/aci-enhancer.mjs`)**:
  - Instant post-edit syntax verification (`node --check`, Python `ast.parse`, JSON, delimiter balance) and updated code window snippets on `fs_edit`.
  - Session-scoped SHA-256 read delta caching, semantic build/test output compaction backed by a lossless SQLite FTS5 BM25 spill store (`fs_read(action="search_output" | "read_output")`), incremental `<UI_DIFF>` tree diffing, and actionable failure remediation hints.
- **Bidirectional Nerve Engine & Android/Root Visual Grounding**:
  - Shipped anti-compaction project anchors (`[ARKBRIDGE_CONTEXT]`), desktop-to-agent live steering queue, and `_intent` / `_step` zero-extra-RTT progress telemetry.
  - Shipped `android_observe` and `android_act` for ADB/Root real-device accessibility trees, OmniParser/OpenCV Set-of-Mark visual grounding, clipboard Unicode input, and single-round-trip `batch_actions`.

## [1.0.0] - 2026-12-25

### Initial Clean-Room Open-Source Release (Apache-2.0)
- **Dual-Era MCP Microkernel (`hub/kernel/*`)**: Stateless `server/discover` (`2026-07-28`), SEP-2243, SEP-2549, SEP-414 W3C `traceparent`, 7-Stage Onion Middleware, 22 CQRS domain facades, and OpenAPI/Gemini union schema sanitizer.
- **SQLite WAL OAuth 2.1, Hot-Reload Plugin SDK & Native Desktop Engine**: PKCE `S256` OAuth 2.1 server, `<1ms` `*.plugin.mjs` hot-reload, AES-256-GCM zero-knowledge `vault_proxy`, `devops_doctor`, QuickJS WebAssembly `code_mode`, `sqlite-vec` hybrid memory, and Windows `.NET 10` Studio + Dynamic Island HUD.
