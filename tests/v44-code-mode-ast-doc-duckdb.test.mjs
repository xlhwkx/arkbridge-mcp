import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
import { TOOL_GROUPS, isToolEnabledForGroups } from "../hub/tools/tool-groups.mjs";

function makeToolHarness({ workDir, dataDir, invokeInternalTool, pool }) {
  const registered = new Map();
  const fakeServer = {
    tool: (name, _desc, _schema, handler) => {
      registered.set(name, handler);
    }
  };
  const isSens = compileSensitivePathMatcher({ userHome: os.homedir(), dataDir });
  const resolvePathSafe = (p) => resolvePathWithSecurity(p, {
    allowAllPaths: false,
    allowedRoots: [workDir],
    sensitivePathGuard: true,
    userHome: os.homedir(),
    dataDir
  });
  const checkpointStore = createCheckpointStore({ dataDir });

  registerPowerTools(fakeServer, {
    DATA_DIR: dataDir,
    TRASH_DIR: path.join(dataDir, "trash"),
    DEFAULT_CWD: workDir,
    getConfig: () => ({}),
    audit: () => {},
    resolvePathSafe,
    isSensitivePathSafe: isSens,
    redactText: (s) => redactSecrets(s, { enabled: true }).text,
    runWarmPython: pool ? (opts) => pool.run(opts) : null,
    execFileAsync,
    checkpointStore,
    invokeInternalTool: invokeInternalTool || (async () => ({ content: [{ type: "text", text: "{}" }] })),
    getRegisteredToolNames: () => [...registered.keys(), "list_dir", "read_file"]
  });

  return {
    call: async (name, args, extra = {}) => {
      const h = registered.get(name);
      assert.ok(h, `Tool ${name} must be registered`);
      return await h(args, extra);
    },
    checkpointStore,
    resolvePathSafe
  };
}

test("v4.4.0 code_mode: programmatic loop + parallel + secret redaction + recursion/maxCalls/policy guards", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-v44-cm-"));
  const dataDir = path.join(tmpDir, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  try {
    const h = makeToolHarness({
      workDir: tmpDir,
      dataDir,
      invokeInternalTool: async (name, args) => {
        if (name === "list_dir") {
          return { content: [{ type: "text", text: JSON.stringify(["a.js", "b.js"]) }] };
        }
        if (name === "read_file") {
          const val = args.filePath === "a.js"
            ? "line1\ntoken=sk-ant-api03-1234567890abcdefghij123456"
            : "line1\nline2\nline3";
          return { content: [{ type: "text", text: val }] };
        }
        return { content: [{ type: "text", text: `unknown:${name}` }], isError: true };
      }
    });

    // 1. Multi-step compose + parallel + distilled result + secret redaction
    const res = await h.call("code_mode", {
      code: `
        const listed = await hub.call("list_dir", { dirPath: "." });
        const files = listed.json;
        const reads = await hub.parallel(files.map(f => ({ tool: "read_file", args: { filePath: f } })), 2);
        return { count: files.length, lines: reads.map(r => r.text.split("\\n").length), sample: reads[0].text };
      `,
      maxCalls: 10,
      timeoutSec: 15,
      maxOutputChars: 12000
    });
    assert.ok(!res.isError, res.content[0].text);
    const body = JSON.parse(res.content[0].text);
    assert.equal(body.ok, true);
    assert.equal(body.toolCallsCount, 3);
    assert.deepEqual(body.result.lines, [2, 3]);
    assert.ok(body.result.sample.includes("[REDACTED:anthropic_key]"), "code_mode must redact secrets in distilled output");
    assert.ok(!body.result.sample.includes("1234567890abcdefghij"));

    // 2. Recursion guard rejects nested code_mode & run_pipeline
    const recRes = await h.call("code_mode", {
      code: `return await hub.call("code_mode", { code: "return 1;" });`,
      maxCalls: 5,
      timeoutSec: 10,
      maxOutputChars: 8000
    });
    assert.equal(recRes.isError, true);
    assert.match(recRes.content[0].text, /not allowed inside code_mode/i);

    const pipeRes = await h.call("code_mode", {
      code: `return await hub.call("run_pipeline", { steps: [] });`,
      maxCalls: 5,
      timeoutSec: 10,
      maxOutputChars: 8000
    });
    assert.equal(pipeRes.isError, true);
    assert.match(pipeRes.content[0].text, /not allowed inside code_mode/i);

    // 3. maxCalls hard cap
    const capRes = await h.call("code_mode", {
      code: `
        await hub.call("list_dir", {});
        await hub.call("list_dir", {});
        await hub.call("list_dir", {});
        return "unreachable";
      `,
      maxCalls: 2,
      timeoutSec: 10,
      maxOutputChars: 8000
    });
    assert.equal(capRes.isError, true);
    assert.match(capRes.content[0].text, /maxCalls limit \(2\)/);

    // 4. Policy tier parity (same as run_script)
    assert.equal(evaluateToolPolicy("code_mode", { code: "return 1" }, { securityProfile: "readonly" }).allowed, false);
    assert.equal(evaluateToolPolicy("code_mode", { code: "return 1" }, { securityProfile: "standard" }).allowed, false);
    assert.equal(evaluateToolPolicy("code_mode", { code: "return 1" }, { disableShell: true }).allowed, false);
    assert.equal(evaluateToolPolicy("code_mode", { code: "return 1" }, { pauseWrites: true }).allowed, false);
    assert.equal(evaluateToolPolicy("code_mode", { code: "return 1" }, { securityProfile: "power" }).allowed, true);
    assert.equal(isToolEnabledForGroups("code_mode", ["exec"]), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v4.4.0 ast_grep, read_document (MarkItDown) & data_query (DuckDB sandbox) over warm Python pool", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-v44-py-"));
  const workDir = path.join(tmpDir, "work");
  const dataDir = path.join(tmpDir, "data");
  const outsideFile = path.join(tmpDir, "outside_secret.csv");
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(outsideFile, "secret_col\nTOP_SECRET_OUTSIDE\n", "utf8");

  const pool = createWarmPythonPool({ defaultCwd: workDir });
  try {
    await pool.prewarm();
    const h = makeToolHarness({ workDir, dataDir, pool });

    // ---- A. ast_grep search + dryRun + real rewrite + checkpoint restore ----
    const sampleJs = path.join(workDir, "sample.js");
    const origJs = 'console.log(a);\nconst msg = "console.log(b)";\n// console.log(c)\nconsole.log(1, 2);\n';
    fs.writeFileSync(sampleJs, origJs, "utf8");

    const searchRes = await h.call("ast_grep", {
      action: "search",
      rootDir: workDir,
      language: "javascript",
      pattern: "console.log($$$ARGS)",
      dryRun: true,
      maxResults: 20,
      maxFiles: 20
    });
    assert.ok(!searchRes.isError, searchRes.content[0].text);
    const searchJson = JSON.parse(searchRes.content[0].text);
    assert.equal(searchJson.matchCount, 2, "AST search must ignore string literals & comments");
    assert.equal(searchJson.warmHit, true);

    const dryRes = await h.call("ast_grep", {
      action: "rewrite",
      rootDir: workDir,
      language: "javascript",
      pattern: "console.log($$$ARGS)",
      replacement: "logger.info($$$ARGS)",
      dryRun: true,
      maxResults: 20,
      maxFiles: 20
    });
    assert.ok(!dryRes.isError, dryRes.content[0].text);
    assert.equal(fs.readFileSync(sampleJs, "utf8"), origJs, "dryRun=true must NOT modify disk");

    const applyRes = await h.call("ast_grep", {
      action: "rewrite",
      rootDir: workDir,
      language: "javascript",
      pattern: "console.log($$$ARGS)",
      replacement: "logger.info($$$ARGS)",
      dryRun: false,
      maxResults: 20,
      maxFiles: 20
    });
    assert.ok(!applyRes.isError, applyRes.content[0].text);
    const applyJson = JSON.parse(applyRes.content[0].text);
    assert.equal(applyJson.filesChanged, 1);
    assert.equal(applyJson.totalReplacements, 2);
    assert.ok(applyJson.checkpointId, "AST rewrite must record a rollback checkpoint");
    const rewritten = fs.readFileSync(sampleJs, "utf8");
    assert.equal(rewritten, 'logger.info(a);\nconst msg = "console.log(b)";\n// console.log(c)\nlogger.info(1, 2);\n');

    // Checkpoint restores exact original file!
    h.checkpointStore.restoreCheckpoint(applyJson.checkpointId, { resolvePathSafe: h.resolvePathSafe });
    assert.equal(fs.readFileSync(sampleJs, "utf8"), origJs, "Checkpoint restore must revert AST rewrite cleanly");

    // Policy parity for ast_grep
    assert.equal(evaluateToolPolicy("ast_grep", { action: "search" }, { securityProfile: "readonly", pauseWrites: true }).allowed, true);
    assert.equal(evaluateToolPolicy("ast_grep", { action: "rewrite", dryRun: true }, { securityProfile: "readonly", pauseWrites: true }).allowed, true);
    assert.equal(evaluateToolPolicy("ast_grep", { action: "rewrite", dryRun: false }, { securityProfile: "readonly" }).allowed, false);
    assert.equal(evaluateToolPolicy("ast_grep", { action: "rewrite", dryRun: false }, { pauseWrites: true }).allowed, false);

    // ---- B. read_document (MarkItDown) HTML + pagination + Secret Shield + allowedRoots ----
    const htmlFile = path.join(workDir, "report.html");
    const longPara = "Alpha Beta Gamma. ".repeat(60);
    fs.writeFileSync(
      htmlFile,
      `<html><head><title>Q4 Report</title></head><body><h1>Summary</h1><p>Secret: sk-ant-api03-1234567890abcdefghij123456</p><p>${longPara}</p></body></html>`,
      "utf8"
    );
    const doc1 = await h.call("read_document", { filePath: htmlFile, offsetChars: 0, maxChars: 500 });
    assert.ok(!doc1.isError, doc1.content[0].text);
    const doc1Txt = doc1.content[0].text;
    assert.ok(doc1Txt.includes("Summary"), "MarkItDown must extract heading");
    assert.ok(doc1Txt.includes("[REDACTED:anthropic_key]"), "read_document must redact secrets");
    assert.ok(!doc1Txt.includes("1234567890abcdefghij"));
    assert.ok(doc1Txt.includes("next offsetChars=500"), "Pagination hint must be emitted");

    const docOut = await h.call("read_document", { filePath: outsideFile, offsetChars: 0, maxChars: 1000 });
    assert.equal(docOut.isError, true, "read_document must enforce allowedRoots");

    // ---- C. data_query (DuckDB) JOIN + GROUP BY + external_access escape rejection ----
    const salesCsv = path.join(workDir, "sales.csv");
    const regionsJsonl = path.join(workDir, "regions.jsonl");
    fs.writeFileSync(salesCsv, "region_id,amount\n1,100\n1,250\n2,80\n", "utf8");
    fs.writeFileSync(regionsJsonl, '{"id":1,"name":"APAC"}\n{"id":2,"name":"EU"}\n', "utf8");

    const qRes = await h.call("data_query", {
      files: { sales: salesCsv, regions: regionsJsonl },
      sql: "SELECT r.name, SUM(s.amount) AS total FROM sales s JOIN regions r ON s.region_id = r.id GROUP BY r.name ORDER BY total DESC",
      maxRows: 50,
      format: "json"
    });
    assert.ok(!qRes.isError, qRes.content[0].text);
    const qJson = JSON.parse(qRes.content[0].text);
    assert.equal(qJson.rowCount, 2);
    assert.deepEqual(qJson.rows, [{ name: "APAC", total: 350 }, { name: "EU", total: 80 }]);
    assert.equal(qJson.warmHit, true);

    // Adversarial escape: attempt to read unauthorized file via read_csv_auto() AFTER external_access lock
    const escSql = `SELECT * FROM read_csv_auto('${outsideFile.replace(/\\/g, "/")}')`;
    const escRes = await h.call("data_query", {
      filePath: salesCsv,
      sql: escSql,
      maxRows: 10,
      format: "markdown"
    });
    assert.equal(escRes.isError, true, "DuckDB external_access=false MUST block unvalidated read_csv_auto()");
    assert.ok(!escRes.content[0].text.includes("TOP_SECRET_OUTSIDE"));

    // Adversarial write/multi-statement SQL rejection
    const copyRes = await h.call("data_query", {
      filePath: salesCsv,
      sql: `COPY (SELECT 1) TO '${path.join(workDir, "pwn.csv").replace(/\\/g, "/")}'`,
      maxRows: 10,
      format: "markdown"
    });
    assert.equal(copyRes.isError, true, "Read-only SQL guard MUST reject COPY");

    const multiStmtRes = await h.call("data_query", {
      filePath: salesCsv,
      sql: "SELECT 1; DROP TABLE data",
      maxRows: 10,
      format: "markdown"
    });
    assert.equal(multiStmtRes.isError, true, "Read-only SQL guard MUST reject multi-statement SQL");

    // Tool-group membership checks
    assert.ok(TOOL_GROUPS.core.includes("ast_grep"));
    assert.ok(TOOL_GROUPS.core.includes("read_document"));
    assert.ok(TOOL_GROUPS.core.includes("data_query"));
    assert.ok(TOOL_GROUPS.exec.includes("code_mode"));
  } finally {
    await pool.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
