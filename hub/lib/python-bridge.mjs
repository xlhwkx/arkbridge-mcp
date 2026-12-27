import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { sanitizeChildEnv } from "../security-core.mjs";

const defaultExecFileAsync = promisify(execFile);
const SENTINEL = "__HUB_JSON__:";

function resolvePythonBin(pythonPath) {
  const configured = String(pythonPath || "").trim();
  if (configured && fs.existsSync(configured)) return configured;
  return process.platform === "win32" ? "python.exe" : "python3";
}

function parseSentinelResult(stdout, stderr) {
  const lines = String(stdout || "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line.startsWith(SENTINEL)) {
      const raw = line.slice(SENTINEL.length);
      try {
        return { ok: true, data: JSON.parse(raw) };
      } catch (err) {
        return { ok: false, error: `Failed to parse Python JSON result: ${err?.message || err}`, stderr: String(stderr || "").trim() };
      }
    }
  }
  const errDetail = String(stderr || stdout || "No JSON result emitted by Python helper").trim();
  return { ok: false, error: errDetail.slice(0, 1200), stderr: String(stderr || "").trim() };
}

export async function runStructuredPython({
  script,
  payload = {},
  runWarmPython = null,
  execFileAsync = null,
  pythonPath = "",
  cwd = process.cwd(),
  timeoutMs = 25_000,
  maxOutputChars = 2 * 1024 * 1024
} = {}) {
  const t0 = Date.now();
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
  const safeCwd = cwd && fs.existsSync(cwd) ? cwd : process.cwd();

  if (typeof runWarmPython === "function") {
    try {
      const warmRes = await runWarmPython({
        code: script,
        args: [payloadB64],
        cwd: safeCwd,
        timeoutMs,
        maxOutputChars: Math.max(64 * 1024, Number(maxOutputChars) || 2 * 1024 * 1024),
        maxStderrChars: 16 * 1024
      });
      if (warmRes) {
        const durationMs = Date.now() - t0;
        if (warmRes.timedOut) {
          return { ok: false, error: `Python helper timed out after ${Math.round(timeoutMs / 1000)}s.`, stderr: warmRes.stderr || "", warmHit: true, durationMs };
        }
        const parsed = parseSentinelResult(warmRes.stdout, warmRes.stderr);
        if (parsed.ok) return { ok: true, data: parsed.data, warmHit: true, durationMs };
        return { ok: false, error: parsed.error, stderr: parsed.stderr || warmRes.stderr || "", warmHit: true, durationMs };
      }
    } catch {}
  }

  const runner = typeof execFileAsync === "function" ? execFileAsync : defaultExecFileAsync;

  const pyExe = resolvePythonBin(pythonPath);
  try {
    const { stdout, stderr } = await runner(pyExe, ["-c", script, payloadB64], {
      cwd: safeCwd,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      env: sanitizeChildEnv({ PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" })
    });
    const durationMs = Date.now() - t0;
    const parsed = parseSentinelResult(stdout, stderr);
    if (parsed.ok) return { ok: true, data: parsed.data, warmHit: false, durationMs };
    return { ok: false, error: parsed.error, stderr: parsed.stderr || stderr || "", warmHit: false, durationMs };
  } catch (err) {
    const durationMs = Date.now() - t0;
    const parsed = parseSentinelResult(err?.stdout || "", err?.stderr || "");
    if (parsed.ok) return { ok: true, data: parsed.data, warmHit: false, durationMs };
    return {
      ok: false,
      error: String(err?.stderr || err?.message || err).trim().slice(0, 1200),
      stderr: String(err?.stderr || "").trim(),
      warmHit: false,
      durationMs
    };
  }
}
