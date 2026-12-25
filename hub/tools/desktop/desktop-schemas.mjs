import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { z } from "zod";

export const lastWin32DesktopScales = new Map();
export const lastWin32WindowScales = new Map();
export const lastWin32CaptureHashes = new Map();

export function setBoundedMap(map, key, val, limit = 128) {
  if (map.has(key)) map.delete(key);
  while (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, val);
}

export function normalizeHotkeyToken(raw) {
  const s = String(raw ?? "");
  if (s === " ") return "space";
  return s.trim();
}

export function sanitizeClientTag(clientId) {
  const cleaned = String(clientId || "local").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24);
  return cleaned || "local";
}

export function pruneClientDesktopCaptures(dir, clientTag, keep = 20) {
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

export function normalizeCaptureResult(cap) {
  if (cap && typeof cap === "object" && typeof cap.file === "string") {
    return {
      file: cap.file,
      originX: Number.isFinite(Number(cap.originX)) ? Number(cap.originX) : 0,
      originY: Number.isFinite(Number(cap.originY)) ? Number(cap.originY) : 0
    };
  }
  return { file: String(cap || ""), originX: 0, originY: 0 };
}

export function extractNormalizedCoords(text) {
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

export function normalizeCropObj(crop) {
  if (!crop || typeof crop !== "object") return null;
  const w = Number(crop.w ?? crop.width);
  const h = Number(crop.h ?? crop.height);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < 1 || h < 1) return null;
  const x = Number.isFinite(Number(crop.x)) ? Math.max(0, Math.round(Number(crop.x))) : 0;
  const y = Number.isFinite(Number(crop.y)) ? Math.max(0, Math.round(Number(crop.y))) : 0;
  return { x, y, w: Math.round(w), h: Math.round(h) };
}

export function normalizeOcrCrop(crop) {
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
export const CROP_SCHEMA = z.object({
  x: z.number().min(0),
  y: z.number().min(0),
  w: z.number().min(1).optional(),
  h: z.number().min(1).optional(),
  width: z.number().min(1).optional(),
  height: z.number().min(1).optional()
}).optional().describe("ROI crop {x,y,w,h} in px");

export const OCR_CROP_SCHEMA = z.object({
  x: z.number().min(0),
  y: z.number().min(0),
  w: z.number().positive().optional(),
  h: z.number().positive().optional(),
  width: z.number().positive().optional(),
  height: z.number().positive().optional()
}).optional().describe("ROI crop {x,y,w,h} in px (>1) or normalized 0..1 ratios");

export const LIST_WINDOWS_SCHEMA = {
  app: z.string().optional().describe("App/title substring filter"),
  pid: z.number().int().optional().describe("Process ID filter"),
  on_screen_only: z.boolean().optional().default(true)
};

export const GET_WINDOW_STATE_SCHEMA = {
  pid: z.number().int(),
  window_id: z.number().int().describe("HWND from desktop_list_windows"),
  include_screenshot: z.boolean().optional().default(false),
  max_image_dimension: z.number().int().min(0).max(2560).optional().default(1280),
  format: z.enum(["jpeg", "png"]).optional().default("jpeg"),
  quality: z.number().int().min(20).max(98).optional().default(78),
  crop: CROP_SCHEMA,
  skipIfUnchanged: z.boolean().optional().default(false).describe("Skip encoding if 8x8 frame hash unchanged")
};

export const GET_DESKTOP_STATE_SCHEMA = {
  max_image_dimension: z.number().int().min(0).max(2560).optional().default(1280),
  format: z.enum(["jpeg", "png"]).optional().default("jpeg"),
  quality: z.number().int().min(20).max(98).optional().default(78),
  crop: CROP_SCHEMA,
  skipIfUnchanged: z.boolean().optional().default(false).describe("Skip encoding if 8x8 frame hash unchanged")
};

export const BRING_TO_FRONT_SCHEMA = {
  pid: z.number().int(),
  window_id: z.number().int().optional()
};

export const CLICK_SCHEMA = {
  x: z.number(),
  y: z.number(),
  pid: z.number().int().optional(),
  window_id: z.number().int().optional(),
  scope: z.enum(["window", "desktop"]).optional(),
  button: z.enum(["left", "right", "middle"]).optional().default("left"),
  count: z.number().int().min(1).max(3).optional().default(1)
};

export const TYPE_TEXT_SCHEMA = {
  text: z.string(),
  pid: z.number().int().optional(),
  window_id: z.number().int().optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  scope: z.enum(["window", "desktop"]).optional()
};

export const HOTKEY_SCHEMA = {
  keys: z.array(z.string()).min(1).describe("e.g. ['return'] or ['ctrl','c']"),
  pid: z.number().int().optional(),
  window_id: z.number().int().optional(),
  scope: z.enum(["window", "desktop"]).optional()
};

export const SCROLL_SCHEMA = {
  direction: z.enum(["up", "down", "left", "right"]),
  amount: z.number().int().min(1).max(50).optional().default(3),
  by: z.enum(["line", "page"]).optional().default("line"),
  pid: z.number().int().optional(),
  window_id: z.number().int().optional(),
  x: z.number().optional(),
  y: z.number().optional(),
  scope: z.enum(["window", "desktop"]).optional()
};

export const CLIPBOARD_SCHEMA = {
  action: z.enum(["read", "write"]),
  include_text: z.boolean().optional().default(true),
  text: z.string().optional(),
  image_path: z.string().optional(),
  file_path: z.string().optional()
};

export const DRAG_SCHEMA = {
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

export const OCR_FIND_SCHEMA = {
  query: z.string().optional().default("").describe("Substring or 'a|b' OR filter; omit to list all lines"),
  pid: z.number().int().optional(),
  window_id: z.number().int().optional(),
  crop: OCR_CROP_SCHEMA,
  click: z.boolean().optional().default(false).describe("Click match[matchIndex] (live capture only)"),
  matchIndex: z.number().int().min(0).optional().default(0),
  imagePath: z.string().optional().describe("Local image file to OCR directly")
};

export const FIND_IMAGE_SCHEMA = {
  templatePath: z.string().describe("Local template PNG/JPG path"),
  pid: z.number().int().optional(),
  window_id: z.number().int().optional(),
  threshold: z.number().min(0.1).max(1.0).optional().default(0.8),
  scales: z.string().optional().default("1.0").describe("Comma-separated scale factors"),
  click: z.boolean().optional().default(false)
};

export const VISION_INSPECT_SCHEMA = {
  prompt: z.string(),
  imagePath: z.string().optional().describe("Local image path; omit for live capture"),
  pid: z.number().int().optional(),
  window_id: z.number().int().optional(),
  model: z.string().optional().default("gemini-3.5-flash-lite"),
  maxDimension: z.number().int().min(256).max(2048).optional().default(1280),
  crop: CROP_SCHEMA,
  click: z.boolean().optional().default(false).describe("Auto-click converted pixelCoords (live capture only)")
};

