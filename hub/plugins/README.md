# Drop-In Plugin Extension SDK (`*.plugin.mjs`)

Gemini Local Master Hub (`v6.2+`) includes a **Zero-Core-Edit Plugin Microkernel with Zero-Restart Live Hot-Reload**. Dropping, editing, or removing any `*.plugin.mjs` file automatically reloads tools, invalidates warm `McpServer` pool leases, and updates `tools/list` on the next request with **0ms downtime and no daemon restart**.

## Built-In Production Plugins (`hub/plugins/`)

- `vault-proxy.plugin.mjs` (`vault_query` [RO] + `vault_proxy` [Power]): AES-256-GCM encrypted zero-knowledge credential vault & domain-allowlisted HTTPS proxy with HMAC-SHA256 execution receipts.
- `devops-doctor.plugin.mjs` (`devops_doctor` [RO] + `local_scheduler` [Power]): 360-degree toolchain/security/SQLite WAL health doctor, read-only Docker/Podman/WSL2 container & log inspector, and persistent local interval/file-watch job scheduler.

## Where to Place Plugins

1. **Built-in Repository Plugins**: `hub/plugins/*.plugin.mjs`
2. **User / Local Runtime Plugins**: `<DATA_DIR>/plugins/*.plugin.mjs` (for example `D:\gemini-hub\hub\plugins\my-pack.plugin.mjs` — survives `git pull` and hot-sync updates!)

Files ending in `.example` or `.disabled` are ignored until renamed to `.plugin.mjs`.

## Minimal Example (`my-pack.plugin.mjs`)

```js
import { z } from "zod";
import { defineHubPlugin } from "../core/plugin-loader.mjs";

export default defineHubPlugin({
  id: "my-custom-pack",
  version: "1.0.0",
  description: "Custom domain capability pack",
  tools: [
    {
      name: "env_fingerprint",
      group: "core",
      readOnly: true,        // Automatically sets readOnlyHint=true (zero confirmation popup!)
      exposeInCqrs: true,    // Automatically exposed in 22+ CQRS facade list
      description: "Return OS architecture and Node runtime fingerprint.",
      schema: {
        verbose: z.boolean().optional().default(false)
      },
      handler: async ({ verbose }, { domains }) => ({
        platform: process.platform,
        arch: process.arch,
        node: process.version,
        ...(verbose ? { rootDir: domains.env.ROOT_DIR } : {})
      })
    }
  ]
});
```

## Security & Isolation Guarantees

- **Per-Plugin Fault Isolation**: Syntax or import errors in a third-party plugin are recorded in `/health -> plugins.errors` without crashing the Hub daemon.
- **Automatic Policy & Shield Enforcement**: Every plugin tool automatically passes through `PolicyEngine` (`pauseWrites`, `readOnlyMode`, `standard` vs `power`), `Secret Shield` output redaction, and `hub-audit.sqlite` structured WAL auditing.
