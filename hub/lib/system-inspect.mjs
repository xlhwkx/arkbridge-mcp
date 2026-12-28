// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileAsync, execPowershellAsync, formatLocalTimestamp } from "./exec-utils.mjs";
import { findLocalBinary } from "./winget-bins.mjs";

export function formatBytesHuman(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let val = n;
  let u = -1;
  while (val >= 1024 && u < units.length - 1) {
    val /= 1024;
    u += 1;
  }
  return `${val.toFixed(val >= 100 ? 0 : 1)} ${units[u]}`;
}

export function detectFileEncoding(filePath, sampleBytes = 4096) {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(Math.max(64, sampleBytes));
    const read = fs.readSync(fd, buf, 0, buf.length, 0);
    const slice = buf.subarray(0, read);
    if (read === 0) return "utf-8";
    if (read >= 3 && slice[0] === 0xef && slice[1] === 0xbb && slice[2] === 0xbf) return "utf-8-bom";
    if (read >= 2 && slice[0] === 0xff && slice[1] === 0xfe) return "utf-16le";
    if (read >= 2 && slice[0] === 0xfe && slice[1] === 0xff) return "utf-16be";
    if (slice.includes(0)) return "binary";
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(slice);
      return "utf-8";
    } catch {
      return "non-utf8";
    }
  } finally {
    fs.closeSync(fd);
  }
}

function countFileLinesAccurate(filePath, encoding) {
  const buf = fs.readFileSync(filePath);
  if (buf.length === 0) return 0;
  if (encoding === "utf-16le") {
    const txt = buf.toString("utf16le");
    return txt.split(/\r?\n/).length;
  }
  if (encoding === "binary") return null;
  const txt = buf.toString("utf8");
  return txt.split(/\r?\n/).length;
}

function parseNetstatListeningPorts(stdout) {
  const seen = new Set();
  const ports = [];
  const lines = String(stdout || "").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("TCP ")) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 5) continue;
    const state = parts[3].toUpperCase();
    if (state !== "LISTENING") continue;
    const localEndpoint = parts[1];
    const colonIdx = localEndpoint.lastIndexOf(":");
    if (colonIdx <= 0) continue;
    const rawAddr = localEndpoint.slice(0, colonIdx).replace(/^\[|\]$/g, "");
    const port = Number(localEndpoint.slice(colonIdx + 1));
    const pid = Number(parts[4]);
    if (!Number.isFinite(port) || port <= 0) continue;
    const key = `${rawAddr}:${port}:${pid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    ports.push({ address: rawAddr, port, pid: Number.isFinite(pid) ? pid : 0 });
  }
  return ports;
}

export async function systemInspectSafe({
  category = "machine_overview",
  targetPath = "",
  query = "",
  limit = 40,
  resolvePathSafe = (p) => path.resolve(p),
  isSensitivePath = () => false,
  redactText = (s) => s,
  runWarmShell = null
} = {}) {
  const cat = String(category || "machine_overview").toLowerCase();
  const cap = Math.min(Math.max(Number(limit) || 40, 1), 250);
  const needle = String(query || "").trim().toLowerCase();

  async function runPowershellJsonFast(psCommand) {
    if (typeof runWarmShell === "function") {
      try {
        const warmRes = await runWarmShell({
          command: psCommand,
          timeoutMs: 12000,
          maxOutputChars: 2 * 1024 * 1024
        });
        const rawWarm = String(warmRes?.stdout || "").trim();
        if (warmRes && warmRes.exitCode === 0 && rawWarm && !rawWarm.includes("chars omitted from middle")) {
          return JSON.parse(rawWarm);
        }
      } catch {}
    }
    const { stdout } = await execPowershellAsync(psCommand);
    const trimmed = String(stdout || "").replace(/^\uFEFF/, "").trim();
    if (!trimmed) return [];
    try {
      return JSON.parse(trimmed);
    } catch {
      // Strip raw unescaped C0 control chars (except structural whitespace outside strings) if any process/task emitted them
      const cleaned = trimmed.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "");
      return JSON.parse(cleaned);
    }
  }

  if (cat === "machine_overview") {
    const cpus = os.cpus();
    return {
      ok: true,
      category: cat,
      hostname: os.hostname(),
      platform: process.platform,
      release: os.release(),
      arch: process.arch,
      nodeVersion: process.version,
      cpuModel: cpus[0]?.model || "",
      cpuLogicalCores: cpus.length,
      totalMemBytes: os.totalmem(),
      freeMemBytes: os.freemem(),
      totalMemHuman: formatBytesHuman(os.totalmem()),
      freeMemHuman: formatBytesHuman(os.freemem()),
      uptimeSec: Math.round(os.uptime())
    };
  }

  if (cat === "file_stat") {
    const resolved = resolvePathSafe(targetPath || ".");
    if (isSensitivePath(resolved)) throw new Error(`Access blocked by Sensitive Path Guard: ${resolved}`);
    if (!fs.existsSync(resolved)) return { ok: false, exists: false, path: resolved };
    const st = fs.statSync(resolved);
    const out = {
      ok: true,
      exists: true,
      path: resolved,
      type: st.isDirectory() ? "directory" : "file",
      sizeBytes: st.size,
      sizeHuman: formatBytesHuman(st.size),
      mtime: formatLocalTimestamp(st.mtime),
      mtimeIso: st.mtime.toISOString()
    };
    if (st.isFile() && st.size <= 16 * 1024 * 1024) {
      out.encoding = detectFileEncoding(resolved);
      out.lines = countFileLinesAccurate(resolved, out.encoding);
      out.sha256 = crypto.createHash("sha256").update(fs.readFileSync(resolved)).digest("hex");
    }
    return out;
  }

  if (cat === "dir_size") {
    const resolved = resolvePathSafe(targetPath || ".");
    if (isSensitivePath(resolved)) throw new Error(`Access blocked by Sensitive Path Guard: ${resolved}`);
    let totalBytes = 0;
    let fileCount = 0;
    let dirCount = 0;
    const stack = [resolved];
    while (stack.length > 0 && fileCount + dirCount < 25000) {
      const cur = stack.pop();
      if (isSensitivePath(cur)) continue;
      let entries = [];
      try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (e.isSymbolicLink()) continue;
        const full = path.join(cur, e.name);
        if (isSensitivePath(full)) continue;
        if (e.isDirectory()) {
          dirCount += 1;
          stack.push(full);
        } else if (e.isFile()) {
          fileCount += 1;
          try { totalBytes += fs.statSync(full).size; } catch {}
        }
      }
    }
    return {
      ok: true,
      path: resolved,
      totalBytes,
      totalHuman: formatBytesHuman(totalBytes),
      fileCount,
      dirCount
    };
  }

  if (cat === "disk_space") {
    if (process.platform === "win32") {
      const raw = await runPowershellJsonFast(
        "[System.IO.DriveInfo]::GetDrives() | Where-Object { $_.IsReady } | ForEach-Object { [pscustomobject]@{ Name = $_.Name.Substring(0,1); Used = [int64]($_.TotalSize - $_.AvailableFreeSpace); Free = [int64]$_.AvailableFreeSpace } } | ConvertTo-Json -Compress"
      );
      const drives = (Array.isArray(raw) ? raw : [raw]).filter(Boolean).map((d) => ({
        drive: `${d.Name}:`,
        usedBytes: Number(d.Used) || 0,
        freeBytes: Number(d.Free) || 0,
        freeHuman: formatBytesHuman(Number(d.Free) || 0)
      }));
      return { ok: true, drives };
    }
    const { stdout } = await execFileAsync("df", ["-k"]);
    return { ok: true, raw: stdout.trim() };
  }

  if (cat === "toolchains") {
    const isWin = process.platform === "win32";
    const probes = [
      ["node", isWin ? ["node.exe"] : ["node"]],
      ["git", isWin ? ["git.exe"] : ["git"]],
      ["ripgrep", isWin ? ["rg.exe"] : ["rg"]],
      ["python", isWin ? ["python.exe", "py.exe"] : ["python3", "python"]],
      ["dotnet", isWin ? ["dotnet.exe"] : ["dotnet"]],
      ["typst", isWin ? ["typst.exe"] : ["typst"]],
      ["everything", isWin ? ["es.exe"] : ["es"]],
      ["ffmpeg", isWin ? ["ffmpeg.exe"] : ["ffmpeg"]],
      ["docker", isWin ? ["docker.exe"] : ["docker"]],
      ["gh", isWin ? ["gh.exe"] : ["gh"]]
    ];
    const items = probes.map(([name, bins]) => {
      const binPath = findLocalBinary(bins);
      return { name, installed: Boolean(binPath), path: binPath || null };
    });
    return { ok: true, count: items.filter((i) => i.installed).length, items };
  }

  if (cat === "processes") {
    if (process.platform === "win32") {
      const fastParsed = await runPowershellJsonFast(
        "Get-Process | Select-Object Id,ProcessName,WorkingSet64 | ConvertTo-Json -Compress"
      );
      let list = (Array.isArray(fastParsed) ? fastParsed : [fastParsed])
        .filter(Boolean)
        .map((p) => ({
          pid: p.Id,
          name: String(p.ProcessName || ""),
          memoryMb: Math.round((Number(p.WorkingSet64) || 0) / (1024 * 1024)),
          commandLine: ""
        }))
        .filter((p) => !needle || p.name.toLowerCase().includes(needle) || String(p.pid) === needle);

      // Fall back to CIM CommandLine query only when a needle found 0 name/PID matches
      if (needle && list.length === 0) {
        const needleB64 = Buffer.from(needle, "utf8").toString("base64");
        const parsed = await runPowershellJsonFast(
          `$__n = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${needleB64}')).ToLowerInvariant(); ` +
          `Get-CimInstance Win32_Process | Where-Object { ($_.Name -and $_.Name.ToLowerInvariant().Contains($__n)) -or ($_.CommandLine -and $_.CommandLine.ToLowerInvariant().Contains($__n)) } | ` +
          `ForEach-Object { $cl = [string]$_.CommandLine; if ($cl.Length -gt 320) { $cl = $cl.Substring(0, 320) }; [pscustomobject]@{ ProcessId = $_.ProcessId; Name = $_.Name; WorkingSetSize = $_.WorkingSetSize; CommandLine = $cl } } | ConvertTo-Json -Compress`
        );
        list = (Array.isArray(parsed) ? parsed : [parsed])
          .filter(Boolean)
          .map((p) => ({
            pid: p.ProcessId,
            name: String(p.Name || ""),
            memoryMb: Math.round((Number(p.WorkingSetSize) || 0) / (1024 * 1024)),
            commandLine: redactText(String(p.CommandLine || "")).slice(0, 240)
          }))
          .filter((p) => p.name.toLowerCase().includes(needle) || p.commandLine.toLowerCase().includes(needle));
      }

      list = list.slice(0, cap);
      return { ok: true, count: list.length, processes: list };
    }
    const { stdout } = await execFileAsync("ps", ["-eo", "pid,comm,args"]);
    const lines = redactText(stdout).split(/\r?\n/).slice(1)
      .filter((l) => !needle || l.toLowerCase().includes(needle))
      .slice(0, cap);
    return { ok: true, count: lines.length, processes: lines };
  }

  if (cat === "listening_ports") {
    if (process.platform === "win32") {
      try {
        const { stdout } = await execFileAsync("netstat.exe", ["-ano", "-p", "tcp"], { timeout: 6000 });
        const parsedPorts = parseNetstatListeningPorts(stdout)
          .filter((x) => !needle || String(x.port).includes(needle) || String(x.pid).includes(needle) || String(x.address).toLowerCase().includes(needle))
          .slice(0, cap);
        if (parsedPorts.length > 0 || !needle) {
          return { ok: true, count: parsedPorts.length, ports: parsedPorts };
        }
      } catch {}
      const arr = await runPowershellJsonFast(
        "Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Select-Object LocalAddress,LocalPort,OwningProcess | ConvertTo-Json -Compress"
      );
      const ports = (Array.isArray(arr) ? arr : [arr])
        .filter(Boolean)
        .map((x) => ({ address: x.LocalAddress, port: x.LocalPort, pid: x.OwningProcess }))
        .filter((x) => !needle || String(x.port).includes(needle) || String(x.pid).includes(needle))
        .slice(0, cap);
      return { ok: true, count: ports.length, ports };
    }
    return { ok: true, count: 0, ports: [] };
  }

  if (cat === "scheduled_tasks" || cat === "services_and_tasks") {
    if (process.platform === "win32") {
      const arr = await runPowershellJsonFast(
        "Get-ScheduledTask | Where-Object { $_.State -ne 'Disabled' } | Select-Object TaskName,TaskPath,State | ConvertTo-Json -Compress"
      );
      const tasks = (Array.isArray(arr) ? arr : [arr])
        .filter(Boolean)
        .map((t) => ({ name: String(t.TaskName || ""), path: String(t.TaskPath || ""), state: String(t.State || "") }))
        .filter((t) => !needle || t.name.toLowerCase().includes(needle) || t.path.toLowerCase().includes(needle))
        .slice(0, cap);
      return { ok: true, count: tasks.length, tasks };
    }
    return { ok: true, count: 0, tasks: [] };
  }

  throw new Error(`Unsupported system_inspect category "${category}"`);
}
