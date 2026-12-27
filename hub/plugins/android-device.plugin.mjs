// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import { defineHubPlugin, z } from "../core/plugin-loader.mjs";
import {
  listAndroidDevices,
  captureAndroidUiSnapshot,
  getTopAndroidActivity,
  diagnoseAndroidApp,
  resolveTargetSerial,
  executeAndroidSingleStep,
  executeAndroidBatchActions
} from "../lib/android-bridge.mjs";
import { groundAndroidDeviceScreen } from "../lib/ui-grounding.mjs";
import { distillAndroidUiSnapshotForLlm } from "../lib/aci-enhancer.mjs";

export default defineHubPlugin({
  id: "android-device-bridge",
  name: "Pure-ADB & Root Android Real-Device Bridge",
  version: "1.2.0",
  description: "Zero-APK Android & Root real-device bridge: compact Accessibility UI snapshots, app/crash diagnostics, selector-based tap & condition wait_for, and atomic batch_actions with per-step timing receipts.",
  tools: [
    {
      name: "android_observe",
      group: "desktop",
      readOnly: true,
      exposeInCqrs: true,
      description: "Read-only Android & Root real-device observer (zero confirmation prompt): devices (online USB/Wi-Fi inventory + root/screen/battery), ui_snapshot (compact pruned Accessibility tree with refs & [cx,cy] centers), ui_ground (OmniParser/OpenCV Set-of-Mark visual control detector for games/Canvas/WebViews where Accessibility is blind), top_activity, or app_diagnose (PID, memory PSS, crash buffer & filtered logcat).",
      schema: {
        action: z.enum(["devices", "ui_snapshot", "ui_ground", "top_activity", "app_diagnose"]).default("ui_snapshot"),
        serial: z.string().optional().describe("Optional ADB serial (auto-selects online device when omitted)"),
        interactiveOnly: z.boolean().optional().describe("Only return clickable/editable/text nodes in ui_snapshot"),
        maxNodes: z.number().int().min(10).max(300).optional().describe("Max UI nodes/elements to return (default 140)"),
        filterQuery: z.string().optional().describe("Filter UI nodes, visual labels, or logcat lines by keyword"),
        full: z.boolean().optional().describe("Force full baseline uiTree instead of incremental diff"),
        renderAnnotated: z.boolean().optional().describe("Save numbered Set-of-Mark overlay PNG when action='ui_ground'"),
        packageName: z.string().optional().describe("Target Android package name for app_diagnose (e.g. 'com.android.settings')"),
        logLines: z.number().int().min(10).max(300).optional().describe("Logcat tail lines for app_diagnose (default 60)")
      },
      handler: async (args, { ctx }) => {
        const act = args.action || "ui_snapshot";
        if (act === "devices") {
          return await listAndroidDevices({ probeDetails: true });
        }
        if (act === "top_activity") {
          const serial = await resolveTargetSerial(args.serial);
          const top = await getTopAndroidActivity(serial);
          return { ok: true, serial, foreground: top };
        }
        if (act === "app_diagnose") {
          const diag = await diagnoseAndroidApp({
            serial: args.serial,
            packageName: args.packageName,
            logLines: args.logLines || 60,
            logFilter: args.filterQuery || "",
            includeCrash: true
          });
          if (typeof ctx?.redactText === "function" && Array.isArray(diag.logs)) {
            diag.logs = diag.logs.map((l) => ctx.redactText(l));
          }
          return diag;
        }
        if (act === "ui_ground") {
          return await groundAndroidDeviceScreen({
            serial: args.serial,
            maxElements: args.maxNodes || 80,
            filterQuery: args.filterQuery || "",
            renderAnnotated: Boolean(args.renderAnnotated)
          });
        }
        const rawSnap = await captureAndroidUiSnapshot({
          serial: args.serial,
          interactiveOnly: Boolean(args.interactiveOnly),
          maxNodes: args.maxNodes || 140,
          filterQuery: args.filterQuery || ""
        });
        return distillAndroidUiSnapshotForLlm(rawSnap, {
          full: Boolean(args.full)
        });
      }
    },
    {
      name: "android_act",
      group: "desktop",
      readOnly: false,
      mutating: true,
      requiresPower: true,
      exposeInCqrs: true,
      description: "Android & Root real-device atomic controller: tap / long_press (by id/text/desc/ref or x,y), wait_for (poll element present/gone without blind sleep), input_text (ASCII & Chinese clipboard-paste), swipe, keyevent, launch_app, adb_reverse, shell, or batch_actions (multi-step sequence in 1 round-trip with per-step durationMs & post-state snapshot).",
      schema: {
        action: z.enum([
          "tap",
          "long_press",
          "wait_for",
          "input_text",
          "swipe",
          "keyevent",
          "launch_app",
          "adb_reverse",
          "shell",
          "batch_actions"
        ]).default("tap"),
        serial: z.string().optional(),
        ref: z.string().optional().describe("Node ref from ui_snapshot (e.g. 'e4')"),
        id: z.string().optional().describe("Android resource-id suffix or full id (e.g. 'search_src_text' or 'android:id/button1')"),
        text: z.string().optional().describe("Exact element text for tap/wait_for, or input string for input_text"),
        textContains: z.string().optional().describe("Substring text match for tap/wait_for"),
        desc: z.string().optional().describe("Exact content-desc match"),
        descContains: z.string().optional().describe("Substring content-desc match"),
        x: z.number().optional(),
        y: z.number().optional(),
        fromX: z.number().optional(),
        fromY: z.number().optional(),
        toX: z.number().optional(),
        toY: z.number().optional(),
        swipeMs: z.number().int().min(80).max(4000).optional(),
        state: z.enum(["present", "gone"]).optional().describe("Target state for wait_for (default 'present')"),
        timeoutMs: z.number().int().min(300).max(30000).optional(),
        key: z.string().optional().describe("Android keycode for keyevent, e.g. 'KEYCODE_BACK'"),
        packageName: z.string().optional(),
        activity: z.string().optional(),
        remotePort: z.number().int().min(1).max(65535).optional(),
        localPort: z.number().int().min(1).max(65535).optional(),
        command: z.string().optional().describe("ADB shell command when action='shell'"),
        asRoot: z.boolean().optional().describe("Execute shell command via su -c on rooted device"),
        postSnapshot: z.boolean().optional().describe("Include interactive UI snapshot after batch_actions (default true)"),
        stopOnError: z.boolean().optional(),
        steps: z.array(z.record(z.string(), z.any())).optional().describe("Ordered step objects for action='batch_actions'")
      },
      handler: async (args, { ctx }) => {
        if (ctx?.getConfig?.()?.disableShell && args.action === "shell") {
          throw new Error("android_act(shell) is disabled when disableShell=true.");
        }
        if (args.action === "batch_actions") {
          return await executeAndroidBatchActions({
            serial: args.serial,
            steps: args.steps || [],
            stopOnError: args.stopOnError !== false,
            postSnapshot: args.postSnapshot !== false
          });
        }
        const serial = await resolveTargetSerial(args.serial);
        const res = await executeAndroidSingleStep(serial, args);
        return { serial, ...res };
      }
    }
  ]
});
