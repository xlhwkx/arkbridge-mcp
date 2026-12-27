import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TOOL_GROUPS, PROGRESSIVE_CORE_TOOLS } from "../hub/tools/tool-groups.mjs";
import { registerMetaRouterTool } from "../hub/tools/power/meta-router.mjs";
import { packLocalRepository } from "../hub/tools/power/repo-pack.mjs";
import { rememberSemanticMemory, recallSemanticMemory, forgetSemanticMemory, statsSemanticMemory } from "../hub/lib/semantic-memory.mjs";
import { evaluateToolPolicy } from "../hub/core/security/policy-engine.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

test("v5.3.0 Phase 1: Progressive disclosure core set & tool_router meta-router", async () => {
  assert.ok(PROGRESSIVE_CORE_TOOLS.has("tool_router"));
  assert.ok(PROGRESSIVE_CORE_TOOLS.has("code_mode"));
  assert.ok(PROGRESSIVE_CORE_TOOLS.size <= 16, "Progressive core set should stay compact");
  assert.ok(TOOL_GROUPS.mcp_hub.includes("tool_router"));
  for (const t of ["everything_search", "repo_pack", "media_transcribe", "render_artifact"]) {
    assert.ok(TOOL_GROUPS.core.includes(t), `core group should include ${t}`);
  }

  let handler = null;
  const mockServer = { tool(name, _desc, _schema, fn) { if (name === "tool_router") handler = fn; } };
  const catalog = [
    { name: "tool_router", group: "mcp_hub", description: "meta router", params: ["action"] },
    { name: "desktop_ui_tree", group: "desktop", description: "FlaUI UIA3 control tree inspector", params: ["windowId"], paramDetails: [{ name: "windowId", description: "HWND" }] },
    { name: "repo_pack", group: "core", description: "Repomix repository context packer", params: ["rootDir"] }
  ];
  let invoked = null;
  registerMetaRouterTool(mockServer, {
    audit: () => {},
    getRegisteredToolNames: () => catalog.map((c) => c.name),
    getToolCatalog: () => catalog,
    invokeInternalTool: async (name, args) => {
      invoked = { name, args };
      return { content: [{ type: "text", text: JSON.stringify({ ok: true, echoed: name }) }] };
    }
  });
  assert.ok(handler);

  const searchRes = JSON.parse((await handler({ action: "search", query: "FlaUI", limit: 5 }, {})).content[0].text);
  assert.equal(searchRes.ok, true);
  assert.equal(searchRes.matches[0].tool, "desktop_ui_tree");

  const descRes = JSON.parse((await handler({ action: "describe", tool: "desktop_ui_tree" }, {})).content[0].text);
  assert.equal(descRes.ok, true);
  assert.equal(descRes.params[0].name, "windowId");

  const callRes = JSON.parse((await handler({ action: "call", tool: "repo_pack", args: { rootDir: "D:\\demo" } }, {})).content[0].text);
  assert.equal(callRes.ok, true);
  assert.deepEqual(invoked, { name: "repo_pack", args: { rootDir: "D:\\demo" } });
});

test("v5.3.0 Phase 2A: SQLite WAL + FTS5 + sqlite-vec semantic memory (remember/recall/forget/stats)", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-sem-mem-"));
  try {
    const r1 = rememberSemanticMemory({
      dataDir: tmpDir,
      content: "Architecture decision: use progressive disclosure meta-router to keep MCP schema tokens minimal.",
      scope: "gemini-hub",
      category: "decision",
      tags: ["mcp", "architecture"]
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.vectorBackend, "sqlite-vec");

    const r2 = rememberSemanticMemory({
      dataDir: tmpDir,
      content: "灵动岛采用持久化小时级分桶统计今日、24小时和30天指标。",
      scope: "gemini-hub",
      category: "fact",
      tags: ["ui", "telemetry"]
    });
    assert.equal(r2.ok, true);

    const enRecall = recallSemanticMemory({ dataDir: tmpDir, query: "progressive disclosure schema tokens", scope: "gemini-hub", limit: 5 });
    assert.equal(enRecall.ok, true);
    assert.ok(enRecall.count >= 1);
    assert.equal(enRecall.memories[0].id, r1.id);

    const zhRecall = recallSemanticMemory({ dataDir: tmpDir, query: "灵动岛 30天指标", limit: 5 });
    assert.equal(zhRecall.ok, true);
    assert.ok(zhRecall.count >= 1);

    const st = statsSemanticMemory({ dataDir: tmpDir });
    assert.equal(st.count, 2);

    const fg = forgetSemanticMemory({ dataDir: tmpDir, id: r1.id });
    assert.equal(fg.deleted, 1);
    assert.equal(statsSemanticMemory({ dataDir: tmpDir }).count, 1);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test("v5.3.0 Phase 2B: repo_pack builds AI-friendly Markdown & XML digests with token counts and binary skip", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hub-repopack-"));
  try {
    fs.writeFileSync(path.join(tmpDir, "index.mjs"), "export const answer = 42;\n", "utf8");
    fs.writeFileSync(path.join(tmpDir, "README.md"), "# Demo Repo\nHello world.\n", "utf8");
    fs.writeFileSync(path.join(tmpDir, "binary.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
    fs.writeFileSync(path.join(tmpDir, "package-lock.json"), "{\"lockfileVersion\":3}", "utf8");

    const md = packLocalRepository({ rootDir: tmpDir, format: "markdown" });
    assert.equal(md.ok, true);
    assert.equal(md.fileCount, 2);
    assert.ok(md.totalTokens > 0);
    assert.match(md.digest, /index\.mjs/);
    assert.doesNotMatch(md.digest, /binary\.bin/);
    assert.doesNotMatch(md.digest, /package-lock\.json/);

    const xml = packLocalRepository({ rootDir: tmpDir, format: "xml" });
    assert.match(xml.digest, /<repository/);
    assert.match(xml.digest, /<file path="index\.mjs"/);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});

test("v5.3.0 Phase 2C: presets (dbhub/everything/omniparser), transcribe_media.py & policy rules", () => {
  const presets = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "hub", "mcp-presets.example.json"), "utf8"));
  for (const id of ["playwright", "serena", "context7", "dbhub", "everything", "omniparser"]) {
    assert.ok(presets.externalMcpServers[id], `preset ${id} should exist`);
    assert.equal(presets.externalMcpServers[id].enabled, false);
  }
  const pySrc = fs.readFileSync(path.join(REPO_ROOT, "hub", "tools", "py", "transcribe_media.py"), "utf8");
  assert.match(pySrc, /faster_whisper/);

  const roRender = evaluateToolPolicy("render_artifact", { engine: "typst", outputPath: "D:\\a.pdf" }, { readOnlyMode: true });
  assert.equal(roRender.allowed, false);
  const roRemember = evaluateToolPolicy("local_memory", { action: "remember", entry: "x" }, { readOnlyMode: true });
  assert.equal(roRemember.allowed, false);
  const roRecall = evaluateToolPolicy("local_memory", { action: "recall", query: "x" }, { readOnlyMode: true });
  assert.equal(roRecall.allowed, true);
});

test("v5.3.0 Tunnel & MCP anti-disconnect hardening: tlsmlkem=0, --no-prechecks, zero-downtime sync & HEAD/DELETE", async () => {
  const { buildCloudflaredEnv, buildCloudflaredArgs } = await import("../hub/core/tunnel-supervisor.mjs");
  const env = buildCloudflaredEnv({ GODEBUG: "http2debug=1,tlskyber=0,tlsmlkem=1" });
  assert.equal(env.GODEBUG, "http2debug=1,tlsmlkem=0");

  const namedArgs = buildCloudflaredArgs({
    mode: "cloudflare-named",
    tunnelCfgPath: "C:\\arkbridge-runtime\\hub\\tunnel-config.yml",
    tunnelName: "1ab567cc",
    protocol: "http2"
  });
  assert.ok(namedArgs.includes("--no-prechecks"));
  assert.ok(namedArgs.includes("--retries"));
  assert.ok(namedArgs.includes("--grace-period"));

  const syncPs1 = fs.readFileSync(path.join(REPO_ROOT, "scripts", "sync-to-runtime.ps1"), "utf8");
  assert.match(syncPs1, /\$RestartTunnel/);
  assert.match(syncPs1, /Keeping active tunnel PID=/);

  const serverSrc = fs.readFileSync(path.join(REPO_ROOT, "hub", "server.mjs"), "utf8");
  assert.match(serverSrc, /req\.method === "HEAD"/);
  assert.match(serverSrc, /req\.method === "DELETE"/);
});
