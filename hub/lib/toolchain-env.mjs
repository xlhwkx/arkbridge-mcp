// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { sanitizeChildEnv } from "../security-core.mjs";

const IS_WIN = process.platform === "win32";
const TOOLCHAIN_TTL_MS = 300_000;

let cachedToolchains = null;
let cachedAtMs = 0;

function pickLatestVersionDir(parentDir, verifyRelativeBin = "") {
  try {
    if (!parentDir || !fs.existsSync(parentDir)) return null;
    const entries = fs.readdirSync(parentDir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const name of entries) {
      const full = path.join(parentDir, name);
      if (!verifyRelativeBin || fs.existsSync(path.join(full, verifyRelativeBin))) {
        return full;
      }
    }
  } catch {}
  return null;
}

export function discoverHostToolchains({ force = false } = {}) {
  const now = Date.now();
  if (!force && cachedToolchains && now - cachedAtMs < TOOLCHAIN_TTL_MS) {
    return cachedToolchains;
  }

  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const extraPathDirs = [];
  const seenDirs = new Set();
  const addDir = (d) => {
    if (!d) return;
    const clean = path.resolve(d);
    const key = IS_WIN ? clean.toLowerCase() : clean;
    if (seenDirs.has(key)) return;
    try {
      if (fs.existsSync(clean) && fs.statSync(clean).isDirectory()) {
        seenDirs.add(key);
        extraPathDirs.push(clean);
      }
    } catch {}
  };

  // 1. Mise polyglot runtime installs (Node, Java, Python, Go, Rust, etc.)
  const extraToolDirs = String(process.env.ARKBRIDGE_EXTRA_TOOL_DIRS || "")
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const d of extraToolDirs) addDir(d);

  const miseRoots = [
    process.env.MISE_DATA_DIR ? path.join(process.env.MISE_DATA_DIR, "installs") : "",
    path.join(localAppData, "mise", "installs"),
    path.join(os.homedir(), ".local", "share", "mise", "installs")
  ].filter(Boolean);

  let discoveredJavaHome = "";
  const javaBinName = IS_WIN ? path.join("bin", "java.exe") : path.join("bin", "java");

  if (process.env.JAVA_HOME && fs.existsSync(path.join(process.env.JAVA_HOME, javaBinName))) {
    discoveredJavaHome = process.env.JAVA_HOME;
  }

  for (const root of miseRoots) {
    if (!fs.existsSync(root)) continue;
    const nodeLatest = pickLatestVersionDir(path.join(root, "node"), IS_WIN ? "node.exe" : "bin/node");
    if (nodeLatest) addDir(IS_WIN ? nodeLatest : path.join(nodeLatest, "bin"));

    const javaLatest = pickLatestVersionDir(path.join(root, "java"), javaBinName);
    if (javaLatest) {
      if (!discoveredJavaHome) discoveredJavaHome = javaLatest;
      addDir(path.join(javaLatest, "bin"));
    }

    const pyLatest = pickLatestVersionDir(path.join(root, "python"), IS_WIN ? "python.exe" : "bin/python3");
    if (pyLatest) {
      addDir(pyLatest);
      if (IS_WIN) addDir(path.join(pyLatest, "Scripts"));
      else addDir(path.join(pyLatest, "bin"));
    }

    const goLatest = pickLatestVersionDir(path.join(root, "go"), IS_WIN ? "bin\\go.exe" : "bin/go");
    if (goLatest) addDir(path.join(goLatest, "bin"));
  }

  // 2. Standard JDK fallback scan if JAVA_HOME was missing or stale
  if (!discoveredJavaHome && IS_WIN) {
    const jdkRoots = [
      "C:\\Program Files\\Eclipse Adoptium",
      "C:\\Program Files\\Java",
      "C:\\Program Files\\Microsoft"
    ];
    for (const jr of jdkRoots) {
      const hit = pickLatestVersionDir(jr, javaBinName);
      if (hit) {
        discoveredJavaHome = hit;
        break;
      }
    }
  }
  if (discoveredJavaHome) addDir(path.join(discoveredJavaHome, "bin"));

  // 3. Android SDK & ADB discovery
  const adbExe = IS_WIN ? "adb.exe" : "adb";
  const androidCandidates = [
    process.env.ANDROID_HOME || "",
    process.env.ANDROID_SDK_ROOT || "",
    path.join(localAppData, "Android", "Sdk"),
    path.join(os.homedir(), "Android", "Sdk"),
    path.join(os.homedir(), "Library", "Android", "sdk")
  ].filter(Boolean);

  let discoveredAndroidHome = "";
  let discoveredAdbPath = "";
  for (const cand of androidCandidates) {
    const pt = path.join(cand, "platform-tools", adbExe);
    if (fs.existsSync(pt)) {
      discoveredAndroidHome = cand;
      discoveredAdbPath = pt;
      addDir(path.join(cand, "platform-tools"));
      addDir(path.join(cand, "cmdline-tools", "latest", "bin"));
      break;
    }
  }

  // 4. Common Windows developer binary directories (.NET, Git, WinGet Links)
  if (IS_WIN) {
    addDir("C:\\Program Files\\dotnet");
    addDir("C:\\Program Files\\Git\\cmd");
    addDir(path.join(localAppData, "Microsoft", "WinGet", "Links"));
  }

  // Also ensure current Node runtime directory is always reachable for npm/npx
  addDir(path.dirname(process.execPath));

  cachedToolchains = {
    javaHome: discoveredJavaHome || null,
    androidHome: discoveredAndroidHome || null,
    adbPath: discoveredAdbPath || null,
    extraPathDirs
  };
  cachedAtMs = now;
  return cachedToolchains;
}

export function collectWorkspaceLocalBinDirs(cwd) {
  if (!cwd || typeof cwd !== "string") return [];
  const dirs = [];
  let cur = path.resolve(cwd);
  for (let depth = 0; depth < 5; depth++) {
    const nmBin = path.join(cur, "node_modules", ".bin");
    try {
      if (fs.existsSync(nmBin) && fs.statSync(nmBin).isDirectory()) dirs.push(nmBin);
    } catch {}
    const venvBin = IS_WIN ? path.join(cur, ".venv", "Scripts") : path.join(cur, ".venv", "bin");
    try {
      if (fs.existsSync(venvBin) && fs.statSync(venvBin).isDirectory()) dirs.push(venvBin);
    } catch {}
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return dirs;
}

export function buildEnrichedChildEnv({ cwd = "", baseEnv = null, extraEnv = {} } = {}) {
  const env = baseEnv ? { ...baseEnv, ...extraEnv } : sanitizeChildEnv(extraEnv);
  const tc = discoverHostToolchains();
  const localBins = collectWorkspaceLocalBinDirs(cwd);

  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") || "PATH";
  const existingParts = String(env[pathKey] || "").split(path.delimiter).filter(Boolean);
  const seen = new Set();
  const merged = [];

  const pushUnique = (d) => {
    if (!d) return;
    const norm = IS_WIN ? d.toLowerCase() : d;
    if (seen.has(norm)) return;
    seen.add(norm);
    merged.push(d);
  };

  for (const d of localBins) pushUnique(d);
  for (const d of tc.extraPathDirs) pushUnique(d);
  for (const d of existingParts) pushUnique(d);

  env[pathKey] = merged.join(path.delimiter);

  if (tc.javaHome) {
    const curJava = env.JAVA_HOME || "";
    const javaExe = IS_WIN ? path.join("bin", "java.exe") : path.join("bin", "java");
    if (!curJava || !fs.existsSync(path.join(curJava, javaExe))) {
      env.JAVA_HOME = tc.javaHome;
    }
  }
  if (tc.androidHome) {
    if (!env.ANDROID_HOME || !fs.existsSync(env.ANDROID_HOME)) {
      env.ANDROID_HOME = tc.androidHome;
    }
    if (!env.ANDROID_SDK_ROOT || !fs.existsSync(env.ANDROID_SDK_ROOT)) {
      env.ANDROID_SDK_ROOT = tc.androidHome;
    }
  }

  return env;
}

function checkTcpPortOnce(port, host = "127.0.0.1", timeoutMs = 450) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch {}
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
    socket.connect(port, host);
  });
}

function checkHttpReadyOnce(targetUrl, timeoutMs = 800) {
  return new Promise((resolve) => {
    try {
      const u = new URL(targetUrl);
      const mod = u.protocol === "https:" ? https : http;
      const req = mod.get(u, { timeout: timeoutMs }, (res) => {
        res.resume();
        resolve(res.statusCode >= 200 && res.statusCode < 500);
      });
      req.once("timeout", () => { try { req.destroy(); } catch {} resolve(false); });
      req.once("error", () => resolve(false));
    } catch {
      resolve(false);
    }
  });
}

async function waitForReadiness({ waitForPort = 0, healthUrl = "", waitTimeoutMs = 5000 } = {}) {
  const started = Date.now();
  const hasPort = Number.isInteger(waitForPort) && waitForPort > 0;
  const hasUrl = Boolean(String(healthUrl || "").trim());
  if (!hasPort && !hasUrl) {
    return { checked: false, portReady: null, healthOk: null, elapsedMs: 0 };
  }
  const deadline = started + Math.max(300, Math.min(25_000, Number(waitTimeoutMs) || 5000));
  let portReady = hasPort ? false : null;
  let healthOk = hasUrl ? false : null;

  while (Date.now() < deadline) {
    if (hasPort && !portReady) {
      portReady = await checkTcpPortOnce(waitForPort);
    }
    if (hasUrl && (!hasPort || portReady)) {
      healthOk = await checkHttpReadyOnce(healthUrl);
    }
    if ((!hasPort || portReady) && (!hasUrl || healthOk)) {
      break;
    }
    await new Promise((r) => setTimeout(r, 180));
  }

  return {
    checked: true,
    portReady,
    healthOk,
    elapsedMs: Date.now() - started
  };
}

export async function spawnJobSafeDetached({
  commandLine,
  cwd,
  waitForPort = 0,
  healthUrl = "",
  waitTimeoutMs = 5000
} = {}) {
  const cmdLine = String(commandLine || "").trim();
  if (!cmdLine) throw new Error("commandLine is required for start_detached");
  const targetCwd = cwd ? path.resolve(cwd) : process.cwd();
  const enrichedEnv = buildEnrichedChildEnv({ cwd: targetCwd });

  if (IS_WIN) {
    // Use WMI Win32_Process.Create so the spawned daemon breaks out of the current
    // Windows Job Object and survives script / worker exits reliably.
    const encodedInner = Buffer.from(
      `$env:PATH = ${JSON.stringify(enrichedEnv.PATH || enrichedEnv.Path || "")}; ` +
      (enrichedEnv.JAVA_HOME ? `$env:JAVA_HOME = ${JSON.stringify(enrichedEnv.JAVA_HOME)}; ` : "") +
      (enrichedEnv.ANDROID_HOME ? `$env:ANDROID_HOME = ${JSON.stringify(enrichedEnv.ANDROID_HOME)}; ` : "") +
      `Set-Location -LiteralPath ${JSON.stringify(targetCwd)}; ` +
      cmdLine,
      "utf16le"
    ).toString("base64");

    const wmiCommandLine = `powershell.exe -NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -EncodedCommand ${encodedInner}`;
    const launcherPs = [
      "$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }",
      `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${JSON.stringify(wmiCommandLine)}; CurrentDirectory = ${JSON.stringify(targetCwd)}; ProcessStartupInformation = $si }`,
      "[Console]::Out.WriteLine((@{ returnValue = $r.ReturnValue; pid = $r.ProcessId } | ConvertTo-Json -Compress))"
    ].join("; ");

    const wmiRes = await new Promise((resolve) => {
      execFile(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", launcherPs],
        { cwd: targetCwd, env: enrichedEnv, timeout: 10_000, windowsHide: true },
        (err, stdout) => {
          if (err) return resolve(null);
          try {
            const line = String(stdout || "").trim().split(/\r?\n/).pop();
            const parsed = JSON.parse(line);
            if (parsed && Number(parsed.returnValue) === 0 && Number(parsed.pid) > 0) {
              return resolve({ pid: Number(parsed.pid), detachedVia: "wmi-job-breakaway" });
            }
          } catch {}
          resolve(null);
        }
      );
    });

    if (wmiRes) {
      const readiness = await waitForReadiness({ waitForPort, healthUrl, waitTimeoutMs });
      return {
        ok: true,
        pid: wmiRes.pid,
        cwd: targetCwd,
        detachedVia: wmiRes.detachedVia,
        ...readiness
      };
    }
  }

  // Fallback for POSIX or if WMI is restricted
  const child = spawn(
    IS_WIN ? "powershell.exe" : "sh",
    IS_WIN ? ["-NoLogo", "-NoProfile", "-WindowStyle", "Hidden", "-Command", cmdLine] : ["-c", cmdLine],
    { cwd: targetCwd, env: enrichedEnv, detached: true, windowsHide: true, stdio: "ignore" }
  );
  child.unref?.();
  const readiness = await waitForReadiness({ waitForPort, healthUrl, waitTimeoutMs });
  return {
    ok: true,
    pid: child.pid,
    cwd: targetCwd,
    detachedVia: "spawn-detached",
    ...readiness
  };
}
