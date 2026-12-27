// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("v1.8 OSS readiness gate: required community files, root package.json & tri-OS CI matrix", () => {
  const requiredFiles = [
    "LICENSE",
    "README.md",
    "README_EN.md",
    "ARCHITECTURE.md",
    "CONTRIBUTING.md",
    "SECURITY.md",
    "CODE_OF_CONDUCT.md",
    "CHANGELOG.md",
    ".editorconfig",
    "package.json",
    "hub/package.json",
    ".github/workflows/ci.yml",
    ".github/ISSUE_TEMPLATE/bug_report.yml",
    ".github/ISSUE_TEMPLATE/feature_request.yml",
    ".github/PULL_REQUEST_TEMPLATE.md",
    "assets/logo.svg",
    "assets/architecture.svg",
    "assets/studio-overview-zh.png",
    "assets/studio-overview-en.png",
    "assets/studio-privacy-lab.png",
    "hub/ui/studio/presets.js"
  ];
  for (const rel of requiredFiles) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, rel)), `Missing required OSS file: ${rel}`);
  }

  const ciYml = fs.readFileSync(path.join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");
  for (const osName of ["windows-latest", "ubuntu-latest", "macos-latest"]) {
    assert.ok(ciYml.includes(osName), `CI matrix must include ${osName}`);
  }

  const readmeZh = fs.readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
  const readmeEn = fs.readFileSync(path.join(REPO_ROOT, "README_EN.md"), "utf8");
  for (const img of ["studio-overview-zh.png", "studio-overview-en.png", "studio-privacy-lab.png"]) {
    assert.ok(readmeZh.includes(img), `README.md must embed ${img}`);
    assert.ok(readmeEn.includes(img), `README_EN.md must embed ${img}`);
  }
});

test("v1.8 OSS hygiene gate: zero personal machine paths or legacy branding in tracked sources", () => {
  const tracked = execFileSync("git", ["ls-files"], { cwd: REPO_ROOT, encoding: "utf8" })
    .split(/\r?\n/)
    .filter(Boolean);

  const banned = [
    { name: "personal_win_drive_path", re: /\b[CD]:\\\\?(Users|tool|gemini-hub|project)\\\\|\b[CD]:\/(Users|tool|gemini-hub|project)\//i },
    { name: "legacy_brand", re: /Gemini Local Master Hub/ }
  ];

  // Zero-plaintext SHA-256 token digests so the hygiene gate itself never stores personal identifiers
  const bannedTokenSha256 = new Set([
    "01a991d4a3cc68bce3b359bca220ec6090188c3a72558038890bf0d59d476200",
    "7865c4ec0da59c025757ce0e776f4228f27890211147bed8befbb7a213372391",
    "88a9de7d183bafd56a39d34881889a04bd5fe190ff10d126df633b3851452a12",
    "e5c0a7e149faaf51b80e0a393e90210030dd512de735aa9e9c48a46eec6f9de7"
  ]);
  const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

  const allowedSelfFiles = new Set([
    "tests/v18-oss-readiness-gate.test.mjs"
  ]);

  const violations = [];
  for (const rel of tracked) {
    const ext = path.extname(rel).toLowerCase();
    if (![".js", ".mjs", ".cjs", ".ts", ".cs", ".css", ".html", ".json", ".md", ".ps1", ".yml", ".yaml", ".svg"].includes(ext)) {
      continue;
    }
    const absPath = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(absPath)) continue;
    const text = fs.readFileSync(absPath, "utf8");
    if (!allowedSelfFiles.has(rel)) {
      for (const rule of banned) {
        if (rule.re.test(text)) {
          violations.push(`${rel} matched ${rule.name}`);
        }
      }
    }
    const tokens = new Set((text.toLowerCase().match(/[a-z0-9]+(?:\.[a-z0-9]+)*/g) || []));
    for (const tok of tokens) {
      if (tok.length >= 4 && bannedTokenSha256.has(sha256(tok))) {
        violations.push(`${rel} matched banned_token_hash`);
      }
    }
  }
  assert.deepEqual(violations, [], `Found OSS hygiene violations:\n${violations.join("\n")}`);
});
