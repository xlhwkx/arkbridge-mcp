// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runStructuredPython } from "./python-bridge.mjs";
import { resolveAdbExecutable, resolveTargetSerial } from "./android-bridge.mjs";

// Pure-Vision Set-of-Mark UI Grounding Coordinator (OmniParser v2 MIT ONNX/HTTP + OpenCV + WinRT OCR Fusion).
// Bridges DOM-less / UIA3-blind / Accessibility-blind surfaces across BOTH Windows Desktop
// (DirectX/Unity/Godot/Canvas windows) and Android physical devices (`adb exec-out screencap -p`).

const PY_SCRIPT_PATH = fileURLToPath(new URL("../tools/py/ui_grounding.py", import.meta.url));
let cachedPyCode = "";

function getUiGroundingPyScript() {
  if (!cachedPyCode) {
    cachedPyCode = fs.readFileSync(PY_SCRIPT_PATH, "utf8");
  }
  return cachedPyCode;
}

function captureAndroidPngScreencap(serial, outPngPath, timeoutMs = 10000) {
  const adbExe = resolveAdbExecutable();
  return new Promise((resolve, reject) => {
    execFile(
      adbExe,
      ["-s", serial, "exec-out", "screencap", "-p"],
      { encoding: "buffer", maxBuffer: 25 * 1024 * 1024, timeout: timeoutMs, windowsHide: true },
      (err, stdout) => {
        if (err) return reject(new Error(`ADB screencap failed: ${err.message}`));
        if (!stdout || stdout.length < 128 || stdout[0] !== 0x89 || stdout[1] !== 0x50) {
          return reject(new Error("ADB screencap returned invalid PNG header"));
        }
        fs.mkdirSync(path.dirname(outPngPath), { recursive: true });
        fs.writeFileSync(outPngPath, stdout);
        resolve(outPngPath);
      }
    );
  });
}

async function tryLocalOmniParserHttp(omniparserUrl, imagePath) {
  if (!omniparserUrl) return null;
  const parsed = new URL(String(omniparserUrl));
  if (!["127.0.0.1", "localhost", "::1"].includes(parsed.hostname)) {
    throw new Error("Security guardrail: local OmniParser HTTP server must bind to 127.0.0.1/localhost.");
  }
  const b64 = fs.readFileSync(imagePath).toString("base64");
  const resp = await fetch(parsed.href, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ base64_image: b64 }),
    signal: AbortSignal.timeout(12000)
  });
  if (!resp.ok) return null;
  const data = await resp.json();
  const parsedList = Array.isArray(data?.parsed_content_list) ? data.parsed_content_list : null;
  if (!parsedList) return null;

  return parsedList.map((item, idx) => {
    const bbox = Array.isArray(item.bbox) ? item.bbox : [0, 0, 0, 0];
    return {
      ref: `v${idx + 1}`,
      kind: item.type || "icon",
      bboxNorm: bbox,
      interactable: item.interactivity !== false,
      ...(item.content ? { label: String(item.content).slice(0, 80) } : {})
    };
  });
}

export async function runVisualUiGrounding({
  imagePath,
  ocrBoxes = [],
  maxElements = 80,
  filterQuery = "",
  renderAnnotated = true,
  scaleX = 1,
  scaleY = 1,
  originX = 0,
  originY = 0,
  onnxModelPath = "",
  omniparserHttpUrl = "",
  pythonPath = "",
  runWarmPython = null,
  execFileAsync = null
} = {}) {
  if (!imagePath || !fs.existsSync(imagePath)) {
    throw new Error(`Image file not found for ui_ground: ${imagePath}`);
  }

  // Optional local 127.0.0.1 OmniParser v2 HTTP server fast-path if user started one
  if (omniparserHttpUrl) {
    try {
      const httpElements = await tryLocalOmniParserHttp(omniparserHttpUrl, imagePath);
      if (httpElements) {
        return {
          ok: true,
          backend: "omniparser-v2-http",
          count: httpElements.length,
          elements: httpElements
        };
      }
    } catch {}
  }

  const annotatedOutputPath = renderAnnotated
    ? path.join(path.dirname(imagePath), `${path.basename(imagePath, path.extname(imagePath))}_som.png`)
    : "";

  const pyRes = await runStructuredPython({
    script: getUiGroundingPyScript(),
    payload: {
      imagePath,
      ocrBoxes,
      maxElements,
      onnxModelPath,
      annotatedOutputPath
    },
    pythonPath,
    runWarmPython,
    execFileAsync,
    timeoutMs: 20000
  });

  if (!pyRes.ok || !pyRes.data?.ok) {
    throw new Error(pyRes.data?.error || pyRes.error || "Visual UI grounding failed");
  }

  const data = pyRes.data;
  const sx = Number(scaleX) > 0 ? Number(scaleX) : 1;
  const sy = Number(scaleY) > 0 ? Number(scaleY) : 1;
  const ox = Number.isFinite(Number(originX)) ? Number(originX) : 0;
  const oy = Number.isFinite(Number(originY)) ? Number(originY) : 0;

  let elements = (data.elements || []).map((el) => {
    const clickX = Math.round(ox + el.center[0] * sx);
    const clickY = Math.round(oy + el.center[1] * sy);
    return {
      ...el,
      center: [clickX, clickY]
    };
  });

  const q = String(filterQuery || "").trim().toLowerCase();
  if (q) {
    elements = elements.filter((el) =>
      String(el.label || "").toLowerCase().includes(q) ||
      String(el.kind || "").toLowerCase().includes(q)
    );
  }

  return {
    ok: true,
    backend: data.backend,
    warmPythonHit: Boolean(pyRes.warmHit),
    imageSize: data.imageSize,
    durationMs: data.durationMs,
    annotatedImagePath: data.annotatedImagePath || undefined,
    count: elements.length,
    elements
  };
}

export async function groundAndroidDeviceScreen({
  serial = "",
  maxElements = 80,
  filterQuery = "",
  renderAnnotated = false,
  tmpDir = "",
  onnxModelPath = "",
  pythonPath = "",
  runWarmPython = null,
  execFileAsync = null
} = {}) {
  const targetSerial = await resolveTargetSerial(serial);
  const baseDir = tmpDir || path.join(os.tmpdir(), "arkbridge-android-som");
  fs.mkdirSync(baseDir, { recursive: true });
  const pngPath = path.join(baseDir, `android_${targetSerial.replace(/[^a-z0-9_-]/gi, "_")}_${Date.now()}.png`);
  try {
    await captureAndroidPngScreencap(targetSerial, pngPath);
    const grounded = await runVisualUiGrounding({
      imagePath: pngPath,
      maxElements,
      filterQuery,
      renderAnnotated,
      onnxModelPath,
      pythonPath,
      runWarmPython,
      execFileAsync
    });
    return {
      ...grounded,
      serial: targetSerial,
      screenshotPath: renderAnnotated ? pngPath : undefined
    };
  } finally {
    if (!renderAnnotated && fs.existsSync(pngPath)) {
      try { fs.rmSync(pngPath, { force: true }); } catch {}
    }
  }
}
