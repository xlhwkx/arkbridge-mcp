# ArkBridge MCP — Microkernel Architecture Specification

ArkBridge MCP is organized as a strict 5-layer clean-room microkernel designed for sub-millisecond warm tool dispatch, lossless Agent-Computer Interface (ACI) ergonomics, zero-restart extensibility, and defense-in-depth local security.

## 1. Layer Topology

```
hub/
├── server.mjs                      # Dual-Era HTTP, Stdio, --dump-tools & OS Service Host (#!/usr/bin/env node)
├── run-all.mjs                     # Blue-Green Master Supervisor + Detached Zero-530 Tunnel Watchdog
├── admin-console.mjs               # Loopback-only CSP/CSRF Admin & Studio HTTP Console (:28791)
├── studio-api.mjs                  # Widescreen ArkBridge Studio Control-Plane & Auto-Update API (/studio & /api/studio/*)
├── kernel/                         # Layer 0: Clean-Room Microkernel Core
│   ├── kernel-host.mjs             # Dual-Era 2026-07-28 server/discover + SEP-2243 Header Guard
│   ├── resources-and-prompts.mjs   # Native MCP Resources (arkbridge://*) & SKILL.md Prompts
│   ├── middleware-pipeline.mjs     # 7-Stage Onion Middleware + W3C Trace + OTel Histogram
│   ├── privacy-masker.mjs          # Reversible in-RAM {{ARK_MASK_*}} Outbound/Inbound Privacy Engine
│   ├── evidence-ledger.mjs         # SHA-256 Forward-Chained Tamper-Evident Audit Evidence Bundle
│   ├── transforms.mjs              # GroupFilter -> CqrsExposure -> OpenApiSchemaGuard + SEP-2549
│   ├── providers.mjs               # Domain, HotPlugin, FederatedMcp & SHA-256 Skill Providers
│   ├── oauth2-sqlite.mjs           # SQLite WAL OAuth 2.1 + PKCE S256 + RFC 9728 / RFC 9207
│   ├── federated-mcp.mjs           # Two-Boundary Downstream MCP Gateway + 6 Default Lazy Enhancements
│   └── cdp-bridge.mjs              # Per-Client Tab-Isolated Chrome DevTools Bridge & Multi-Viewport UI Audit
├── core/                           # Layer 1: Runtime Pools, Bidirectional Nerve & Live Telemetry
│   ├── mcp-server-pool.mjs         # Epoch-keyed compiled McpServer lease pool (<0.3ms acquire)
│   ├── nerve-engine.mjs            # Anti-compaction [ARKBRIDGE_CONTEXT] anchor & live desktop steering queue
│   ├── live-telemetry.mjs          # SSE execution stream, active session radar & metrics store
│   ├── plugin-loader.mjs           # Zero-restart mtime hot-reload SDK + OpenAPI schema sanitizer
│   ├── service-container.mjs       # Frozen domain dependency injection container
│   ├── sqlite-audit-store.mjs      # NIST AU-3 SQLite WAL audit ledger
│   └── security/                   # PolicyEngine, PathGuard, SecretShield, ResourceLocker
├── lib/                            # Layer 2: Lossless ACI, Auto-Updater & Multi-Agent Swarm Orchestration
│   ├── aci-enhancer.mjs            # Post-edit syntax check, SHA-256 read delta, FTS5 spill & <UI_DIFF>
│   ├── dir-sidecar.mjs             # Zero-VLM SQLite L0/L1 directory structural digests
│   ├── hashline.mjs                # Line-hash anchored edits with ±5 line drift relocation
│   ├── auto-updater.mjs            # GitHub Releases SHA-256 verified hot-updater with rollback
│   └── swarm-orchestrator.mjs      # 3-Tier Multi-Agent Switch, subagent_brief, Git Worktree gate & live waves
├── plugins/                        # Layer 3: Built-In & User Drop-In Plugins (*.plugin.mjs)
│   ├── vault-proxy.plugin.mjs      # AES-256-GCM Zero-Knowledge Credential Vault & HTTPS Proxy
│   └── devops-doctor.plugin.mjs    # 360-Degree Toolchain Doctor, Containers & Local Scheduler
├── tools/                          # Layer 4: Atomic Domain Modules, Android ADB/Root & 22 CQRS Facades
├── ui/                             # Zero-Scroll ArkBridge Studio Workbench (/studio) & Compact Drawer (/)
└── native/                         # Layer 5: .NET 10 Win32 Worker, StudioWindowForm & DaemonWatchdog
```

## 2. 7-Stage Onion Execution Pipeline

Every tool call—whether originating from a CQRS facade, an atomic tool, a hot-reloaded plugin, or `code_mode`—passes through `createKernelExecutionPipeline`:

1. **`telemetry_trace`**: Extracts or mints W3C `traceparent`, records `_intent` / `_step` telemetry, and tracks latency histograms.
2. **`two_boundary_auth`**: Strips inbound transport credentials before tool handlers execute so downstream plugins or federated MCP servers never inherit upstream tokens.
3. **`par_authorizer`**: Evaluates `Principal × Action × Resource` policy rules, `pauseWrites` circuit breakers, and path allowlists.
4. **`resource_mutex`**: Serializes concurrent writes targeting the same normalized file or worktree resource.
5. **`tool_executor`**: Leases a pre-compiled `McpServer` from `mcp-server-pool.mjs` (`<0.3ms`), applies inbound `{{ARK_MASK_*}}` unmasking, executes the domain handler, and enriches results via `aci-enhancer.mjs` & `nerve-engine.mjs`.
6. **`secret_shield`**: Redacts outbound API keys, connection passwords, and private tokens before serialization.
7. **`nist_au3_audit`**: Persists structured records (`principal`, `tool`, `traceId`, `durationMs`, `ok`, `blockedBy`, `redactedCount`) to `hub-audit.sqlite` (WAL) and `audit.jsonl`.

## 3. High-Fidelity Lossless ACI & Bidirectional Nerve

- **Lossless Output Compaction**: Large command/log payloads are semantically compacted for the parent LLM context while raw UTF-8 text is indexed in a SQLite FTS5 `payload_spills` store, retrievable via `fs_read(action="search_output" | "read_output")`.
- **Incremental State Deltas**: `fs_read(delta=true)` short-circuits unchanged files via SHA-256 receipts, while `desktop_observe` and `android_observe` compute `<UI_DIFF>` node deltas across consecutive observations.
- **Bidirectional Nerve**: Appends `[ARKBRIDGE_CONTEXT]` blocks only when project rules change, context compaction occurs, the user flips the Multi-Agent Switch in Studio, or the user submits a live steering note from the desktop workbench.

## 4. User-Sovereign Multi-Agent Switch & Live Wave Telemetry

- **3-Tier Policy Gate**: `off` locks external CLIs and suppresses subagent expansion; `web_native` unlocks `repo_pack(mode="subagent_brief")` and live `wave_start`/`wave_end` console telemetry while keeping local external CLIs locked; `hybrid_swarm` authorizes only user-checked local CLI engines with read-only flag stripping for `scout`/`reviewer` roles and external sibling Git Worktree verification gates for `builder` roles.
