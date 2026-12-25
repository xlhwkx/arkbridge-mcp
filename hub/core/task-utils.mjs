import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSecrets } from "../security-core.mjs";

const IS_WIN = process.platform === "win32";

export function extractTailLines(rawText, maxLines = 2, maxChars = 160, shieldEnabled = true) {
  const s = String(rawText || "");
  if (!s) return "";
  const lines = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return "";
  const picked = lines.slice(-maxLines).join("\n");
  const safe = redactSecrets(picked, { enabled: shieldEnabled }).text;
  return safe.length > maxChars ? safe.slice(0, maxChars - 1) + "…" : safe;
}

export function inferTaskTarget(prefix, label, exe) {
  const lbl = String(label || "");
  if (prefix === "agy" || lbl.startsWith("Antigravity")) return "agy";
  if (prefix === "gemini" || lbl.startsWith("Gemini CLI")) return "gemini";
  if (prefix === "agent") {
    const m = lbl.match(/^(?:Agent\s+)?([a-z0-9_-]+)/i);
    if (m) return m[1].toLowerCase();
  }
  if (prefix === "sh") return "shell";
  if (prefix === "script") return "script";
  if (prefix) return String(prefix).toLowerCase();
  return path.basename(String(exe || "process"));
}

export function isValidTaskId(taskId) {
  return typeof taskId === "string" && /^[a-zA-Z0-9_-]{3,80}$/.test(taskId);
}

export function isPidAlive(pid) {
  if (!pid || typeof pid !== "number" || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function supportsWindowsSandbox() {
  if (!IS_WIN) return true;
  const parts = os.release().split(".").map((n) => parseInt(n, 10) || 0);
  // Antigravity --mode auto sandboxing requires Windows 11 24H2 (build 26100+)
  return (parts[0] || 0) > 10 || (parts[2] || 0) >= 26100;
}

export function resolveWindowsSpawn(exe, args = []) {
  if (IS_WIN && /\.(cmd|bat)$/i.test(String(exe || ""))) {
    const psScript = "$a = @(); if ($env:HUB_SPAWN_ARGS_JSON) { $a = @(ConvertFrom-Json $env:HUB_SPAWN_ARGS_JSON) }; & $env:HUB_SPAWN_BIN @a; exit $LASTEXITCODE";
    return {
      exe: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(psScript, "utf16le").toString("base64")],
      extraEnv: {
        HUB_SPAWN_BIN: String(exe),
        HUB_SPAWN_ARGS_JSON: JSON.stringify(args || [])
      }
    };
  }
  return { exe, args, extraEnv: null };
}

export function resolveAgyEffort(model, requestedEffort) {
  const m = String(model || "").trim().match(/-(low|medium|high|xhigh|max)$/i);
  if (m) {
    const baked = m[1].toLowerCase();
    const req = requestedEffort ? String(requestedEffort).toLowerCase() : null;
    return {
      passEffort: false,
      effectiveEffort: baked,
      note: req && req !== baked
        ? `Omitted --effort=${req} because model "${model}" already embeds effort "${baked}".`
        : null
    };
  }
  return {
    passEffort: true,
    effectiveEffort: requestedEffort || "medium",
    note: null
  };
}

export function sliceIncremental(tail, totalChars, offset) {
  const str = tail || "";
  const total = typeof totalChars === "number" ? totalChars : str.length;
  const tailStart = Math.max(0, total - str.length);
  const reqOffset = Math.max(0, Number(offset) || 0);
  return {
    text: str.slice(Math.max(0, reqOffset - tailStart)),
    nextOffset: total,
    firstOffset: tailStart,
    droppedBeforeTail: reqOffset < tailStart
  };
}

export function resolveCmdShimTarget(resolvedBin, knownRelJsPaths = []) {
  if (!resolvedBin) return null;
  if (IS_WIN && /\.(cmd|bat)$/i.test(resolvedBin)) {
    const binDir = path.dirname(resolvedBin);
    for (const rel of knownRelJsPaths) {
      const candidate = path.resolve(binDir, rel);
      if (fs.existsSync(candidate)) {
        return { exe: process.execPath, argsPrefix: [candidate], unwrapped: "node-known" };
      }
    }
    try {
      const st = fs.statSync(resolvedBin);
      if (st.size <= 4096) {
        const text = fs.readFileSync(resolvedBin, "utf8");
        const exeMatch = text.match(/^\s*["']?%dp0%[\\/]([^"'\r\n]+?\.(?:exe|com))["']?\s+%\*\s*$/im);
        if (exeMatch) {
          const exePath = path.resolve(binDir, exeMatch[1]);
          if (fs.existsSync(exePath)) {
            return { exe: exePath, argsPrefix: [], unwrapped: "exe-shim" };
          }
        }
        const jsMatch = text.match(/["']?%_prog%["']?\s+["']?%dp0%[\\/]([^"'\r\n]+?)["']?\s+%\*\s*$/im);
        if (jsMatch) {
          const jsPath = path.resolve(binDir, jsMatch[1]);
          if (fs.existsSync(jsPath) && fs.statSync(jsPath).isFile()) {
            return { exe: process.execPath, argsPrefix: [jsPath], unwrapped: "node-shim" };
          }
        }
        // DeepSeek Harness (dsh) launcher: Electron-as-node + bundled cli.js
        if (/DeepSeek Harness\.exe/i.test(text) && /dsh-desktop-host/i.test(text)) {
          const hostExe = path.resolve(binDir, "..", "..", "..", "..", "DeepSeek Harness.exe");
          const rel = ["dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js"];
          const entryCandidates = [
            path.resolve(binDir, "..", "..", "..", "app.asar", ...rel),
            path.resolve(binDir, "..", "..", "..", "app.asar.unpacked", ...rel),
            path.resolve(binDir, "..", "..", "..", "app", ...rel)
          ];
          const entry = entryCandidates.find((p) => fs.existsSync(p)) || entryCandidates[0];
          if (fs.existsSync(hostExe)) {
            return { exe: hostExe, argsPrefix: ["--expose-internals", entry], env: { ELECTRON_RUN_AS_NODE: "1" }, unwrapped: "dsh-electron" };
          }
        }
      }
    } catch {}
  }
  return { exe: resolvedBin, argsPrefix: [], unwrapped: "direct" };
}

export function expandAgentArgs(templateArgs, { prompt, cwd, model, modelFlag, extraArgs = [] }) {
  let usedPrompt = false;
  let usedModel = false;
  const out = [];
  for (const rawItem of templateArgs) {
    const template = String(rawItem);
    const hasPrompt = template.includes("{{prompt}}");
    const hasModel = template.includes("{{model}}");
    if (hasPrompt) usedPrompt = true;
    if (hasModel) {
      usedModel = true;
      if (!model) continue;
    }
    const expanded = template.replace(/\{\{(prompt|cwd|model)\}\}/g, (_m, key) => {
      if (key === "prompt") return prompt;
      if (key === "cwd") return cwd;
      if (key === "model") return model;
      return _m;
    });
    out.push(expanded);
  }
  if (model && modelFlag && !usedModel) {
    out.push(modelFlag, model);
  }
  if (Array.isArray(extraArgs) && extraArgs.length > 0) {
    out.push(...extraArgs.map(String));
  }
  if (!usedPrompt) {
    out.push(prompt);
  }
  return out;
}

export function resolveGlobCandidate(patterns) {
  for (const pattern of patterns) {
    const parts = pattern.split(/[\\/]/);
    const starIdx = parts.indexOf("*");
    if (starIdx < 0) {
      if (fs.existsSync(pattern)) return pattern;
      continue;
    }
    const base = parts.slice(0, starIdx).join(path.sep);
    const rest = parts.slice(starIdx + 1).join(path.sep);
    try {
      const hits = fs.readdirSync(base, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => path.join(base, d.name, rest))
        .filter((p) => fs.existsSync(p))
        .map((p) => ({ p, m: fs.statSync(p).mtimeMs }))
        .sort((a, b) => b.m - a.m);
      if (hits.length) return hits[0].p;
    } catch {}
  }
  return null;
}
