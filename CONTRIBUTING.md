# Contributing to ArkBridge MCP

## Adding Capabilities via Drop-In Plugins (Zero Kernel Edits)

Keep `hub/kernel/*` and `hub/server.mjs` lean. New domain integrations belong in self-contained `*.plugin.mjs` modules under `hub/plugins/` using `defineHubPlugin` (see [`hub/plugins/README.md`](./hub/plugins/README.md)):

1. Set `readOnly: true` on pure query tools so `readOnlyHint: true` is emitted automatically and MCP clients skip confirmation prompts.
2. Set `mutating: true` and `requiresPower: true` on write/execution tools so `PolicyEngine` enforces `pauseWrites` and `securityProfile` boundaries.
3. Avoid raw untyped `z.any()` or ambiguous unions—prefer explicit primitive fields or `z.enum([...])`; `sanitizeMcpInputSchema` validates all compiled schemas.
4. Add unit tests under `tests/`.

## Running the Verification Suite

```bash
cd hub && npm ci && cd ..
node --test tests/*.test.mjs
```

## Building Windows Native Binaries (Optional)

```bash
node scripts/build-native.mjs
```

## License

By submitting a contribution, you agree that your contribution is licensed under the **[Apache License, Version 2.0](./LICENSE)**.
