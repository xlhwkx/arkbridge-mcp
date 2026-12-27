// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { z } from "zod";
import { runVisualUiGrounding } from "../lib/ui-grounding.mjs";
import { distillDesktopOcrResult, tryResolveSafeReadOnlyDiagnosticPath } from "../lib/aci-enhancer.mjs";
import {
  lastWin32DesktopScales,
  lastWin32WindowScales,
  lastWin32CaptureHashes,
  setBoundedMap,
  normalizeHotkeyToken,
  sanitizeClientTag,
  pruneClientDesktopCaptures,
  normalizeCaptureResult,
  extractNormalizedCoords,
  normalizeCropObj,
  normalizeOcrCrop,
  LIST_WINDOWS_SCHEMA,
  GET_WINDOW_STATE_SCHEMA,
  GET_DESKTOP_STATE_SCHEMA,
  BRING_TO_FRONT_SCHEMA,
  CLICK_SCHEMA,
  TYPE_TEXT_SCHEMA,
  HOTKEY_SCHEMA,
  SCROLL_SCHEMA,
  CLIPBOARD_SCHEMA,
  DRAG_SCHEMA,
  OCR_FIND_SCHEMA,
  FIND_IMAGE_SCHEMA,
  VISION_INSPECT_SCHEMA
} from "./desktop/desktop-schemas.mjs";

function jsonContent(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

function errorContent(message) {
  return { isError: true, content: [{ type: "text", text: String(message || "Desktop automation error") }] };
}

function parseOptionalInt(val) {
  if (val === undefined || val === null || val === "") return undefined;
  const n = Number(val);
  return Number.isFinite(n) ? Math.trunc(n) : undefined;
}

export function registerDesktopTools(server, ctx) {
  const {
    IS_WIN = process.platform === "win32",
    DATA_DIR,
    TMP_CAPTURES_DIR,
    requestClientId = "local",
    audit = () => {},
    getConfig = () => ({}),
    resolvePathSafe = (p) => path.resolve(p),
    canUseWin32DesktopFallback = () => IS_WIN,
    runWin32DesktopFallback,
    runWin32WorkerAction,
    captureToTempPng,
    visionInspectGemini
  } = ctx;

  const clientTag = sanitizeClientTag(requestClientId);

  function assertDesktopAvailable() {
    if (!IS_WIN || !canUseWin32DesktopFallback()) {
      throw new Error("Windows desktop automation requires a Windows host with win32-fast-worker enabled.");
    }
  }

  async function dispatchWorker(action, fields = {}, psArgs = null) {
    assertDesktopAvailable();
    if (typeof runWin32WorkerAction === "function") {
      return await runWin32WorkerAction({ Action: action, ...fields });
    }
    if (typeof runWin32DesktopFallback === "function") {
      const args = psArgs || ["-Action", action];
      if (!psArgs) {
        for (const [k, v] of Object.entries(fields)) {
          if (v !== undefined && v !== null && v !== "") {
            args.push(`-${k}`, typeof v === "object" ? JSON.stringify(v) : String(v));
          }
        }
      }
      return await runWin32DesktopFallback(args);
    }
    throw new Error("No Win32 desktop worker dispatcher configured.");
  }

  async function resolveTargetByTitle(titleContains) {
    if (!titleContains) return {};
    const listed = await dispatchWorker("list-windows", { App: titleContains, OnScreenOnly: 1 }, [
      "-Action", "list-windows", "-App", String(titleContains), "-OnScreenOnly", "1"
    ]);
    const wins = Array.isArray(listed?.windows) ? listed.windows : [];
    if (wins.length === 0) return {};
    const first = wins[0];
    return {
      pid: parseOptionalInt(first.pid),
      window_id: parseOptionalInt(first.windowId ?? first.window_id ?? first.hwnd)
    };
  }

  function recordCaptureScale({ windowId, pid, isDesktop = false, meta }) {
    const scaleX = Number(meta?.scaleX) > 0 ? Number(meta.scaleX) : 1;
    const scaleY = Number(meta?.scaleY) > 0 ? Number(meta.scaleY) : 1;
    const originX = Number.isFinite(Number(meta?.originX)) ? Number(meta.originX) : 0;
    const originY = Number.isFinite(Number(meta?.originY)) ? Number(meta.originY) : 0;
    const entry = { scaleX, scaleY, originX, originY, at: Date.now() };

    if (isDesktop) {
      setBoundedMap(lastWin32DesktopScales, clientTag, entry);
      return;
    }
    if (windowId !== undefined) {
      setBoundedMap(lastWin32WindowScales, `${clientTag}:win:${windowId}`, entry);
    }
    if (pid !== undefined) {
      setBoundedMap(lastWin32WindowScales, `${clientTag}:pid:${pid}`, entry);
    }
  }

  function resolveCoordScale({ windowId, pid, scope }) {
    if (scope === "desktop") {
      return lastWin32DesktopScales.get(clientTag) || { scaleX: 1, scaleY: 1, originX: 0, originY: 0 };
    }
    if (windowId !== undefined) {
      const byWin = lastWin32WindowScales.get(`${clientTag}:win:${windowId}`);
      if (byWin) return byWin;
    }
    if (pid !== undefined) {
      const byPid = lastWin32WindowScales.get(`${clientTag}:pid:${pid}`);
      if (byPid) return byPid;
    }
    if (!scope) {
      return lastWin32DesktopScales.get(clientTag) || { scaleX: 1, scaleY: 1, originX: 0, originY: 0 };
    }
    return { scaleX: 1, scaleY: 1, originX: 0, originY: 0 };
  }

  function scalePoint(x, y, scaleInfo) {
    const sx = Number(scaleInfo?.scaleX) > 0 ? Number(scaleInfo.scaleX) : 1;
    const sy = Number(scaleInfo?.scaleY) > 0 ? Number(scaleInfo.scaleY) : 1;
    return {
      x: Math.round(Number(x) * sx),
      y: Math.round(Number(y) * sy)
    };
  }

  // 1. desktop_list_windows
  server.tool(
    "desktop_list_windows",
    "List visible Windows desktop windows with HWND (window_id), PID, process name, title, and bounds.",
    {
      ...LIST_WINDOWS_SCHEMA,
      title_contains: z.string().optional()
    },
    async (args) => {
      const appFilter = args.app || args.title_contains || "";
      const psArgs = ["-Action", "list-windows", "-OnScreenOnly", args.on_screen_only === false ? "0" : "1"];
      if (appFilter) psArgs.push("-App", appFilter);
      if (args.pid) psArgs.push("-TargetPid", String(args.pid));
      const res = await dispatchWorker("list-windows", {
        App: appFilter,
        TargetPid: args.pid,
        OnScreenOnly: args.on_screen_only === false ? 0 : 1
      }, psArgs);
      return jsonContent(res);
    }
  );

  // 2. desktop_get_window_state
  server.tool(
    "desktop_get_window_state",
    "Inspect a specific window's bounds and optionally capture a DPI-aware downscaled screenshot.",
    {
      pid: GET_WINDOW_STATE_SCHEMA.pid.optional(),
      window_id: z.union([z.number().int(), z.string()]).optional(),
      title_contains: z.string().optional(),
      include_screenshot: GET_WINDOW_STATE_SCHEMA.include_screenshot,
      max_image_dimension: GET_WINDOW_STATE_SCHEMA.max_image_dimension,
      format: GET_WINDOW_STATE_SCHEMA.format,
      quality: GET_WINDOW_STATE_SCHEMA.quality,
      crop: GET_WINDOW_STATE_SCHEMA.crop,
      roi: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).optional(),
      skipIfUnchanged: GET_WINDOW_STATE_SCHEMA.skipIfUnchanged
    },
    async (args) => {
      let winId = parseOptionalInt(args.window_id);
      let pid = parseOptionalInt(args.pid);
      if (winId === undefined && pid === undefined && args.title_contains) {
        const resolved = await resolveTargetByTitle(args.title_contains);
        winId = resolved.window_id;
        pid = resolved.pid;
      }

      if (!args.include_screenshot) {
        const psArgs = ["-Action", "window-rect"];
        if (pid !== undefined) psArgs.push("-TargetPid", String(pid));
        if (winId !== undefined) psArgs.push("-WindowId", String(winId));
        const rect = await dispatchWorker("window-rect", { TargetPid: pid, WindowId: winId }, psArgs);
        return jsonContent(rect);
      }

      fs.mkdirSync(TMP_CAPTURES_DIR, { recursive: true });
      const ext = args.format === "png" ? "png" : "jpg";
      const outFile = path.join(
        TMP_CAPTURES_DIR,
        `desktop_${clientTag}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.${ext}`
      );
      const crop = normalizeCropObj(args.crop || args.roi);
      const psArgs = [
        "-Action", "capture",
        "-OutPath", outFile,
        "-MaxDimension", String(args.max_image_dimension ?? 1280),
        "-Format", args.format || "jpeg",
        "-Quality", String(args.quality ?? 78)
      ];
      if (pid !== undefined) psArgs.push("-TargetPid", String(pid));
      if (winId !== undefined) psArgs.push("-WindowId", String(winId));
      if (crop) {
        psArgs.push("-CropX", String(crop.x), "-CropY", String(crop.y), "-CropW", String(crop.w), "-CropH", String(crop.h));
      }

      const capMeta = await dispatchWorker("capture", {
        OutPath: outFile,
        TargetPid: pid,
        WindowId: winId,
        MaxDimension: args.max_image_dimension ?? 1280,
        Format: args.format || "jpeg",
        Quality: args.quality ?? 78,
        ...(crop ? { CropX: crop.x, CropY: crop.y, CropW: crop.w, CropH: crop.h } : {})
      }, psArgs);

      recordCaptureScale({ windowId: winId, pid, isDesktop: false, meta: capMeta });
      pruneClientDesktopCaptures(TMP_CAPTURES_DIR, clientTag, 20);

      if (args.skipIfUnchanged && capMeta?.frameHash) {
        const hashKey = `${clientTag}:win:${winId ?? pid ?? "active"}`;
        const prev = lastWin32CaptureHashes.get(hashKey);
        setBoundedMap(lastWin32CaptureHashes, hashKey, capMeta.frameHash);
        if (prev === capMeta.frameHash) {
          return jsonContent({ ...capMeta, unchanged: true });
        }
      }

      const content = [{ type: "text", text: JSON.stringify(capMeta, null, 2) }];
      if (fs.existsSync(outFile)) {
        const b64 = fs.readFileSync(outFile).toString("base64");
        content.push({
          type: "image",
          data: b64,
          mimeType: ext === "png" ? "image/png" : "image/jpeg"
        });
      }
      return { content };
    }
  );

  // 3. desktop_get_desktop_state
  server.tool(
    "desktop_get_desktop_state",
    "Capture the full Windows desktop screenshot with DPI scale tracking.",
    {
      ...GET_DESKTOP_STATE_SCHEMA,
      roi: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).optional()
    },
    async (args) => {
      fs.mkdirSync(TMP_CAPTURES_DIR, { recursive: true });
      const ext = args.format === "png" ? "png" : "jpg";
      const outFile = path.join(
        TMP_CAPTURES_DIR,
        `desktop_${clientTag}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.${ext}`
      );
      const crop = normalizeCropObj(args.crop || args.roi);
      const psArgs = [
        "-Action", "capture",
        "-OutPath", outFile,
        "-MaxDimension", String(args.max_image_dimension ?? 1280),
        "-Format", args.format || "jpeg",
        "-Quality", String(args.quality ?? 78)
      ];
      if (crop) {
        psArgs.push("-CropX", String(crop.x), "-CropY", String(crop.y), "-CropW", String(crop.w), "-CropH", String(crop.h));
      }
      const capMeta = await dispatchWorker("capture", {
        OutPath: outFile,
        MaxDimension: args.max_image_dimension ?? 1280,
        Format: args.format || "jpeg",
        Quality: args.quality ?? 78,
        ...(crop ? { CropX: crop.x, CropY: crop.y, CropW: crop.w, CropH: crop.h } : {})
      }, psArgs);

      recordCaptureScale({ isDesktop: true, meta: capMeta });
      pruneClientDesktopCaptures(TMP_CAPTURES_DIR, clientTag, 20);

      const content = [{ type: "text", text: JSON.stringify(capMeta, null, 2) }];
      if (fs.existsSync(outFile)) {
        content.push({
          type: "image",
          data: fs.readFileSync(outFile).toString("base64"),
          mimeType: ext === "png" ? "image/png" : "image/jpeg"
        });
      }
      return { content };
    }
  );

  // 4. desktop_bring_to_front
  server.tool(
    "desktop_bring_to_front",
    "Focus and bring a target window to the foreground.",
    {
      pid: BRING_TO_FRONT_SCHEMA.pid.optional(),
      window_id: z.union([z.number().int(), z.string()]).optional(),
      title_contains: z.string().optional()
    },
    async (args) => {
      let winId = parseOptionalInt(args.window_id);
      let pid = parseOptionalInt(args.pid);
      if (winId === undefined && pid === undefined && args.title_contains) {
        const resolved = await resolveTargetByTitle(args.title_contains);
        winId = resolved.window_id;
        pid = resolved.pid;
      }
      const psArgs = ["-Action", "bring-to-front"];
      if (pid !== undefined) psArgs.push("-TargetPid", String(pid));
      if (winId !== undefined) psArgs.push("-WindowId", String(winId));
      const res = await dispatchWorker("bring-to-front", { TargetPid: pid, WindowId: winId }, psArgs);
      audit("desktop_bring_to_front", { pid, window_id: winId });
      return jsonContent(res);
    }
  );

  // 5. desktop_click
  server.tool(
    "desktop_click",
    "Click mouse coordinates on the desktop or relative to a captured window (auto-applies per-HWND capture DPI scale).",
    {
      ...CLICK_SCHEMA,
      window_id: z.union([z.number().int(), z.string()]).optional(),
      title_contains: z.string().optional(),
      double_click: z.boolean().optional()
    },
    async (args) => {
      let winId = parseOptionalInt(args.window_id);
      let pid = parseOptionalInt(args.pid);
      if (winId === undefined && pid === undefined && args.title_contains) {
        const resolved = await resolveTargetByTitle(args.title_contains);
        winId = resolved.window_id;
        pid = resolved.pid;
      }
      const effectiveScope = args.scope || ((winId !== undefined || pid !== undefined) ? "window" : "desktop");
      const scaleInfo = resolveCoordScale({ windowId: winId, pid, scope: effectiveScope });
      const pt = scalePoint(args.x, args.y, scaleInfo);
      const count = args.double_click ? 2 : (args.count ?? 1);

      const psArgs = [
        "-Action", "click",
        "-X", String(pt.x),
        "-Y", String(pt.y),
        "-Button", args.button || "left",
        "-Count", String(count),
        "-Scope", effectiveScope
      ];
      if (pid !== undefined) psArgs.push("-TargetPid", String(pid));
      if (winId !== undefined) psArgs.push("-WindowId", String(winId));

      const res = await dispatchWorker("click", {
        X: pt.x,
        Y: pt.y,
        Button: args.button || "left",
        Count: count,
        Scope: effectiveScope,
        TargetPid: pid,
        WindowId: winId
      }, psArgs);
      audit("desktop_click", { x: pt.x, y: pt.y, window_id: winId, pid, scope: effectiveScope });
      return jsonContent(res);
    }
  );

  // 6. desktop_type_text
  server.tool(
    "desktop_type_text",
    "Type Unicode text into the focused control or at target window coordinates.",
    {
      ...TYPE_TEXT_SCHEMA,
      window_id: z.union([z.number().int(), z.string()]).optional(),
      title_contains: z.string().optional()
    },
    async (args) => {
      let winId = parseOptionalInt(args.window_id);
      let pid = parseOptionalInt(args.pid);
      if (winId === undefined && pid === undefined && args.title_contains) {
        const resolved = await resolveTargetByTitle(args.title_contains);
        winId = resolved.window_id;
        pid = resolved.pid;
      }
      const hasPt = Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y));
      const effectiveScope = args.scope || ((winId !== undefined || pid !== undefined) ? "window" : "desktop");
      const scaleInfo = resolveCoordScale({ windowId: winId, pid, scope: effectiveScope });
      const pt = hasPt ? scalePoint(args.x, args.y, scaleInfo) : null;

      const psArgs = ["-Action", "type-text", "-Text", String(args.text ?? "")];
      if (pid !== undefined) psArgs.push("-TargetPid", String(pid));
      if (winId !== undefined) psArgs.push("-WindowId", String(winId));
      if (pt) psArgs.push("-HasPoint", "1", "-X", String(pt.x), "-Y", String(pt.y), "-Scope", effectiveScope);

      const res = await dispatchWorker("type-text", {
        Text: String(args.text ?? ""),
        TargetPid: pid,
        WindowId: winId,
        ...(pt ? { HasPoint: 1, X: pt.x, Y: pt.y, Scope: effectiveScope } : {})
      }, psArgs);
      audit("desktop_type_text", { length: String(args.text ?? "").length, window_id: winId });
      return jsonContent(res);
    }
  );

  // 7. desktop_hotkey
  server.tool(
    "desktop_hotkey",
    "Send a keyboard shortcut chord (e.g. ['ctrl','s'] or ['alt','tab']).",
    {
      ...HOTKEY_SCHEMA,
      window_id: z.union([z.number().int(), z.string()]).optional(),
      title_contains: z.string().optional()
    },
    async (args) => {
      let winId = parseOptionalInt(args.window_id);
      let pid = parseOptionalInt(args.pid);
      if (winId === undefined && pid === undefined && args.title_contains) {
        const resolved = await resolveTargetByTitle(args.title_contains);
        winId = resolved.window_id;
        pid = resolved.pid;
      }
      const keys = (args.keys || []).map(normalizeHotkeyToken).filter(Boolean);
      const chord = keys.join("+");
      const psArgs = ["-Action", "hotkey", "-Keys", chord];
      if (pid !== undefined) psArgs.push("-TargetPid", String(pid));
      if (winId !== undefined) psArgs.push("-WindowId", String(winId));

      const res = await dispatchWorker("hotkey", {
        Keys: chord,
        TargetPid: pid,
        WindowId: winId
      }, psArgs);
      audit("desktop_hotkey", { keys, window_id: winId });
      return jsonContent(res);
    }
  );

  // 8. desktop_scroll
  server.tool(
    "desktop_scroll",
    "Scroll mouse wheel vertically or horizontally.",
    {
      ...SCROLL_SCHEMA,
      window_id: z.union([z.number().int(), z.string()]).optional(),
      title_contains: z.string().optional()
    },
    async (args) => {
      let winId = parseOptionalInt(args.window_id);
      let pid = parseOptionalInt(args.pid);
      if (winId === undefined && pid === undefined && args.title_contains) {
        const resolved = await resolveTargetByTitle(args.title_contains);
        winId = resolved.window_id;
        pid = resolved.pid;
      }
      const hasPt = Number.isFinite(Number(args.x)) && Number.isFinite(Number(args.y));
      const effectiveScope = args.scope || ((winId !== undefined || pid !== undefined) ? "window" : "desktop");
      const pt = hasPt ? scalePoint(args.x, args.y, resolveCoordScale({ windowId: winId, pid, scope: effectiveScope })) : null;

      const psArgs = [
        "-Action", "scroll",
        "-Direction", args.direction,
        "-Amount", String(args.amount ?? 3)
      ];
      if (pid !== undefined) psArgs.push("-TargetPid", String(pid));
      if (winId !== undefined) psArgs.push("-WindowId", String(winId));
      if (pt) psArgs.push("-HasPoint", "1", "-X", String(pt.x), "-Y", String(pt.y), "-Scope", effectiveScope);

      const res = await dispatchWorker("scroll", {
        Direction: args.direction,
        Amount: args.amount ?? 3,
        TargetPid: pid,
        WindowId: winId,
        ...(pt ? { HasPoint: 1, X: pt.x, Y: pt.y, Scope: effectiveScope } : {})
      }, psArgs);
      return jsonContent(res);
    }
  );

  // 9. desktop_clipboard
  server.tool(
    "desktop_clipboard",
    "Read or write the Windows system clipboard.",
    CLIPBOARD_SCHEMA,
    async (args) => {
      if (args.action === "write") {
        const psArgs = ["-Action", "clipboard-write", "-Text", String(args.text ?? "")];
        if (args.image_path) psArgs.push("-ImagePath", resolvePathSafe(args.image_path));
        const res = await dispatchWorker("clipboard-write", {
          Text: String(args.text ?? ""),
          ...(args.image_path ? { ImagePath: resolvePathSafe(args.image_path) } : {})
        }, psArgs);
        audit("desktop_clipboard", { action: "write" });
        return jsonContent(res);
      }
      const psArgs = ["-Action", "clipboard-read", "-IncludeText", args.include_text === false ? "0" : "1"];
      const res = await dispatchWorker("clipboard-read", {
        IncludeText: args.include_text === false ? 0 : 1
      }, psArgs);
      return jsonContent(res);
    }
  );

  // 10. desktop_drag
  server.tool(
    "desktop_drag",
    "Smooth mouse drag from (from_x, from_y) to (to_x, to_y) with per-window DPI scaling.",
    {
      ...DRAG_SCHEMA,
      window_id: z.union([z.number().int(), z.string()]).optional(),
      title_contains: z.string().optional()
    },
    async (args) => {
      let winId = parseOptionalInt(args.window_id);
      let pid = parseOptionalInt(args.pid);
      if (winId === undefined && pid === undefined && args.title_contains) {
        const resolved = await resolveTargetByTitle(args.title_contains);
        winId = resolved.window_id;
        pid = resolved.pid;
      }
      const effectiveScope = args.scope || ((winId !== undefined || pid !== undefined) ? "window" : "desktop");
      const scaleInfo = resolveCoordScale({ windowId: winId, pid, scope: effectiveScope });
      const p1 = scalePoint(args.from_x, args.from_y, scaleInfo);
      const p2 = scalePoint(args.to_x, args.to_y, scaleInfo);

      const psArgs = [
        "-Action", "drag",
        "-X", String(p1.x),
        "-Y", String(p1.y),
        "-ToX", String(p2.x),
        "-ToY", String(p2.y),
        "-Button", args.button || "left",
        "-DurationMs", String(args.duration_ms ?? 500),
        "-Steps", String(args.steps ?? 20),
        "-Scope", effectiveScope
      ];
      if (pid !== undefined) psArgs.push("-TargetPid", String(pid));
      if (winId !== undefined) psArgs.push("-WindowId", String(winId));

      const res = await dispatchWorker("drag", {
        X: p1.x,
        Y: p1.y,
        ToX: p2.x,
        ToY: p2.y,
        Button: args.button || "left",
        DurationMs: args.duration_ms ?? 500,
        Steps: args.steps ?? 20,
        Scope: effectiveScope,
        TargetPid: pid,
        WindowId: winId
      }, psArgs);
      audit("desktop_drag", { from: p1, to: p2, window_id: winId });
      return jsonContent(res);
    }
  );

  // 11. desktop_ocr_find
  server.tool(
    "desktop_ocr_find",
    "Run offline WinRT OCR (ZH+EN) on a live window/desktop or image file and optionally click a matched text box.",
    {
      ...OCR_FIND_SCHEMA,
      window_id: z.union([z.number().int(), z.string()]).optional(),
      title_contains: z.string().optional(),
      roi: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).optional()
    },
    async (args) => {
      let winId = parseOptionalInt(args.window_id);
      let pid = parseOptionalInt(args.pid);
      if (!args.imagePath && winId === undefined && pid === undefined && args.title_contains) {
        const resolved = await resolveTargetByTitle(args.title_contains);
        winId = resolved.window_id;
        pid = resolved.pid;
      }
      const imgPath = args.imagePath ? resolveVisionImagePath(args.imagePath) : undefined;
      const crop = normalizeOcrCrop(args.crop || args.roi);
      const res = await dispatchWorker("ocr", {
        Query: args.query || "",
        TargetPid: pid,
        WindowId: winId,
        ImagePath: imgPath,
        ...(crop ? { Crop: crop } : {})
      });
      if (args.click && !imgPath) {
        const matches = Array.isArray(res?.matches) ? res.matches : (Array.isArray(res?.lines) ? res.lines : []);
        const hit = matches[args.matchIndex || 0];
        if (hit && Number.isFinite(Number(hit.centerX ?? hit.x)) && Number.isFinite(Number(hit.centerY ?? hit.y))) {
          const cx = Math.round(Number(hit.centerX ?? hit.x));
          const cy = Math.round(Number(hit.centerY ?? hit.y));
          await dispatchWorker("click", {
            X: cx,
            Y: cy,
            TargetPid: pid,
            WindowId: winId,
            Scope: (winId !== undefined || pid !== undefined) ? "window" : "desktop"
          });
          res.clicked = { x: cx, y: cy };
        }
      }
      return jsonContent(distillDesktopOcrResult(res, {
        query: args.query || "",
        full: Boolean(args.full),
        includeWords: Boolean(args.includeWords)
      }));
    }
  );

  // 12. desktop_find_image
  server.tool(
    "desktop_find_image",
    "Locate a template PNG/JPG on screen or inside a window via multi-scale NCC matching.",
    {
      templatePath: FIND_IMAGE_SCHEMA.templatePath.optional(),
      template_path: z.string().optional(),
      pid: FIND_IMAGE_SCHEMA.pid,
      window_id: z.union([z.number().int(), z.string()]).optional(),
      title_contains: z.string().optional(),
      threshold: FIND_IMAGE_SCHEMA.threshold,
      scales: FIND_IMAGE_SCHEMA.scales,
      click: FIND_IMAGE_SCHEMA.click
    },
    async (args) => {
      if (!IS_WIN) {
        return errorContent("desktop_find_image requires a Windows host.");
      }
      const rawTpl = args.templatePath || args.template_path;
      if (!rawTpl) return errorContent("templatePath is required.");
      const tplPath = resolvePathSafe(rawTpl);
      let winId = parseOptionalInt(args.window_id);
      let pid = parseOptionalInt(args.pid);
      if (winId === undefined && pid === undefined && args.title_contains) {
        const resolved = await resolveTargetByTitle(args.title_contains);
        winId = resolved.window_id;
        pid = resolved.pid;
      }
      const res = await dispatchWorker("template-match", {
        TemplatePath: tplPath,
        TargetPid: pid,
        WindowId: winId,
        Threshold: args.threshold ?? 0.8,
        Scales: args.scales || "1.0"
      });
      if (args.click && res?.found && Number.isFinite(Number(res.centerX ?? res.x))) {
        const cx = Math.round(Number(res.centerX ?? res.x));
        const cy = Math.round(Number(res.centerY ?? res.y));
        await dispatchWorker("click", {
          X: cx,
          Y: cy,
          TargetPid: pid,
          WindowId: winId,
          Scope: (winId !== undefined || pid !== undefined) ? "window" : "desktop"
        });
        res.clicked = { x: cx, y: cy };
      }
      return jsonContent(res);
    }
  );

  // 13. desktop_ui_tree (FlaUI UIA3)
  server.tool(
    "desktop_ui_tree",
    "Inspect the Windows UI Automation (FlaUI UIA3) accessibility control tree of a window.",
    {
      pid: z.number().int().optional(),
      window_id: z.union([z.number().int(), z.string()]).optional(),
      title_contains: z.string().optional(),
      maxDepth: z.number().int().min(1).max(12).optional().default(5),
      maxNodes: z.number().int().min(1).max(800).optional().default(250)
    },
    async (args) => {
      let winId = parseOptionalInt(args.window_id);
      let pid = parseOptionalInt(args.pid);
      if (winId === undefined && pid === undefined && args.title_contains) {
        const resolved = await resolveTargetByTitle(args.title_contains);
        winId = resolved.window_id;
        pid = resolved.pid;
      }
      const res = await dispatchWorker("ui-tree", {
        TargetPid: pid,
        WindowId: winId,
        MaxDepth: args.maxDepth ?? 5,
        MaxNodes: args.maxNodes ?? 250
      });
      return jsonContent(res);
    }
  );

  // 14. desktop_ui_invoke (FlaUI UIA3)
  server.tool(
    "desktop_ui_invoke",
    "Invoke, toggle, select, focus, or set value on a Windows UIA3 accessibility control without moving the cursor.",
    {
      pid: z.number().int().optional(),
      window_id: z.union([z.number().int(), z.string()]).optional(),
      title_contains: z.string().optional(),
      name: z.string().optional(),
      automationId: z.string().optional(),
      controlType: z.string().optional(),
      action: z.enum(["invoke", "toggle", "select", "set_value", "focus", "expand", "collapse"]).default("invoke"),
      value: z.string().optional()
    },
    async (args) => {
      let winId = parseOptionalInt(args.window_id);
      let pid = parseOptionalInt(args.pid);
      if (winId === undefined && pid === undefined && args.title_contains) {
        const resolved = await resolveTargetByTitle(args.title_contains);
        winId = resolved.window_id;
        pid = resolved.pid;
      }
      const res = await dispatchWorker("ui-invoke", {
        TargetPid: pid,
        WindowId: winId,
        Name: args.name,
        AutomationId: args.automationId,
        ControlType: args.controlType,
        UiAction: args.action,
        Value: args.value
      });
      audit("desktop_ui_invoke", { window_id: winId, name: args.name, automationId: args.automationId, action: args.action });
      return jsonContent(res);
    }
  );

  // 15. desktop_annotate (Skydive visual overlay + Double-Esc emergency stop)
  server.tool(
    "desktop_annotate",
    "Draw or clear non-activating HUD annotations on screen, or inspect/reset the Double-Esc emergency stop state.",
    {
      action: z.enum(["draw", "clear", "status", "reset_stop"]).default("status"),
      shapes: z.array(z.record(z.string(), z.any())).optional(),
      durationMs: z.number().int().min(200).max(30000).optional().default(3000)
    },
    async (args) => {
      if (args.action === "status") {
        const st = await dispatchWorker("emergency-stop-status", {});
        return jsonContent(st);
      }
      if (args.action === "reset_stop") {
        const st = await dispatchWorker("emergency-stop-reset", {});
        return jsonContent(st);
      }
      const res = await dispatchWorker("annotate", {
        SubAction: args.action,
        Shapes: args.shapes || [],
        DurationMs: args.durationMs ?? 3000
      });
      return jsonContent(res);
    }
  );

  function resolveVisionImagePath(rawImagePath) {
    if (!rawImagePath) return "";
    const diagHit = tryResolveSafeReadOnlyDiagnosticPath(rawImagePath, {
      dataDir: DATA_DIR,
      tmpCapturesDir: TMP_CAPTURES_DIR,
      allowTempImages: true
    });
    return diagHit || resolvePathSafe(rawImagePath);
  }

  function inferImageMimeType(filePath) {
    const ext = path.extname(String(filePath || "")).toLowerCase();
    if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
    if (ext === ".webp") return "image/webp";
    if (ext === ".gif") return "image/gif";
    return "image/png";
  }

  // 16. vision_inspect
  server.tool(
    "vision_inspect",
    "Analyze a local image or live window/desktop screenshot with Gemini multimodal vision (or zero-key native MCP image + local WinRT OCR fallback).",
    {
      ...VISION_INSPECT_SCHEMA,
      window_id: z.union([z.number().int(), z.string()]).optional(),
      title_contains: z.string().optional()
    },
    async (args) => {
      let targetFile = args.imagePath ? resolveVisionImagePath(args.imagePath) : "";
      let liveOrigin = { originX: 0, originY: 0 };
      let capWidth = null;
      let capHeight = null;
      let winId = parseOptionalInt(args.window_id);
      let pid = parseOptionalInt(args.pid);

      if (!targetFile) {
        if (winId === undefined && pid === undefined && args.title_contains) {
          const resolved = await resolveTargetByTitle(args.title_contains);
          winId = resolved.window_id;
          pid = resolved.pid;
        }
        const cap = normalizeCaptureResult(await captureToTempPng({ pid, window_id: winId }));
        targetFile = cap.file;
        liveOrigin = { originX: cap.originX, originY: cap.originY };
        capWidth = cap.width || null;
        capHeight = cap.height || null;
      }

      const cfg = typeof getConfig === "function" ? (getConfig() || {}) : {};
      const hasExternalVisionKey = Boolean(
        cfg.visionGeminiApiKey ||
        cfg.geminiApiKey ||
        process.env.VISION_GEMINI_API_KEY ||
        process.env.GEMINI_API_KEY ||
        process.env.GOOGLE_API_KEY
      );

      if (hasExternalVisionKey && typeof visionInspectGemini === "function") {
        const visionRes = await visionInspectGemini({
          prompt: args.prompt,
          imagePath: targetFile,
          model: args.model,
          maxDimension: args.maxDimension
        });
        const coords = extractNormalizedCoords(visionRes?.answer || "");
        return jsonContent({
          ok: true,
          mode: "gemini-vision-api",
          model: visionRes?.model || args.model,
          answer: visionRes?.answer || "",
          coords,
          origin: liveOrigin
        });
      }

      const imgBuf = fs.readFileSync(targetFile);
      const mimeType = inferImageMimeType(targetFile);
      let ocrRes = null;
      if (IS_WIN && canUseWin32DesktopFallback()) {
        try {
          ocrRes = await dispatchWorker("ocr", { ImagePath: targetFile });
        } catch {}
      }
      const ocrLines = Array.isArray(ocrRes?.lines)
        ? ocrRes.lines.slice(0, 100).map((l) => ({
            text: l.text,
            x: l.x,
            y: l.y,
            width: l.width,
            height: l.height
          }))
        : [];

      return {
        content: [
          {
            type: "image",
            data: imgBuf.toString("base64"),
            mimeType
          },
          {
            type: "text",
            text: JSON.stringify({
              ok: true,
              mode: "native-mcp-image+local-ocr",
              prompt: args.prompt || "",
              imagePath: targetFile,
              origin: liveOrigin,
              width: ocrRes?.width ?? capWidth,
              height: ocrRes?.height ?? capHeight,
              ocrLineCount: Array.isArray(ocrRes?.lines) ? ocrRes.lines.length : 0,
              ocrLines
            }, null, 2)
          }
        ]
      };
    }
  );

  // 17. desktop_ui_ground (OmniParser v2 / OpenCV Set-of-Mark grounding for UIA3-blind DirectX/Canvas/Game windows)
  server.tool(
    "desktop_ui_ground",
    "Detect interactive icons, buttons, inputs & text chips in DOM-less / UIA3-blind windows via local OmniParser ONNX / OpenCV + WinRT OCR.",
    {
      window_id: z.union([z.number().int(), z.string()]).optional(),
      title_contains: z.string().optional(),
      imagePath: z.string().optional(),
      filterQuery: z.string().optional(),
      maxNodes: z.number().int().min(10).max(250).optional().default(80),
      renderAnnotated: z.boolean().optional().default(false)
    },
    async (args) => {
      let targetFile = args.imagePath ? resolveVisionImagePath(args.imagePath) : "";
      let winId = parseOptionalInt(args.window_id);
      let pid;
      let capMeta = { originX: 0, originY: 0, scaleX: 1, scaleY: 1 };
      if (!targetFile) {
        if (winId === undefined && args.title_contains) {
          const resolved = await resolveTargetByTitle(args.title_contains);
          winId = resolved.window_id;
          pid = resolved.pid;
        }
        const cap = normalizeCaptureResult(await captureToTempPng({ pid, window_id: winId }));
        targetFile = cap.file;
        capMeta = { originX: cap.originX || 0, originY: cap.originY || 0, scaleX: cap.scaleX || 1, scaleY: cap.scaleY || 1 };
      }
      let ocrBoxes = [];
      if (IS_WIN && canUseWin32DesktopFallback()) {
        try {
          const ocrRes = await dispatchWorker("ocr", { ImagePath: targetFile });
          if (Array.isArray(ocrRes?.lines)) ocrBoxes = ocrRes.lines;
        } catch {}
      }
      const cfg = typeof getConfig === "function" ? (getConfig() || {}) : {};
      const grounded = await runVisualUiGrounding({
        imagePath: targetFile,
        ocrBoxes,
        maxElements: args.maxNodes || 80,
        filterQuery: args.filterQuery || "",
        renderAnnotated: Boolean(args.renderAnnotated),
        ...capMeta,
        onnxModelPath: cfg.omniparserOnnxPath || "",
        omniparserHttpUrl: cfg.omniparserHttpUrl || "",
        pythonPath: cfg.pythonPath || "",
        runWarmPython: ctx.runWarmPython,
        execFileAsync: ctx.execFileAsync
      });
      return jsonContent(grounded);
    }
  );
}
