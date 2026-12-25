# Drop-In Plugin Extension SDK (`*.plugin.mjs`)

Gemini Local Master Hub (`v6.1+`) includes a **Zero-Core-Edit Plugin Microkernel**. You can add brand-new MCP tools without modifying `server.mjs`, `tool-groups.mjs`, or `policy-engine.mjs`.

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
