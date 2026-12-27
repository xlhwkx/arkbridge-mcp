import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { defineHubPlugin, discoverHubPlugins, registerLoadedPlugins } from "../hub/core/plugin-loader.mjs";
import { CQRS_FACADE_TOOLS, registerDynamicPluginTool, getToolGroup } from "../hub/tools/tool-groups.mjs";
import { registerDynamicToolPolicy, evaluateToolPolicy } from "../hub/core/security/policy-engine.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("v6.1.0 Plugin Microkernel SDK: zero-core-edit *.plugin.mjs discovery, CQRS exposure, policy integration & fault isolation", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-plugin-sdk-"));
  try {
    // 1. Valid read-only + mutating plugin pack
    const loaderUrl = new URL("../hub/core/plugin-loader.mjs", import.meta.url).href;
    fs.writeFileSync(path.join(tmpDir, "demo.plugin.mjs"), `
      import { defineHubPlugin, z } from ${JSON.stringify(loaderUrl)};
      export default defineHubPlugin({
        id: "demo-pack",
        version: "1.2.0",
        description: "Test drop-in plugin",
        tools: [
          {
            name: "demo_ro_query",
            group: "core",
            readOnly: true,
            exposeInCqrs: true,
            description: "Read-only plugin query",
            schema: { key: z.string().optional() },
            handler: async ({ key }, { pluginId }) => ({ ok: true, pluginId, key: key || "default" })
          },
          {
            name: "demo_power_mutator",
            group: "exec",
            readOnly: false,
            mutating: true,
            requiresPower: true,
            exposeInCqrs: true,
            description: "Power-gated mutator",
            schema: {},
            handler: async () => "mutated"
          }
        ]
      });
    `, "utf8");

    // 2. Broken third-party plugin must NOT crash discovery
    fs.writeFileSync(path.join(tmpDir, "broken.plugin.mjs"), "export default { invalid_without_id: true };\n", "utf8");

    const discovered = await discoverHubPlugins({ dirs: [tmpDir], cacheBust: true });
    assert.equal(discovered.plugins.length, 1);
    assert.equal(discovered.errors.length, 1);
    assert.equal(discovered.plugins[0].id, "demo-pack");

    const registeredTools = new Map();
    const roMarked = new Set();
    const fakeServer = {
      tool: (name, desc, schema, handler) => registeredTools.set(name, { desc, schema, handler })
    };

    registerLoadedPlugins(fakeServer, discovered.plugins, { audit: () => {}, domains: { env: { IS_WIN: true } } }, {
      registerToolGroup: registerDynamicPluginTool,
      registerToolPolicy: registerDynamicToolPolicy,
      markReadOnlyAnnotation: (n) => roMarked.add(n)
    });

    assert.ok(registeredTools.has("demo_ro_query"));
    assert.ok(registeredTools.has("demo_power_mutator"));
    assert.ok(roMarked.has("demo_ro_query"));
    assert.equal(roMarked.has("demo_power_mutator"), false);
    assert.equal(getToolGroup("demo_ro_query"), "core");
    assert.ok(CQRS_FACADE_TOOLS.has("demo_ro_query"));

    // Dynamic PolicyEngine checks
    assert.equal(evaluateToolPolicy("demo_ro_query", {}, { readOnlyMode: true, pauseWrites: true }).allowed, true);
    assert.equal(evaluateToolPolicy("demo_power_mutator", {}, { pauseWrites: true }).allowed, false);
    assert.equal(evaluateToolPolicy("demo_power_mutator", {}, { securityProfile: "standard" }).allowed, false);
    assert.equal(evaluateToolPolicy("demo_power_mutator", {}, { securityProfile: "power" }).allowed, true);

    const callOut = await registeredTools.get("demo_ro_query").handler({ key: "alpha" }, {});
    const parsed = JSON.parse(callOut.content[0].text);
    assert.deepEqual(parsed, { ok: true, pluginId: "demo-pack", key: "alpha" });

    // Clean up test tool names from CQRS_FACADE_TOOLS set
    CQRS_FACADE_TOOLS.delete("demo_ro_query");
    CQRS_FACADE_TOOLS.delete("demo_power_mutator");
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test("v6.1.0 Modular file-size discipline & Open-Source Apache-2.0 governance / npm pack integrity", () => {
  // 1. Verify formerly >1,000-1,735 line modules are cleanly decomposed
  const modularLimits = [
    ["hub/lib/file-search.mjs", 700],
    ["hub/lib/ripgrep-search.mjs", 500],
    ["hub/lib/code-outline.mjs", 800],
    ["hub/tools/core-fs-git-tools.mjs", 900],
    ["hub/tools/core/git-exec-tools.mjs", 450],
    ["hub/tools/desktop-tools.mjs", 950],
    ["hub/lib/fs-ops.mjs", 700],
    ["hub/core/task-engine.mjs", 1000],
    ["hub/mcp-hub.mjs", 1020]
  ];
  for (const [rel, maxLines] of modularLimits) {
    const lines = fs.readFileSync(path.join(REPO_ROOT, rel), "utf8").split(/\r?\n/).length;
    assert.ok(lines <= maxLines, `${rel} exceeded modular line cap (${lines} > ${maxLines})`);
  }

  // 2. Clean-room Apache-2.0 open-source governance documents exist
  for (const doc of ["LICENSE", "ARCHITECTURE.md", "CONTRIBUTING.md", "SECURITY.md", "hub/plugins/README.md", "server.json"]) {
    assert.equal(fs.existsSync(path.join(REPO_ROOT, doc)), true, `Missing required open-source doc: ${doc}`);
  }
  const licenseText = fs.readFileSync(path.join(REPO_ROOT, "LICENSE"), "utf8");
  assert.match(licenseText, /Apache License/);
  assert.match(licenseText, /Version 2\.0/);
  const hubPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "hub", "package.json"), "utf8"));
  assert.equal(hubPkg.license, "Apache-2.0");
  assert.equal(hubPkg.name, "arkbridge-mcp");

  // 3. Zero commercial promo codes or stale QQ groups in docs
  for (const doc of ["README.md", "README_EN.md", "SECURITY.md", "llms.txt"]) {
    const txt = fs.readFileSync(path.join(REPO_ROOT, doc), "utf8");
    assert.doesNotMatch(txt, /TRY1H-/, `${doc} still contains promo trial codes`);
    assert.doesNotMatch(txt, /1103202551/, `${doc} still contains upstream personal QQ group`);
  }

  // 4. npm pack --dry-run succeeds and includes kernel/ + plugins/ + core submodules
  const packOut = execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", ["pack", "--dry-run", "--ignore-scripts", "--json"], {
    cwd: path.join(REPO_ROOT, "hub"),
    encoding: "utf8",
    shell: process.platform === "win32"
  });
  const packedFiles = new Set((JSON.parse(packOut)[0]?.files || []).map((f) => f.path));
  for (const expected of ["server.mjs", "kernel/middleware-pipeline.mjs", "kernel/kernel-host.mjs", "core/plugin-loader.mjs", "core/mcp-server-pool.mjs", "tools/cqrs-facades.mjs", "plugins/README.md"]) {
    assert.ok(packedFiles.has(expected), `npm pack tarball missing ${expected}`);
  }
});
