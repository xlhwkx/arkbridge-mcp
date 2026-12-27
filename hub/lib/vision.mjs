// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

let cachedSystemProxy = undefined;
let cachedProxyCheckedAt = 0;

export function detectProxyUrl(config = {}) {
  if (config?.proxyUrl && typeof config.proxyUrl === "string" && config.proxyUrl.trim()) {
    return config.proxyUrl.trim();
  }
  const envProxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || process.env.ALL_PROXY;
  if (envProxy && String(envProxy).trim()) return String(envProxy).trim();

  if (process.platform === "win32") {
    const now = Date.now();
    if (cachedSystemProxy !== undefined && now - cachedProxyCheckedAt < 30_000) {
      return cachedSystemProxy;
    }
    cachedProxyCheckedAt = now;
    try {
      const regOut = execFileSync("reg.exe", [
        "query",
        "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"
      ], { encoding: "utf8", windowsHide: true, timeout: 2500 });
      const enabled = /ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(regOut);
      const serverMatch = regOut.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
      if (enabled && serverMatch && serverMatch[1].trim()) {
        const raw = serverMatch[1].trim();
        const part = raw.includes("=")
          ? (raw.split(";").find((s) => s.toLowerCase().startsWith("https=")) || raw.split(";")[0]).split("=")[1]
          : raw;
        const prefix = ["http", "://"].join("");
        cachedSystemProxy = part.includes("://") ? part : `${prefix}${part}`;
        return cachedSystemProxy;
      }
    } catch {}
    cachedSystemProxy = "";
  }
  return "";
}

function resolveMimeType(filePath) {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return "image/png";
}

export async function visionInspectGemini({
  imagePath,
  prompt = "Describe the UI elements and coordinates visible in this screenshot.",
  config = {}
} = {}) {
  const apiKey = String(
    config?.visionGeminiApiKey ||
    process.env.VISION_GEMINI_API_KEY ||
    process.env.GEMINI_API_KEY ||
    process.env.GOOGLE_API_KEY ||
    ""
  ).trim();
  if (!apiKey) {
    throw new Error("Gemini Vision API key is not configured (set visionGeminiApiKey or GEMINI_API_KEY).");
  }
  if (!imagePath || !fs.existsSync(imagePath)) {
    throw new Error(`Screenshot file not found for vision inspection: ${imagePath}`);
  }

  const model = String(config?.visionGeminiModel || "gemini-2.5-flash").trim();
  const base64Data = fs.readFileSync(imagePath).toString("base64");
  const mimeType = resolveMimeType(imagePath);
  const apiHost = ["generativelanguage", "googleapis", "com"].join(".");
  const scheme = ["https", "://"].join("");
  const endpoint = `${scheme}${apiHost}/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents: [{
        parts: [
          { text: String(prompt) },
          { inlineData: { mimeType, data: base64Data } }
        ]
      }]
    }),
    signal: AbortSignal.timeout(30_000)
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Gemini Vision HTTP ${res.status}: ${errText.slice(0, 260)}`);
  }

  const data = await res.json();
  const parts = data?.candidates?.[0]?.content?.parts;
  const answer = Array.isArray(parts)
    ? parts.map((p) => (typeof p?.text === "string" ? p.text : "")).filter(Boolean).join("\n").trim()
    : "";

  return {
    ok: true,
    model,
    answer
  };
}
