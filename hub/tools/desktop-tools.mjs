import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { z } from "zod";

const lastWin32DesktopScales = new Map();
const lastWin32WindowScales = new Map();
const lastWin32CaptureHashes = new Map();

function setBoundedMap(map, key, val, limit = 128) {
  if (map.has(key)) map.delete(key);
  while (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, val);
}

function normalizeHotkeyToken(raw) {
  const s = String(raw ?? "");
  if (s === " ") return "space";
  return s.trim();
}

function sanitizeClientTag(clientId) {
  const cleaned = String(clientId || "local").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24);
  return cleaned || "local";
}

function pruneClientDesktopCaptures(dir, clientTag, keep = 20) {
  if (!dir) return;
  try {
    const prefix = `desktop_${clientTag}_`;
    const entries = fs.readdirSync(dir)
      .filter((f) => f.startsWith(prefix) && /\.(?:png|jpe?g)$/i.test(f))
      .map((f) => {
        const full = path.join(dir, f);
        try { return { full, mtime: fs.statSync(full).mtimeMs }; } catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtime - a.mtime);
    for (const old of entries.slice(keep)) {
      try { fs.rmSync(old.full, { force: true }); } catch {}
    }
  } catch {}
}

function normalizeCaptureResult(cap) {
  if (cap && typeof cap === "object" && typeof cap.file === "string") {
    return {
      file: cap.file,
      originX: Number.isFinite(Number(cap.originX)) ? Number(cap.originX) : 0,
      originY: Number.isFinite(Number(cap.originY)) ? Number(cap.originY) : 0
    };
  }
  return { file: String(cap || ""), originX: 0, originY: 0 };
}

function extractNormalizedCoords(text) {
  const out = [];
  const raw = String(text || "");
  const toStrictNum = (v) => (
    typeof v === "number"
      ? v
      : (typeof v === "string" && v.trim() !== "" ? Number(v) : NaN)
  );
  for (const m of raw.matchAll(/\{[^{}]{3,240}\}/g)) {
    try {
      const obj = JSON.parse(m[0]);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const x = toStrictNum(obj.x);
        const y = toStrictNum(obj.y);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          out.push({ x, y });
        }
      }
    } catch {}
  }
  return out;
}

function normalizeCropObj(crop) {
  if (!crop || typeof crop !== "object") return null;
  const w = Number(crop.w ?? crop.width);
  const h = Number(crop.h ?? crop.height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < 1 || h < 1) return null;
  const x = Number.isFinite(Number(crop.x)) ? Math.max(0, Math.round(Number(crop.x))) : 0;
  const y = Number.isFinite(Number(crop.y)) ? Math.max(0, Math.round(Number(crop.y))) : 0;
  return { x, y, w: Math.round(w), h: Math.round(h) };
}

function normalizeOcrCrop(crop) {
  if (!crop || typeof crop !== "object") return null;
  const x = Number(crop.x);
  const y = Number(crop.y);
  const w = Number(crop.w ?? crop.width);
  const h = Number(crop.h ?? crop.height);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return null;
  if (x < 0 || y < 0 || w <= 0 || h <= 0) return null;
  const isNormalized = x <= 1 && y <= 1 && w <= 1 && h <= 1;
  return isNormalized
    ? { x, y, w, h }
    : { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) };
}

// ---- Hoisted static Zod schemas (avoid per-request schema allocation) ----
const CROP_SCHEMA = z.object({
  x: z.number().min(0),
  y: z.number().min(0),
  w: z.number().min(1).optional(),
  h: z.number().min(1).optional(),
  width: z.number().min(1).optional(),
  height: z.number().min(1).optional()
}).optional().describe("ROI crop {x,y,w,h} in px");

const OCR_CROP_SCHEMA = z.object({
  x: z.number().min(0),
  y: z.number().min(0),
  w: z.number().positive().optional(),
  h: z.number().positive().optional(),
  width: z.number().positive().optional(),
  height: z.number().positive().optional()
}).optional().describe("ROI crop {x,y,w,h} in px (>1) or normalized 0..1 ratios");

const LIST_WINDOWS_SCHEMA = {
  app: z.string().optional().describe("App/title substring filter"),
  pid: z.number().int().optional().describe("Process ID filter"),
  on_screen_only: z.boolean().optional().default(true)
};

const GET_WINDOW_STATE_SCHEMA = {
  pid: z.number().int(),
  window_id: z.number().int().describe("HWND from desktop_list_windows"),
  include_screenshot: z.boolean().optional().default(false),
  max_image_dimension: z.number().int().min(0).max(2560).optional().default(1280),
  format: z.enum(["jpeg", "png"]).optional().default("jpeg"),
  quality: z.number().int().min(20).max(98).optional().default(78),
  crop: CROP_SCHEMA,
  skipIfUnchanged: z.boolean().optional().default(false).describe("Skip encoding if 8x8 frame hash unchanged")
};

const GET_DESKTOP_STATE_SCHEMA = {
  max_image_dimension: z.number().int().min(0).max(2560).optional().default(1280),
  format: z.enum(["jpeg", "png"]).optional().default("jpeg"),
  quality: z.number().int().min(20).max(98).optional().default(78),
  crop: CROP_SCHEMA,
  skipIfUnchanged: z.boolean().optional().default(false).describe("Skip encoding if 8x8 frame hash unchanged")
};

const BRING_TO_FRONT_SCHEMA = {
  pid: z.number().int(),
  window_id: z.number().int().optional()
};

const CLICK_SCHEMA = {
  x: z.number(),
  y: z.number(),
  pid: z.number().int().optional(),
  window_id: z.number().int().optional(),
  scope: z.enum(["window", "desktop"]).optional(),
  button: z.enum(["left", "right", "middle"]).optional().default("left"),
  count: z.number().int().min(1).max(3).optional().default(1)
};

const TYPE_TEXT_SCHEMA = {
  text: z.string(),
  pid: z.number().int().optional(),
  window_id: z.number().int().optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  scope: z.enum(["window", "desktop"]).optional()
};

const HOTKEY_SCHEMA = {
  keys: z.array(z.string()).min(1).describe("e.g. ['return'] or ['ctrl','c']"),
  pid: z.number().int().optional(),
  window_id: z.number().int().optional(),
  scope: z.enum(["window", "desktop"]).optional()
};

const SCROLL_SCHEMA = {
  direction: z.enum(["up", "down", "left", "right"]),
  amount: z.number().int().min(1).max(50).optional().default(3),
  by: z.enum(["line", "page"]).optional().default("line"),
  pid: z.number().int().optional(),
  window_id: z.number().int().optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  scope: z.enum(["window", "desktop"]).optional()
};

const CLIPBOARD_SCHEMA = {
  action: z.enum(["read", "write"]),
  include_text: z.boolean().optional().default(true),
  text: z.string().optional(),
  image_path: z.string().optional(),
  file_path: z.string().optional()
};

const DRAG_SCHEMA = {
  from_x: z.number(),
  from_y: z.number(),
  to_x: z.number(),
  to_y: z.number(),
  pid: z.number().int().optional(),
  window_id: z.number().int().optional(),
  scope: z.enum(["window", "desktop"]).optional(),
  button: z.enum(["left", "right", "middle"]).optional().default("left"),
  duration_ms: z.number().int().min(0).max(10000).optional().default(500),
  steps: z.number().int().min(1).max(200).optional().default(20)
};

const OCR_FIND_SCHEMA = {
  query: z.string().optional().default("").describe("Substring or 'a|b' OR filter; omit to list all lines"),
  pid: z.number().int().optional(),
  window_id: z.number().int().optional(),
  crop: OCR_CROP_SCHEMA,
  click: z.boolean().optional().default(false).describe("Click match[matchIndex] (live capture only)"),
  matchIndex: z.number().int().min(0).optional().default(0),
  imagePath: z.string().optional().describe("Local image file to OCR directly")
};

const FIND_IMAGE_SCHEMA = {
  templatePath: z.string().describe("Local template PNG/JPG path"),
  pid: z.number().int().optional(),
  window_id: z.number().int().optional(),
  threshold: z.number().min(0.1).max(1.0).optional().default(0.8),
  scales: z.string().optional().default("1.0").describe("Comma-separated scale factors"),
  click: z.boolean().optional().default(false)
};

const VISION_INSPECT_SCHEMA = {
  prompt: z.string(),
  imagePath: z.string().optional().describe("Local image path; omit for live capture"),
  pid: z.number().int().optional(),
  window_id: z.number().int().optional(),
  model: z.string().optional().default("gemini-3.5-flash-lite"),
  maxDimension: z.number().int().min(256).max(2048).optional().default(1280),
  crop: CROP_SCHEMA,
  click: z.boolean().optional().default(false).describe("Auto-click converted pixelCoords (live capture only)")
};

export function registerDesktopTools(server, ctx) {
  const {
    IS_WIN,
    TMP_CAPTURES_DIR,
    requestClientId,
    getConfig,
    audit,
    resolvePathSafe,
    execFileAsync,
    canUseWin32DesktopFallback,
    runWin32DesktopFallback,
    runWin32WorkerAction,
    captureToTempPng,
    clickWithFallback,
    visionInspectGemini
  } = ctx;
  const config = new Proxy({}, { get: (_, prop) => getConfig()?.[prop] });
  const clientKey = String(requestClientId || "local");
  const clientTag = sanitizeClientTag(clientKey);
  const isPrivilegedClient = !requestClientId || requestClientId === "local" || requestClientId === "stdio";

  const hasWin32 = () => typeof canUseWin32DesktopFallback === "function" && canUseWin32DesktopFallback();
  const win32Unavailable = (toolName) => ({
    content: [{ type: "text", text: `[${toolName}] Win32 desktop automation requires Windows 10/11.` }],
    isError: true
  });

  const recordWindowScale = (pid, window_id, scaleX = 1, scaleY = 1, offsetX = 0, offsetY = 0) => {
    const entry = {
      scaleX: Number(scaleX) > 0 ? Number(scaleX) : 1,
      scaleY: Number(scaleY) > 0 ? Number(scaleY) : 1,
      offsetX: Number.isFinite(Number(offsetX)) ? Number(offsetX) : 0,
      offsetY: Number.isFinite(Number(offsetY)) ? Number(offsetY) : 0,
      sourceWindowId: window_id ? String(window_id) : null,
      ts: Date.now()
    };
    if (window_id) setBoundedMap(lastWin32WindowScales, `${clientKey}:hwnd:${window_id}`, entry);
    if (pid) setBoundedMap(lastWin32WindowScales, `${clientKey}:pid:${pid}`, entry);
  };

  const recordFullResCaptureScale = (pid, window_id, originX = 0, originY = 0) => {
    if (!pid && !window_id) {
      setBoundedMap(lastWin32DesktopScales, clientKey, {
        scaleX: 1,
        scaleY: 1,
        originX: Number.isFinite(Number(originX)) ? Number(originX) : 0,
        originY: Number.isFinite(Number(originY)) ? Number(originY) : 0,
        ts: Date.now()
      }, 64);
    } else {
      recordWindowScale(pid, window_id, 1, 1, 0, 0);
    }
  };

  const mapDesktopFallbackPoint = (x, y, scope, pid, window_id) => {
    const isDesktopCoords = scope === "desktop" || (!pid && !window_id);
    if (isDesktopCoords) {
      const scaleState = lastWin32DesktopScales.get(clientKey);
      if (scaleState && (Date.now() - scaleState.ts) < 10 * 60 * 1000) {
        return {
          x: Math.round(Number(x) * scaleState.scaleX + scaleState.originX),
          y: Math.round(Number(y) * scaleState.scaleY + scaleState.originY)
        };
      }
      return { x: Math.round(Number(x)), y: Math.round(Number(y)) };
    }
    const hwndState = window_id ? lastWin32WindowScales.get(`${clientKey}:hwnd:${window_id}`) : null;
    const pidState = pid ? lastWin32WindowScales.get(`${clientKey}:pid:${pid}`) : null;
    const pidAppliesToHwnd = Boolean(
      pidState && (!window_id || !pidState.sourceWindowId || String(pidState.sourceWindowId) === String(window_id))
    );
    const winState = (hwndState && pidAppliesToHwnd)
      ? (pidState.ts > hwndState.ts ? pidState : hwndState)
      : (hwndState || (pidAppliesToHwnd ? pidState : null));
    if (winState && (Date.now() - winState.ts) < 10 * 60 * 1000) {
      return {
        x: Math.round(Number(x) * winState.scaleX + (winState.offsetX || 0)),
        y: Math.round(Number(y) * winState.scaleY + (winState.offsetY || 0))
      };
    }
    return { x: Math.round(Number(x)), y: Math.round(Number(y)) };
  };

  const resolveScreenshotOrPathSafe = (imgPath) => {
    const resolved = path.resolve(String(imgPath || ""));
    if (TMP_CAPTURES_DIR) {
      const capDir = path.resolve(TMP_CAPTURES_DIR);
      const isCaseInsens = process.platform === "win32" || process.platform === "darwin";
      const parentCmp = isCaseInsens ? path.dirname(resolved).toLowerCase() : path.dirname(resolved);
      const capCmp = isCaseInsens ? capDir.toLowerCase() : capDir;
      if (parentCmp === capCmp && /\.(png|jpe?g|webp|bmp)$/i.test(resolved) && fs.existsSync(resolved)) {
        const base = path.basename(resolved);
        const ownerMatch = base.match(/^desktop_([a-zA-Z0-9_-]+)_\d+_[0-9a-f]+\.(?:png|jpe?g)$/i);
        if (!isPrivilegedClient && ownerMatch && ownerMatch[1] !== clientTag) {
          throw new Error(`Screenshot "${base}" belongs to another client. Access denied.`);
        }
        try {
          if (!fs.lstatSync(resolved).isSymbolicLink()) return resolved;
        } catch {}
      }
    }
    return resolvePathSafe(imgPath);
  };

  // 1. List visible/top-level desktop windows
  server.tool(
    "desktop_list_windows",
    "List top-level Windows desktop windows (pid, window_id/HWND, app_name, title, bounds).",
    LIST_WINDOWS_SCHEMA,
    async ({ app, pid, on_screen_only }) => {
      audit("desktop_list_windows", { app, pid, on_screen_only });
      if (!hasWin32()) return win32Unavailable("desktop_list_windows");
      try {
        const psArgs = ["-Action", "list-windows"];
        if (app) psArgs.push("-App", app);
        if (pid) psArgs.push("-TargetPid", String(pid));
        if (on_screen_only === false) psArgs.push("-OnScreenOnly", "0");
        const parsed = await runWin32DesktopFallback(psArgs, 15000);
        return { content: [{ type: "text", text: JSON.stringify(parsed, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[desktop_list_windows error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 2. Inspect window geometry & optional screenshot (JPEG/ROI/frame-diff)
  server.tool(
    "desktop_get_window_state",
    "Get a window's bounds/state and optional screenshot (JPEG/PNG, ROI crop, skipIfUnchanged frame-diff).",
    GET_WINDOW_STATE_SCHEMA,
    async (args) => {
      audit("desktop_get_window_state", { pid: args.pid, window_id: args.window_id, include_screenshot: args.include_screenshot });
      if (!hasWin32()) return win32Unavailable("desktop_get_window_state");
      try {
        if (args.include_screenshot) {
          const fmt = args.format === "png" ? "png" : "jpeg";
          const ext = fmt === "png" ? "png" : "jpg";
          const mimeType = fmt === "png" ? "image/png" : "image/jpeg";
          const quality = Math.max(20, Math.min(98, Number(args.quality) || 78));
          const roi = normalizeCropObj(args.crop);
          const hashKey = `${clientKey}:win:${args.pid}:${args.window_id}:${roi ? `${roi.x},${roi.y},${roi.w},${roi.h}` : "full"}`;
          const prevHash = args.skipIfUnchanged ? (lastWin32CaptureHashes.get(hashKey) || "") : "";
          const outFile = path.join(TMP_CAPTURES_DIR, `desktop_${clientTag}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.${ext}`);
          const psArgs = [
            "-Action", "capture",
            "-TargetPid", String(args.pid),
            "-WindowId", String(args.window_id),
            "-OutPath", outFile,
            "-Format", fmt,
            "-Quality", String(quality)
          ];
          if (args.max_image_dimension > 0) psArgs.push("-MaxDimension", String(args.max_image_dimension));
          if (roi) {
            psArgs.push("-CropX", String(roi.x), "-CropY", String(roi.y), "-CropW", String(roi.w), "-CropH", String(roi.h));
          }
          if (prevHash) psArgs.push("-DiffHash", prevHash);
          const info = await runWin32DesktopFallback(psArgs, 20000);
          if (info?.hash) setBoundedMap(lastWin32CaptureHashes, hashKey, String(info.hash), 128);
          recordWindowScale(args.pid, args.window_id, info?.scaleX, info?.scaleY, roi ? roi.x : 0, roi ? roi.y : 0);

          if (info?.unchanged) {
            return {
              content: [{
                type: "text",
                text: JSON.stringify({ ...info, unchanged: true, backend: "win32-fallback" }, null, 2)
              }]
            };
          }

          pruneClientDesktopCaptures(TMP_CAPTURES_DIR, clientTag, 20);
          const content = [
            {
              type: "text",
              text: JSON.stringify({ ...info, imagePath: outFile, backend: "win32-fallback" }, null, 2)
            }
          ];
          try {
            if (fs.existsSync(outFile)) {
              content.push({ type: "image", data: fs.readFileSync(outFile).toString("base64"), mimeType });
            }
          } catch {}
          return { content };
        }

        const targetPid = Number(args.pid) || 0;
        const targetWid = Number(args.window_id) || 0;
        const listed = await runWin32DesktopFallback(["-Action", "list-windows", "-TargetPid", String(targetPid), "-OnScreenOnly", "0"], 15000);
        const windows = Array.isArray(listed?.windows) ? listed.windows : [];
        let matched = targetWid > 0
          ? (windows.find((w) => Number(w.window_id) === targetWid) || null)
          : (targetPid > 0 ? (windows[0] || null) : null);
        if (!matched && targetWid > 0 && targetPid > 0) {
          const allListed = await runWin32DesktopFallback(["-Action", "list-windows", "-TargetPid", "0", "-OnScreenOnly", "0"], 15000);
          const allWindows = Array.isArray(allListed?.windows) ? allListed.windows : [];
          matched = allWindows.find((w) => Number(w.window_id) === targetWid) || null;
        }
        if (!matched) {
          return {
            content: [{ type: "text", text: `[desktop_get_window_state] Target window not found for pid=${args.pid}, window_id=${args.window_id}. Call desktop_list_windows to refresh handles.` }],
            isError: true
          };
        }
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              ok: true,
              backend: "win32-fallback",
              pid: matched.pid ?? args.pid,
              window_id: matched.window_id ?? args.window_id,
              app_name: matched.app_name || "",
              title: matched.title || "",
              bounds: matched.bounds || null,
              visible: Boolean(matched.visible),
              minimized: Boolean(matched.minimized),
              accessibilityTreeAvailable: false
            }, null, 2)
          }]
        };
      } catch (err) {
        return { content: [{ type: "text", text: `[desktop_get_window_state error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 3. Full-desktop screenshot
  server.tool(
    "desktop_get_desktop_state",
    "Capture full desktop screenshot (JPEG/PNG, ROI crop, skipIfUnchanged frame-diff).",
    GET_DESKTOP_STATE_SCHEMA,
    async ({ max_image_dimension, format, quality, crop, skipIfUnchanged }) => {
      audit("desktop_get_desktop_state", { max_image_dimension, format, skipIfUnchanged, hasCrop: Boolean(crop) });
      if (!hasWin32()) return win32Unavailable("desktop_get_desktop_state");
      try {
        const fmt = format === "png" ? "png" : "jpeg";
        const ext = fmt === "png" ? "png" : "jpg";
        const mimeType = fmt === "png" ? "image/png" : "image/jpeg";
        const q = Math.max(20, Math.min(98, Number(quality) || 78));
        const roi = normalizeCropObj(crop);
        const hashKey = `${clientKey}:desktop:${roi ? `${roi.x},${roi.y},${roi.w},${roi.h}` : "full"}`;
        const prevHash = skipIfUnchanged ? (lastWin32CaptureHashes.get(hashKey) || "") : "";
        const outFile = path.join(TMP_CAPTURES_DIR, `desktop_${clientTag}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.${ext}`);
        const psArgs = [
          "-Action", "capture",
          "-OutPath", outFile,
          "-Format", fmt,
          "-Quality", String(q)
        ];
        if (max_image_dimension > 0) psArgs.push("-MaxDimension", String(max_image_dimension));
        if (roi) {
          psArgs.push("-CropX", String(roi.x), "-CropY", String(roi.y), "-CropW", String(roi.w), "-CropH", String(roi.h));
        }
        if (prevHash) psArgs.push("-DiffHash", prevHash);
        const info = await runWin32DesktopFallback(psArgs, 20000);
        if (info?.hash) setBoundedMap(lastWin32CaptureHashes, hashKey, String(info.hash), 128);
        setBoundedMap(lastWin32DesktopScales, clientKey, {
          scaleX: Number(info?.scaleX) > 0 ? Number(info.scaleX) : 1,
          scaleY: Number(info?.scaleY) > 0 ? Number(info.scaleY) : 1,
          originX: Number.isFinite(Number(info?.originX)) ? Number(info.originX) : 0,
          originY: Number.isFinite(Number(info?.originY)) ? Number(info.originY) : 0,
          ts: Date.now()
        }, 64);

        if (info?.unchanged) {
          return {
            content: [{
              type: "text",
              text: JSON.stringify({ ...info, unchanged: true, backend: "win32-fallback" }, null, 2)
            }]
          };
        }

        pruneClientDesktopCaptures(TMP_CAPTURES_DIR, clientTag, 20);
        const content = [
          { type: "text", text: JSON.stringify({ ...info, imagePath: outFile, backend: "win32-fallback" }, null, 2) }
        ];
        try {
          if (fs.existsSync(outFile)) {
            content.push({ type: "image", data: fs.readFileSync(outFile).toString("base64"), mimeType });
          }
        } catch {}
        return { content };
      } catch (err) {
        return { content: [{ type: "text", text: `[desktop_get_desktop_state error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 4. Bring window to foreground
  server.tool(
    "desktop_bring_to_front",
    "Activate and bring a window to foreground.",
    BRING_TO_FRONT_SCHEMA,
    async ({ pid, window_id }) => {
      audit("desktop_bring_to_front", { pid, window_id });
      if (!hasWin32()) return win32Unavailable("desktop_bring_to_front");
      try {
        const psArgs = ["-Action", "bring-to-front", "-TargetPid", String(pid)];
        if (window_id) psArgs.push("-WindowId", String(window_id));
        const res = await runWin32DesktopFallback(psArgs, 10000);
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[desktop_bring_to_front error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 5. Click at window or desktop coordinates
  server.tool(
    "desktop_click",
    "Click (x, y) in window or desktop coordinates (auto-scales from last capture).",
    CLICK_SCHEMA,
    async (args) => {
      audit("desktop_click", args);
      if (!hasWin32()) return win32Unavailable("desktop_click");
      if (args.x === undefined || args.y === undefined || !Number.isFinite(Number(args.x)) || !Number.isFinite(Number(args.y))) {
        return { content: [{ type: "text", text: "[desktop_click error] Numeric x and y coordinates are required." }], isError: true };
      }
      try {
        const pt = mapDesktopFallbackPoint(args.x, args.y, args.scope, args.pid, args.window_id);
        const psArgs = ["-Action", "click", "-X", String(pt.x), "-Y", String(pt.y)];
        if (args.scope !== "desktop") {
          if (args.pid) psArgs.push("-TargetPid", String(args.pid));
          if (args.window_id) psArgs.push("-WindowId", String(args.window_id));
        }
        if (args.button) psArgs.push("-Button", args.button);
        if (args.count) psArgs.push("-Count", String(args.count));
        const res = await runWin32DesktopFallback(psArgs, 15000);
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[desktop_click error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 6. Type Unicode text
  server.tool(
    "desktop_type_text",
    "Type Unicode text into a window (optionally clicking x,y first) or foreground app.",
    TYPE_TEXT_SCHEMA,
    async (args) => {
      audit("desktop_type_text", { ...args, text: args.text.slice(0, 100) });
      if (!hasWin32()) return win32Unavailable("desktop_type_text");
      try {
        const psArgs = ["-Action", "type-text", "-TextB64", Buffer.from(String(args.text ?? ""), "utf8").toString("base64")];
        if (args.scope !== "desktop") {
          if (args.pid) psArgs.push("-TargetPid", String(args.pid));
          if (args.window_id) psArgs.push("-WindowId", String(args.window_id));
        }
        if (args.x !== undefined && args.y !== undefined) {
          const pt = mapDesktopFallbackPoint(args.x, args.y, args.scope, args.pid, args.window_id);
          psArgs.push("-HasPoint", "1", "-X", String(pt.x), "-Y", String(pt.y));
        }
        const res = await runWin32DesktopFallback(psArgs, 15000);
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[desktop_type_text error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 7. Press single key or hotkey chord
  server.tool(
    "desktop_hotkey",
    "Send a key or hotkey chord (e.g. ['return'], ['ctrl','c']).",
    HOTKEY_SCHEMA,
    async ({ keys, ...rest }) => {
      audit("desktop_hotkey", { keys, ...rest });
      if (!hasWin32()) return win32Unavailable("desktop_hotkey");
      try {
        const cleanKeys = keys.map(normalizeHotkeyToken).filter(Boolean);
        const psArgs = ["-Action", "hotkey", "-KeysB64", Buffer.from(JSON.stringify(cleanKeys), "utf8").toString("base64")];
        if (rest.scope !== "desktop") {
          if (rest.pid) psArgs.push("-TargetPid", String(rest.pid));
          if (rest.window_id) psArgs.push("-WindowId", String(rest.window_id));
        }
        const res = await runWin32DesktopFallback(psArgs, 10000);
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[desktop_hotkey error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 8. Scroll window or desktop
  server.tool(
    "desktop_scroll",
    "Scroll up/down/left/right in a window or at desktop coordinates.",
    SCROLL_SCHEMA,
    async (args) => {
      audit("desktop_scroll", args);
      if (!hasWin32()) return win32Unavailable("desktop_scroll");
      try {
        const psArgs = ["-Action", "scroll", "-Direction", args.direction, "-Amount", String(args.amount ?? 3), "-By", args.by || "line"];
        if (args.scope !== "desktop") {
          if (args.pid) psArgs.push("-TargetPid", String(args.pid));
          if (args.window_id) psArgs.push("-WindowId", String(args.window_id));
        }
        if (args.x !== undefined && args.y !== undefined) {
          const pt = mapDesktopFallbackPoint(args.x, args.y, args.scope, args.pid, args.window_id);
          psArgs.push("-HasPoint", "1", "-X", String(pt.x), "-Y", String(pt.y));
        }
        const res = await runWin32DesktopFallback(psArgs, 15000);
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[desktop_scroll error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 9. Read or write Windows clipboard
  server.tool(
    "desktop_clipboard",
    "Read or write Windows clipboard (text, image_path, or file_path).",
    CLIPBOARD_SCHEMA,
    async ({ action, include_text, text, image_path, file_path }) => {
      audit("desktop_clipboard", { action, include_text, len: text?.length || 0, hasImage: Boolean(image_path), hasFile: Boolean(file_path) });
      if (!hasWin32()) return win32Unavailable("desktop_clipboard");
      if (action === "read") {
        try {
          const psArgs = ["-Action", "clipboard-read", "-IncludeText", include_text === false ? "0" : "1"];
          const res = await runWin32DesktopFallback(psArgs, 10000);
          return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
        } catch (err) {
          return { content: [{ type: "text", text: `[desktop_clipboard error] ${err?.message || err}` }], isError: true };
        }
      }
      const provided = [
        typeof text === "string" ? "text" : null,
        image_path ? "image_path" : null,
        file_path ? "file_path" : null
      ].filter(Boolean);
      if (provided.length === 0) {
        return { content: [{ type: "text", text: "Provide one of text, image_path, or file_path when action='write'" }], isError: true };
      }
      if (provided.length > 1) {
        return { content: [{ type: "text", text: `Provide exactly one of text, image_path, or file_path (received: ${provided.join(", ")})` }], isError: true };
      }
      try {
        if (typeof text === "string") {
          const psArgs = ["-Action", "clipboard-write", "-TextB64", Buffer.from(text, "utf8").toString("base64")];
          const res = await runWin32DesktopFallback(psArgs, 10000);
          return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
        }
        if (image_path) {
          const resolved = resolvePathSafe(image_path);
          if (!fs.existsSync(resolved)) {
            return { content: [{ type: "text", text: `image_path not found: ${resolved}` }], isError: true };
          }
          const res = await runWin32DesktopFallback(["-Action", "clipboard-write", "-ImagePath", resolved], 10000);
          return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
        }
        const resolved = resolvePathSafe(file_path);
        if (!fs.existsSync(resolved)) {
          return { content: [{ type: "text", text: `file_path not found: ${resolved}` }], isError: true };
        }
        const res = await runWin32DesktopFallback(["-Action", "clipboard-write", "-FilePath", resolved], 10000);
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[desktop_clipboard error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 10. Drag-and-drop gesture
  server.tool(
    "desktop_drag",
    "Press-drag-release mouse gesture from (from_x,from_y) to (to_x,to_y).",
    DRAG_SCHEMA,
    async (args) => {
      audit("desktop_drag", args);
      if (!hasWin32()) return win32Unavailable("desktop_drag");
      try {
        const p0 = mapDesktopFallbackPoint(args.from_x, args.from_y, args.scope, args.pid, args.window_id);
        const p1 = mapDesktopFallbackPoint(args.to_x, args.to_y, args.scope, args.pid, args.window_id);
        const psArgs = [
          "-Action", "drag",
          "-X", String(p0.x),
          "-Y", String(p0.y),
          "-ToX", String(p1.x),
          "-ToY", String(p1.y),
          "-Button", args.button || "left",
          "-DurationMs", String(args.duration_ms ?? 500),
          "-Steps", String(args.steps ?? 20)
        ];
        if (args.scope !== "desktop") {
          if (args.pid) psArgs.push("-TargetPid", String(args.pid));
          if (args.window_id) psArgs.push("-WindowId", String(args.window_id));
        }
        const res = await runWin32DesktopFallback(psArgs, Math.max(15000, (args.duration_ms || 500) + 10000));
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[desktop_drag error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  // 11. Local WinRT OCR text-to-coordinate locator (ROI crop + 8x8 same-frame cache)
  server.tool(
    "desktop_ocr_find",
    "Local Windows OCR (ZH+EN) returning text bounding boxes and (cx,cy), with optional ROI crop, 8x8 frame cache, and click=true.",
    OCR_FIND_SCHEMA,
    async ({ query, pid, window_id, crop, click, matchIndex, imagePath }) => {
      audit("desktop_ocr_find", { query, pid, window_id, hasCrop: Boolean(crop), click, matchIndex, hasImagePath: Boolean(imagePath) });
      if (!IS_WIN) {
        if (!imagePath) {
          return {
            content: [{ type: "text", text: `[desktop_ocr_find] Live screen capture OCR uses Windows WinRT OCR and requires Windows 10/11. On ${process.platform}, pass imagePath to run offline Apple Vision / Tesseract OCR.` }],
            isError: true
          };
        }
        try {
          const resolvedImg = resolveScreenshotOrPathSafe(imagePath);
          let text = "";
          let engine = "tesseract";
          if (process.platform === "darwin") {
            const swiftCode = `import Foundation\nimport Vision\nimport AppKit\nguard let img = NSImage(contentsOfFile: CommandLine.arguments[1]), let cg = img.cgImage(forProposedRect: nil, context: nil, hints: nil) else { exit(2) }\nlet req = VNRecognizeTextRequest()\nreq.recognitionLevel = .accurate\ntry VNImageRequestHandler(cgImage: cg).perform([req])\nfor obs in req.results ?? [] { if let top = obs.topCandidates(1).first { print(top.string) } }`;
            try {
              const res = await execFileAsync("swift", ["-e", swiftCode, resolvedImg], { timeout: 25000 });
              text = res.stdout || "";
              engine = "apple-vision";
            } catch {
              const res = await execFileAsync("tesseract", [resolvedImg, "stdout"], { timeout: 20000 });
              text = res.stdout || "";
            }
          } else {
            const res = await execFileAsync("tesseract", [resolvedImg, "stdout"], { timeout: 20000 });
            text = res.stdout || "";
          }
          const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          const qTerms = String(query || "").split("|").map((s) => s.trim().toLowerCase()).filter(Boolean);
          const matches = qTerms.length ? lines.filter((l) => qTerms.some((t) => l.toLowerCase().includes(t))).map((l) => ({ text: l })) : [];
          return { content: [{ type: "text", text: JSON.stringify({ ok: true, engine, lineCount: lines.length, lines, matches }, null, 2) }] };
        } catch (err) {
          return { content: [{ type: "text", text: `[desktop_ocr_find offline OCR error] ${err?.message || err}` }], isError: true };
        }
      }

      if (typeof runWin32WorkerAction !== "function" && !hasWin32()) {
        return win32Unavailable("desktop_ocr_find");
      }

      try {
        const resolvedImgPath = imagePath ? resolveScreenshotOrPathSafe(imagePath) : "";
        const normCrop = normalizeOcrCrop(crop);
        let parsed = null;
        if (typeof runWin32WorkerAction === "function") {
          parsed = await runWin32WorkerAction({
            Action: "ocr",
            ...(pid ? { TargetPid: Number(pid) } : {}),
            ...(window_id ? { WindowId: Number(window_id) } : {}),
            ...(resolvedImgPath ? { ImagePath: resolvedImgPath } : {}),
            ...(normCrop ? { Crop: normCrop } : {}),
            Query: query || ""
          }, 20000);
        } else {
          const psArgs = ["-Action", "ocr", "-Query", query || ""];
          if (resolvedImgPath) {
            psArgs.push("-ImagePath", resolvedImgPath);
          } else {
            if (pid) psArgs.push("-TargetPid", String(pid));
            if (window_id) psArgs.push("-WindowId", String(window_id));
          }
          if (normCrop) {
            psArgs.push("-Crop", `${normCrop.x},${normCrop.y},${normCrop.w},${normCrop.h}`);
          }
          parsed = await runWin32DesktopFallback(psArgs, 20000);
        }

        if (!parsed || typeof parsed !== "object") {
          throw new Error("Win32 OCR returned empty result");
        }

        const captureOrigin = {
          originX: Number.isFinite(Number(parsed.originX)) ? Number(parsed.originX) : 0,
          originY: Number.isFinite(Number(parsed.originY)) ? Number(parsed.originY) : 0
        };
        if (!resolvedImgPath) {
          recordFullResCaptureScale(pid, window_id, captureOrigin.originX, captureOrigin.originY);
        }

        let clicked = null;
        let clickSkippedReason = null;
        if (click && imagePath) {
          clickSkippedReason = "Auto-click is disabled when imagePath is provided (static images may be scaled or stale; omit imagePath to OCR and click the live screen).";
        } else if (click && !imagePath && Array.isArray(parsed.matches) && parsed.matches[matchIndex]) {
          const m = parsed.matches[matchIndex];
          const clickX = (!pid && !window_id) ? (m.cx + captureOrigin.originX) : m.cx;
          const clickY = (!pid && !window_id) ? (m.cy + captureOrigin.originY) : m.cy;
          const clickRes = await clickWithFallback({ pid, window_id, x: clickX, y: clickY });
          clicked = {
            target: m,
            isError: Boolean(clickRes.isError),
            result: clickRes.content?.map((c) => c.text).filter(Boolean).join(" ") || "ok"
          };
        }
        return {
          content: [{ type: "text", text: JSON.stringify({ ...parsed, clicked, ...(clickSkippedReason ? { clickSkippedReason } : {}) }, null, 2) }]
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `[desktop_ocr_find error] ${err?.message || err}` }],
          isError: true
        };
      }
    }
  );

  // 12. Local pixel template matching (Win32 Worker Parallel.For C# NCC)
  server.tool(
    "desktop_find_image",
    "Locate a template PNG/JPG in a window or desktop via local C# NCC matching, optionally clicking (cx,cy).",
    FIND_IMAGE_SCHEMA,
    async ({ templatePath, pid, window_id, threshold, scales, click }) => {
      if (!IS_WIN) {
        audit("desktop_find_image", { templatePath, pid, window_id, threshold, scales, click, unsupportedPlatform: process.platform });
        return {
          content: [{ type: "text", text: `[desktop_find_image] Local .NET C# template matching uses Windows System.Drawing / PowerShell and requires Windows 10/11. Not supported on ${process.platform}.` }],
          isError: true
        };
      }
      const resolvedTemplate = resolveScreenshotOrPathSafe(templatePath);
      audit("desktop_find_image", { templatePath: resolvedTemplate, pid, window_id, threshold, scales, click });
      if (!fs.existsSync(resolvedTemplate)) {
        return { content: [{ type: "text", text: `Template image not found: ${resolvedTemplate}` }], isError: true };
      }
      if (typeof runWin32WorkerAction !== "function" && !hasWin32()) {
        return win32Unavailable("desktop_find_image");
      }

      try {
        let parsed = null;
        if (typeof runWin32WorkerAction === "function") {
          parsed = await runWin32WorkerAction({
            Action: "template-match",
            ...(pid ? { TargetPid: Number(pid) } : {}),
            ...(window_id ? { WindowId: Number(window_id) } : {}),
            TemplatePath: resolvedTemplate,
            Threshold: Number(threshold),
            Scales: String(scales)
          }, 25000);
        } else {
          const psArgs = [
            "-Action", "template-match",
            "-TemplatePath", resolvedTemplate,
            "-Threshold", String(threshold),
            "-Scales", String(scales)
          ];
          if (pid) psArgs.push("-TargetPid", String(pid));
          if (window_id) psArgs.push("-WindowId", String(window_id));
          parsed = await runWin32DesktopFallback(psArgs, 25000);
        }

        if (!parsed || typeof parsed !== "object") {
          throw new Error("Win32 template-match returned empty result");
        }

        const captureOrigin = {
          originX: Number.isFinite(Number(parsed.originX)) ? Number(parsed.originX) : 0,
          originY: Number.isFinite(Number(parsed.originY)) ? Number(parsed.originY) : 0
        };
        recordFullResCaptureScale(pid, window_id, captureOrigin.originX, captureOrigin.originY);

        let clicked = null;
        if (click && parsed.found) {
          const clickX = (!pid && !window_id) ? (parsed.cx + captureOrigin.originX) : parsed.cx;
          const clickY = (!pid && !window_id) ? (parsed.cy + captureOrigin.originY) : parsed.cy;
          const clickRes = await clickWithFallback({ pid, window_id, x: clickX, y: clickY });
          clicked = {
            x: clickX,
            y: clickY,
            isError: Boolean(clickRes.isError),
            result: clickRes.content?.map((c) => c.text).filter(Boolean).join(" ") || "ok"
          };
        }
        return {
          content: [{ type: "text", text: JSON.stringify({ ...parsed, clicked }, null, 2) }]
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `[desktop_find_image error] ${err?.message || err}` }],
          isError: true
        };
      }
    }
  );

  // 13. Local Vision Inspect via Gemini Flash Vision API
  server.tool(
    "vision_inspect",
    "Analyze a local image or live window/desktop screenshot via Gemini Flash Vision API, returning text and real pixelCoords.",
    VISION_INSPECT_SCHEMA,
    async ({ prompt, imagePath, pid, window_id, model, maxDimension, crop, click }) => {
      audit("vision_inspect", { imagePath, pid, window_id, model, crop, click, prompt: prompt.slice(0, 120) });
      let tmpPng = null;
      let captureOrigin = { originX: 0, originY: 0 };
      try {
        let targetImg;
        if (imagePath) {
          targetImg = resolveScreenshotOrPathSafe(imagePath);
        } else {
          const cap = normalizeCaptureResult(await captureToTempPng({ pid, window_id }));
          tmpPng = cap.file;
          targetImg = cap.file;
          captureOrigin = { originX: cap.originX, originY: cap.originY };
          recordFullResCaptureScale(pid, window_id, cap.originX, cap.originY);
        }
        const normCrop = normalizeCropObj(crop);
        const visionCrop = normCrop ? { x: normCrop.x, y: normCrop.y, width: normCrop.w, height: normCrop.h } : null;
        const res = await visionInspectGemini({
          imagePath: targetImg,
          prompt,
          tmpDir: TMP_CAPTURES_DIR,
          model,
          maxDimension,
          crop: visionCrop,
          apiKey: config.visionGeminiApiKey || process.env.VISION_GEMINI_API_KEY || config.geminiApiKey || process.env.GEMINI_API_KEY,
          proxyUrl: config.visionProxyUrl || "",
          fallbackUrl: config.visionFallbackUrl || "",
          fallbackModels: config.visionFallbackModels,
          runWin32WorkerAction: typeof runWin32WorkerAction === "function" ? runWin32WorkerAction : null,
          runWin32DesktopFallback: (hasWin32() && typeof runWin32DesktopFallback === "function")
            ? runWin32DesktopFallback
            : null
        });
        const allMatches = extractNormalizedCoords(res.answer);
        let pixelCoords = null;
        let allPixelCoords;
        const coordW = Number(res.cropApplied?.width || res.originalSize?.width || 0);
        const coordH = Number(res.cropApplied?.height || res.originalSize?.height || 0);
        if (allMatches.length > 0 && coordW > 0 && coordH > 0) {
          const w = Math.max(1, coordW);
          const h = Math.max(1, coordH);
          const ox = res.cropApplied ? Number(res.cropApplied.x) : 0;
          const oy = res.cropApplied ? Number(res.cropApplied.y) : 0;
          const toPixel = (nx, ny) => ({
            x: ox + Math.max(0, Math.min(w - 1, Math.round((Number(nx) * w) / 1000))),
            y: oy + Math.max(0, Math.min(h - 1, Math.round((Number(ny) * h) / 1000)))
          });
          const converted = allMatches.map((m) => ({
            normalized: { x: m.x, y: m.y },
            ...toPixel(m.x, m.y)
          }));
          pixelCoords = { x: converted[0].x, y: converted[0].y };
          if (converted.length > 1) {
            allPixelCoords = converted;
          }
        }
        let clicked = null;
        let clickSkippedReason = null;
        if (click && imagePath) {
          clickSkippedReason = "Auto-click is disabled when imagePath is provided (static images may be scaled or stale; omit imagePath to inspect and click the live screen).";
        } else if (click && !imagePath && pixelCoords) {
          const clickX = (!pid && !window_id) ? (pixelCoords.x + captureOrigin.originX) : pixelCoords.x;
          const clickY = (!pid && !window_id) ? (pixelCoords.y + captureOrigin.originY) : pixelCoords.y;
          const clickRes = await clickWithFallback({ pid, window_id, x: clickX, y: clickY });
          clicked = {
            x: clickX,
            y: clickY,
            isError: Boolean(clickRes.isError),
            result: clickRes.content?.map((c) => c.text).filter(Boolean).join(" ") || "ok"
          };
        }
        const out = { ...res, pixelCoords, ...(allPixelCoords ? { allPixelCoords } : {}), clicked, ...(clickSkippedReason ? { clickSkippedReason } : {}) };
        return { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[vision_inspect error] ${err?.message || err}` }], isError: true };
      } finally {
        if (tmpPng) {
          try { fs.rmSync(tmpPng, { force: true }); } catch {}
        }
      }
    }
  );

  server.tool(
    "desktop_ui_tree",
    "Inspect a Windows application's native UIA3 accessibility control tree (via FlaUI) returning element names, automationIds, controlTypes, supported patterns, and screen bounds without screenshots.",
    {
      pid: z.number().int().positive().optional().describe("Target process PID"),
      window_id: z.number().int().positive().optional().describe("Target window HWND"),
      maxDepth: z.number().int().min(1).max(10).default(5).describe("Maximum tree traversal depth"),
      maxNodes: z.number().int().min(1).max(300).default(120).describe("Maximum returned elements"),
      filterText: z.string().optional().describe("Case-insensitive substring filter on name or automationId"),
      controlType: z.string().optional().describe("Filter by UIA3 controlType (e.g. Button, Edit, MenuItem, TabItem)"),
      includeOffscreen: z.boolean().default(false).describe("Include offscreen elements")
    },
    async ({ pid, window_id, maxDepth, maxNodes, filterText, controlType, includeOffscreen }) => {
      audit("desktop_ui_tree", { pid, window_id, maxDepth, maxNodes, filterText, controlType });
      if (typeof runWin32WorkerAction !== "function") {
        return { content: [{ type: "text", text: "[desktop_ui_tree error] Native Win32 worker is unavailable." }], isError: true };
      }
      try {
        const res = await runWin32WorkerAction({
          Action: "ui-tree",
          TargetPid: pid || 0,
          WindowId: window_id || 0,
          MaxDepth: maxDepth,
          MaxNodes: maxNodes,
          FilterText: filterText || "",
          ControlType: controlType || "",
          IncludeOffscreen: Boolean(includeOffscreen)
        }, 20000);
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[desktop_ui_tree error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  server.tool(
    "desktop_ui_invoke",
    "Locate and act on a Windows UIA3 control (invoke, toggle, select, set_value, focus, expand/collapse) via FlaUI, with optional Skydive-style pre-action highlight box and Double-Esc emergency stop guard.",
    {
      pid: z.number().int().positive().optional().describe("Target process PID"),
      window_id: z.number().int().positive().optional().describe("Target window HWND"),
      automationId: z.string().optional().describe("Exact AutomationId (case-insensitive)"),
      name: z.string().optional().describe("Substring match on element Name"),
      controlType: z.string().optional().describe("ControlType filter (e.g. Button, Edit, CheckBox)"),
      index: z.number().int().min(0).default(0).describe("0-based match index when multiple elements match"),
      operation: z.enum(["invoke", "set_value", "focus", "expand", "collapse", "expand_collapse"]).default("invoke"),
      value: z.string().optional().describe("Text value for operation='set_value'"),
      highlightBefore: z.boolean().default(true).describe("Briefly draw a click-through highlight box before acting")
    },
    async ({ pid, window_id, automationId, name, controlType, index, operation, value, highlightBefore }) => {
      audit("desktop_ui_invoke", { pid, window_id, automationId, name, controlType, index, operation });
      if (typeof runWin32WorkerAction !== "function") {
        return { content: [{ type: "text", text: "[desktop_ui_invoke error] Native Win32 worker is unavailable." }], isError: true };
      }
      try {
        const res = await runWin32WorkerAction({
          Action: "ui-invoke",
          TargetPid: pid || 0,
          WindowId: window_id || 0,
          AutomationId: automationId || "",
          Name: name || "",
          ControlType: controlType || "",
          Index: index,
          Operation: operation,
          Value: value || "",
          HighlightBefore: Boolean(highlightBefore)
        }, 20000);
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }], ...(res?.ok === false ? { isError: true } : {}) };
      } catch (err) {
        return { content: [{ type: "text", text: `[desktop_ui_invoke error] ${err?.message || err}` }], isError: true };
      }
    }
  );

  server.tool(
    "desktop_annotate",
    "Skydive-style click-through transparent desktop overlay & Double-Esc emergency stop controller: draw boxes, circles, arrows, or labels over any app without stealing focus, clear annotations, or check/reset Double-Esc emergency stop.",
    {
      action: z.enum(["draw", "clear", "stop_status", "reset_stop", "trigger_stop"]).default("draw"),
      items: z.array(z.object({
        kind: z.enum(["box", "circle", "arrow", "label"]).default("box"),
        x: z.number().int(),
        y: z.number().int(),
        w: z.number().int().positive().optional(),
        h: z.number().int().positive().optional(),
        x2: z.number().int().optional(),
        y2: z.number().int().optional(),
        label: z.string().max(160).optional(),
        color: z.string().max(24).optional()
      })).max(20).optional().describe("Overlay shapes to draw when action='draw'"),
      durationMs: z.number().int().min(0).max(60000).default(4000).describe("Auto-dismiss duration in ms (0 = keep until cleared)"),
      clearExisting: z.boolean().default(true).describe("Clear previous annotations before drawing")
    },
    async ({ action, items, durationMs, clearExisting }) => {
      audit("desktop_annotate", { action, count: items?.length || 0, durationMs });
      if (typeof runWin32WorkerAction !== "function") {
        return { content: [{ type: "text", text: "[desktop_annotate error] Native Win32 worker is unavailable." }], isError: true };
      }
      try {
        let res;
        if (action === "clear") {
          res = await runWin32WorkerAction({ Action: "annotate", ClearOnly: true }, 10000);
        } else if (action === "stop_status") {
          res = await runWin32WorkerAction({ Action: "emergency-stop-status" }, 10000);
        } else if (action === "reset_stop") {
          res = await runWin32WorkerAction({ Action: "emergency-stop-reset" }, 10000);
        } else if (action === "trigger_stop") {
          res = await runWin32WorkerAction({ Action: "emergency-stop-trigger" }, 10000);
        } else {
          res = await runWin32WorkerAction({
            Action: "annotate",
            Items: (items || []).map((it) => ({
              Kind: it.kind || "box",
              X: it.x,
              Y: it.y,
              W: it.w ?? 80,
              H: it.h ?? 36,
              X2: it.x2 ?? 0,
              Y2: it.y2 ?? 0,
              Label: it.label || "",
              ColorHex: it.color || "#00E5FF"
            })),
            DurationMs: durationMs,
            ClearExisting: Boolean(clearExisting)
          }, 10000);
        }
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[desktop_annotate error] ${err?.message || err}` }], isError: true };
      }
    }
  );
}
