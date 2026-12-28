// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { discoverHostToolchains } from "./toolchain-env.mjs";
import { findLocalBinary } from "./winget-bins.mjs";

// Pure-ADB + Root Zero-APK Android Hardware & Accessibility Engine
// Benchmarked against mobile-next/mobile-mcp & qalvinahmad/android-mcp:
// - Compact pruned Accessibility Tree snapshots (85%+ token reduction vs raw XML)
// - Selector-based tap & condition wait_for (eliminates blind Start-Sleep)
// - Atomic batch_actions with per-step durationMs & totalDurationMs receipts
// - 1-call app_diagnose (top activity, PID, memory PSS, crash buffer & filtered logcat)

const IS_WIN = process.platform === "win32";
const ROOT_CACHE = new Map(); // serial -> { rootAvailable, checkedAt }
const ROOT_TTL_MS = 300_000;

export function resolveAdbExecutable() {
  const tc = discoverHostToolchains();
  if (tc.adbPath && fs.existsSync(tc.adbPath)) return tc.adbPath;
  const hit = findLocalBinary(IS_WIN ? ["adb.exe", "adb"] : ["adb"]);
  if (hit && fs.existsSync(hit)) return hit;
  return IS_WIN ? "adb.exe" : "adb";
}

function runAdbRaw(adbArgs = [], { timeoutMs = 12_000, maxBuffer = 12 * 1024 * 1024 } = {}) {
  const adb = resolveAdbExecutable();
  return new Promise((resolve, reject) => {
    execFile(
      adb,
      adbArgs,
      { timeout: timeoutMs, maxBuffer, encoding: "utf8", windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          const msg = String(stderr || stdout || err.message || "ADB command failed").trim();
          const wrapped = new Error(msg);
          wrapped.stdout = stdout || "";
          wrapped.stderr = stderr || "";
          wrapped.code = err.code;
          return reject(wrapped);
        }
        resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
      }
    );
  });
}

export function parseAdbDevicesOutput(rawText) {
  const lines = String(rawText || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const devices = [];
  for (const line of lines) {
    if (line.startsWith("List of devices") || line.startsWith("* daemon")) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const serial = parts[0];
    const state = parts[1];
    const kv = {};
    for (let i = 2; i < parts.length; i++) {
      const idx = parts[i].indexOf(":");
      if (idx > 0) kv[parts[i].slice(0, idx)] = parts[i].slice(idx + 1);
    }
    devices.push({
      serial,
      state,
      online: state === "device",
      isWifi: /^\d+\.\d+\.\d+\.\d+:\d+$/.test(serial),
      model: kv.model || "",
      product: kv.product || "",
      device: kv.device || "",
      transportId: kv.transport_id || ""
    });
  }
  return devices;
}

async function checkRootCapability(serial, adbRun = runAdbRaw) {
  const useCache = adbRun === runAdbRaw;
  const now = Date.now();
  const cached = useCache ? ROOT_CACHE.get(serial) : null;
  if (cached && now - cached.checkedAt < ROOT_TTL_MS) {
    return cached.rootAvailable;
  }
  let rootAvailable = false;
  try {
    const { stdout } = await adbRun(["-s", serial, "shell", "su -c id"], { timeoutMs: 3500 });
    rootAvailable = /uid=0\(root\)/i.test(stdout);
  } catch {
    rootAvailable = false;
  }
  if (useCache) ROOT_CACHE.set(serial, { rootAvailable, checkedAt: now });
  return rootAvailable;
}

export async function listAndroidDevices({ probeDetails = true } = {}) {
  const started = performance.now();
  const adbPath = resolveAdbExecutable();
  const { stdout } = await runAdbRaw(["devices", "-l"], { timeoutMs: 6000 });
  const devices = parseAdbDevicesOutput(stdout);

  if (probeDetails) {
    await Promise.all(devices.filter((d) => d.online).map(async (d) => {
      d.rootAvailable = await checkRootCapability(d.serial);
      try {
        const { stdout: wmOut } = await runAdbRaw(["-s", d.serial, "shell", "wm size"], { timeoutMs: 3000 });
        const m = wmOut.match(/(\d+x\d+)/);
        if (m) d.screenSize = m[1];
      } catch {}
      try {
        const { stdout: batOut } = await runAdbRaw(["-s", d.serial, "shell", "dumpsys battery"], { timeoutMs: 3000 });
        const lm = batOut.match(/level:\s*(\d+)/i);
        if (lm) d.batteryPct = Number(lm[1]);
      } catch {}
    }));
  }

  return {
    ok: true,
    adbPath,
    count: devices.length,
    onlineCount: devices.filter((d) => d.online).length,
    durationMs: Math.round(performance.now() - started),
    devices
  };
}

export async function resolveTargetSerial(explicitSerial = "", adbRun = runAdbRaw) {
  const clean = String(explicitSerial || "").trim();
  const { stdout } = await adbRun(["devices", "-l"], { timeoutMs: 5000 });
  const online = parseAdbDevicesOutput(stdout).filter((d) => d.online);
  if (online.length === 0) {
    throw new Error("No online Android device found via ADB. Check USB cable or run `adb connect <ip>:<port>`.");
  }
  if (clean) {
    const exact = online.find((d) => d.serial === clean);
    if (!exact) {
      throw new Error(`Android device "${clean}" is not online. Available online devices: ${online.map((d) => d.serial).join(", ")}`);
    }
    return exact.serial;
  }
  return online[0].serial;
}

function decodeXmlEntities(str) {
  if (!str || !str.includes("&")) return str || "";
  return str
    .replace(/&#10;/g, "\n")
    .replace(/&#13;/g, "")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

export function parseAndroidUiAutomatorXml(xmlText, {
  interactiveOnly = false,
  maxNodes = 140,
  filterQuery = ""
} = {}) {
  const raw = String(xmlText || "");
  if (!raw.includes("<node")) return { nodes: [], totalRawNodes: 0 };

  const nodeTagRe = /<node\b([^>]+?)\/?>/g;
  const attrRe = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
  const qLower = String(filterQuery || "").trim().toLowerCase();

  let totalRawNodes = 0;
  const nodes = [];
  let m;

  while ((m = nodeTagRe.exec(raw)) !== null) {
    totalRawNodes += 1;
    const attrChunk = m[1];
    const attrs = {};
    let am;
    attrRe.lastIndex = 0;
    while ((am = attrRe.exec(attrChunk)) !== null) {
      attrs[am[1]] = am[2];
    }

    const boundsMatch = String(attrs.bounds || "").match(/\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]/);
    if (!boundsMatch) continue;
    const x1 = Number(boundsMatch[1]);
    const y1 = Number(boundsMatch[2]);
    const x2 = Number(boundsMatch[3]);
    const y2 = Number(boundsMatch[4]);
    const w = x2 - x1;
    const h = y2 - y1;
    if (w <= 0 || h <= 0) continue;

    const text = decodeXmlEntities(attrs.text || "").trim();
    const desc = decodeXmlEntities(attrs["content-desc"] || "").trim();
    const fullId = String(attrs["resource-id"] || "").trim();
    const shortId = fullId.includes(":id/") ? fullId.split(":id/")[1] : fullId;
    const fullCls = String(attrs.class || "").trim();
    const shortCls = fullCls.includes(".") ? fullCls.split(".").pop() : fullCls;

    const clickable = attrs.clickable === "true";
    const longClickable = attrs["long-clickable"] === "true";
    const scrollable = attrs.scrollable === "true";
    const checkable = attrs.checkable === "true";
    const checked = attrs.checked === "true";
    const selected = attrs.selected === "true";
    const focused = attrs.focused === "true";
    const enabled = attrs.enabled !== "false";
    const editable = /EditText|AutoComplete/i.test(shortCls);

    const hasSemanticPayload = Boolean(text || desc || shortId);
    const isInteractive = clickable || longClickable || editable || scrollable || checkable;

    if (interactiveOnly && !isInteractive && !text && !desc) continue;
    if (!interactiveOnly && !hasSemanticPayload && !isInteractive) continue;

    if (qLower) {
      const hay = `${shortId} ${fullId} ${text} ${desc} ${shortCls}`.toLowerCase();
      if (!hay.includes(qLower)) continue;
    }

    const ref = `e${nodes.length + 1}`;
    const entry = {
      ref,
      cls: shortCls || "View",
      ...(shortId ? { id: shortId } : {}),
      ...(fullId && fullId !== shortId ? { fullId } : {}),
      ...(text ? { text: text.slice(0, 160) } : {}),
      ...(desc ? { desc: desc.slice(0, 120) } : {}),
      bounds: [x1, y1, x2, y2],
      center: [Math.round((x1 + x2) / 2), Math.round((y1 + y2) / 2)],
      ...(clickable ? { clickable: true } : {}),
      ...(editable ? { editable: true } : {}),
      ...(scrollable ? { scrollable: true } : {}),
      ...(checked ? { checked: true } : {}),
      ...(selected ? { selected: true } : {}),
      ...(focused ? { focused: true } : {}),
      ...(!enabled ? { enabled: false } : {})
    };
    nodes.push(entry);
    if (nodes.length >= maxNodes) break;
  }

  return {
    totalRawNodes,
    returnedNodes: nodes.length,
    truncated: nodes.length >= maxNodes,
    nodes
  };
}

export function parseAndroidDumpsysViewHierarchy(dumpsysText, {
  interactiveOnly = false,
  maxNodes = 140,
  filterQuery = ""
} = {}) {
  const lines = String(dumpsysText || "").split(/\r?\n/);
  // Pick the LAST View Hierarchy block (which belongs to the top-most resumed Activity of the target package)
  let vhStart = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes("View Hierarchy:")) vhStart = i + 1;
  }
  if (vhStart < 0) return { totalRawNodes: 0, returnedNodes: 0, truncated: false, nodes: [] };

  const viewRe = /^(\s+)([A-Za-z0-9_.$]+)\{[0-9a-f]+\s+([VIG][F.][E.][D.][H.][S.][C.][L.][.\w]*)\s+[.\w]+\s+(-?\d+),(-?\d+)-(-?\d+),(-?\d+)(?:\s+#[0-9a-f]+(?:\s+([^\s}]+))?)?[^}]*\}/i;
  const qLower = String(filterQuery || "").trim().toLowerCase();
  const stack = []; // { indent, absX, absY, visible }
  const nodes = [];
  let totalRawNodes = 0;

  for (let i = vhStart; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) break;
    const m = line.match(viewRe);
    if (!m) {
      if (totalRawNodes > 0 && /^\S/.test(line)) break;
      continue;
    }
    totalRawNodes += 1;
    const indent = m[1].length;
    const fullCls = m[2];
    const flags = m[3];
    const relX1 = Number(m[4]);
    const relY1 = Number(m[5]);
    const relX2 = Number(m[6]);
    const relY2 = Number(m[7]);
    const rawId = m[8] || "";

    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    const parent = stack.length > 0 ? stack[stack.length - 1] : { absX: 0, absY: 0, visible: true };
    const selfVisible = flags[0] === "V" && parent.visible;
    const absX1 = parent.absX + relX1;
    const absY1 = parent.absY + relY1;
    const absX2 = parent.absX + relX2;
    const absY2 = parent.absY + relY2;
    stack.push({ indent, absX: absX1, absY: absY1, visible: selfVisible });

    if (!selfVisible) continue;
    const w = absX2 - absX1;
    const h = absY2 - absY1;
    if (w <= 0 || h <= 0) continue;
    if (absX2 <= 0 || absY2 <= 0 || absX1 >= 4000 || absY1 >= 4000) continue;

    const shortCls = fullCls.includes(".") ? fullCls.split(".").pop() : fullCls;
    const shortId = rawId.includes(":id/") ? rawId.split(":id/")[1] : rawId;
    const clickable = flags[6] === "C";
    const longClickable = flags[7] === "L";
    const enabled = flags[2] === "E";
    const focused = flags[1] === "F";
    const editable = /EditText|AutoComplete/i.test(shortCls);
    const scrollable = /RecyclerView|ListView|ScrollView|ViewPager/i.test(shortCls);
    const isInteractive = clickable || longClickable || editable || scrollable;
    const hasSemantic = Boolean(shortId && !shortId.startsWith("0_resource_name_obfuscated"));

    if (interactiveOnly && !isInteractive) continue;
    if (!interactiveOnly && !isInteractive && !hasSemantic) continue;

    if (qLower) {
      const hay = `${shortId} ${rawId} ${shortCls} ${fullCls}`.toLowerCase();
      if (!hay.includes(qLower)) continue;
    }

    nodes.push({
      ref: `e${nodes.length + 1}`,
      cls: shortCls,
      ...(shortId ? { id: shortId } : {}),
      ...(rawId && rawId !== shortId ? { fullId: rawId } : {}),
      bounds: [absX1, absY1, absX2, absY2],
      center: [Math.round((absX1 + absX2) / 2), Math.round((absY1 + absY2) / 2)],
      ...(clickable ? { clickable: true } : {}),
      ...(longClickable ? { longClickable: true } : {}),
      ...(editable ? { editable: true } : {}),
      ...(scrollable ? { scrollable: true } : {}),
      ...(focused ? { focused: true } : {}),
      ...(!enabled ? { enabled: false } : {})
    });
    if (nodes.length >= maxNodes) break;
  }

  return {
    totalRawNodes,
    returnedNodes: nodes.length,
    truncated: nodes.length >= maxNodes,
    nodes
  };
}

export async function getTopAndroidActivity(serial, adbRun = runAdbRaw) {
  try {
    const { stdout } = await adbRun(["-s", serial, "shell", "dumpsys activity activities"], { timeoutMs: 4500 });
    const lines = stdout.split(/\r?\n/);
    for (const ln of lines) {
      if (/topResumedActivity|mResumedActivity|ResumedActivity/i.test(ln)) {
        const pkgAct = ln.match(/([a-zA-Z0-9_.]+\/[a-zA-Z0-9_.$]+)/);
        if (pkgAct) {
          const [pkg, act] = pkgAct[1].split("/");
          return { packageName: pkg, activity: act, component: pkgAct[1] };
        }
      }
    }
  } catch {}
  return { packageName: "", activity: "", component: "" };
}

export async function captureAndroidUiSnapshot({
  serial = "",
  interactiveOnly = false,
  maxNodes = 140,
  filterQuery = "",
  _adbRunner = runAdbRaw
} = {}) {
  const adbRun = typeof _adbRunner === "function" ? _adbRunner : runAdbRaw;
  const started = performance.now();
  const targetSerial = await resolveTargetSerial(serial, adbRun);
  const top = await getTopAndroidActivity(targetSerial, adbRun);

  let xml = "";
  let dumpMode = "uiautomator-compressed";
  let uiautomatorErr = null;
  try {
    await adbRun(["-s", targetSerial, "shell", "uiautomator dump --compressed /sdcard/ark_uidump.xml"], { timeoutMs: 4500 });
    const readOut = await adbRun(["-s", targetSerial, "exec-out", "cat /sdcard/ark_uidump.xml"], { timeoutMs: 4000 });
    xml = readOut.stdout;
  } catch (err) {
    uiautomatorErr = err;
    const errMsg = String(err?.message || err || "");
    // Skip root uiautomator retry when UiAutomationService is already held by an active AccessibilityService,
    // or catch root failure gracefully so dumpsys activity View Hierarchy coexistence can still succeed below.
    if (!/already registered/i.test(errMsg)) {
      const hasRoot = await checkRootCapability(targetSerial, adbRun);
      if (hasRoot) {
        try {
          dumpMode = "root-uiautomator";
          await adbRun(["-s", targetSerial, "shell", "su -c 'uiautomator dump --compressed /sdcard/ark_uidump.xml'"], { timeoutMs: 4500 });
          const readOut = await adbRun(["-s", targetSerial, "exec-out", "cat /sdcard/ark_uidump.xml"], { timeoutMs: 4000 });
          xml = readOut.stdout;
          uiautomatorErr = null;
        } catch (rootErr) {
          uiautomatorErr = rootErr;
        }
      }
    }
  }

  let parsed = xml
    ? parseAndroidUiAutomatorXml(xml, { interactiveOnly, maxNodes, filterQuery })
    : { totalNodes: 0, interactiveNodes: 0, returnedNodes: 0, truncated: false, nodes: [] };
  let coexistenceFallback = false;

  // When an on-device AccessibilityService (e.g. AgentAccessibilityService) holds UiAutomation,
  // uiautomator dump either throws or yields a 1-node 0x0 stub. Fall back to package-scoped dumpsys activity
  // View Hierarchy which reads directly from ActivityThread with zero conflict or interruption to the running agent.
  if (parsed.returnedNodes === 0 && top.packageName && /^[a-zA-Z0-9_.]+$/.test(top.packageName)) {
    try {
      const { stdout: vhOut } = await adbRun(
        ["-s", targetSerial, "shell", `dumpsys activity ${top.packageName}`],
        { timeoutMs: 6500 }
      );
      const vhParsed = parseAndroidDumpsysViewHierarchy(vhOut, { interactiveOnly, maxNodes, filterQuery });
      if (vhParsed.returnedNodes > 0) {
        parsed = vhParsed;
        dumpMode = "dumpsys-view-hierarchy-coexist";
        coexistenceFallback = true;
      }
    } catch {}
  }

  if (parsed.returnedNodes === 0 && uiautomatorErr && !xml) {
    throw new Error(
      `UI hierarchy dump failed on ${targetSerial}: ${uiautomatorErr.message}. If an AccessibilityService or game canvas is active, try android_observe(action='ui_ground').`
    );
  }

  return {
    ok: true,
    serial: targetSerial,
    dumpMode,
    ...(coexistenceFallback ? { activeAccessibilityCoexistence: true } : {}),
    durationMs: Math.round(performance.now() - started),
    foreground: top,
    rawXmlChars: xml.length,
    ...parsed
  };
}

export function matchNodesBySelector(nodes, selector = {}) {
  if (!Array.isArray(nodes) || !selector || typeof selector !== "object") return [];
  const wantRef = selector.ref ? String(selector.ref).trim() : "";
  const wantId = selector.id ? String(selector.id).trim() : "";
  const wantText = selector.text !== undefined ? String(selector.text).trim() : null;
  const wantTextContains = selector.textContains ? String(selector.textContains).trim().toLowerCase() : "";
  const wantDesc = selector.desc !== undefined ? String(selector.desc).trim() : null;
  const wantDescContains = selector.descContains ? String(selector.descContains).trim().toLowerCase() : "";
  const wantCls = selector.className ? String(selector.className).trim().toLowerCase() : "";

  const hits = nodes.filter((n) => {
    if (wantRef && n.ref !== wantRef) return false;
    if (wantId) {
      const idShort = (n.id || "").toLowerCase();
      const idFull = (n.fullId || "").toLowerCase();
      const q = wantId.toLowerCase();
      if (idShort !== q && idFull !== q && !idFull.endsWith(`:id/${q}`)) return false;
    }
    if (wantText !== null && (n.text || "") !== wantText) return false;
    if (wantTextContains && !(n.text || "").toLowerCase().includes(wantTextContains)) return false;
    if (wantDesc !== null && (n.desc || "") !== wantDesc) return false;
    if (wantDescContains && !(n.desc || "").toLowerCase().includes(wantDescContains)) return false;
    if (wantCls && !(n.cls || "").toLowerCase().includes(wantCls)) return false;
    if (selector.clickable === true && !n.clickable) return false;
    return true;
  });

  if (typeof selector.index === "number" && selector.index >= 0) {
    return hits[selector.index] ? [hits[selector.index]] : [];
  }
  return hits;
}

export async function waitForAndroidElement({
  serial = "",
  selector = {},
  state = "present",
  timeoutMs = 5000,
  pollMs = 280
} = {}) {
  const started = performance.now();
  const targetSerial = await resolveTargetSerial(serial);
  const deadline = Date.now() + Math.max(300, Math.min(25_000, Number(timeoutMs) || 5000));
  let lastSnap = null;
  let polls = 0;

  while (Date.now() <= deadline) {
    polls += 1;
    lastSnap = await captureAndroidUiSnapshot({ serial: targetSerial, maxNodes: 220 });
    const matches = matchNodesBySelector(lastSnap.nodes, selector);
    if (state === "gone" && matches.length === 0) {
      return {
        ok: true,
        serial: targetSerial,
        state: "gone",
        polls,
        durationMs: Math.round(performance.now() - started)
      };
    }
    if (state !== "gone" && matches.length > 0) {
      return {
        ok: true,
        serial: targetSerial,
        state: "present",
        polls,
        durationMs: Math.round(performance.now() - started),
        matched: matches[0],
        matchCount: matches.length
      };
    }
    if (Date.now() + pollMs > deadline) break;
    await new Promise((r) => setTimeout(r, pollMs));
  }

  const candidates = (lastSnap?.nodes || [])
    .filter((n) => n.clickable || n.editable || n.text || n.desc)
    .slice(0, 8)
    .map((n) => ({ ref: n.ref, id: n.id, text: n.text, desc: n.desc, center: n.center }));

  return {
    ok: false,
    serial: targetSerial,
    error: `Timed out after ${timeoutMs}ms waiting for selector ${JSON.stringify(selector)} to be ${state}.`,
    polls,
    durationMs: Math.round(performance.now() - started),
    foreground: lastSnap?.foreground || null,
    closestInteractiveCandidates: candidates
  };
}

async function inputAndroidTextInternal(serial, text) {
  const val = String(text ?? "");
  if (!val) return { method: "noop" };

  // Fast path for pure ASCII printable characters
  if (/^[\x20-\x7e]+$/.test(val)) {
    const escaped = val
      .replace(/\\/g, "\\\\")
      .replace(/"/g, "\\\"")
      .replace(/'/g, "\\'")
      .replace(/`/g, "\\`")
      .replace(/\$/g, "\\$")
      .replace(/&/g, "\\&")
      .replace(/;/g, "\\;")
      .replace(/\(/g, "\\(")
      .replace(/\)/g, "\\)")
      .replace(/ /g, "%s");
    await runAdbRaw(["-s", serial, "shell", `input text "${escaped}"`], { timeoutMs: 5000 });
    return { method: "adb-input-ascii" };
  }

  // Unicode / Chinese path: set Android system clipboard via cmd clipboard or appops/am broadcast & paste (KEYCODE_PASTE = 279)
  const b64 = Buffer.from(val, "utf8").toString("base64");
  const hasRoot = await checkRootCapability(serial);
  if (hasRoot) {
    // Decode UTF-8 cleanly inside Android shell and write via cmd clipboard / broadcast / paste
    const rootScript = `TEXT=$(echo '${b64}' | base64 -d); cmd clipboard set-text "$TEXT" 2>/dev/null || am broadcast -a clipper.set -e text "$TEXT" >/dev/null 2>&1; input keyevent 279`;
    await runAdbRaw(["-s", serial, "shell", `su -c ${JSON.stringify(rootScript)}`], { timeoutMs: 6000 });
    return { method: "root-clipboard-paste" };
  }

  await runAdbRaw(["-s", serial, "shell", `TEXT=$(echo '${b64}' | base64 -d); cmd clipboard set-text "$TEXT" 2>/dev/null; input keyevent 279`], { timeoutMs: 6000 });
  return { method: "clipboard-paste" };
}

export async function diagnoseAndroidApp({
  serial = "",
  packageName = "",
  logLines = 60,
  logFilter = "",
  includeCrash = true
} = {}) {
  const started = performance.now();
  const targetSerial = await resolveTargetSerial(serial);
  const top = await getTopAndroidActivity(targetSerial);
  const pkg = String(packageName || top.packageName || "").trim();

  let pid = "";
  let totalPssMb = null;
  if (pkg && /^[a-zA-Z0-9_.]+$/.test(pkg)) {
    try {
      const { stdout: pidOut } = await runAdbRaw(["-s", targetSerial, "shell", `pidof ${pkg}`], { timeoutMs: 3000 });
      pid = pidOut.trim().split(/\s+/)[0] || "";
    } catch {}
    try {
      const { stdout: memOut } = await runAdbRaw(["-s", targetSerial, "shell", `dumpsys meminfo ${pkg}`], { timeoutMs: 5000 });
      const tm = memOut.match(/TOTAL\s+PSS:\s*(\d+)/i) || memOut.match(/TOTAL\s+(\d+)/i);
      if (tm) totalPssMb = Number((Number(tm[1]) / 1024).toFixed(1));
    } catch {}
  }

  let crashTail = [];
  if (includeCrash) {
    try {
      const { stdout: crOut } = await runAdbRaw(["-s", targetSerial, "shell", "logcat -b crash -d -t 30"], { timeoutMs: 4000 });
      crashTail = crOut.split(/\r?\n/).filter(Boolean).slice(-25);
    } catch {}
  }

  const capLines = Math.max(10, Math.min(300, Number(logLines) || 60));
  let logs = [];
  try {
    const args = ["-s", targetSerial, "shell", pid ? `logcat -d -t ${capLines * 3} --pid=${pid}` : `logcat -d -t ${capLines * 2}`];
    const { stdout: lgOut } = await runAdbRaw(args, { timeoutMs: 5000 });
    let rawLines = lgOut.split(/\r?\n/).filter(Boolean);
    const flt = String(logFilter || "").trim().toLowerCase();
    if (flt) {
      rawLines = rawLines.filter((l) => l.toLowerCase().includes(flt));
    }
    logs = rawLines.slice(-capLines);
  } catch {}

  return {
    ok: true,
    serial: targetSerial,
    durationMs: Math.round(performance.now() - started),
    foreground: top,
    targetPackage: pkg || null,
    running: Boolean(pid),
    pid: pid || null,
    totalPssMb,
    crashLines: crashTail,
    logCount: logs.length,
    logs
  };
}

export async function executeAndroidSingleStep(serial, step = {}) {
  const stepStart = performance.now();
  const act = String(step.action || "").trim().toLowerCase();

  if (act === "tap" || act === "long_press") {
    let tx = Number(step.x);
    let ty = Number(step.y);
    let matchedNode = null;

    if (!Number.isFinite(tx) || !Number.isFinite(ty)) {
      const sel = step.selector || {
        ref: step.ref,
        id: step.id,
        text: step.text,
        textContains: step.textContains,
        desc: step.desc,
        descContains: step.descContains
      };
      const snap = await captureAndroidUiSnapshot({ serial, maxNodes: 220 });
      const hits = matchNodesBySelector(snap.nodes, sel);
      if (hits.length === 0) {
        return {
          ok: false,
          action: act,
          durationMs: Math.round(performance.now() - stepStart),
          error: `Element not found for ${act}: ${JSON.stringify(sel)}`,
          closestCandidates: snap.nodes.filter((n) => n.clickable || n.text).slice(0, 6)
        };
      }
      matchedNode = hits[0];
      [tx, ty] = matchedNode.center;
    }

    if (act === "long_press") {
      const holdMs = Math.max(400, Math.min(4000, Number(step.holdMs) || 800));
      await runAdbRaw(["-s", serial, "shell", `input swipe ${Math.round(tx)} ${Math.round(ty)} ${Math.round(tx)} ${Math.round(ty)} ${holdMs}`], { timeoutMs: holdMs + 4000 });
    } else {
      await runAdbRaw(["-s", serial, "shell", `input tap ${Math.round(tx)} ${Math.round(ty)}`], { timeoutMs: 4500 });
    }
    return {
      ok: true,
      action: act,
      coords: [Math.round(tx), Math.round(ty)],
      ...(matchedNode ? { matched: { ref: matchedNode.ref, id: matchedNode.id, text: matchedNode.text, desc: matchedNode.desc } } : {}),
      durationMs: Math.round(performance.now() - stepStart)
    };
  }

  if (act === "wait_for") {
    const sel = step.selector || {
      ref: step.ref,
      id: step.id,
      text: step.text,
      textContains: step.textContains,
      desc: step.desc,
      descContains: step.descContains
    };
    const res = await waitForAndroidElement({
      serial,
      selector: sel,
      state: step.state || "present",
      timeoutMs: step.timeoutMs || 5000,
      pollMs: step.pollMs || 260
    });
    return {
      ...res,
      action: "wait_for",
      durationMs: Math.round(performance.now() - stepStart)
    };
  }

  if (act === "input_text") {
    if (step.id || step.textTarget || step.ref || Number.isFinite(Number(step.x))) {
      const tapRes = await executeAndroidSingleStep(serial, {
        action: "tap",
        x: step.x,
        y: step.y,
        ref: step.ref,
        id: step.id,
        text: step.textTarget
      });
      if (!tapRes.ok) return { ...tapRes, action: "input_text:focus_tap" };
      await new Promise((r) => setTimeout(r, 120));
    }
    const inRes = await inputAndroidTextInternal(serial, step.text ?? step.value ?? "");
    return {
      ok: true,
      action: "input_text",
      method: inRes.method,
      chars: String(step.text ?? step.value ?? "").length,
      durationMs: Math.round(performance.now() - stepStart)
    };
  }

  if (act === "swipe") {
    const x1 = Math.round(Number(step.fromX ?? step.x ?? 540));
    const y1 = Math.round(Number(step.fromY ?? step.y ?? 1500));
    const x2 = Math.round(Number(step.toX ?? 540));
    const y2 = Math.round(Number(step.toY ?? 600));
    const dur = Math.max(80, Math.min(4000, Number(step.swipeMs) || 320));
    await runAdbRaw(["-s", serial, "shell", `input swipe ${x1} ${y1} ${x2} ${y2} ${dur}`], { timeoutMs: dur + 4000 });
    return {
      ok: true,
      action: "swipe",
      from: [x1, y1],
      to: [x2, y2],
      swipeMs: dur,
      durationMs: Math.round(performance.now() - stepStart)
    };
  }

  if (act === "keyevent" || act === "back" || act === "home" || act === "enter") {
    const keyMap = { back: "KEYCODE_BACK", home: "KEYCODE_HOME", enter: "KEYCODE_ENTER" };
    const key = keyMap[act] || String(step.key || "KEYCODE_BACK").trim();
    if (!/^[A-Za-z0-9_]+$/.test(key)) throw new Error(`Invalid Android keycode: ${key}`);
    await runAdbRaw(["-s", serial, "shell", `input keyevent ${key}`], { timeoutMs: 4000 });
    return {
      ok: true,
      action: "keyevent",
      key,
      durationMs: Math.round(performance.now() - stepStart)
    };
  }

  if (act === "launch_app") {
    const pkg = String(step.packageName || "").trim();
    const activity = String(step.activity || "").trim();
    if (!pkg || !/^[a-zA-Z0-9_.]+$/.test(pkg)) throw new Error(`Invalid packageName: ${pkg}`);
    if (activity && /^[a-zA-Z0-9_.$]+$/.test(activity)) {
      const comp = activity.startsWith(".") ? `${pkg}/${activity}` : `${pkg}/${activity}`;
      await runAdbRaw(["-s", serial, "shell", `am start -n ${comp}`], { timeoutMs: 6000 });
    } else {
      await runAdbRaw(["-s", serial, "shell", `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`], { timeoutMs: 6000 });
    }
    return {
      ok: true,
      action: "launch_app",
      packageName: pkg,
      durationMs: Math.round(performance.now() - stepStart)
    };
  }

  if (act === "adb_reverse") {
    const remotePort = Number(step.remotePort || step.port);
    const localPort = Number(step.localPort || remotePort);
    if (!Number.isInteger(remotePort) || remotePort <= 0 || !Number.isInteger(localPort) || localPort <= 0) {
      throw new Error("Valid remotePort/localPort integers are required for adb_reverse");
    }
    await runAdbRaw(["-s", serial, "reverse", `tcp:${remotePort}`, `tcp:${localPort}`], { timeoutMs: 4500 });
    return {
      ok: true,
      action: "adb_reverse",
      remotePort,
      localPort,
      durationMs: Math.round(performance.now() - stepStart)
    };
  }

  if (act === "sleep") {
    const ms = Math.max(20, Math.min(5000, Number(step.ms) || 250));
    await new Promise((r) => setTimeout(r, ms));
    return { ok: true, action: "sleep", ms, durationMs: Math.round(performance.now() - stepStart) };
  }

  if (act === "shell") {
    const cmd = String(step.command || "").trim();
    if (!cmd) throw new Error("command is required for android shell action");
    const useRoot = Boolean(step.asRoot);
    const finalCmd = useRoot ? `su -c ${JSON.stringify(cmd)}` : cmd;
    const { stdout, stderr } = await runAdbRaw(["-s", serial, "shell", finalCmd], { timeoutMs: Math.min(30_000, Number(step.timeoutMs) || 10_000) });
    return {
      ok: true,
      action: useRoot ? "root_shell" : "shell",
      stdout: stdout.slice(0, 8000),
      stderr: stderr.slice(0, 3000),
      durationMs: Math.round(performance.now() - stepStart)
    };
  }

  throw new Error(`Unsupported Android step action: "${act}"`);
}

export async function executeAndroidBatchActions({
  serial = "",
  steps = [],
  stopOnError = true,
  postSnapshot = true
} = {}) {
  if (!Array.isArray(steps) || steps.length === 0) {
    throw new Error("steps array must contain at least 1 action");
  }
  if (steps.length > 25) {
    throw new Error("Maximum 25 steps per batch_actions call");
  }
  const totalStart = performance.now();
  const targetSerial = await resolveTargetSerial(serial);
  const stepReceipts = [];
  let allOk = true;

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i] || {};
    try {
      const r = await executeAndroidSingleStep(targetSerial, s);
      stepReceipts.push({ step: i + 1, ...r });
      if (!r.ok) {
        allOk = false;
        if (stopOnError) break;
      }
    } catch (err) {
      allOk = false;
      stepReceipts.push({
        step: i + 1,
        action: s.action || "unknown",
        ok: false,
        error: String(err?.message || err)
      });
      if (stopOnError) break;
    }
  }

  let snapshot = null;
  if (postSnapshot) {
    try {
      snapshot = await captureAndroidUiSnapshot({ serial: targetSerial, interactiveOnly: true, maxNodes: 80 });
    } catch {}
  }

  return {
    ok: allOk,
    serial: targetSerial,
    completedSteps: stepReceipts.filter((r) => r.ok).length,
    totalSteps: steps.length,
    totalDurationMs: Math.round(performance.now() - totalStart),
    stepReceipts,
    ...(snapshot ? {
      postState: {
        foreground: snapshot.foreground,
        nodeCount: snapshot.returnedNodes,
        nodes: snapshot.nodes
      }
    } : {})
  };
}
