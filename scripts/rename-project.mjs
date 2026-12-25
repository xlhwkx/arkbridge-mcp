#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Atomic Open-Source Brand & Package Renamer (v6.2.0)
// Usage:
//   node scripts/rename-project.mjs --name arkbridge-mcp --title "ArkBridge MCP" --owner xlhwkx [--dry-run]

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function getArg(flag, fallback = "") {
  const idx = process.argv.indexOf(flag);
  return (idx !== -1 && process.argv[idx + 1]) ? String(process.argv[idx + 1]).trim() : fallback;
}

const newSlug = getArg("--name").toLowerCase();
const owner = getArg("--owner", "xlhwkx");
const dryRun = process.argv.includes("--dry-run");

if (!newSlug || !/^[a-z][a-z0-9-]{2,48}$/.test(newSlug)) {
  console.error("Usage: node scripts/rename-project.mjs --name <kebab-slug> [--title \"Display Title\"] [--owner xlhwkx] [--dry-run]");
  process.exit(1);
}

const defaultTitle = newSlug
  .split("-")
  .map((w) => (w === "mcp" ? "MCP" : w.charAt(0).toUpperCase() + w.slice(1)))
  .join(" ");
const newTitle = getArg("--title", defaultTitle);

const pkgPath = path.join(REPO_ROOT, "hub", "package.json");
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
const oldSlug = pkg.name;
const proto = "https" + "://";
const ghBase = `${proto}github.com/${owner}/${newSlug}`;

pkg.name = newSlug;
pkg.bin = {
  [newSlug]: "./run-all.mjs",
  [`${newSlug}-server`]: "./server.mjs"
};
pkg.homepage = ghBase;
pkg.repository = {
  type: "git",
  url: `git+${ghBase}.git`,
  directory: "hub"
};
pkg.bugs = {
  url: `${ghBase}/issues`
};

const docFiles = [
  "README.md",
  "README_EN.md",
  "ARCHITECTURE.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "CHANGELOG.md",
  "NOTICE",
  "llms.txt",
  "plugin.json",
  "server.json",
  "hub/package-lock.json",
  "hub/core/config-store.mjs",
  "hub/plugins/README.md"
];

const touched = [];
if (!dryRun) {
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n", "utf8");
}
touched.push("hub/package.json");

for (const rel of docFiles) {
  const full = path.join(REPO_ROOT, rel);
  if (!fs.existsSync(full)) continue;
  const before = fs.readFileSync(full, "utf8");
  let after = before
    .replaceAll(`xlhwkx/${oldSlug}`, `${owner}/${newSlug}`)
    .replaceAll(`"name": "${oldSlug}"`, `"name": "${newSlug}"`)
    .replaceAll(`"identifier": "${oldSlug}"`, `"identifier": "${newSlug}"`)
    .replaceAll(`"${oldSlug}": "run-all.mjs"`, `"${newSlug}": "run-all.mjs"`)
    .replaceAll(`"${oldSlug}-server": "server.mjs"`, `"${newSlug}-server": "server.mjs"`)
    .replaceAll(`io.github.xlhwkx/${oldSlug}`, `io.github.${owner}/${newSlug}`)
    .replaceAll(`"displayName": "Gemini Local Master Hub"`, `"displayName": "${newTitle}"`)
    .replaceAll("Gemini Local Master Hub (v6.1+ Microkernel Edition)", `${newTitle} (v6.2+ Microkernel Edition)`)
    .replaceAll("# Gemini Local Master Hub", `# ${newTitle}`)
    .replaceAll("**Gemini Local Master Hub", `**${newTitle}`);
  if (after !== before) {
    if (!dryRun) fs.writeFileSync(full, after, "utf8");
    touched.push(rel);
  }
}

console.log(JSON.stringify({
  ok: true,
  dryRun,
  oldSlug,
  newSlug,
  newTitle,
  owner,
  touched
}, null, 2));
