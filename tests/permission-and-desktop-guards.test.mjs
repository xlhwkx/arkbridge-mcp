import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import { registerDesktopTools } from "../hub/tools/desktop-tools.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HUB_DIR = path.resolve(__dirname, "..", "hub");

test("Audit fix P3: desktop_find_image guards non-Windows platforms before capture or PowerShell execution", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "gmh-find-img-os-"));
  try {
    const tplImg = path.join(tmpDir, "tpl.png");
    fs.writeFileSync(tplImg, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

    const tools = new Map();
    const fakeServer = { tool: (name, _desc, _schema, fn) => tools.set(name, fn) };
    let captureCalls = 0;
    let psCalls = 0;
    let pathChecks = 0;

    registerDesktopTools(fakeServer, {
      IS_WIN: false,
      ROOT_DIR: HUB_DIR,
      TMP_CAPTURES_DIR: tmpDir,
      requestClientId: "test-nonwin",
      getConfig: () => ({}),
      audit: () => {},
      resolvePathSafe: (p) => {
        pathChecks++;
        return path.resolve(p);
      },
      execFileAsync: async () => ({ stdout: "", stderr: "" }),
      execPowershellAsync: async () => {
        psCalls++;
        throw new Error("spawn powershell ENOENT");
      },
      callCuaTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
      getCuaStatus: () => ({ binaryExists: false }),
      canUseWin32DesktopFallback: () => false,
      runWin32DesktopFallback: async () => ({ ok: false }),
      captureToTempPng: async () => {
        captureCalls++;
        return { file: tplImg, originX: 0, originY: 0 };
      },
      clickWithFallback: async () => ({ content: [{ type: "text", text: "clicked" }] }),
      visionInspectGemini: async () => ({ answer: "ok" })
    });

    const res = await tools.get("desktop_find_image")({
      templatePath: tplImg,
      threshold: 0.8,
      scales: "1.0",
      click: false
    });
    assert.equal(Boolean(res.isError), true);
    assert.match(res.content[0].text, /requires Windows 10\/11/i);
    assert.equal(captureCalls, 0, "Must not capture desktop on non-Windows");
    assert.equal(psCalls, 0, "Must not spawn PowerShell on non-Windows");
    assert.equal(pathChecks, 0, "Must fail fast before resolving template path on non-Windows");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
