---
name: arkbridge-setup
description: Configure, diagnose, and extend ArkBridge MCP (Streamable HTTP, Stdio, OAuth 2.1, Cloudflare Tunnel, and hot-reload *.plugin.mjs extensions).
---

# ArkBridge MCP Setup & Operations

1. **Install & Verify**:
   - Run `cd hub && npm ci` (Node.js >= 22.5.0, Node 24 LTS recommended).
   - Copy `hub/config.example.json` to `hub/config.json` and set a 32-hex `secretPath` or `"authMode": "oauth2"`.
   - Run `node --test tests/*.test.mjs` to verify all microkernel and plugin invariants.
2. **Runtime Diagnostics**:
   - Query `GET /health` on `127.0.0.1:28790` or invoke `devops_doctor(action="doctor")` to inspect toolchain availability, SQLite WAL integrity, and security posture.
3. **Extending Without Restart**:
   - Drop `*.plugin.mjs` files into `hub/plugins/` or `<DATA_DIR>/plugins/` using `defineHubPlugin`; ArkBridge hot-loads them automatically on the next request.
