import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

import { startAdminConsole } from "../hub/admin-console.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

function parseIcoSizes(buf) {
  assert.ok(buf.length >= 22, "ICO file too small");
  assert.equal(buf.readUInt16LE(0), 0, "ICO reserved header must be 0");
  assert.equal(buf.readUInt16LE(2), 1, "ICO type must be 1");
  const count = buf.readUInt16LE(4);
  const sizes = [];
  for (let i = 0; i < count; i++) {
    const off = 6 + i * 16;
    const w = buf[off] === 0 ? 256 : buf[off];
    const h = buf[off + 1] === 0 ? 256 : buf[off + 1];
    sizes.push(`${w}x${h}`);
  }
  return sizes;
}

function loadRealExtractFirstNonEmptyLine() {
  const src = fs.readFileSync(path.join(REPO_ROOT, "hub", "server.mjs"), "utf8");
  const start = src.indexOf("export function extractFirstNonEmptyLine(");
  assert.ok(start >= 0, "extractFirstNonEmptyLine must exist in hub/server.mjs");
  const end = src.indexOf("\nfunction createMcpServer(", start);
  assert.ok(end > start, "Could not locate end of extractFirstNonEmptyLine");
  const fnCode = src.slice(start, end).replace(/^export\s+/, "");
  const ctx = {};
  vm.runInNewContext(`${fnCode}\nthis.fn = extractFirstNonEmptyLine;`, ctx);
  assert.equal(typeof ctx.fn, "function");
  return ctx.fn;
}

test("v4.6.0 Obsidian Spark Hub brand icons (.ico 16..256 + logo.svg) & Admin Console /favicon.ico + drawer controls", async () => {
  const nativeIco = fs.readFileSync(path.join(REPO_ROOT, "hub", "native", "hub-panel", "app.ico"));
  const uiIco = fs.readFileSync(path.join(REPO_ROOT, "hub", "ui", "app.ico"));
  assert.equal(Buffer.compare(nativeIco, uiIco), 0, "Native and Web UI app.ico must stay byte-identical");

  const sizes = parseIcoSizes(nativeIco);
  assert.ok(sizes.length >= 6, `Expected >=6 resolutions in app.ico, got ${sizes.length}`);
  assert.ok(sizes.includes("16x16"), "ICO must contain 16x16 tray resolution");
  assert.ok(sizes.includes("32x32"), "ICO must contain 32x32 taskbar resolution");
  assert.ok(sizes.includes("256x256"), "ICO must contain 256x256 hi-DPI resolution");

  const logoSvg = fs.readFileSync(path.join(REPO_ROOT, "assets", "logo.svg"), "utf8");
  assert.match(logoSvg, /#6366F1/i);
  assert.match(logoSvg, /#22C55E/i);
  assert.match(logoSvg, /#18181E/i);

  // UI + Admin line budget <= 960L and zero Magpie branding in hub/ui/*
  const uiFiles = ["hub/admin-console.mjs", "hub/ui/index.html", "hub/ui/styles.css", "hub/ui/app.js"];
  const totalLines = uiFiles.reduce((acc, f) => acc + fs.readFileSync(path.join(REPO_ROOT, f), "utf8").split(/\r?\n/).length, 0);
  assert.ok(totalLines <= 960, `UI+Admin line budget exceeded: ${totalLines} > 960`);
  for (const uf of ["hub/ui/index.html", "hub/ui/styles.css", "hub/ui/app.js"]) {
    const txt = fs.readFileSync(path.join(REPO_ROOT, uf), "utf8");
    assert.doesNotMatch(txt, /magpie/i, `${uf} must not contain Magpie branding`);
  }

  // Live Admin Console HTTP contract
  const handle = startAdminConsole({
    port: 0,
    mcpPort: 28790,
    version: "4.6.0",
    getConfig: () => ({ secretPath: "/mcp-0123456789abcdef", authMode: "legacy" }),
    updateConfigLive: (p) => p
  });
  await new Promise((r) => handle.server.once("listening", r));
  try {
    const base = `http://127.0.0.1:${handle.port}`;
    const favRes = await fetch(`${base}/favicon.ico`);
    assert.equal(favRes.status, 200, "GET /favicon.ico must return 200");
    assert.match(favRes.headers.get("content-type") || "", /image\/x-icon/i);
    const favBuf = Buffer.from(await favRes.arrayBuffer());
    assert.deepEqual(Array.from(favBuf.subarray(0, 4)), [0, 0, 1, 0], "Favicon response must start with ICO magic");
    assert.equal(Buffer.compare(favBuf, uiIco), 0);

    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /<link rel="icon" href="\/favicon\.ico">/);
    assert.match(html, /id="collapseBtn"/);
    assert.match(html, /id="swHoverOpen"/);
  } finally {
    handle.close();
  }
});

test("v4.6.0 native HubPanel right-edge full-height drawer, EdgeHandleForm & safety invariants", () => {
  const csproj = fs.readFileSync(path.join(REPO_ROOT, "hub", "native", "hub-panel", "HubPanel.csproj"), "utf8");
  assert.match(csproj, /<ApplicationIcon>app\.ico<\/ApplicationIcon>/);
  assert.match(csproj, /LogicalName="HubPanel\.app\.ico"/);

  const panelDir = path.join(REPO_ROOT, "hub", "native", "hub-panel");
  const prog = fs.readdirSync(panelDir).filter((f) => f.endsWith(".cs")).sort().map((f) => fs.readFileSync(path.join(panelDir, f), "utf8")).join("\n");
  for (const token of [
    "DefaultExpandedWidthDip = 420",
    "DwmGetWindowAttribute",
    "SetWindowPos",
    "DisplaySettingsChanged",
    "EdgeHandleForm",
    "CollapseCooldownMs",
    "case \"collapse\":",
    "case \"setHoverOpen\":",
    "\"dockState\"",
    "trayText.Length > 63",
    "LoadEmbeddedBrandIcon"
  ]) {
    assert.ok(prog.includes(token), `Program.cs missing required token: ${token}`);
  }
  if (process.platform === "win32") {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, "hub", "bin", "hub-panel.exe")));
  }
});

test("v4.6.0 extractFirstNonEmptyLine summarizes pretty-printed JSON instead of showing bare '{'", () => {
  const extract = loadRealExtractFirstNonEmptyLine();

  const prettyObj = extract({
    content: [{ type: "text", text: "{\n  \"action\": \"index\",\n  \"files\": 32,\n  \"symbols\": 184,\n  \"cached\": false\n}" }]
  });
  assert.notEqual(prettyObj, "{", "Must not return bare '{' for pretty JSON");
  assert.match(prettyObj, /action=index/);
  assert.match(prettyObj, /files=32/);
  assert.match(prettyObj, /symbols=184/);

  const prettyArr = extract({
    content: [{ type: "text", text: "[\n  {\"name\": \"alpha\", \"score\": 9},\n  {\"name\": \"beta\", \"score\": 5}\n]" }]
  });
  assert.match(prettyArr, /^\[2 items\]/);
  assert.match(prettyArr, /name=alpha/);

  const invalidJson = extract({
    content: [{ type: "text", text: "{\nnot valid json\nline 2" }]
  });
  assert.equal(invalidJson, "{");

  const plainText = extract({
    content: [{ type: "text", text: "\n  \n  Tests passed: 120/120  \nsecond line" }]
  });
  assert.equal(plainText, "Tests passed: 120/120");

  const longLine = extract({ content: [{ type: "text", text: "x".repeat(250) }] }, 60);
  assert.equal(longLine.length, 60);
  assert.ok(longLine.endsWith("…"));
});
