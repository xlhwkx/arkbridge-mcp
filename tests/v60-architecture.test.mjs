import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createMcpServerPool } from "../hub/core/mcp-server-pool.mjs";
import { attachDomainServices } from "../hub/core/service-container.mjs";
import { createSqliteAuditStore } from "../hub/core/sqlite-audit-store.mjs";
import { CQRS_FACADE_TOOLS, CQRS_WRAPPER_ONLY_TOOLS, getToolGroup } from "../hub/tools/tool-groups.mjs";
import { registerCqrsFacadeTools } from "../hub/tools/cqrs-facades.mjs";
import { evaluateToolPolicy } from "../hub/core/security/policy-engine.mjs";
import { validatePolicyPatch } from "../hub/core/policy-utils.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("v6.0.0 Pillar 1: createMcpServerPool reuses warm instances, isolates clients, and invalidates on epoch rotation", () => {
  let created = 0;
  let closed = 0;
  const makeFakeServer = (tag) => ({
    tag,
    server: { _transport: undefined },
    close: () => { closed += 1; return Promise.resolve(); }
  });

  const pool = createMcpServerPool({ maxBuckets: 4, maxIdlePerBucket: 2 });

  const l1 = pool.acquire({ epochKey: "e1", poolKey: "clientA", createServer: () => makeFakeServer(`A_${++created}`) });
  assert.equal(l1.cacheHit, false);
  assert.equal(l1.server.tag, "A_1");
  l1.release();

  const l2 = pool.acquire({ epochKey: "e1", poolKey: "clientA", createServer: () => makeFakeServer(`A_${++created}`) });
  assert.equal(l2.cacheHit, true);
  assert.equal(l2.server.tag, "A_1");

  // Client B gets isolated bucket
  const lb = pool.acquire({ epochKey: "e1", poolKey: "clientB", createServer: () => makeFakeServer(`B_${++created}`) });
  assert.equal(lb.cacheHit, false);
  assert.equal(lb.server.tag, "B_2");
  lb.release();
  l2.release();

  const stats1 = pool.getStats();
  assert.equal(stats1.hits, 1);
  assert.equal(stats1.misses, 2);
  assert.equal(stats1.idleServers, 2);

  // Epoch rotation invalidates all warm servers
  const l3 = pool.acquire({ epochKey: "e2", poolKey: "clientA", createServer: () => makeFakeServer(`A_${++created}`) });
  assert.equal(l3.cacheHit, false);
  assert.equal(l3.server.tag, "A_3");
  assert.ok(closed >= 2);
  l3.release();
});

test("v6.0.0 Pillar 2: 22 CQRS domain facades enforce read/write separation, readOnlyHint annotations & policy engine", async () => {
  assert.equal(CQRS_FACADE_TOOLS.size, 22);
  assert.equal(CQRS_WRAPPER_ONLY_TOOLS.size, 11);

  for (const wrapper of CQRS_WRAPPER_ONLY_TOOLS) {
    assert.ok(CQRS_FACADE_TOOLS.has(wrapper));
    assert.ok(getToolGroup(wrapper), `CQRS wrapper ${wrapper} must resolve to a valid tool group`);
  }

  const serverSrc = fs.readFileSync(path.join(REPO_ROOT, "hub", "server.mjs"), "utf8");
  const roBlock = serverSrc.match(/const READ_ONLY_ANNOTATION_TOOLS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(roBlock);
  for (const roFacade of ["fs_read", "fs_search", "code_intel", "desktop_observe", "task_query", "memory_recall"]) {
    assert.ok(roBlock[1].includes(`"${roFacade}"`), `${roFacade} must be marked readOnlyHint=true`);
  }
  for (const writeFacade of ["fs_edit", "exec_run", "desktop_act", "agent_dispatch", "memory_write"]) {
    assert.equal(roBlock[1].includes(`"${writeFacade}"`), false, `${writeFacade} must NOT be marked readOnlyHint=true`);
    assert.equal(evaluateToolPolicy(writeFacade, {}, { pauseWrites: true }).allowed, false);
  }

  // Test facade delegation & forced read-only safety flags (click=false on desktop_observe, action=search on code_intel)
  const registered = new Map();
  const fakeServer = {
    tool: (name, desc, schema, handler) => {
      registered.set(name, { desc, schema, handler });
    }
  };
  const calls = [];
  registerCqrsFacadeTools(fakeServer, {
    invokeInternalTool: async (atomicName, args) => {
      calls.push({ atomicName, args });
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, atomicName, args }) }] };
    }
  });
  assert.equal(registered.size, 11);

  await registered.get("desktop_observe").handler({ action: "ocr_find", query: "Submit" }, {});
  assert.deepEqual(calls.at(-1), { atomicName: "desktop_ocr_find", args: { query: "Submit", click: false } });

  await registered.get("code_intel").handler({ action: "ast_search", rootDir: "D:\\repo", pattern: "foo($A)" }, {});
  assert.deepEqual(calls.at(-1), { atomicName: "ast_grep", args: { action: "search", rootDir: "D:\\repo", pattern: "foo($A)" } });

  await registered.get("memory_recall").handler({ action: "recall", query: "tunnel" }, {});
  assert.deepEqual(calls.at(-1), { atomicName: "local_memory", args: { action: "recall", query: "tunnel" } });

  // Config policy validation accepts cqrs / progressive / full
  assert.equal(validatePolicyPatch({ exposureMode: "cqrs" }, { secretPath: "/mcp-1234567890" }).ok, true);
  assert.equal(validatePolicyPatch({ exposureMode: "invalid_mode" }, { secretPath: "/mcp-1234567890" }).ok, false);
});

test("v6.0.0 Pillar 3 & 4: layered ServiceContainer & SQLite WAL unified audit store + legacy audit.log cleanup", () => {
  const ctx = {
    DATA_DIR: "D:\\hub",
    getConfig: () => ({}),
    audit: () => {},
    resolvePathSafe: (p) => p,
    isSensitivePathSafe: () => false,
    invokeInternalTool: async () => ({})
  };
  attachDomainServices(ctx);
  assert.ok(Object.isFrozen(ctx.domains));
  assert.equal(ctx.domains.env.DATA_DIR, "D:\\hub");
  assert.equal(typeof ctx.domains.security.resolvePathSafe, "function");

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-v60-audit-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "audit.log"), "legacy v3 text log\n", "utf8");
    fs.writeFileSync(path.join(tmpDir, "audit.jsonl"), "{\"tool\":\"ping\"}\n", "utf8");

    const store = createSqliteAuditStore({ dataDir: tmpDir, flushIntervalMs: 0 });
    assert.equal(fs.existsSync(path.join(tmpDir, "audit.log")), false, "Stale legacy audit.log should be auto-removed when audit.jsonl exists");

    store.record("fs_read", { filePath: "D:\\demo\\a.mjs" }, { ok: true, durationMs: 4, principal: "legacy:secretPath" });
    store.record("fs_edit", { blocked: "policy" }, { ok: false, durationMs: 1, blockedBy: "policy", principal: "legacy:secretPath" });
    store.flush();

    const stats = store.getStats();
    assert.equal(stats.rows, 2);
    assert.equal(stats.errors, 1);

    const errRows = store.queryRecent({ onlyErrors: true });
    assert.equal(errRows.length, 1);
    assert.equal(errRows[0].tool, "fs_edit");
    store.close();
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});
