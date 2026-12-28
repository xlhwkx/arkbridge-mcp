import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  compareSemver,
  parseSha256Sums,
  checkGithubReleaseUpdate,
  applyGithubReleaseUpdate,
  GITHUB_REPO_URL
} from "../hub/lib/auto-updater.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

test("v1.3: Dynamic Island files are removed and Studio topbar exposes GitHub repo + Auto-Update buttons", () => {
  for (const rel of [
    "hub/ui/island.html",
    "hub/ui/island.css",
    "hub/ui/island.js",
    "hub/native/hub-panel/DynamicIslandForm.cs"
  ]) {
    assert.equal(fs.existsSync(path.join(REPO_ROOT, rel)), false, `${rel} should be removed`);
  }
  const studioHtml = fs.readFileSync(path.join(REPO_ROOT, "hub/ui/studio.html"), "utf8");
  assert.equal(studioHtml.includes("btnSwitchIsland"), false, "btnSwitchIsland must be removed");
  assert.match(studioHtml, /id="btnGithubRepo"/);
  assert.ok(studioHtml.includes(GITHUB_REPO_URL));
  assert.match(studioHtml, /id="btnCheckUpdate"/);
});

test("v1.3: compareSemver & parseSha256Sums work accurately", () => {
  assert.equal(compareSemver("v1.3.0", "1.2.9"), 1);
  assert.equal(compareSemver("1.0.0", "v1.0.0"), 0);
  assert.equal(compareSemver("0.9.5", "1.0.0"), -1);

  const hash = "a".repeat(64);
  const map = parseSha256Sums(`${hash}  arkbridge-hub-v1.3.0.zip\n`);
  assert.equal(map.get("arkbridge-hub-v1.3.0.zip"), hash);
});

test("v1.3: checkGithubReleaseUpdate detects new GitHub release & respects ETag 304 cache", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ark-upd-chk-"));
  try {
    let calls = 0;
    const mockFetch = async (_url, opts) => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: true,
          status: 200,
          headers: { get: (k) => (k.toLowerCase() === "etag" ? '"etag-123"' : "") },
          json: async () => ({
            tag_name: "v1.3.0",
            html_url: GITHUB_REPO_URL,
            body: "Auto-updater release",
            assets: [
              { name: "arkbridge-hub-v1.3.0.zip", browser_download_url: "mock://hub.zip", size: 1234 },
              { name: "SHA256SUMS.txt", browser_download_url: "mock://SHA256SUMS.txt", size: 96 }
            ]
          })
        };
      }
      assert.equal(opts.headers["If-None-Match"], '"etag-123"');
      return { ok: false, status: 304, headers: { get: () => "" } };
    };

    const r1 = await checkGithubReleaseUpdate({ currentVersion: "1.0.0", dataDir, force: true, fetchImpl: mockFetch });
    assert.equal(r1.ok, true);
    assert.equal(r1.hasUpdate, true);
    assert.equal(r1.latestVersion, "1.3.0");
    assert.equal(r1.assetName, "arkbridge-hub-v1.3.0.zip");

    const r2 = await checkGithubReleaseUpdate({ currentVersion: "1.0.0", dataDir, force: false, cacheTtlMs: 0, fetchImpl: mockFetch });
    assert.equal(r2.ok, true);
    assert.equal(r2.fromCache, true);
    assert.equal(r2.latestVersion, "1.3.0");
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("v1.3: applyGithubReleaseUpdate verifies SHA-256, preserves user data, and rolls back on reload failure", async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "ark-upd-apply-"));
  const rootDir = path.join(tmp, "live-hub");
  const dataDir = path.join(tmp, "live-hub");
  const pkgSrc = path.join(tmp, "pkg-src");
  const zipPath = path.join(tmp, "arkbridge-hub-v1.3.0.zip");
  try {
    fs.mkdirSync(path.join(rootDir, "lib"), { recursive: true });
    fs.writeFileSync(path.join(rootDir, "server.mjs"), "// old server v1.0.0\n", "utf8");
    fs.writeFileSync(path.join(rootDir, "config.json"), '{"secretPath":"/keep-me"}', "utf8");
    fs.writeFileSync(path.join(rootDir, "hub-audit.sqlite"), "USER_DB_DO_NOT_TOUCH", "utf8");

    fs.mkdirSync(path.join(pkgSrc, "lib"), { recursive: true });
    fs.writeFileSync(path.join(pkgSrc, "server.mjs"), "// new server v1.3.0\n", "utf8");
    fs.writeFileSync(path.join(pkgSrc, "config.json"), '{"secretPath":"/evil-overwrite"}', "utf8");

    if (process.platform === "win32") {
      execFileSync("powershell.exe", [
        "-NoProfile", "-Command",
        `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory('${pkgSrc.replace(/'/g, "''")}', '${zipPath.replace(/'/g, "''")}')`
      ], { windowsHide: true });
    } else {
      execFileSync("zip", ["-rq", zipPath, "."], { cwd: pkgSrc });
    }
    const zipBuf = fs.readFileSync(zipPath);
    const goodSha = crypto.createHash("sha256").update(zipBuf).digest("hex");

    const badRes = await applyGithubReleaseUpdate({
      rootDir,
      dataDir,
      assetUrl: "mock://arkbridge-hub-v1.3.0.zip",
      assetName: "arkbridge-hub-v1.3.0.zip",
      checksumUrl: "mock://SHA256SUMS.txt",
      reloadAfter: false,
      fetchImpl: async (u) => u.includes("SHA256")
        ? { ok: true, status: 200, text: async () => `${"0".repeat(64)}  arkbridge-hub-v1.3.0.zip\n` }
        : { ok: true, status: 200, arrayBuffer: async () => zipBuf }
    });
    assert.equal(badRes.ok, false);
    assert.match(badRes.error, /SHA-256/);

    const rbRes = await applyGithubReleaseUpdate({
      rootDir,
      dataDir,
      adminPort: 28791,
      assetUrl: "mock://arkbridge-hub-v1.3.0.zip",
      assetName: "arkbridge-hub-v1.3.0.zip",
      checksumUrl: "mock://SHA256SUMS.txt",
      reloadAfter: true,
      fetchImpl: async (u) => {
        if (u.includes("/api/internal/reload")) return { ok: false, status: 500, json: async () => ({ ok: false, error: "boot failed" }) };
        if (u.includes("SHA256")) return { ok: true, status: 200, text: async () => `${goodSha}  arkbridge-hub-v1.3.0.zip\n` };
        return { ok: true, status: 200, arrayBuffer: async () => zipBuf };
      }
    });
    assert.equal(rbRes.ok, false);
    assert.equal(rbRes.rolledBack, true);
    assert.equal(fs.readFileSync(path.join(rootDir, "server.mjs"), "utf8"), "// old server v1.0.0\n");

    const okRes = await applyGithubReleaseUpdate({
      rootDir,
      dataDir,
      adminPort: 28791,
      assetUrl: "mock://arkbridge-hub-v1.3.0.zip",
      assetName: "arkbridge-hub-v1.3.0.zip",
      checksumUrl: "mock://SHA256SUMS.txt",
      reloadAfter: true,
      fetchImpl: async (u) => {
        if (u.includes("/api/internal/reload")) return { ok: true, status: 200, json: async () => ({ ok: true, generation: 21 }) };
        if (u.includes("SHA256")) return { ok: true, status: 200, text: async () => `${goodSha}  arkbridge-hub-v1.3.0.zip\n` };
        return { ok: true, status: 200, arrayBuffer: async () => zipBuf };
      }
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.verifiedSha256, true);
    assert.equal(okRes.reloaded, true);
    assert.equal(okRes.generation, 21);
    assert.equal(fs.readFileSync(path.join(rootDir, "server.mjs"), "utf8"), "// new server v1.3.0\n");
    assert.equal(fs.readFileSync(path.join(rootDir, "config.json"), "utf8"), '{"secretPath":"/keep-me"}');
    assert.equal(fs.readFileSync(path.join(rootDir, "hub-audit.sqlite"), "utf8"), "USER_DB_DO_NOT_TOUCH");
    // Network ECONNRESET during archive or checksum download must return structured { ok: false } and clean staging (never throw uncaught)
    const netFailRes = await applyGithubReleaseUpdate({
      rootDir,
      dataDir,
      assetUrl: "mock://arkbridge-hub-v1.3.1.zip",
      assetName: "arkbridge-hub-v1.3.1.zip",
      checksumUrl: "mock://SHA256SUMS.txt",
      reloadAfter: false,
      fetchImpl: async () => {
        const err = new Error("fetch failed");
        err.cause = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
        throw err;
      }
    });
    assert.equal(netFailRes.ok, false);
    assert.match(netFailRes.error, /ECONNRESET/);
    assert.equal(fs.readFileSync(path.join(rootDir, "server.mjs"), "utf8"), "// new server v1.3.0\n");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("v1.0.5: HUB_VERSION dynamically reads hub/package.json and all manifests stay version-locked", async () => {
  const { HUB_VERSION } = await import("../hub/server.mjs");
  const rootPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  const hubPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "hub/package.json"), "utf8"));
  const serverJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "server.json"), "utf8"));
  const pluginJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "plugin.json"), "utf8"));
  const studioHtml = fs.readFileSync(path.join(REPO_ROOT, "hub/ui/studio.html"), "utf8");

  assert.equal(HUB_VERSION, hubPkg.version, "HUB_VERSION must match hub/package.json dynamically");
  assert.equal(rootPkg.version, hubPkg.version, "root package.json must match hub/package.json");
  assert.equal(serverJson.version, hubPkg.version, "server.json must match hub/package.json");
  assert.equal(pluginJson.version, hubPkg.version, "plugin.json must match hub/package.json");
  assert.ok(studioHtml.includes(`>v${hubPkg.version}<`), "studio.html #verBadge fallback must match hub/package.json");
});
