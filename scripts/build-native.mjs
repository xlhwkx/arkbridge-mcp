#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HUB_DIR = path.join(REPO_ROOT, "hub");
const BIN_DIR = path.join(HUB_DIR, "bin");

if (process.platform !== "win32") {
  console.log("[build-native] Skipping .NET 10 Win32/WebView2 native build on non-Windows platform:", process.platform);
  process.exit(0);
}

const projects = [
  {
    name: "win32-fast-worker",
    csproj: path.join(HUB_DIR, "native", "win32-fast-worker", "Win32FastWorker.csproj"),
    outDir: path.join(HUB_DIR, "native", "win32-fast-worker", "bin", "Release", "net10.0-windows10.0.19041.0", "win-x64")
  },
  {
    name: "hub-panel",
    csproj: path.join(HUB_DIR, "native", "hub-panel", "HubPanel.csproj"),
    outDir: path.join(HUB_DIR, "native", "hub-panel", "bin", "Release", "net10.0-windows")
  }
];

function resolveDotnetSdkExe() {
  const candidates = [];
  if (process.env.DOTNET_ROOT) {
    candidates.push(path.join(process.env.DOTNET_ROOT, "dotnet.exe"));
  }
  const pathDirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const exe = path.join(dir, "dotnet.exe");
    if (fs.existsSync(exe)) candidates.push(exe);
    const cmd = path.join(dir, "dotnet.cmd");
    if (fs.existsSync(cmd)) {
      try {
        const txt = fs.readFileSync(cmd, "utf8");
        const m = txt.match(/"([^"]+dotnet\.exe)"/i);
        if (m && m[1] && fs.existsSync(m[1])) candidates.push(m[1]);
      } catch {}
    }
  }
  for (const exe of [...new Set(candidates)]) {
    try {
      const sdkDir = path.join(path.dirname(exe), "sdk");
      if (fs.existsSync(sdkDir) && fs.readdirSync(sdkDir).length > 0) return exe;
      const out = execFileSync(exe, ["--list-sdks"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (out) return exe;
    } catch {}
  }
  return "dotnet";
}

const DOTNET_EXE = resolveDotnetSdkExe();
const DOTNET_ENV = DOTNET_EXE !== "dotnet"
  ? { ...process.env, DOTNET_ROOT: path.dirname(DOTNET_EXE) }
  : process.env;

fs.mkdirSync(BIN_DIR, { recursive: true });

for (const proj of projects) {
  if (!fs.existsSync(proj.csproj)) {
    throw new Error(`Missing native project: ${proj.csproj}`);
  }
  console.log(`[build-native] Building ${proj.name} (using ${DOTNET_EXE})...`);
  execFileSync(DOTNET_EXE, ["build", proj.csproj, "-c", "Release", "--nologo"], {
    cwd: REPO_ROOT,
    env: DOTNET_ENV,
    stdio: "inherit"
  });
  if (!fs.existsSync(proj.outDir)) {
    throw new Error(`Expected build output directory missing: ${proj.outDir}`);
  }
  const copied = [];
  for (const ent of fs.readdirSync(proj.outDir, { withFileTypes: true })) {
    if (!ent.isFile()) continue;
    const ext = path.extname(ent.name).toLowerCase();
    if ([".exe", ".dll", ".json"].includes(ext)) {
      fs.copyFileSync(path.join(proj.outDir, ent.name), path.join(BIN_DIR, ent.name));
      copied.push(ent.name);
    }
  }
  console.log(`[build-native] Staged ${copied.length} files for ${proj.name} -> hub/bin/`);
}

for (const reqExe of ["win32-fast-worker.exe", "hub-panel.exe"]) {
  const target = path.join(BIN_DIR, reqExe);
  if (!fs.existsSync(target)) {
    throw new Error(`Required native executable missing after build: ${target}`);
  }
}

const checksumIdx = process.argv.indexOf("--checksums");
if (checksumIdx !== -1 && process.argv[checksumIdx + 1]) {
  const checksumPath = path.resolve(REPO_ROOT, process.argv[checksumIdx + 1]);
  const lines = [];
  const files = fs.readdirSync(BIN_DIR)
    .filter((f) => [".exe", ".dll", ".json"].includes(path.extname(f).toLowerCase()) && f !== path.basename(checksumPath))
    .sort();
  for (const f of files) {
    const hash = crypto.createHash("sha256").update(fs.readFileSync(path.join(BIN_DIR, f))).digest("hex");
    lines.push(`${hash}  ${f}`);
  }
  fs.mkdirSync(path.dirname(checksumPath), { recursive: true });
  fs.writeFileSync(checksumPath, lines.join("\n") + "\n", "utf8");
  console.log(`[build-native] Wrote SHA-256 checksums (${files.length} files) -> ${checksumPath}`);
}
