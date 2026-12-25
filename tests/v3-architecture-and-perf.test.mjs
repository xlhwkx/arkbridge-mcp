import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";

import { startAdminConsole } from "../hub/admin-console.mjs";
import { createMcpHubManager } from "../hub/mcp-hub.mjs";
import { validatePolicyPatch } from "../hub/lib/openapi-bridge.mjs";
import { registerPipelineTools } from "../hub/tools/pipeline-tools.mjs";
import { findFilesSmartAsync, grepSearchSmart, buildCompactUnifiedDiff } from "../hub/local-tools.mjs";
import { createSharedMemorySync } from "../hub/lib/storage-memory.mjs";
import { createTerminalSessionManager } from "../hub/lib/terminal-sessions.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

test("v3.0.0 UI architecture: split hub/ui assets, zero-scroll 100dvh shell, cookie-only SSE, and zero Magpie branding", async () => {
  for (const f of ["index.html", "styles.css", "app.js"]) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, "hub", "ui", f)), `hub/ui/${f} must exist`);
  }
  const css = fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "styles.css"), "utf8");
  assert.match(css, /overflow\s*:\s*hidden/, "styles.css must lock viewport overflow to prevent global scrolling");
  assert.match(css, /100dvh|100vh/, "styles.css must use full viewport app-shell sizing");

  const htmlDisk = fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "index.html"), "utf8");
  assert.ok(!/magpie/i.test(htmlDisk), "UI markup must never embed Magpie brand text");
  assert.ok(!htmlDisk.includes("checkUpdateBtn"), "retired Check Update button must be removed");

  const handle = startAdminConsole({
    port: 0,
    mcpPort: 28790,
    version: "3.0.0",
    getConfig: () => ({ secretPath: "/mcp-0123456789abcdef0123456789abcdef", authMode: "legacy" }),
    updateConfig: (p) => p,
    getOAuthStatus: () => ({ enabled: false }),
    getAgents: () => [],
    readAuditRecent: () => [],
    maskSecretPath: (p) => p
  });
  await new Promise((r) => handle.server.once("listening", r));
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const res = await fetch(`${base}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /const CSRF\s*=/);
    assert.match(html, /8 大工具组/);

    // Query-string ?csrf= on /api/events must be rejected (Cookie-only SSE auth)
    const badSse = await fetch(`${base}/api/events?csrf=${encodeURIComponent(handle.csrfToken)}`);
    assert.equal(badSse.status, 403);
  } finally {
    handle.close();
  }
});

test("v3.0.0 native Streamable HTTP MCP hub: validatePolicyPatch accepts url servers, prefixes/allowlist, and disk cache", async () => {
  const validPatch = validatePolicyPatch({
    externalMcpServers: {
      blender: {
        enabled: true,
        mode: "direct",
        transport: "streamable-http",
        url: "http://127.0.0.1:3425/mcp/magpie/hub/claude-desktop",
        toolPrefix: "blender__",
        stripPrefix: true,
        keepAlive: true
      }
    }
  }, { secretPath: "/mcp-0123456789abcdef" });
  assert.equal(validPatch.ok, true, `Expected valid streamable-http server patch: ${JSON.stringify(validPatch.errors)}`);

  const badProto = validatePolicyPatch({
    externalMcpServers: {
      evil: { transport: "streamable-http", url: "file:///etc/passwd" }
    }
  }, {});
  assert.equal(badProto.ok, false);

  // Mock Streamable HTTP MCP server to verify prefix strip + disk cache fallback
  let listCalls = 0;
  const mockSrv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    res.setHeader("Mcp-Session-Id", "mock-sess-1");
    res.setHeader("Content-Type", "application/json");
    if (body.method === "initialize") {
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-http-mcp", version: "1.0.0" } }
      }));
      return;
    }
    if (body.method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }
    if (body.method === "tools/list") {
      listCalls += 1;
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          tools: [
            { name: "blender__get_scene", description: "Get scene", inputSchema: { type: "object", properties: {} } },
            { name: "other__ignored", description: "Ignored", inputSchema: { type: "object", properties: {} } }
          ]
        }
      }));
      return;
    }
    if (body.method === "tools/call") {
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: { content: [{ type: "text", text: `called:${body.params.name}` }] }
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockSrv.listen(0, "127.0.0.1", r));
  const mockPort = mockSrv.address().port;
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-v3-mcp-"));
  const cfgObj = {
    blender: {
      enabled: true,
      mode: "direct",
      transport: "streamable-http",
      url: `http://127.0.0.1:${mockPort}/mcp`,
      toolPrefix: "blender__",
      stripPrefix: true
    }
  };
  const mgr = createMcpHubManager({ dataDir: tmpData, getServersConfig: () => cfgObj });
  try {
    await mgr.warmDirectServers();
    const direct = mgr.getDirectTools();
    assert.equal(direct.length, 1);
    assert.equal(direct[0].mcpName, "mcp_ext_blender__get_scene");
    assert.equal(direct[0].tool, "get_scene");
    assert.ok(listCalls >= 1);

    const callRes = await mgr.callTool({ server: "blender", tool: "get_scene", args: {} });
    assert.equal(Boolean(callRes.isError), false);
    assert.match(callRes.content[0].text, /called:blender__get_scene/);

    // Disk cache must exist for cold-boot fallback
    const cacheFile = path.join(tmpData, "mcp-cache-blender.json");
    assert.ok(fs.existsSync(cacheFile), "Expected disk cache snapshot for direct HTTP MCP server");
  } finally {
    await mgr.closeAll();
    mockSrv.close();
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test("v3.0.0 run_pipeline implicit DAG executes independent read-only steps in parallel and honors interpolate:false", async () => {
  let pipelineHandler = null;
  const fakeServer = { tool: (name, _d, _s, fn) => { if (name === "run_pipeline") pipelineHandler = fn; } };
  let active = 0;
  let maxActive = 0;
  registerPipelineTools(fakeServer, {
    audit: () => {},
    invokeInternalTool: async (toolName, args) => {
      if (toolName === "read_file") {
        active += 1;
        if (active > maxActive) maxActive = active;
        await new Promise((r) => setTimeout(r, 80));
        active -= 1;
        return { content: [{ type: "text", text: JSON.stringify({ file: args.filePath, raw: args.literal || "" }) }] };
      }
      return { content: [{ type: "text", text: "ok" }] };
    }
  });

  const t0 = Date.now();
  const res = await pipelineHandler({
    steps: [
      { id: "r1", tool: "read_file", arguments: { filePath: "a.txt", literal: "{{ steps.nonexistent }}" }, interpolate: false },
      { id: "r2", tool: "read_file", arguments: { filePath: "b.txt" } },
      { id: "r3", tool: "read_file", arguments: { filePath: "c.txt" } },
      { id: "r4", tool: "read_file", arguments: { filePath: "d.txt" } }
    ],
    finalStepId: "r1"
  }, {});
  const elapsed = Date.now() - t0;
  assert.equal(Boolean(res.isError), false);
  assert.ok(maxActive >= 2, `Expected parallel execution (maxActive=${maxActive})`);
  assert.ok(elapsed < 280, `Expected 4x80ms parallel steps to finish well under 280ms, took ${elapsed}ms`);
  const parsed = JSON.parse(res.content[0].text);
  assert.match(parsed.finalOutput, /\{\{ steps\.nonexistent \}\}/);
});

test("v3.0.0 search, diff, storage-memory cache, and terminal deterministic sentinel", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-v3-tools-"));
  try {
    const f1 = path.join(tmpDir, "demo.js");
    fs.writeFileSync(f1, "line1\nconst targetNeedle = 42;\nline3\n", "utf8");
    const found = await findFilesSmartAsync({ rootDir: tmpDir, pattern: "*.js", maxResults: 10 });
    assert.equal(found.files.length, 1);

    const grep = await grepSearchSmart({ rootDir: tmpDir, query: "targetNeedle", contextLines: 1 });
    assert.equal(grep.matchCount, 1);
    assert.ok(grep.matches.length === 3, `Expected 3 lines (1 match + 2 context), got ${grep.matches.length}`);
    assert.ok(grep.matches.some((m) => String(m || "").includes("targetNeedle")), "grepSearchSmart with contextLines=1 must include match line");
    assert.ok(grep.matches.some((m) => String(m || "").includes("line1")) && grep.matches.some((m) => String(m || "").includes("line3")), "grepSearchSmart with contextLines=1 must include context lines");

    const diff = buildCompactUnifiedDiff("a\nb\nc\n", "a\nB\nc\n", { filePath: "demo.js" });
    assert.match(diff, /-b\n\+B/);

    // storage-memory mtime cache works across repeated reads
    const memPath = path.join(tmpDir, "MEMORY.md");
    const sidePath = path.join(tmpDir, "MEMORY.gemini.md");
    const handoffPath = path.join(tmpDir, "handoff.md");
    fs.writeFileSync(memPath, "# Mem\n- fact 1\n", "utf8");
    const sync = createSharedMemorySync({
      dataDir: tmpDir,
      getMemoryPaths: () => ({ memoryPath: memPath, sidecarPath: sidePath, handoffPath })
    });
    const d1 = sync.consumeDeltaForClient("c1");
    const d2 = sync.consumeDeltaForClient("c1");
    assert.equal(d2, null, "Unchanged memory files must return null delta on second call");
    assert.ok(d1 === null || typeof d1 === "string");

    // terminal deterministic completion sentinel on Windows PowerShell
    if (process.platform === "win32") {
      const tm = createTerminalSessionManager();
      try {
        const started = await tm.startSession({ id: "v3-ps", shell: "powershell", cwd: tmpDir });
        assert.equal(started.ok, true);
        const sent = await tm.sendInput({ id: "v3-ps", input: "Write-Output 'SENTINEL_FAST_OK'", maxWaitMs: 8000 });
        assert.equal(sent.ok, true);
        assert.match(sent.output, /SENTINEL_FAST_OK/);
      } finally {
        await tm.closeAll();
      }
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
