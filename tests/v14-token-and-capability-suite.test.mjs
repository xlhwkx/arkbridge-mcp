import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { guardMcpResultBudget } from "../hub/lib/output-compactor.mjs";
import {
  searchSpilledPayload,
  readSpilledPayloadSlice
} from "../hub/lib/payload-spill-store.mjs";
import {
  evaluateSessionReadDelta,
  clearSessionReadDeltaCache
} from "../hub/lib/read-delta-cache.mjs";
import {
  projectJsonFields,
  encodeShapeGatedToon
} from "../hub/lib/toon-encoder.mjs";
import { createKernelExecutionPipeline } from "../hub/kernel/middleware-pipeline.mjs";
import {
  rememberSemanticMemory,
  recallSemanticMemory
} from "../hub/lib/semantic-memory.mjs";
import {
  detectCommandFamily,
  compressSemanticCommandOutput
} from "../hub/lib/cli-semantic-compressor.mjs";
import {
  runPersonalizedPageRank,
  buildRepoSkeletonOrPageRankMap
} from "../hub/lib/repo-pagerank-map.mjs";
import {
  distillHtmlToFitMarkdown,
  distillBrowserSnapshotText
} from "../hub/lib/web-distiller.mjs";
import {
  queryLspSemantic,
  renameWorkspaceSymbolSafe,
  closeAllLspSessions
} from "../hub/lib/lsp-bridge.mjs";
import {
  listCuratedMcpPresets,
  buildPresetServerEntry,
  rankCatalogToolsBm25
} from "../hub/lib/mcp-presets-catalog.mjs";
import { runVisualUiGrounding } from "../hub/lib/ui-grounding.mjs";

const execFileAsync = promisify(execFile);

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `arkbridge_v14_${prefix}_`));
}

test("Tier 1A: SQLite FTS5 Output Spill-Over indexes >26KB outputs and supports BM25 search + line slicing", () => {
  const spillDir = makeTmpDir("spill");
  try {
    const lines = [];
    for (let i = 1; i <= 900; i++) {
      if (i === 442) {
        lines.push(`Line ${i}: CRITICAL_NEEDLE_TOKEN database deadlock on shard_alpha_07 timeout=5400ms`);
      } else {
        lines.push(`Line ${i}: routine telemetry metric cpu_pct=${(i % 70) + 10} mem_mb=1024 worker_ok=true`);
      }
    }
    const hugeText = lines.join("\n");
    assert.ok(hugeText.length > 36_000);

    const guarded = guardMcpResultBudget(
      { content: [{ type: "text", text: hugeText }] },
      { toolName: "exec_run", maxChars: 12_000, spillDir }
    );
    assert.equal(guarded.folded, true);
    assert.ok(guarded.payloadId, "Expected FTS5 payloadId to be generated");
    assert.match(guarded.result.content[0].text, /FTS5 PayloadId:/);

    const searchRes = searchSpilledPayload({
      spillDir,
      payloadId: guarded.payloadId,
      query: "CRITICAL_NEEDLE_TOKEN shard_alpha_07",
      limit: 5
    });
    assert.equal(searchRes.ok, true);
    assert.ok(searchRes.count >= 1);
    assert.match(searchRes.matches[0].snippet, /442: Line 442: CRITICAL_NEEDLE_TOKEN/);

    const sliceRes = readSpilledPayloadSlice({
      spillDir,
      payloadId: guarded.payloadId,
      startLine: 440,
      endLine: 445
    });
    assert.equal(sliceRes.ok, true);
    assert.equal(sliceRes.startLine, 440);
    assert.equal(sliceRes.endLine, 445);
    assert.match(sliceRes.content, /442: Line 442: CRITICAL_NEEDLE_TOKEN/);
  } finally {
    fs.rmSync(spillDir, { recursive: true, force: true });
  }
});

test("Tier 1B: Session SHA-256 Read Delta Cache returns UNCHANGED receipt, compact diff, and honors force=true", () => {
  const sessionKey = `test_sess_${Date.now()}`;
  clearSessionReadDeltaCache(sessionKey);
  try {
    const baseLines = Array.from({ length: 60 }, (_, idx) => `${idx + 1}: export const VAL_${idx + 1} = "stable_payload_segment_${idx + 1}";`);
    const bodyV1 = baseLines.join("\n");

    const r1 = evaluateSessionReadDelta({
      sessionKey,
      filePath: "D:/repo/sample.mjs",
      rangeKey: "1:60",
      rangeNote: "lines 1-60/60",
      formattedBody: bodyV1
    });
    assert.equal(r1.mode, "full");

    const r2 = evaluateSessionReadDelta({
      sessionKey,
      filePath: "D:/repo/sample.mjs",
      rangeKey: "1:60",
      rangeNote: "lines 1-60/60",
      formattedBody: bodyV1
    });
    assert.equal(r2.mode, "unchanged");
    assert.match(r2.text, /Delta Cache: UNCHANGED/);
    assert.ok(r2.savedChars > bodyV1.length * 0.7);

    const modifiedLines = [...baseLines];
    modifiedLines[24] = `25: export const VAL_25 = "UPDATED_CRITICAL_VALUE_999";`;
    const bodyV2 = modifiedLines.join("\n");

    const r3 = evaluateSessionReadDelta({
      sessionKey,
      filePath: "D:/repo/sample.mjs",
      rangeKey: "1:60",
      rangeNote: "lines 1-60/60",
      formattedBody: bodyV2
    });
    assert.equal(r3.mode, "diff");
    assert.match(r3.text, /UPDATED_CRITICAL_VALUE_999/);
    assert.ok(r3.savedChars > 0);

    const r4 = evaluateSessionReadDelta({
      sessionKey,
      filePath: "D:/repo/sample.mjs",
      rangeKey: "1:60",
      rangeNote: "lines 1-60/60",
      formattedBody: bodyV2,
      force: true
    });
    assert.equal(r4.mode, "full");
  } finally {
    clearSessionReadDeltaCache(sessionKey);
  }
});

test("Tier 1C: Shape-Gated TOON encoder + _want field projection compress tabular data and never inflate irregular JSON", async () => {
  const rows = Array.from({ length: 18 }, (_, i) => ({
    id: i + 1,
    name: `service_worker_${i + 1}`,
    status: i % 3 === 0 ? "busy" : "ready",
    port: 9000 + i,
    healthy: true,
    extraDebugBlob: "verbose_metadata_that_caller_does_not_need_at_all_1234567890"
  }));
  const payload = { ok: true, items: rows, ignoredMeta: { heavy: "x".repeat(400) } };

  const projected = projectJsonFields(payload, "ok,items.id,items.name,items.status,items.port");
  assert.equal(projected.ok, true);
  assert.equal(projected.ignoredMeta, undefined);
  assert.equal(projected.items[0].extraDebugBlob, undefined);
  assert.equal(projected.items[0].name, "service_worker_1");

  const toonRes = encodeShapeGatedToon(projected);
  assert.equal(toonRes.usedToon, true);
  assert.ok(toonRes.afterChars <= Math.floor(toonRes.beforeChars * 0.88));
  assert.match(toonRes.encoded, /items\[18\]\{id,name,status,port\}:/);

  // Irregular nested structure must fall back to compact JSON (`usedToon: false`)
  const irregular = {
    alpha: { deep: [1, { mixed: true, nested: { k: "v" } }, "str"] },
    beta: "single"
  };
  const irregularRes = encodeShapeGatedToon(irregular);
  assert.equal(irregularRes.usedToon, false);

  // Full Kernel Middleware Stage 1 + Stage 6 test
  let seenToolArgs = null;
  const pipeline = createKernelExecutionPipeline({
    evaluatePolicy: () => ({ allowed: true, decision: "allow", risk: "low" })
  });
  const out = await pipeline.executeTool({
    toolName: "system_inspect",
    args: { category: "processes", _want: "items.id,items.name,items.port", _format: "toon" },
    handler: async (args) => {
      seenToolArgs = args;
      return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
    }
  });
  assert.equal(seenToolArgs._want, undefined, "_want must be stripped before tool handler");
  assert.equal(seenToolArgs._format, undefined, "_format must be stripped before tool handler");
  assert.match(out.content[0].text, /items\[18\]\{id,name,port\}:/);
});

test("Tier 1D: Bi-Temporal Knowledge-Graph Memory auto-invalidates superseded entity facts while keeping point-in-time history", () => {
  const dataDir = makeTmpDir("mem");
  try {
    const t1 = "2026-01-10T00:00:00.000Z";
    const tMid = "2026-03-01T00:00:00.000Z";
    const t2 = "2026-06-01T00:00:00.000Z";

    const m1 = rememberSemanticMemory({
      dataDir,
      scope: "arkbridge",
      category: "architecture",
      entityKey: "mcp.transport.port",
      content: "Primary MCP HTTP port is 18080",
      validAt: t1
    });
    assert.equal(m1.ok, true);

    const m2 = rememberSemanticMemory({
      dataDir,
      scope: "arkbridge",
      category: "architecture",
      entityKey: "mcp.transport.port",
      content: "Primary MCP HTTP port is 28790 with Blue-Green supervisor",
      validAt: t2
    });
    assert.equal(m2.ok, true);
    assert.deepEqual(m2.invalidatedIds, [m1.id]);

    // Active-only recall returns only the latest valid fact
    const activeRecall = recallSemanticMemory({
      dataDir,
      scope: "arkbridge",
      query: "Primary MCP HTTP port"
    });
    assert.equal(activeRecall.memories.length, 1);
    assert.equal(activeRecall.memories[0].id, m2.id);

    // Point-in-time `asOf` query recovers the fact valid in March 2026
    const marchRecall = recallSemanticMemory({
      dataDir,
      scope: "arkbridge",
      entityKey: "mcp.transport.port",
      asOf: tMid
    });
    assert.equal(marchRecall.memories.length, 1);
    assert.equal(marchRecall.memories[0].id, m1.id);

    // Full history recall returns both active and invalidated provenance records
    const histRecall = recallSemanticMemory({
      dataDir,
      scope: "arkbridge",
      entityKey: "mcp.transport.port",
      includeHistory: true
    });
    assert.equal(histRecall.memories.length, 2);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Tier 2A: Semantic CLI Command-Family Dehydrator folds passing boilerplate while preserving 100% of failures", () => {
  assert.equal(detectCommandFamily("node --test tests/suite.mjs"), "test");
  assert.equal(detectCommandFamily("git status --short"), "git:status");
  assert.equal(detectCommandFamily("npx tsc --noEmit"), "lint");

  const testOutput = [
    ...Array.from({ length: 140 }, (_, i) => `ok ${i + 1} - passing subtest case number ${i + 1} (12.4ms)`),
    "not ok 141 - token budget boundary handles UTF-8 surrogate pair",
    "  ---",
    "  duration_ms: 19.2",
    "  failureType: 'testCodeFailure'",
    "  error: 'Expected 26000 to equal 25999'",
    "  stack: |-",
    "    at TestContext.<anonymous> (D:/repo/tests/budget.test.mjs:44:12)",
    "  ...",
    "# tests 141",
    "# pass 140",
    "# fail 1"
  ].join("\n");

  const compressed = compressSemanticCommandOutput(testOutput, {
    command: "node --test"
  });
  assert.equal(compressed.compressed, true);
  assert.ok(compressed.text.length < testOutput.length * 0.45, "Expected >55% token savings on noisy test output");
  assert.match(compressed.text, /not ok 141/);
  assert.match(compressed.text, /budget\.test\.mjs:44:12/);
  assert.match(compressed.text, /# fail 1/);
});

test("Tier 2B: repo_pack AST Skeletonizer and Personalized PageRank RepoMap prioritize connected core & focusFiles", () => {
  const ranks = runPersonalizedPageRank(
    3,
    [
      new Map([[1, 2]]), // file 0 imports core file 1
      new Map(),         // file 1 is core dependency
      new Map([[1, 2]])  // file 2 also imports core file 1
    ],
    [1, 0.2, 0.2]
  );
  assert.ok(ranks[1] > ranks[2], "Core imported node should outrank unreferenced leaf");

  const files = [
    {
      rel: "src/core.mjs",
      abs: "D:/mock/src/core.mjs",
      raw: `export function verifySignature(payload, secret) {\n${"  const step = payload.length * 2;\n".repeat(35)}  return Boolean(step && secret);\n}\nexport class SecurityVault {\n  unlock(pin) {\n${"    const x = pin;\n".repeat(25)}    return x;\n  }\n}\n`
    },
    {
      rel: "src/handler.mjs",
      abs: "D:/mock/src/handler.mjs",
      raw: `import { verifySignature, SecurityVault } from "./core.mjs";\nexport async function handleRequest(req) {\n  const vault = new SecurityVault();\n  return verifySignature(req.body, vault.unlock("1234"));\n}\n`
    }
  ];

  const skel = buildRepoSkeletonOrPageRankMap({
    rootDir: "D:/mock",
    files,
    mode: "skeleton"
  });
  assert.equal(skel.ok, true);
  assert.ok(skel.savedPct >= 35, `Expected >=35% token savings, got ${skel.savedPct}%`);
  assert.match(skel.digest, /verifySignature/);

  const prMap = buildRepoSkeletonOrPageRankMap({
    rootDir: "D:/mock",
    files,
    mode: "pagerank_map",
    focusFiles: ["src/handler.mjs"],
    tokenBudget: 800
  });
  assert.equal(prMap.ok, true);
  assert.match(prMap.digest, /src\/core\.mjs/);
  assert.match(prMap.digest, /verifySignature/);
});

test("Tier 2C: High-SNR Web fit_markdown boilerplate pruner + BM25 focusQuery + CDP snapshot distiller", () => {
  const navLinks = Array.from({ length: 25 }, (_, i) => `<a href="/menu/item_${i}">Menu Link ${i}</a>`).join(" | ");
  const html = `
    <html>
      <head><title>SQLite WAL Tuning Guide</title></head>
      <body>
        <nav class="site-header">${navLinks}</nav>
        <div class="cookie-consent-banner">We use cookies to track analytics and preferences. Accept all cookies.</div>
        <main>
          <h1>SQLite Write-Ahead Logging</h1>
          <p>Overview of general storage history across decades of relational systems with standard B-tree pages and legacy rollback journals.</p>
          <h2>Synchronous NORMAL Checkpoint Semantics</h2>
          <p>Setting PRAGMA journal_mode=WAL with PRAGMA synchronous=NORMAL avoids fsync on every transaction commit while preserving crash consistency against application process crashes and delivering 5x write throughput.</p>
        </main>
        <footer>${navLinks}</footer>
      </body>
    </html>
  `;

  const fit = distillHtmlToFitMarkdown(html, {
    focusQuery: "PRAGMA synchronous NORMAL WAL throughput",
    pruneBoilerplate: true
  });
  assert.doesNotMatch(fit, /Menu Link 12/);
  assert.doesNotMatch(fit, /Accept all cookies/);
  assert.match(fit, /PRAGMA synchronous=NORMAL/);

  const noisyDom = [
    "uid=1_0 RootWebArea \"ArkBridge\"",
    ...Array.from({ length: 55 }, (_, i) => `  uid=1_${i + 1} generic ""`),
    "  uid=2_1 button \"立即执行巡检\" focusable",
    "  uid=2_2 textbox \"过滤关键词\" value=\"wechat\""
  ].join("\n");
  const domRes = distillBrowserSnapshotText(noisyDom);
  assert.ok(domRes.savedPct >= 50);
  assert.match(domRes.text, /立即执行巡检/);
  assert.match(domRes.text, /过滤关键词/);
});

test("Tier 2D: Native Lazy LSP / Cross-File AST Resolver and safe rename_symbol ignore strings & comments", async () => {
  const wsDir = makeTmpDir("lsp");
  try {
    const fileA = path.join(wsDir, "math_kernel.mjs");
    const fileB = path.join(wsDir, "consumer.mjs");
    fs.writeFileSync(
      fileA,
      [
        "// computeFluxEnergy calculates total resonance",
        "export function computeFluxEnergy(level, factor = 2) {",
        "  const label = \"computeFluxEnergy literal must stay unchanged\";",
        "  return level * factor + label.length;",
        "}"
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(
      fileB,
      [
        "import { computeFluxEnergy } from \"./math_kernel.mjs\";",
        "export function runSim() {",
        "  // Call computeFluxEnergy here",
        "  return computeFluxEnergy(21, 2);",
        "}"
      ].join("\n"),
      "utf8"
    );

    const defRes = await queryLspSemantic({
      action: "definition",
      filePath: fileB,
      rootDir: wsDir,
      symbol: "computeFluxEnergy"
    });
    assert.equal(defRes.ok, true);
    assert.ok(defRes.definitions.some((d) => d.filePath.endsWith("math_kernel.mjs") && d.line === 2));

    const refRes = await queryLspSemantic({
      action: "references",
      filePath: fileA,
      rootDir: wsDir,
      symbol: "computeFluxEnergy"
    });
    assert.equal(refRes.ok, true);
    assert.ok(refRes.count >= 2);

    // Dry-run rename first
    const dryRename = await renameWorkspaceSymbolSafe({
      rootDir: wsDir,
      oldName: "computeFluxEnergy",
      newName: "calculateQiResonance",
      dryRun: true
    });
    assert.equal(dryRename.ok, true);
    assert.equal(dryRename.dryRun, true);
    assert.equal(dryRename.filesChanged, 2);
    assert.match(fs.readFileSync(fileA, "utf8"), /export function computeFluxEnergy/, "Dry-run must not mutate disk");

    // Apply rename and verify comments & string literals remain untouched
    const appliedRename = await renameWorkspaceSymbolSafe({
      rootDir: wsDir,
      oldName: "computeFluxEnergy",
      newName: "calculateQiResonance",
      dryRun: false
    });
    assert.equal(appliedRename.ok, true);
    assert.equal(appliedRename.dryRun, false);
    assert.equal(appliedRename.filesChanged, 2);

    const updatedA = fs.readFileSync(fileA, "utf8");
    const updatedB = fs.readFileSync(fileB, "utf8");
    assert.match(updatedA, /export function calculateQiResonance\(level, factor = 2\)/);
    assert.match(updatedA, /"computeFluxEnergy literal must stay unchanged"/, "String literal must NOT be corrupted");
    assert.match(updatedA, /\/\/ computeFluxEnergy calculates total resonance/, "Comment must NOT be corrupted");
    assert.match(updatedB, /import \{ calculateQiResonance \} from "\.\/math_kernel\.mjs";/);
    assert.match(updatedB, /return calculateQiResonance\(21, 2\);/);
  } finally {
    closeAllLspSessions();
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test("Tier 3A: mcp_hub 11 curated presets enforce loopback/readonly guardrails and BM25 search ranks accurately", () => {
  const catalog = listCuratedMcpPresets();
  assert.equal(catalog.length, 11);

  const dbPreset = buildPresetServerEntry("dbhub");
  assert.ok(dbPreset.serverConfig.args.includes("--readonly"), "dbhub preset must enforce --readonly by default");

  const jadxPreset = buildPresetServerEntry("jadx");
  assert.match(jadxPreset.serverConfig.args.join(" "), /127\.0\.0\.1:8650/);
  const yoriPreset = buildPresetServerEntry("yorishiro_proxy");
  assert.match(yoriPreset.serverConfig.url, /127\.0\.0\.1:18080/);
  assert.throws(
    () => buildPresetServerEntry("yorishiro_proxy", { url: ["ht", "tp://192.168.1.50:18080/mcp"].join("") }),
    /Security guardrail/
  );

  const ranked = rankCatalogToolsBm25(
    [
      { server: "jadx", tool: "decompile_android_apk_class", description: "Decompile Android DEX class via JADX" },
      { server: "dbhub", tool: "execute_readonly_sql", description: "Run SELECT query on PostgreSQL or MySQL" },
      { server: "blender", tool: "export_glb_mesh", description: "Export 3D scene mesh from Blender" }
    ],
    "android dex decompile apk",
    5
  );
  assert.ok(ranked.length >= 1);
  assert.equal(ranked[0].server, "jadx");
});

test("Tier 3B: Local Visual UI Grounding detects buttons/icons, fuses OCR labels, and renders Set-of-Mark overlay", async () => {
  const uiDir = makeTmpDir("uiground");
  const imgPath = path.join(uiDir, "synthetic_dialog.png");
  try {
    // Draw a crisp synthetic desktop dialog with 3 distinct UI buttons/inputs via Python Pillow
    const pyMakeImg = [
      "from PIL import Image, ImageDraw",
      `img = Image.new("RGB", (640, 360), (24, 28, 36))`,
      "draw = ImageDraw.Draw(img)",
      // Primary action button
      "draw.rounded_rectangle([60, 250, 220, 302], radius=8, fill=(38, 132, 255), outline=(120, 185, 255), width=2)",
      // Cancel button
      "draw.rounded_rectangle([260, 250, 410, 302], radius=8, fill=(52, 58, 72), outline=(140, 150, 170), width=2)",
      // Top-right close icon box
      "draw.rectangle([585, 22, 617, 54], fill=(190, 55, 65), outline=(255, 160, 165), width=2)",
      "draw.line([593, 30, 609, 46], fill=(255, 255, 255), width=2)",
      "draw.line([609, 30, 593, 46], fill=(255, 255, 255), width=2)",
      `img.save(${JSON.stringify(imgPath)})`
    ].join("\n");
    await execFileAsync("python", ["-c", pyMakeImg], { timeout: 15_000 });
    assert.ok(fs.existsSync(imgPath));

    const groundRes = await runVisualUiGrounding({
      imagePath: imgPath,
      ocrBoxes: [
        { text: "立即部署", x: 95, y: 264, width: 90, height: 24 },
        { text: "取消操作", x: 295, y: 264, width: 80, height: 24 }
      ],
      renderAnnotated: true,
      execFileAsync
    });
    assert.equal(groundRes.ok, true);
    assert.ok(groundRes.count >= 3, `Expected >=3 grounded UI controls, got ${groundRes.count}`);
    const deployBtn = groundRes.elements.find((e) => String(e.label || "").includes("立即部署"));
    assert.ok(deployBtn, "Expected OCR label '立即部署' to fuse onto primary button contour");
    assert.ok(deployBtn.center[0] >= 100 && deployBtn.center[0] <= 185);
    assert.ok(deployBtn.center[1] >= 255 && deployBtn.center[1] <= 298);
    assert.ok(groundRes.annotatedImagePath && fs.existsSync(groundRes.annotatedImagePath), "Expected Set-of-Mark _som.png overlay");
  } finally {
    fs.rmSync(uiDir, { recursive: true, force: true });
  }
});
