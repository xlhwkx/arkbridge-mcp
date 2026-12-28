// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { detectProxyUrl } from "./vision.mjs";

const execFileAsync = promisify(execFile);
const HTTP_SCHEME = ["http", "://"].join("");
const HTTPS_SCHEME = ["https", "://"].join("");

export const DEFAULT_GITHUB_REPO = "xlhwkx/arkbridge-mcp";
export const GITHUB_REPO_URL = `${HTTPS_SCHEME}github.com/${DEFAULT_GITHUB_REPO}`;

// Whitelist of code paths safe to replace during hot self-update.
// User state (config.json, *.sqlite*, vault.enc, edit_backups/, checkpoints/, tmp_captures/, updates/) is NEVER touched.
export const UPDATE_CODE_WHITELIST = Object.freeze([
  "core",
  "kernel",
  "lib",
  "tools",
  "plugins",
  "ui",
  "package.json",
  "server.mjs",
  "run-all.mjs",
  "admin-console.mjs",
  "studio-api.mjs",
  "local-tools.mjs",
  "mcp-hub.mjs",
  "oauth2.mjs",
  "security-core.mjs",
  "devtools-bridge.mjs"
]);

export function normalizeSemver(raw) {
  const s = String(raw || "").trim().replace(/^v/i, "").split("-")[0];
  const parts = s.split(".").map((n) => Number.parseInt(n, 10));
  return [
    Number.isFinite(parts[0]) ? parts[0] : 0,
    Number.isFinite(parts[1]) ? parts[1] : 0,
    Number.isFinite(parts[2]) ? parts[2] : 0
  ];
}

export function compareSemver(a, b) {
  const pa = normalizeSemver(a);
  const pb = normalizeSemver(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

export function parseSha256Sums(text) {
  const map = new Map();
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line);
    if (m) {
      map.set(path.basename(m[2].trim()), m[1].toLowerCase());
    }
  }
  return map;
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex").toLowerCase();
}

function copyEntryRecursive(src, dst) {
  const st = fs.lstatSync(src);
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true });
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
      copyEntryRecursive(path.join(src, ent.name), path.join(dst, ent.name));
    }
  } else if (st.isFile()) {
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
}

function makeFetchLikeResponse(status, rawHeaders, bodyBuf) {
  const lower = new Map();
  for (const [k, v] of Object.entries(rawHeaders || {})) {
    lower.set(String(k).toLowerCase(), Array.isArray(v) ? v.join(", ") : String(v ?? ""));
  }
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => lower.get(String(k || "").toLowerCase()) || "" },
    arrayBuffer: async () => bodyBuf.buffer.slice(bodyBuf.byteOffset, bodyBuf.byteOffset + bodyBuf.byteLength),
    text: async () => bodyBuf.toString("utf8"),
    json: async () => JSON.parse(bodyBuf.toString("utf8"))
  };
}

function requestViaHttpConnectProxy(targetUrlStr, proxyUrlStr, headers = {}, maxRedirects = 5, timeoutMs = 30_000) {
  return new Promise((resolve, reject) => {
    let target;
    let proxy;
    try {
      target = new URL(targetUrlStr);
      proxy = new URL(proxyUrlStr);
    } catch (e) {
      return reject(e);
    }
    if (target.protocol !== "https:") {
      return reject(new Error("CONNECT proxy tunnel only applies to HTTPS targets"));
    }
    const connectPort = Number(target.port) || 443;
    const connectHeaders = { Host: `${target.hostname}:${connectPort}` };
    if (proxy.username || proxy.password) {
      const cred = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
      connectHeaders["Proxy-Authorization"] = `Basic ${Buffer.from(cred).toString("base64")}`;
    }
    const connectReq = http.request({
      host: proxy.hostname,
      port: Number(proxy.port) || 8080,
      method: "CONNECT",
      path: `${target.hostname}:${connectPort}`,
      headers: connectHeaders,
      timeout: timeoutMs
    });

    connectReq.on("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return reject(new Error(`Proxy CONNECT HTTP ${res.statusCode}`));
      }
      const tlsSocket = tls.connect({
        socket,
        servername: target.hostname,
        timeout: timeoutMs
      });
      const agent = new https.Agent({ keepAlive: false });
      agent.createConnection = () => tlsSocket;

      const req = https.request({
        hostname: target.hostname,
        port: connectPort,
        path: target.pathname + target.search,
        method: "GET",
        headers: { Host: target.host, ...headers },
        agent,
        timeout: timeoutMs
      }, (upRes) => {
        const code = Number(upRes.statusCode || 0);
        if ([301, 302, 303, 307, 308].includes(code) && upRes.headers.location && maxRedirects > 0) {
          upRes.resume();
          const nextUrl = new URL(upRes.headers.location, targetUrlStr);
          const nextHeaders = { ...headers };
          if (nextUrl.host !== target.host) {
            delete nextHeaders.Authorization;
            delete nextHeaders.authorization;
            delete nextHeaders["If-None-Match"];
            delete nextHeaders["if-none-match"];
          }
          return resolve(requestViaHttpConnectProxy(nextUrl.toString(), proxyUrlStr, nextHeaders, maxRedirects - 1, timeoutMs));
        }
        const chunks = [];
        upRes.on("data", (c) => chunks.push(c));
        upRes.on("end", () => resolve(makeFetchLikeResponse(code, upRes.headers, Buffer.concat(chunks))));
        upRes.on("error", reject);
      });
      req.on("timeout", () => req.destroy(new Error("Upstream TLS download timeout")));
      req.on("error", reject);
      req.end();
    });
    connectReq.on("timeout", () => connectReq.destroy(new Error("Local proxy CONNECT timeout")));
    connectReq.on("error", reject);
    connectReq.end();
  });
}

async function fetchGithubResource(urlStr, { headers = {}, fetchImpl = globalThis.fetch, proxyConfig = {}, timeoutMs = 30_000 } = {}) {
  if (fetchImpl && fetchImpl !== globalThis.fetch) {
    return await fetchImpl(urlStr, { headers });
  }
  const proxyUrl = detectProxyUrl(proxyConfig);
  let lastErr = null;
  if (proxyUrl && /^https?:/i.test(proxyUrl) && urlStr.startsWith(HTTPS_SCHEME)) {
    try {
      return await requestViaHttpConnectProxy(urlStr, proxyUrl, headers, 5, timeoutMs);
    } catch (proxyErr) {
      lastErr = proxyErr;
    }
  }
  try {
    return await globalThis.fetch(urlStr, {
      headers,
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (directErr) {
    lastErr = directErr;
  }
  if (process.platform === "win32") {
    const sysCurl = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "curl.exe");
    if (fs.existsSync(sysCurl)) {
      try {
        const args = ["-fsSL", "--connect-timeout", "10", "--max-time", String(Math.ceil(timeoutMs / 1000))];
        if (proxyUrl && /^https?:/i.test(proxyUrl)) args.push("-x", proxyUrl);
        for (const [k, v] of Object.entries(headers)) {
          if (v) args.push("-H", `${k}: ${v}`);
        }
        args.push(urlStr);
        const { stdout } = await execFileAsync(sysCurl, args, {
          encoding: "buffer",
          maxBuffer: 64 * 1024 * 1024,
          windowsHide: true,
          timeout: timeoutMs + 5000
        });
        return makeFetchLikeResponse(200, {}, Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout));
      } catch (curlErr) {
        lastErr = curlErr;
      }
    }
  }
  throw lastErr || new Error("Network request failed");
}

function pruneUpdateHistoryDirs(baseDir, keepCount = 3) {
  try {
    if (!fs.existsSync(baseDir)) return;
    const dirs = fs.readdirSync(baseDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => {
        const full = path.join(baseDir, e.name);
        let mtimeMs = 0;
        try { mtimeMs = fs.statSync(full).mtimeMs; } catch {}
        return { full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const old of dirs.slice(keepCount)) {
      try { fs.rmSync(old.full, { recursive: true, force: true }); } catch {}
    }
  } catch {}
}

export async function checkGithubReleaseUpdate({
  repo = DEFAULT_GITHUB_REPO,
  currentVersion = "1.0.0",
  dataDir = "",
  force = false,
  cacheTtlMs = 10 * 60_000,
  proxyConfig = {},
  fetchImpl = globalThis.fetch
} = {}) {
  const cacheDir = dataDir ? path.join(dataDir, "updates") : "";
  const cachePath = cacheDir ? path.join(cacheDir, "check-cache.json") : "";
  let cached = null;
  if (cachePath && fs.existsSync(cachePath)) {
    try { cached = JSON.parse(fs.readFileSync(cachePath, "utf8")); } catch {}
  }

  const now = Date.now();
  if (!force && cached && cached.repo === repo && (now - Number(cached.checkedAtMs || 0) < cacheTtlMs)) {
    const hasUpdate = compareSemver(cached.latestVersion, currentVersion) > 0;
    return { ...cached, currentVersion, hasUpdate, fromCache: true };
  }

  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": `ArkBridge-MCP/${currentVersion}`
  };
  if (cached?.etag && !force) {
    headers["If-None-Match"] = cached.etag;
  }

  const apiUrl = `${HTTPS_SCHEME}api.github.com/repos/${repo}/releases/latest`;
  let res;
  try {
    res = await fetchGithubResource(apiUrl, { headers, fetchImpl, proxyConfig, timeoutMs: 18_000 });
  } catch (err) {
    return {
      ok: false,
      repo,
      repoUrl: `${HTTPS_SCHEME}github.com/${repo}`,
      currentVersion,
      hasUpdate: false,
      error: `无法连接 GitHub Releases API: ${err?.cause?.message || err?.message || err}`
    };
  }

  if (res.status === 304 && cached) {
    const refreshed = {
      ...cached,
      ok: true,
      currentVersion,
      hasUpdate: compareSemver(cached.latestVersion, currentVersion) > 0,
      checkedAtMs: now,
      checkedAt: new Date(now).toISOString(),
      fromCache: true
    };
    if (cacheDir) {
      fs.mkdirSync(cacheDir, { recursive: true });
      fs.writeFileSync(cachePath, JSON.stringify(refreshed, null, 2), "utf8");
    }
    return refreshed;
  }

  if (res.status === 404) {
    return {
      ok: true,
      repo,
      repoUrl: `https://github.com/${repo}`,
      currentVersion,
      latestVersion: currentVersion,
      hasUpdate: false,
      noReleaseYet: true,
      releaseUrl: `https://github.com/${repo}/releases`,
      checkedAtMs: now,
      checkedAt: new Date(now).toISOString()
    };
  }

  if (!res.ok) {
    return {
      ok: false,
      repo,
      repoUrl: `https://github.com/${repo}`,
      currentVersion,
      hasUpdate: false,
      status: res.status,
      error: `GitHub API 返回状态码 ${res.status}`
    };
  }

  const rel = await res.json();
  const latestTag = String(rel.tag_name || rel.name || currentVersion).trim();
  const latestVersion = latestTag.replace(/^v/i, "");
  const assets = Array.isArray(rel.assets) ? rel.assets : [];
  const hubZip = assets.find((a) => /^arkbridge-hub-.*\.zip$/i.test(String(a?.name || "")))
    || assets.find((a) => /\.zip$/i.test(String(a?.name || "")));
  const checksumAsset = assets.find((a) => /^SHA256SUMS\.txt$/i.test(String(a?.name || "")));

  const payload = {
    ok: true,
    repo,
    repoUrl: `https://github.com/${repo}`,
    currentVersion,
    latestTag,
    latestVersion,
    hasUpdate: compareSemver(latestVersion, currentVersion) > 0,
    releaseUrl: String(rel.html_url || `https://github.com/${repo}/releases`),
    releaseNotes: String(rel.body || "").slice(0, 1200),
    publishedAt: String(rel.published_at || ""),
    assetName: hubZip?.name || "",
    assetUrl: hubZip?.browser_download_url || "",
    assetSize: Number(hubZip?.size || 0),
    checksumUrl: checksumAsset?.browser_download_url || "",
    etag: res.headers?.get?.("etag") || "",
    checkedAtMs: now,
    checkedAt: new Date(now).toISOString(),
    fromCache: false
  };

  if (cacheDir) {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(payload, null, 2), "utf8");
  }
  return payload;
}

function tryExtractZipInProcess(zipPath, destDir) {
  const buf = fs.readFileSync(zipPath);
  const minEocd = Math.max(0, buf.length - 65558);
  let eocdPos = -1;
  for (let i = buf.length - 22; i >= minEocd; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdPos = i;
      break;
    }
  }
  if (eocdPos < 0) return false;
  const totalEntries = buf.readUInt16LE(eocdPos + 10);
  const cdSize = buf.readUInt32LE(eocdPos + 12);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);
  if (totalEntries === 0xffff || cdOffset === 0xffffffff || cdOffset + cdSize > buf.length) return false;

  const absRoot = path.resolve(destDir);
  fs.mkdirSync(absRoot, { recursive: true });
  let pos = cdOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) return false;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHdrOffset = buf.readUInt32LE(pos + 42);
    const entryName = buf.toString("utf8", pos + 46, pos + 46 + nameLen).replace(/\\/g, "/");
    pos += 46 + nameLen + extraLen + commentLen;

    if (!entryName) continue;
    const outPath = path.resolve(absRoot, entryName);
    const relCheck = path.relative(absRoot, outPath);
    if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
      throw new Error(`Unsafe zip entry path rejected: ${entryName}`);
    }
    if (entryName.endsWith("/")) {
      fs.mkdirSync(outPath, { recursive: true });
      continue;
    }
    if (localHdrOffset + 30 > buf.length || buf.readUInt32LE(localHdrOffset) !== 0x04034b50) return false;
    const lfNameLen = buf.readUInt16LE(localHdrOffset + 26);
    const lfExtraLen = buf.readUInt16LE(localHdrOffset + 28);
    const dataStart = localHdrOffset + 30 + lfNameLen + lfExtraLen;
    if (dataStart + compSize > buf.length) return false;
    const slice = buf.subarray(dataStart, dataStart + compSize);

    let fileData;
    if (method === 0) fileData = slice;
    else if (method === 8) fileData = zlib.inflateRawSync(slice);
    else return false;

    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, fileData);
  }
  return true;
}

async function extractZipArchive(zipPath, destDir) {
  if (fs.existsSync(destDir)) {
    fs.rmSync(destDir, { recursive: true, force: true });
  }
  // Prefer pure in-process Node zlib extraction (0 external PowerShell/console spawns, <10ms)
  try {
    if (tryExtractZipInProcess(zipPath, destDir)) return;
  } catch (err) {
    if (/Unsafe zip entry/i.test(String(err?.message || ""))) throw err;
    if (fs.existsSync(destDir)) fs.rmSync(destDir, { recursive: true, force: true });
  }
  if (process.platform === "win32") {
    fs.mkdirSync(path.dirname(destDir), { recursive: true });
    const psCmd = `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory('${zipPath.replace(/'/g, "''")}', '${destDir.replace(/'/g, "''")}')`;
    await execFileAsync("powershell.exe", ["-NoProfile", "-WindowStyle", "Hidden", "-Command", psCmd], { windowsHide: true, timeout: 60_000 });
  } else {
    fs.mkdirSync(destDir, { recursive: true });
    await execFileAsync("unzip", ["-oq", zipPath, "-d", destDir], { timeout: 60_000 });
  }
}

function locateExtractedHubRoot(extractedDir) {
  if (fs.existsSync(path.join(extractedDir, "server.mjs")) || fs.existsSync(path.join(extractedDir, "package.json"))) {
    return extractedDir;
  }
  if (fs.existsSync(path.join(extractedDir, "hub", "server.mjs"))) {
    return path.join(extractedDir, "hub");
  }
  const kids = fs.readdirSync(extractedDir, { withFileTypes: true }).filter((e) => e.isDirectory());
  if (kids.length === 1) {
    const sub = path.join(extractedDir, kids[0].name);
    if (fs.existsSync(path.join(sub, "server.mjs"))) return sub;
    if (fs.existsSync(path.join(sub, "hub", "server.mjs"))) return path.join(sub, "hub");
  }
  return extractedDir;
}

function snapshotWhitelistedCode(rootDir, snapshotDir) {
  fs.mkdirSync(snapshotDir, { recursive: true });
  const saved = [];
  for (const rel of UPDATE_CODE_WHITELIST) {
    const src = path.join(rootDir, rel);
    if (fs.existsSync(src)) {
      copyEntryRecursive(src, path.join(snapshotDir, rel));
      saved.push(rel);
    }
  }
  return saved;
}

function restoreWhitelistedCode(snapshotDir, rootDir) {
  for (const rel of UPDATE_CODE_WHITELIST) {
    const src = path.join(snapshotDir, rel);
    if (fs.existsSync(src)) {
      copyEntryRecursive(src, path.join(rootDir, rel));
    }
  }
}

export async function applyGithubReleaseUpdate({
  repo = DEFAULT_GITHUB_REPO,
  currentVersion = "1.0.0",
  rootDir,
  dataDir,
  adminPort = 0,
  assetUrl = "",
  assetName = "",
  checksumUrl = "",
  reloadAfter = true,
  proxyConfig = {},
  fetchImpl = globalThis.fetch
} = {}) {
  if (!rootDir || !dataDir) {
    return { ok: false, error: "rootDir and dataDir are required" };
  }

  let targetAssetUrl = assetUrl;
  let targetAssetName = assetName;
  let targetChecksumUrl = checksumUrl;
  let targetVersion = "";

  if (!targetAssetUrl) {
    const check = await checkGithubReleaseUpdate({ repo, currentVersion, dataDir, force: true, proxyConfig, fetchImpl });
    if (!check.ok) return { ok: false, error: check.error || "Check failed" };
    if (!check.hasUpdate) {
      return { ok: true, upToDate: true, currentVersion, latestVersion: check.latestVersion };
    }
    if (!check.assetUrl) {
      return { ok: false, error: `Release ${check.latestTag} 缺少可下载的 .zip 资产包`, releaseUrl: check.releaseUrl };
    }
    targetAssetUrl = check.assetUrl;
    targetAssetName = check.assetName || `arkbridge-hub-${check.latestVersion}.zip`;
    targetChecksumUrl = check.checksumUrl || "";
    targetVersion = check.latestVersion;
  }

  const stamp = `${Date.now().toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
  const stagingDir = path.join(dataDir, "updates", "staging", `upd_${stamp}`);
  const rollbackDir = path.join(dataDir, "updates", "rollback", `rb_${stamp}`);
  fs.mkdirSync(stagingDir, { recursive: true });

  const cleanupFailedStaging = () => {
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
  };

  const safeName = path.basename(targetAssetName || "update.zip").replace(/[^a-zA-Z0-9._-]/g, "_");
  const zipPath = path.join(stagingDir, safeName);
  const reqHeaders = { "User-Agent": `ArkBridge-MCP/${currentVersion}` };

  // 1. Download archive (system-proxy-aware with direct & curl fallback)
  let actualSha = "";
  try {
    const dlRes = await fetchGithubResource(targetAssetUrl, {
      headers: reqHeaders,
      fetchImpl,
      proxyConfig,
      timeoutMs: 45_000
    });
    if (!dlRes.ok) {
      cleanupFailedStaging();
      return { ok: false, error: `下载更新包失败 (HTTP ${dlRes.status})` };
    }
    const zipBuf = Buffer.from(await dlRes.arrayBuffer());
    fs.writeFileSync(zipPath, zipBuf);
    actualSha = sha256File(zipPath);
  } catch (dlErr) {
    cleanupFailedStaging();
    return {
      ok: false,
      error: `下载更新包失败: ${dlErr?.cause?.message || dlErr?.message || dlErr}`
    };
  }

  // 2. Strict SHA-256 verification when SHA256SUMS.txt is provided
  let verifiedSha256 = false;
  if (targetChecksumUrl) {
    let sumText = "";
    try {
      const sumRes = await fetchGithubResource(targetChecksumUrl, {
        headers: reqHeaders,
        fetchImpl,
        proxyConfig,
        timeoutMs: 20_000
      });
      if (!sumRes.ok) {
        cleanupFailedStaging();
        return { ok: false, error: `下载 SHA256SUMS.txt 失败 (HTTP ${sumRes.status})` };
      }
      sumText = await sumRes.text();
    } catch (sumErr) {
      cleanupFailedStaging();
      return {
        ok: false,
        error: `下载 SHA256SUMS.txt 失败: ${sumErr?.cause?.message || sumErr?.message || sumErr}`
      };
    }
    const sumMap = parseSha256Sums(sumText);
    const expected = sumMap.get(path.basename(targetAssetName || safeName));
    if (!expected) {
      cleanupFailedStaging();
      return { ok: false, error: `SHA256SUMS.txt 中未找到 ${safeName} 的校验和` };
    }
    if (expected !== actualSha) {
      cleanupFailedStaging();
      return { ok: false, error: `SHA-256 校验失败: expected ${expected.slice(0, 12)}, got ${actualSha.slice(0, 12)}` };
    }
    verifiedSha256 = true;
  }

  // 3. Extract & locate whitelisted code root
  const extractedDir = path.join(stagingDir, "extracted");
  try {
    await extractZipArchive(zipPath, extractedDir);
  } catch (extErr) {
    cleanupFailedStaging();
    return { ok: false, error: `解压更新包失败: ${extErr?.message || extErr}` };
  }
  const sourceRoot = locateExtractedHubRoot(extractedDir);

  const copied = [];
  const candidateItems = UPDATE_CODE_WHITELIST.filter((rel) => fs.existsSync(path.join(sourceRoot, rel)));
  if (candidateItems.length === 0) {
    cleanupFailedStaging();
    return { ok: false, error: "更新包中未检测到有效的 ArkBridge 运行代码文件" };
  }

  // 4. Snapshot current code for automatic rollback before touching rootDir
  snapshotWhitelistedCode(rootDir, rollbackDir);
  try {
    for (const rel of candidateItems) {
      copyEntryRecursive(path.join(sourceRoot, rel), path.join(rootDir, rel));
      copied.push(rel);
    }
  } catch (copyErr) {
    try { restoreWhitelistedCode(rollbackDir, rootDir); } catch {}
    return { ok: false, rolledBack: true, error: `替换文件失败并已回滚: ${copyErr?.message || copyErr}` };
  }

  // 5. Blue-Green Hot Reload with automatic rollback on failure (direct loopback)
  let reloaded = false;
  let reloadPayload = null;
  if (reloadAfter && Number(adminPort) > 0) {
    try {
      const reloadUrl = `${HTTP_SCHEME}127.0.0.1:${Number(adminPort)}/api/internal/reload`;
      const r = await fetchImpl(reloadUrl, { method: "POST" });
      reloadPayload = await r.json().catch(() => null);
      if (!r.ok || !reloadPayload?.ok) {
        throw new Error(reloadPayload?.error || `HTTP ${r.status}`);
      }
      reloaded = true;
    } catch (relErr) {
      try { restoreWhitelistedCode(rollbackDir, rootDir); } catch {}
      return {
        ok: false,
        rolledBack: true,
        error: `蓝绿热重载失败，已自动回滚旧版本: ${relErr?.message || relErr}`
      };
    }
  }

  pruneUpdateHistoryDirs(path.join(dataDir, "updates", "staging"), 3);
  pruneUpdateHistoryDirs(path.join(dataDir, "updates", "rollback"), 3);

  return {
    ok: true,
    updated: true,
    targetVersion: targetVersion || safeName,
    verifiedSha256,
    sha256: actualSha,
    copiedItems: copied,
    rollbackDir,
    reloaded,
    generation: reloadPayload?.generation || null
  };
}
