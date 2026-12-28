// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import zlib from "node:zlib";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const DEFAULT_GITHUB_REPO = "xlhwkx/arkbridge-mcp";
export const GITHUB_REPO_URL = `https://github.com/${DEFAULT_GITHUB_REPO}`;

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

export async function checkGithubReleaseUpdate({
  repo = DEFAULT_GITHUB_REPO,
  currentVersion = "1.0.0",
  dataDir = "",
  force = false,
  cacheTtlMs = 10 * 60_000,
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

  const apiUrl = `https://api.github.com/repos/${repo}/releases/latest`;
  let res;
  try {
    res = await fetchImpl(apiUrl, { headers });
  } catch (err) {
    return {
      ok: false,
      repo,
      repoUrl: `https://github.com/${repo}`,
      currentVersion,
      hasUpdate: false,
      error: `无法连接 GitHub Releases API: ${err?.message || err}`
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
    const check = await checkGithubReleaseUpdate({ repo, currentVersion, dataDir, force: true, fetchImpl });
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

  const safeName = path.basename(targetAssetName || "update.zip").replace(/[^a-zA-Z0-9._-]/g, "_");
  const zipPath = path.join(stagingDir, safeName);

  // 1. Download archive
  const dlRes = await fetchImpl(targetAssetUrl, { headers: { "User-Agent": `ArkBridge-MCP/${currentVersion}` } });
  if (!dlRes.ok) {
    return { ok: false, error: `下载更新包失败 (HTTP ${dlRes.status})` };
  }
  const zipBuf = Buffer.from(await dlRes.arrayBuffer());
  fs.writeFileSync(zipPath, zipBuf);
  const actualSha = sha256File(zipPath);

  // 2. Strict SHA-256 verification when SHA256SUMS.txt is provided
  let verifiedSha256 = false;
  if (targetChecksumUrl) {
    const sumRes = await fetchImpl(targetChecksumUrl, { headers: { "User-Agent": `ArkBridge-MCP/${currentVersion}` } });
    if (!sumRes.ok) {
      return { ok: false, error: `下载 SHA256SUMS.txt 失败 (HTTP ${sumRes.status})` };
    }
    const sumMap = parseSha256Sums(await sumRes.text());
    const expected = sumMap.get(path.basename(targetAssetName || safeName));
    if (!expected) {
      return { ok: false, error: `SHA256SUMS.txt 中未找到 ${safeName} 的校验和` };
    }
    if (expected !== actualSha) {
      return { ok: false, error: `SHA-256 校验失败: expected ${expected.slice(0, 12)}, got ${actualSha.slice(0, 12)}` };
    }
    verifiedSha256 = true;
  }

  // 3. Extract & locate whitelisted code root
  const extractedDir = path.join(stagingDir, "extracted");
  await extractZipArchive(zipPath, extractedDir);
  const sourceRoot = locateExtractedHubRoot(extractedDir);

  const copied = [];
  const candidateItems = UPDATE_CODE_WHITELIST.filter((rel) => fs.existsSync(path.join(sourceRoot, rel)));
  if (candidateItems.length === 0) {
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

  // 5. Blue-Green Hot Reload with automatic rollback on failure
  let reloaded = false;
  let reloadPayload = null;
  if (reloadAfter && Number(adminPort) > 0) {
    try {
      const r = await fetchImpl(`http://127.0.0.1:${Number(adminPort)}/api/internal/reload`, { method: "POST" });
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
