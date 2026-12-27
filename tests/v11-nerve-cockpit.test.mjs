// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "../hub/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js";
import { StreamableHTTPClientTransport } from "../hub/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js";
import { startArkBridgeServer } from "../hub/server.mjs";

const HTTP = ["http", "://"].join("");

async function extractStudioAuth(adminPort) {
  const res = await fetch(`${HTTP}127.0.0.1:${adminPort}/studio`);
  assert.equal(res.status, 200);
  const html = await res.text();
  const cookieRaw = res.headers.get("set-cookie") || "";
  const cookie = cookieRaw.split(";")[0];
  const m = html.match(/const CSRF = "([a-f0-9]+)";/);
  assert.ok(m && m[1], "Studio page must embed CSRF token");
  return { html, cookie, csrf: m[1] };
}

test("v1.1 Nerve Engine: Piggyback _intent/_step, 0-token normal calls, Directive Mailbox, Compaction-Proof Project Anchor & 1-Click Edit Rollback", async () => {
  const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-nerve-data-"));
  const tmpProjDir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-nerve-proj-"));
  fs.writeFileSync(path.join(tmpProjDir, "package.json"), JSON.stringify({ name: "demo-nerve-app" }), "utf8");
  const sampleFile = path.join(tmpProjDir, "hello.txt");
  fs.writeFileSync(sampleFile, "line1: alpha\nline2: beta\n", "utf8");

  const secretPath = "/ark_nerve_test_cap";
  fs.writeFileSync(
    path.join(tmpDataDir, "config.json"),
    JSON.stringify({
      authMode: "dual",
      secretPath,
      securityProfile: "power",
      allowedRoots: [tmpProjDir, tmpDataDir]
    }, null, 2),
    "utf8"
  );

  const runtime = await startArkBridgeServer({
    port: 0,
    adminPort: 0,
    dataDir: tmpDataDir
  });

  const client = new Client({ name: "gemini-web-test", version: "1.0.0" });
  try {
    const transport = new StreamableHTTPClientTransport(
      new URL(`${HTTP}127.0.0.1:${runtime.port}${secretPath}`)
    );
    await client.connect(transport);

    // 1. Official MCP Server Instructions & Piggyback Schema Advertisement
    const serverInstructions = client.getInstructions();
    assert.ok(
      typeof serverInstructions === "string" && serverInstructions.includes("_intent") && serverInstructions.includes("ARKBRIDGE_CONTEXT"),
      "InitializeResult.instructions must advertise _intent piggyback and ARKBRIDGE_CONTEXT protocol"
    );

    const listOut = await client.listTools();
    const fsReadTool = listOut.tools.find((t) => t.name === "fs_read");
    assert.ok(fsReadTool?.inputSchema?.properties?._intent, "fs_read schema must expose optional _intent");
    assert.ok(fsReadTool?.inputSchema?.properties?._step, "fs_read schema must expose optional _step");

    // 2. First call with piggyback _intent & _step (no directive or project rules configured yet -> 0 extra context block)
    const readRes1 = await client.callTool({
      name: "fs_read",
      arguments: {
        action: "read_file",
        filePath: sampleFile,
        _intent: "读取初始示例文件",
        _step: "1/4"
      }
    });
    assert.ok(!readRes1.isError);
    const text1 = readRes1.content[0].text;
    assert.ok(text1.includes("line1: alpha"));
    assert.equal(text1.includes("[ARKBRIDGE_CONTEXT]"), false, "Normal call with no queued directive or rules must emit 0 extra context tokens");

    // Verify Studio UI renders clean Read-Only Execution Stream with ZERO rollback/undo interference controls
    const auth = await extractStudioAuth(runtime.adminPort);
    assert.ok(auth.html.includes("实时执行动态"), "Studio UI must render clean Read-Only Execution Stream");
    const studioJsSrc = fs.readFileSync(new URL("../hub/ui/studio.js", import.meta.url), "utf8");
    assert.equal(studioJsSrc.includes("data-rollback-id"), false, "Studio UI must not expose file rollback buttons that interfere with agent execution");
    assert.equal(studioJsSrc.includes("data-cancel-dir"), false, "Studio UI must not expose undo/cancel buttons that interfere with agent execution");

    const apiHeaders = {
      "Content-Type": "application/json",
      Cookie: auth.cookie,
      "X-Hub-CSRF": auth.csrf
    };

    const stRes1 = await fetch(`${HTTP}127.0.0.1:${runtime.adminPort}/api/studio/nerve/state`, { headers: apiHeaders });
    const st1 = await stRes1.json();
    assert.equal(st1.ok, true);
    assert.equal(st1.nerve.timeline[0].intent, "读取初始示例文件");
    assert.equal(st1.nerve.timeline[0].stepBadge, "1/4");
    assert.equal(st1.nerve.timeline[0].explicitIntent, true);

    // 3. Save Per-Project Compaction-Proof Anchor -> immediately hydrates on next tool call, then stays silent on consecutive calls
    const anchorSaveRes = await fetch(`${HTTP}127.0.0.1:${runtime.adminPort}/api/studio/nerve/anchor`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({
        projectRoot: tmpProjDir,
        rulesText: "严禁删除现有导出符号；每次编辑后必须核对行内容",
        activeGoal: "完成双向协同舱端到端验收"
      })
    });
    const anchorSaved = await anchorSaveRes.json();
    assert.equal(anchorSaved.ok, true);

    const readRes2 = await client.callTool({
      name: "fs_read",
      arguments: { action: "read_file", filePath: sampleFile }
    });
    const text2 = readRes2.content[0].text;
    assert.ok(text2.includes("[ARKBRIDGE_CONTEXT]"), "First call after project anchor save must hydrate project rules");
    assert.ok(text2.includes("严禁删除现有导出符号"));
    assert.ok(text2.includes("完成双向协同舱端到端验收"));

    // Consecutive call in same project burst must NOT repeat anchor (0 token bloat)
    const readRes3 = await client.callTool({
      name: "fs_read",
      arguments: { action: "read_file", filePath: sampleFile }
    });
    assert.equal(readRes3.content[0].text.includes("[ARKBRIDGE_CONTEXT]"), false, "Consecutive call in same burst must emit 0 extra context tokens");

    // 4. Non-Blocking Operator Directive Mailbox: enqueue -> delivered once with receipt -> cleared from queue
    const dirRes = await fetch(`${HTTP}127.0.0.1:${runtime.adminPort}/api/studio/nerve/directive`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({
        action: "enqueue",
        content: "请将 beta 改为 gamma，不要改动第一行"
      })
    });
    const dirJson = await dirRes.json();
    assert.equal(dirJson.ok, true);
    assert.equal(dirJson.nerve.queuedCount, 1);

    // 5. Execute fs_edit -> receives the queued directive AND records backupPath for 1-click rollback
    const editRes = await client.callTool({
      name: "fs_edit",
      arguments: {
        action: "edit_file",
        filePath: sampleFile,
        target: "line2: beta",
        replacement: "line2: gamma",
        _intent: "按用户批注更新第二行",
        _step: "3/4"
      }
    });
    assert.ok(!editRes.isError);
    const editText = editRes.content[0].text;
    assert.ok(editText.includes("请将 beta 改为 gamma，不要改动第一行"), "Queued directive must piggyback on the very next tool call");
    assert.equal(fs.readFileSync(sampleFile, "utf8"), "line1: alpha\nline2: gamma\n");

    const stRes2 = await fetch(`${HTTP}127.0.0.1:${runtime.adminPort}/api/studio/nerve/state`, { headers: apiHeaders });
    const st2 = await stRes2.json();
    assert.equal(st2.nerve.queuedCount, 0, "Delivered directive must leave queued state");
    const deliveredDir = st2.nerve.directives.find((d) => d.id === dirJson.id);
    assert.equal(deliveredDir.status, "delivered");
    assert.equal(deliveredDir.deliveredTool, "fs_edit");

    const editTimelineItem = st2.nerve.timeline[0];
    assert.equal(editTimelineItem.toolName, "fs_edit");
    assert.equal(editTimelineItem.intent, "按用户批注更新第二行");
    assert.equal(editTimelineItem.stepBadge, "3/4");

    // 6. Verify rollback API is intentionally unexposed (404) so UI cannot mutate files behind the agent's back
    const rbRes = await fetch(`${HTTP}127.0.0.1:${runtime.adminPort}/api/studio/nerve/rollback`, {
      method: "POST",
      headers: apiHeaders,
      body: JSON.stringify({ timelineId: editTimelineItem.id })
    });
    assert.equal(rbRes.status, 404, "Destructive rollback endpoint must not be exposed");
    assert.equal(fs.readFileSync(sampleFile, "utf8"), "line1: alpha\nline2: gamma\n");

    // 7. Verify Stage SVG Pod dual-layer clipPath + visual-width truncation guardrails
    const stageJs = fs.readFileSync(new URL("../hub/ui/studio/stage.js", import.meta.url), "utf8");
    assert.ok(stageJs.includes("id=\"arkPodTitleClip\"") && stageJs.includes("id=\"arkPodStateClip\"") && stageJs.includes("id=\"arkPodMetaClip\""), "Stage SVG must define hard clipPaths for pod text layers");
    assert.ok(stageJs.includes("clip-path=\"url(#arkPodMetaClip)\""), "Stage pod meta text must be wrapped in hard SVG clipPath");
    assert.ok(stageJs.includes("function fitSvgPodText(") && stageJs.includes("getComputedTextLength"), "Stage SVG must enforce visual-width truncation and live computed-length clamping");
    const studioCss = fs.readFileSync(new URL("../hub/ui/studio.css", import.meta.url), "utf8");
    assert.ok(studioCss.includes(".privacy-col-clip { overflow-x: hidden; overflow-y: auto; }"), "Privacy left column must never clip or protrude cards on compact viewports");
  } finally {
    try { await client.close(); } catch {}
    await runtime.shutdown();
  }
});
