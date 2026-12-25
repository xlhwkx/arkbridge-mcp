# Security Policy

## Supported Versions

Security fixes are released on the latest `5.x` minor version:

| Version | Supported |
| :--- | :--- |
| `5.1.x` (latest) | :white_check_mark: |
| `< 5.1.0` | :x: Please upgrade to the latest release |

## Built-In Security Boundaries

Gemini Local Master Hub is designed strictly for **personal single-machine use** with defense-in-depth defaults:
- **Path isolation**: `allowAllPaths: false` by default, restricted to `allowedRoots` with `fs.realpathSync.native` symlink/junction/8.3 short-path checks, Windows `\\?\` / `\\.\` & NTFS `::$DATA` guards, cyclic symlink/junction copy guards, and a hard **Sensitive Path Guard** (blocking `.ssh`, `.aws`, `.gnupg`, AI CLI credential stores, browser credential DBs, and hub secret files).
- **Binary HTTP Auth & 3-Tier Profiles**: High-entropy `SecretPath` (timing-safe comparison, global + per-IP 403 rate limiting, 1-click lock rotation) or strict **OAuth 2.1 + PKCE S256 + One-Time Local PIN** (hash-only disk storage `0600`), plus `power`/`standard`/`readonly` profiles, 8 selectable tool groups (`enabledToolGroups`), and emergency `pauseWrites` (`423 Locked`).
- **Secret Shield**: Automatic redaction of keys, tokens, JWTs, PEM private keys, and `.env` secrets in MCP tool outputs, `/api/pulse` telemetry events, and JSONL audit logs.
- **Power Tools Trust Boundaries**:
  - `data_query` runs read-only DuckDB SQL (`SELECT`/`WITH`/`DESCRIBE`/`SHOW`/`SUMMARIZE`/`EXPLAIN`) locked to `allowedRoots` with external network/file access disabled.
  - `code_mode` executes orchestration scripts inside `node:vm` under the `exec` tool group; every nested `hub.call` / `hub.mcp` still passes through the full policy and path-security engine, but `node:vm` is a personal single-machine convenience boundary rather than an untrusted multi-tenant isolate — do not expose the `exec` group to untrusted clients.
- **Loopback-Only Admin Console & Telemetry**: Bound strictly to `127.0.0.1:28791` with Host/proxy/CSRF/Origin checks and 16KB body limits on `/api/pulse` so it can never be exposed through a tunnel.

## Reporting a Vulnerability

If you discover a security vulnerability (such as path traversal, auth bypass, secret leakage, or command injection):

1. **Do NOT open a public GitHub issue** with exploit details.
2. Please use **[GitHub Private Vulnerability Reporting](https://github.com/441777523/gemini-local-master-hub/security/advisories/new)** under the repository's **Security → Advisories → Report a vulnerability** tab (preferred), or contact the maintainer privately via [GitHub (`@441777523`)](https://github.com/441777523).
3. Include affected version, OS, reproduction steps, and potential impact. We aim to acknowledge reports within **72 hours** and release a fix promptly.
