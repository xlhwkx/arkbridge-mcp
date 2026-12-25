import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  collectLocalSkills,
  searchLocalSkills,
  readLocalSkill,
  clearLocalSkillsCache
} from "../hub/lib/local-skills.mjs";
import { createMcpHubManager } from "../hub/mcp-hub.mjs";
import { redactSecrets, evaluateToolPolicy, compileSensitivePathMatcher } from "../hub/security-core.mjs";
import { TOOL_GROUPS, isToolEnabledForGroups } from "../hub/tools/tool-groups.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

test("v4.3.0 local_skills: discovers Magpie/personal/agents roots, dedups by priority, redacts secrets & blocks traversal/ADS/binary", () => {
  clearLocalSkillsCache();
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-v43-skills-"));
  try {
    const personalSkillDir = path.join(fakeHome, ".gemini", "config", "skills", "xg88");
    const magpieSkillDir = path.join(fakeHome, ".config", "magpie", "library", "skills", "demo-deploy");
    const magpieRefsDir = path.join(magpieSkillDir, "references");
    const agentsSkillDir = path.join(fakeHome, ".agents", "skills", "demo-deploy");
    fs.mkdirSync(personalSkillDir, { recursive: true });
    fs.mkdirSync(magpieRefsDir, { recursive: true });
    fs.mkdirSync(agentsSkillDir, { recursive: true });

    // Sibling credential file outside skills dir — MUST NEVER be readable via traversal
    const magpieSecretFile = path.join(fakeHome, ".config", "magpie", "logins.json");
    fs.writeFileSync(magpieSecretFile, JSON.stringify({ secret: "TOP_SECRET_CREDENTIAL" }), "utf8");

    fs.writeFileSync(
      path.join(personalSkillDir, "SKILL.md"),
      "---\nname: xg88\ndescription: Hong Kong server docker compose ops guide.\n---\n# xg88\nToken: sk-ant-api03-1234567890abcdefghij123456\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(magpieSkillDir, "SKILL.md"),
      "---\nname: demo-deploy\ndescription: Deploy Go binaries on Baota panel cleanly.\n---\n# Magpie Demo Deploy\nFrom Magpie Library.\n",
      "utf8"
    );
    fs.writeFileSync(path.join(magpieRefsDir, "guide.md"), "# Companion Guide\nStep 1: build locally.\n", "utf8");
    fs.writeFileSync(path.join(magpieSkillDir, "binary.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    fs.writeFileSync(
      path.join(agentsSkillDir, "SKILL.md"),
      "---\nname: demo-deploy\ndescription: Agents copy of demo deploy.\n---\n# Agents Copy\n",
      "utf8"
    );

    const isSens = compileSensitivePathMatcher({ userHome: fakeHome });
    const skills = collectLocalSkills({ liveCfg: {}, userHome: fakeHome, isSensitivePathSafe: isSens, forceRefresh: true });
    assert.equal(skills.length, 3, "Must discover gemini-personal, magpie, and agents skills");

    // Multi-token search + priority dedup (magpie beats agents for demo-deploy)
    const searchRes = searchLocalSkills({ skills, query: "baota deploy" });
    assert.equal(searchRes.count, 1);
    assert.equal(searchRes.skills[0].id, "magpie/demo-deploy");
    assert.deepEqual(searchRes.skills[0].alsoIn, ["agents"]);

    // Read SKILL.md with secret redaction
    const readPersonal = readLocalSkill({
      skills,
      name: "xg88",
      isSensitivePathSafe: isSens,
      redactText: (s) => redactSecrets(s, { enabled: true }).text
    });
    assert.equal(readPersonal.ok, true);
    assert.ok(readPersonal.content.includes("[REDACTED:anthropic_key]"), "Must redact secret inside SKILL.md");
    assert.ok(!readPersonal.content.includes("1234567890abcdefghij"), "Raw secret must not leak");

    // Read companion file inside skill folder
    const readComp = readLocalSkill({
      skills,
      name: "demo-deploy",
      file: "references/guide.md",
      isSensitivePathSafe: isSens
    });
    assert.equal(readComp.ok, true);
    assert.equal(readComp.id, "magpie/demo-deploy");
    assert.ok(readComp.content.includes("Step 1: build locally."));
    assert.ok(readComp.companionFiles.includes("references/guide.md"));
    assert.deepEqual(readComp.otherSources, ["agents/demo-deploy"]);

    // Adversarial rejections: path traversal, absolute path, Windows ADS, binary file
    for (const badFile of ["../../logins.json", "..\\..\\logins.json", magpieSecretFile, "references/guide.md:stream", "binary.bin"]) {
      const badRes = readLocalSkill({ skills, name: "demo-deploy", file: badFile, isSensitivePathSafe: isSens });
      assert.equal(badRes.ok, false, `Must reject dangerous/binary companion path: ${badFile}`);
    }

    // Also test directory junction / symlink escape when OS permits creation
    const escapeLink = path.join(magpieSkillDir, "escape-dir");
    let linkCreated = false;
    try {
      fs.symlinkSync(path.join(fakeHome, ".config", "magpie"), escapeLink, process.platform === "win32" ? "junction" : "dir");
      linkCreated = true;
    } catch {}
    if (linkCreated) {
      const symRes = readLocalSkill({ skills, name: "demo-deploy", file: "escape-dir/logins.json", isSensitivePathSafe: isSens });
      assert.equal(symRes.ok, false, "Must reject companion file resolving outside real skill dir via junction/symlink");
    }
  } finally {
    clearLocalSkillsCache();
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("v4.3.0 mcp_hub: catalog mode zero direct bloat, list_namespaces, multi-token search, smart includeSchema & offline disk cache", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-v43-mcphub-"));
  const mockTools = [
    { name: "github__list_issues", description: "List GitHub repository issues", inputSchema: { type: "object", properties: { repo: { type: "string" } }, required: ["repo"] } },
    { name: "github__create_issue", description: "Create a GitHub issue", inputSchema: { type: "object", properties: { title: { type: "string" } } } },
    { name: "github__list_prs", description: "List pull requests", inputSchema: { type: "object", properties: {} } },
    { name: "github__get_commit", description: "Get commit details", inputSchema: { type: "object", properties: {} } },
    { name: "github__search_code", description: "Search code on GitHub", inputSchema: { type: "object", properties: {} } },
    { name: "github__get_me", description: "Get current user", inputSchema: { type: "object", properties: {} } },
    { name: "qiniu__list_buckets", description: "List Qiniu storage buckets", inputSchema: { type: "object", properties: {} } },
    { name: "qiniu__list_objects", description: "List Qiniu objects", inputSchema: { type: "object", properties: {} } },
    { name: "qiniu__upload_local_file", description: "Upload local file to Qiniu", inputSchema: { type: "object", properties: {} } },
    { name: "qiniu__cdn_refresh", description: "Refresh Qiniu CDN URLs", inputSchema: { type: "object", properties: {} } },
    { name: "calc__eval", description: "Evaluate math expression accurately", inputSchema: { type: "object", properties: { expr: { type: "string" } }, required: ["expr"] } },
    { name: "run_code", description: "Run sandboxed code snippet", inputSchema: { type: "object", properties: { code: { type: "string" } } } }
  ];

  // Minimal stateless Streamable HTTP MCP mock server (mirrors Magpie's real JSON response behavior)
  const mockServer = http.createServer((req, res) => {
    if (req.method === "GET") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("Method Not Allowed");
      return;
    }
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      let msg = {};
      try { msg = JSON.parse(body || "{}"); } catch {}
      if (!msg.method) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "bad request" }));
        return;
      }
      if (msg.method.startsWith("notifications/")) {
        res.writeHead(202);
        res.end();
        return;
      }
      let result = {};
      if (msg.method === "initialize") {
        result = {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "mock-magpie", version: "1.0.0" }
        };
      } else if (msg.method === "tools/list") {
        result = { tools: mockTools };
      } else if (msg.method === "tools/call") {
        const expr = String(msg.params?.arguments?.expr || "");
        result = {
          content: [{ type: "text", text: JSON.stringify({ exact: expr === "21*2" ? "42" : "ok" }) }],
          isError: false
        };
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    });
  });

  await new Promise((r) => mockServer.listen(0, "127.0.0.1", r));
  const port = mockServer.address().port;
  const url = `http://127.0.0.1:${port}/mcp/magpie/hub/agy`;

  const mgr = createMcpHubManager({
    dataDir,
    getServersConfig: () => ({
      mockmagpie: { enabled: true, mode: "catalog", transport: "streamable-http", url, keepAlive: true }
    })
  });

  try {
    // Catalog mode adds 0 top-level direct tools
    assert.equal(mgr.getDirectTools().length, 0);

    // Background catalog warmup connects HTTP catalog servers cleanly
    const warmRes = await mgr.warmCatalogServers();
    assert.equal(warmRes.length, 1);
    assert.equal(warmRes[0].ok, true);
    assert.equal(warmRes[0].toolCount, 12);

    // listNamespaces groups by prefix__
    const nsRes = await mgr.listNamespaces({ server: "mockmagpie" });
    assert.equal(nsRes.servers.length, 1);
    assert.equal(nsRes.servers[0].totalTools, 12);
    const nsByName = Object.fromEntries(nsRes.servers[0].namespaces.map((n) => [n.namespace, n.count]));
    assert.deepEqual(nsByName, { github: 6, qiniu: 4, calc: 1, "(root)": 1 });

    // Multi-token search matches "github issue" with inputSchema auto-included (<=8 hits)
    const multiSearch = await mgr.searchTools({ server: "mockmagpie", query: "github issue" });
    assert.equal(multiSearch.schemasIncluded, true);
    assert.equal(multiSearch.count, 2);
    assert.ok(multiSearch.matches.some((m) => m.tool === "github__list_issues" && m.inputSchema?.properties?.repo));

    // Broad empty search (>8 hits) omits inputSchema by default, includes when explicitly requested
    const broadSearch = await mgr.searchTools({ server: "mockmagpie", query: "", limit: 12 });
    assert.equal(broadSearch.count, 12);
    assert.equal(broadSearch.schemasIncluded, false);
    assert.equal(broadSearch.matches[0].inputSchema, undefined);

    const explicitSchemaSearch = await mgr.searchTools({ server: "mockmagpie", query: "", limit: 12, includeSchema: true });
    assert.equal(explicitSchemaSearch.schemasIncluded, true);
    assert.ok(explicitSchemaSearch.matches[0].inputSchema);

    // callTool executes against mock server
    const callRes = await mgr.callTool({ server: "mockmagpie", tool: "calc__eval", arguments: { expr: "21*2" } });
    assert.ok(callRes.content[0].text.includes('"42"'));

    // Disk cache must exist for catalog mode
    const cacheFile = path.join(dataDir, "mcp-cache-mockmagpie.json");
    assert.ok(fs.existsSync(cacheFile), "Catalog mode must persist disk cache");

    await mgr.closeAll();
    await new Promise((r) => mockServer.close(r));

    // Second manager pointing to closed port still serves listServers/listNamespaces/searchTools instantly from disk cache!
    const mgr2 = createMcpHubManager({
      dataDir,
      getServersConfig: () => ({
        mockmagpie: { enabled: true, mode: "catalog", transport: "streamable-http", url, keepAlive: true }
      })
    });
    try {
      const t0 = Date.now();
      const srvList = mgr2.listServers();
      assert.equal(srvList[0].toolCount, 12);
      assert.equal(srvList[0].toolsSource, "disk-cache");

      const cachedNs = await mgr2.listNamespaces({ server: "mockmagpie" });
      assert.equal(cachedNs.servers[0].totalTools, 12);

      const cachedSearch = await mgr2.searchTools({ server: "mockmagpie", query: "qiniu bucket" });
      assert.equal(cachedSearch.count, 1);
      assert.equal(cachedSearch.matches[0].tool, "qiniu__list_buckets");
      assert.ok(Date.now() - t0 < 500, "Cached catalog queries must resolve without waiting on dead server");
    } finally {
      await mgr2.closeAll();
    }
  } finally {
    try { await mgr.closeAll(); } catch {}
    try { mockServer.close(); } catch {}
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("v4.3.0 policy, tool-group membership & UI line budget invariants", () => {
  // Policy invariants
  assert.equal(evaluateToolPolicy("mcp_hub", { action: "list_namespaces" }, { disableShell: true }).allowed, false);
  assert.equal(evaluateToolPolicy("mcp_hub", { action: "list_namespaces" }, { securityProfile: "readonly" }).allowed, false);
  assert.equal(evaluateToolPolicy("local_skills", { action: "read" }, { securityProfile: "readonly", pauseWrites: true, disableShell: true }).allowed, true);

  // Tool group membership
  assert.ok(TOOL_GROUPS.mcp_hub.includes("local_skills"));
  assert.equal(isToolEnabledForGroups("local_skills", ["mcp_hub"]), true);
  assert.equal(isToolEnabledForGroups("local_skills", ["core"]), false);

  // UI + Admin line budget <= 960L & catalog pill handling
  const uiFiles = [
    path.join(REPO_ROOT, "hub", "admin-console.mjs"),
    path.join(REPO_ROOT, "hub", "ui", "index.html"),
    path.join(REPO_ROOT, "hub", "ui", "styles.css"),
    path.join(REPO_ROOT, "hub", "ui", "app.js")
  ];
  const totalLines = uiFiles.reduce((acc, f) => acc + fs.readFileSync(f, "utf8").split(/\r?\n/).length, 0);
  assert.ok(totalLines <= 960, `UI+Admin line budget exceeded: ${totalLines} > 960`);
  const appSrc = fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "app.js"), "utf8");
  assert.match(appSrc, /mcp\.mode === "catalog"/);
});
