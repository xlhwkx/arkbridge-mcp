import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { computeLineHash, formatLinesWithHashline, applyHashlineEditsSafe } from "../hub/lib/hashline.mjs";
import { distillFailureOutput, compactCommandOutput } from "../hub/lib/output-compactor.mjs";

test("v1.2: computeLineHash is deterministic and CRLF/LF invariant", () => {
  const h1 = computeLineHash("export function demo() {");
  const h2 = computeLineHash("export function demo() {\r");
  assert.equal(h1.length, 3);
  assert.equal(h1, h2);
  const formatted = formatLinesWithHashline(["const a = 1;", "const b = 2;"], 10);
  assert.match(formatted, /^10:[0-9a-z]{3}\| const a = 1;\n11:[0-9a-z]{3}\| const b = 2;$/);
});

test("v1.2: applyHashlineEditsSafe supports range replace, insert_after, drift relocation & stale-hash rejection", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-v12-hashline-"));
  try {
    const file = path.join(dir, "sample.mjs");
    const initLines = [
      "export function add(a, b) {",
      "  const sum = a + b;",
      "  return sum;",
      "}",
      "export const VERSION = 1;"
    ];
    fs.writeFileSync(file, initLines.join("\n") + "\n", "utf8");

    const ref2 = `2:${computeLineHash(initLines[1])}`;
    const ref3 = `3:${computeLineHash(initLines[2])}`;
    const ref5 = `5:${computeLineHash(initLines[4])}`;

    // 1. Multi-hunk atomic replace (range 2..3) + insert_after (line 5)
    const r1 = applyHashlineEditsSafe({
      filePath: file,
      hashEdits: [
        { startRef: ref2, endRef: ref3, replacement: "  return a + b;" },
        { startRef: ref5, mode: "insert_after", replacement: "export const READY = true;" }
      ]
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.editsApplied, 2);
    const after1 = fs.readFileSync(file, "utf8");
    assert.match(after1, /return a \+ b;/);
    assert.match(after1, /export const READY = true;/);

    // 2. Drift relocation: VERSION moved from line 5 to line 4, still referenced as old 5:<hash>
    const r2 = applyHashlineEditsSafe({
      filePath: file,
      hashEdits: [
        { startRef: ref5, replacement: "export const VERSION = 2;" }
      ]
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.driftedRelocations, 1);
    assert.match(fs.readFileSync(file, "utf8"), /VERSION = 2/);

    // 3. Strict stale-hash rejection with current window preview
    const r3 = applyHashlineEditsSafe({
      filePath: file,
      hashEdits: [{ startRef: "1:zzz", replacement: "// bad" }]
    });
    assert.equal(r3.ok, false);
    assert.match(r3.error, /Stale or mismatched hashline ref/);
    assert.match(r3.error, /1:[0-9a-z]{3}\|/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("v1.2: distillFailureOutput & compactCommandOutput(isError=true) extract error frames + stack + tail", () => {
  const noise = Array.from({ length: 240 }, (_, i) => `info [build] compiling module_${i}.ts ... ok (${i + 10}ms)`);
  noise.splice(95, 0,
    "src/router.ts(42,15): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.",
    "    at compileModule (src/compiler.ts:88:12)",
    "    at runBuild (src/index.ts:19:5)"
  );
  noise.push("FAIL src/router.test.ts", "Summary: 1 failed, 239 passed", "ExitCode: 1");
  const raw = noise.join("\n");
  assert.ok(raw.length > 10000);

  const res = compactCommandOutput(raw, { mode: "auto", command: "npm run build", isError: true });
  assert.equal(res.compacted, true);
  assert.equal(res.family, "error-first");
  assert.ok(res.savedPct >= 55, `expected >=55% savings, got ${res.savedPct}%`);
  assert.match(res.text, /Error-First Digest/);
  assert.match(res.text, /error TS2345/);
  assert.match(res.text, /compileModule/);
  assert.match(res.text, /Summary: 1 failed/);

  // Short failure output should stay untouched
  const shortRes = distillFailureOutput("Error: boom\nExitCode: 1");
  assert.equal(shortRes.distilled, false);
});
