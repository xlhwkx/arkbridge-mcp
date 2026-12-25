# Contributing to Gemini Local Master Hub

## Adding New Capabilities (Zero Core Edits Required)

Do **not** bloat `server.mjs` when adding new domain tools. Instead, create a self-contained plugin under `hub/plugins/<your-pack>.plugin.mjs` using `defineHubPlugin` (see [`hub/plugins/README.md`](./hub/plugins/README.md)):

1. Mark pure query tools with `readOnly: true` so MCP clients set `readOnlyHint: true` and skip confirmation popups.
2. Mark mutating or shell-executing tools with `mutating: true` / `requiresPower: true` so `PolicyEngine` (`pauseWrites` and `securityProfile`) enforces boundaries automatically.
3. Add unit tests under `tests/`.

## Running Verification Locally

```bash
# Requires Node.js >= 22.5.0 (Node 24 LTS recommended)
cd hub && npm ci && cd ..
node --test tests/*.test.mjs
```

## Building Native Windows Binaries (Optional)

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\sync-to-runtime.ps1 -BuildNative -DryRun
```

## License & Upstream Attribution

By contributing, you agree that your contributions are licensed under **[GNU AGPL-3.0-only](./LICENSE)**. Keep [`NOTICE`](./NOTICE) intact when distributing modified versions.
