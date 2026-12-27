import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compactCommandOutput } from "../hub/lib/output-compactor.mjs";
import { searchLocalDocs } from "../hub/lib/doc-search.mjs";
import { registerPowerTools } from "../hub/tools/power-tools.mjs";
import { createWarmPythonPool } from "../hub/core/python-pool.mjs";
import { createCheckpointStore } from "../hub/local-tools.mjs";
import { execFileAsync } from "../hub/lib/exec-utils.mjs";
import {
  redactSecrets,
  evaluateToolPolicy,
  resolvePathWithSecurity,
  compileSensitivePathMatcher
} from "../hub/security-core.mjs";
import { TOOL_GROUPS } from "../hub/tools/tool-groups.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function makeHarness({ workDir, dataDir, pool, runWin32WorkerAction }) {
  const registered = new Map();
  const fakeServer = { tool: (n, _d, _s, h) => registered.set(n, h) };
  const isSens = compileSensitivePathMatcher({ userHome: os.homedir(), dataDir });
  const resolvePathSafe = (p) => resolvePathWithSecurity(p, {
    allowAllPaths: false,
    allowedRoots: [workDir],
    sensitivePathGuard: true,
    userHome: os.homedir(),
    dataDir
  });
  registerPowerTools(fakeServer, {
    DATA_DIR: dataDir,
    TRASH_DIR: path.join(dataDir, "trash"),
    TMP_CAPTURES_DIR: path.join(dataDir, "tmp_captures"),
    DEFAULT_CWD: workDir,
    getConfig: () => ({}),
    audit: () => {},
    resolvePathSafe,
    isSensitivePathSafe: isSens,
    redactText: (s) => redactSecrets(s, { enabled: true }).text,
    runWarmPython: pool ? (opts) => pool.run(opts) : null,
    runWin32WorkerAction,
    recordCallProgress: () => {},
    execFileAsync,
    checkpointStore: createCheckpointStore({ dataDir }),
    invokeInternalTool: async () => ({ content: [{ type: "text", text: "{}" }] }),
    getRegisteredToolNames: () => [...registered.keys()]
  });
  return {
    call: async (name, args) => registered.get(name)(args, {})
  };
}

test("v4.5.0 RTK output compactor strips ANSI/spinners, folds PASS runs, keeps FAIL traces & leaves clean short text intact", () => {
  // Short clean output untouched in auto mode
  const shortRes = compactCommandOutput("hello world\nline2", { mode: "auto" });
  assert.equal(shortRes.compacted, false);
  assert.equal(shortRes.text, "hello world\nline2");

  // Noisy test output with ANSI + spinner + 60 PASS lines + 2 FAIL lines
  const lines = ["\x1b[32mRunning suite...\x1b[0m", "spinner 1%\rspinner 50%\rDone loading"];
  for (let i = 1; i <= 60; i++) {
    lines.push(`\x1b[32m✔ test case number ${i} passed cleanly in 1.${i}ms\x1b[0m`);
  }
  lines.push("\x1b[31m✖ FAIL critical auth check\x1b[0m");
  lines.push("AssertionError: expected 200 to equal 401");
  lines.push("ℹ tests 61 | pass 60 | fail 1");
  const raw = lines.join("\n");

  const comp = compactCommandOutput(raw, { mode: "auto" });
  assert.equal(comp.compacted, true);
  assert.ok(comp.savedPct >= 60, `Expected >=60% reduction, got ${comp.savedPct}%`);
  assert.ok(!comp.text.includes("\x1b["), "ANSI codes must be stripped");
  assert.ok(!comp.text.includes("spinner 1%"), "Carriage-return spinner frames must collapse");
  assert.ok(comp.text.includes("FAIL critical auth check"), "Failure lines must NEVER be dropped");
  assert.ok(comp.text.includes("AssertionError: expected 200 to equal 401"), "Stack/assertion details must be preserved");
  assert.ok(comp.text.includes("[RTK compact:"));
});

test("v4.5.0 doc_search: Node 24 SQLite FTS5 BM25 English + Chinese search & incremental re-index", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-v45-docsearch-"));
  const workDir = path.join(tmpDir, "docs");
  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  try {
    fs.writeFileSync(
      path.join(workDir, "deploy.md"),
      "# Zero Source Deployment\nUse docker compose pull on Hong Kong xg88 server.\n\n## 安全规范\n严禁上传源码到生产服务器，仅交付运行时镜像。\n",
      "utf8"
    );
    fs.writeFileSync(
      path.join(workDir, "notes.md"),
      "# Random Notes\nJust talking about coffee and keyboards.\n",
      "utf8"
    );

    const resolvePathSafe = (p) => resolvePathWithSecurity(p, { allowAllPaths: false, allowedRoots: [workDir], dataDir });
    const r1 = searchLocalDocs({ rootDir: workDir, query: "docker hong kong", dataDir, resolvePathSafe });
    assert.equal(r1.ok, true);
    assert.equal(r1.filesIndexed, 2);
    assert.equal(r1.updatedFiles, 2);
    assert.equal(r1.results[0].file, "deploy.md");
    assert.ok(r1.results[0].startLine >= 1);

    // Second search is incremental cache hit (0 updatedFiles) + tests Chinese query
    const r2 = searchLocalDocs({ rootDir: workDir, query: "生产服务器 镜像", dataDir, resolvePathSafe });
    assert.equal(r2.updatedFiles, 0);
    assert.ok(r2.count >= 1, "Chinese query must match via FTS5 or fallback");
    assert.equal(r2.results[0].file, "deploy.md");

    // Out-of-root rejected
    assert.throws(() => searchLocalDocs({ rootDir: tmpDir, query: "docker", dataDir, resolvePathSafe }), /outside allowedRoots/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v4.5.0 code_graph, web_fetch (loopback + HTML->MD + guards) & scanned-PDF WinRT OCR fallback", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-v45-power-"));
  const workDir = path.join(tmpDir, "work");
  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  // Local HTTP test server for web_fetch
  const srv = http.createServer((req, res) => {
    if (req.url === "/page" && req.method === "GET") {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end("<html><head><script>alert(1)</script></head><body><nav>menu</nav><h1>API Docs</h1><p>Hello <a href='https://example.com'>World</a></p></body></html>");
      return;
    }
    if (req.url === "/echo" && req.method === "POST") {
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ received: JSON.parse(body || "{}") }));
      });
      return;
    }
    res.writeHead(404); res.end("not found");
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;

  const pool = createWarmPythonPool({ defaultCwd: workDir });
  let ocrCalls = 0;
  try {
    await pool.prewarm();
    const h = makeHarness({
      workDir,
      dataDir,
      pool,
      runWin32WorkerAction: async (req) => {
        if (req.Action === "ocr") {
          ocrCalls += 1;
          assert.ok(fs.existsSync(req.ImagePath), "Rendered PDF PNG must exist during OCR call");
          return { ok: true, lines: [{ text: "INVOICE #2026-V45 TOTAL 999" }] };
        }
        return { ok: false };
      }
    });

    // ---- 1. code_graph (a -> b -> c impact chain + incremental cache) ----
    fs.writeFileSync(path.join(workDir, "core.js"), "export function leafCalc(x) { return x * 2; }\nexport function midLayer(x) { return leafCalc(x) + 1; }\n", "utf8");
    fs.writeFileSync(path.join(workDir, "entry.js"), "import { midLayer } from './core.js';\nexport function runApp(x) { return midLayer(x); }\n", "utf8");

    const cg1 = await h.call("code_graph", { action: "impact", rootDir: workDir, symbol: "leafCalc", depth: 3, maxFiles: 50 });
    assert.ok(!cg1.isError, cg1.content[0].text);
    const cg1Json = JSON.parse(cg1.content[0].text);
    assert.equal(cg1Json.updatedFiles, 2);
    assert.ok(cg1Json.upstreamCallersCount >= 2, "impact(leafCalc) must find both midLayer and runApp");
    assert.ok(cg1Json.impactedFiles.includes("entry.js"));

    const cg2 = await h.call("code_graph", { action: "overview", rootDir: workDir, depth: 2, maxFiles: 50 });
    const cg2Json = JSON.parse(cg2.content[0].text);
    assert.equal(cg2Json.updatedFiles, 0, "Second code_graph call must use incremental cache");

    // ---- 2. web_fetch (HTML->Markdown, POST JSON, metadata/file SSRF block, policy) ----
    const wfHtml = await h.call("web_fetch", { url: `http://127.0.0.1:${port}/page`, method: "GET", extractMarkdown: true, timeoutSec: 10, maxChars: 8000 });
    assert.ok(!wfHtml.isError, wfHtml.content[0].text);
    assert.ok(wfHtml.content[0].text.includes("# API Docs"));
    assert.ok(wfHtml.content[0].text.includes("[World](https://example.com)"));
    assert.ok(!wfHtml.content[0].text.includes("alert(1)"), "Scripts must be stripped");

    const wfPost = await h.call("web_fetch", { url: `http://127.0.0.1:${port}/echo`, method: "POST", body: { hello: "v45" }, extractMarkdown: false, timeoutSec: 10, maxChars: 8000 });
    assert.ok(!wfPost.isError, wfPost.content[0].text);
    assert.ok(wfPost.content[0].text.includes('"hello":"v45"'));

    const wfMeta = await h.call("web_fetch", { url: "http://169.254.169.254/latest/meta-data/", method: "GET", extractMarkdown: true, timeoutSec: 5, maxChars: 2000 });
    assert.equal(wfMeta.isError, true, "Cloud metadata IP must be blocked");

    assert.equal(evaluateToolPolicy("web_fetch", { method: "GET" }, { securityProfile: "readonly", pauseWrites: true }).allowed, true);
    assert.equal(evaluateToolPolicy("web_fetch", { method: "POST" }, { securityProfile: "readonly" }).allowed, false);
    assert.equal(evaluateToolPolicy("web_fetch", { method: "DELETE" }, { pauseWrites: true }).allowed, false);

    // ---- 3. read_document scanned image-only PDF triggers pypdfium2 + WinRT OCR fallback & cleans up PNGs ----
    const scannedPdf = path.join(workDir, "scanned.pdf");
    const genRes = await pool.run({
      code: `
from PIL import Image, ImageDraw
img = Image.new("RGB", (400, 120), "white")
d = ImageDraw.Draw(img)
d.text((20, 40), "SCANNED PDF TEST", fill="black")
img.save(r"${scannedPdf.replace(/\\/g, "\\\\")}", "PDF")
print("PDF_OK")
`,
      cwd: workDir,
      timeoutMs: 15000
    });
    assert.ok(genRes && genRes.stdout.includes("PDF_OK"), "Must create real image-only PDF");

    const rdRes = await h.call("read_document", { filePath: scannedPdf, offsetChars: 0, maxChars: 8000, ocrFallback: true, maxOcrPages: 3 });
    assert.ok(!rdRes.isError, rdRes.content[0].text);
    assert.equal(ocrCalls, 1, "Scanned PDF must invoke WinRT OCR fallback");
    assert.ok(rdRes.content[0].text.includes("WinRT OCR fallback"));
    assert.ok(rdRes.content[0].text.includes("INVOICE #2026-V45 TOTAL 999"));
    const tmpCaptures = path.join(dataDir, "tmp_captures");
    if (fs.existsSync(tmpCaptures)) {
      const leftoverPngs = fs.readdirSync(tmpCaptures).filter((f) => f.endsWith(".png"));
      assert.equal(leftoverPngs.length, 0, "Temp OCR PNGs must be cleaned up");
    }

    // ---- 4. Panel DPI-aware drawer + UI line budget <= 960L + tool groups ----
    const panelDir = path.join(REPO_ROOT, "hub", "native", "hub-panel");
    const progSrc = fs.readdirSync(panelDir).filter((f) => f.endsWith(".cs")).sort().map((f) => fs.readFileSync(path.join(panelDir, f), "utf8")).join("\n");
    assert.match(progSrc, /DefaultExpandedWidthDip\s*=\s*420;/);
    assert.match(progSrc, /panel-bounds\.json/);
    assert.match(progSrc, /case "setStatus":/);
    if (process.platform === "win32") {
      assert.ok(fs.existsSync(path.join(REPO_ROOT, "hub", "bin", "hub-panel.exe")));
    }

    const uiFiles = ["hub/admin-console.mjs", "hub/ui/index.html", "hub/ui/styles.css", "hub/ui/app.js"];
    const totalLines = uiFiles.reduce((acc, f) => acc + fs.readFileSync(path.join(REPO_ROOT, f), "utf8").split(/\r?\n/).length, 0);
    assert.ok(totalLines <= 960, `UI+Admin line budget exceeded: ${totalLines} > 960`);

    assert.ok(TOOL_GROUPS.core.includes("code_graph"));
    assert.ok(TOOL_GROUPS.core.includes("web_fetch"));
    assert.ok(TOOL_GROUPS.core.includes("doc_search"));
  } finally {
    await pool.close();
    await new Promise((r) => srv.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
