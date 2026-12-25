import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { execPowershellAsync, killProcessTreeBestEffort } from "../lib/exec-utils.mjs";

const WIN32_NUMERIC_FLAGS = new Set([
  "TargetPid", "WindowId", "OnScreenOnly", "MaxDimension",
  "X", "Y", "ToX", "ToY", "DurationMs", "Steps", "HasPoint",
  "Count", "Amount", "IncludeText",
  "Quality", "CropX", "CropY", "CropW", "CropH",
  "MaxResults", "Threshold", "Grayscale", "Enable", "KeepDisplay", "ParentPid"
]);

export const IDEMPOTENT_WIN32_ACTIONS = new Set([
  "list-windows",
  "capture",
  "clipboard-read",
  "get-cursor",
  "window-rect",
  "screen-info",
  "ocr",
  "template-match",
  "wake-lock",
  "prepare-image"
]);

const WIN32_WORKER_IDLE_MS = 180_000;
const WIN32_MAX_BUFFER_BYTES = 32 * 1024 * 1024;

export function psArgsToWorkerPayload(psArgs) {
  const payload = {};
  for (let i = 0; i < psArgs.length; i++) {
    const flag = String(psArgs[i] || "");
    if (!flag.startsWith("-")) continue;
    const key = flag.slice(1);
    const val = i + 1 < psArgs.length ? psArgs[++i] : "";
    payload[key] = WIN32_NUMERIC_FLAGS.has(key) ? Number(val) : String(val);
  }
  return payload;
}

export function createWin32WorkerClient({
  win32Script,
  tmpCapturesDir,
  getCuaStatus,
  callCuaTool,
  canUseWin32DesktopFallback
}) {
  let win32Worker = null;
  let win32WorkerQueue = Promise.resolve();
  let win32WorkerReqSeq = 0;

  function closeWin32DesktopWorker({ immediate = false } = {}) {
    const w = win32Worker;
    win32Worker = null;
    if (!w) return;
    if (w.idleTimer) {
      clearTimeout(w.idleTimer);
      w.idleTimer = null;
    }
    for (const [, pending] of w.pending.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("win32-desktop worker closed"));
    }
    w.pending.clear();
    try {
      if (!immediate && w.child.stdin && !w.child.stdin.destroyed && w.child.stdin.writable) {
        w.child.stdin.write(JSON.stringify({ id: 0, Action: "quit" }) + "\n");
        w.child.stdin.end();
      }
    } catch {}
    const proc = w.child;
    const pid = proc?.pid;
    if (immediate) {
      try { proc?.stdin?.destroy(); proc?.stdout?.destroy(); proc?.stderr?.destroy(); } catch {}
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        killProcessTreeBestEffort(pid, proc);
      }
      return;
    }
    setTimeout(() => {
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        killProcessTreeBestEffort(pid, proc);
      }
    }, 400).unref();
  }

  function resetWin32WorkerIdleTimer(w) {
    if (!w || w !== win32Worker) return;
    if (w.idleTimer) clearTimeout(w.idleTimer);
    w.idleTimer = setTimeout(() => {
      if (win32Worker === w && w.pending.size === 0) {
        closeWin32DesktopWorker();
      }
    }, WIN32_WORKER_IDLE_MS);
    if (typeof w.idleTimer.unref === "function") w.idleTimer.unref();
  }

  function ensureWin32DesktopWorker() {
    if (win32Worker && win32Worker.ready && !win32Worker.closed) {
      return Promise.resolve(win32Worker);
    }
    if (win32Worker && win32Worker.readyPromise && !win32Worker.closed) {
      return win32Worker.readyPromise;
    }
    closeWin32DesktopWorker();
    const child = spawn(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", win32Script, "-Action", "worker"],
      { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }
    );
    const w = {
      child,
      ready: false,
      closed: false,
      buffer: "",
      stderrTail: "",
      pending: new Map(),
      idleTimer: null,
      readyPromise: null
    };
    win32Worker = w;

    w.readyPromise = new Promise((resolve, reject) => {
      let settled = false;
      const readyTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (win32Worker === w) closeWin32DesktopWorker();
        reject(new Error("win32-desktop worker startup timed out"));
      }, 15000);
      if (typeof readyTimer.unref === "function") readyTimer.unref();

      const failAll = (errMsg) => {
        w.closed = true;
        if (win32Worker === w) win32Worker = null;
        if (w.idleTimer) { clearTimeout(w.idleTimer); w.idleTimer = null; }
        if (!settled) {
          settled = true;
          clearTimeout(readyTimer);
          reject(new Error(errMsg));
        }
        for (const [, p] of w.pending.entries()) {
          clearTimeout(p.timer);
          p.reject(new Error(errMsg));
        }
        w.pending.clear();
      };

      child.stdin.on("error", (err) => failAll(`win32-desktop worker stdin error: ${err?.message || err}`));
      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        w.stderrTail = (w.stderrTail + chunk).slice(-1024);
      });
      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        w.buffer += chunk;
        if (w.buffer.length > WIN32_MAX_BUFFER_BYTES) {
          w.buffer = "";
          failAll(`win32-desktop worker output exceeded ${Math.round(WIN32_MAX_BUFFER_BYTES / (1024 * 1024))}MB buffer cap`);
          try { killProcessTreeBestEffort(child?.pid, child); } catch {}
          return;
        }
        let nlIdx;
        while ((nlIdx = w.buffer.indexOf("\n")) >= 0) {
          const line = w.buffer.slice(0, nlIdx).trim();
          w.buffer = w.buffer.slice(nlIdx + 1);
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            if (w.ready && w.pending.size === 1) {
              failAll(`win32-desktop worker emitted malformed JSON frame: ${line.slice(0, 200)}`);
              try { killProcessTreeBestEffort(child?.pid, child); } catch {}
              return;
            }
            continue;
          }
          if (!w.ready && msg.ready) {
            w.ready = true;
            if (!settled) {
              settled = true;
              clearTimeout(readyTimer);
              resetWin32WorkerIdleTimer(w);
              resolve(w);
            }
            continue;
          }
          if (msg.id !== undefined && w.pending.has(msg.id)) {
            const p = w.pending.get(msg.id);
            w.pending.delete(msg.id);
            clearTimeout(p.timer);
            resetWin32WorkerIdleTimer(w);
            if (msg.ok) p.resolve(msg.result);
            else p.reject(new Error(msg.error || "win32-desktop worker action failed"));
          } else if (w.ready && msg && msg.ok === false && w.pending.size === 1) {
            const [[soleId, p]] = [...w.pending.entries()];
            w.pending.delete(soleId);
            clearTimeout(p.timer);
            resetWin32WorkerIdleTimer(w);
            p.reject(new Error(msg.error || "win32-desktop worker protocol error"));
          }
        }
      });
      child.on("error", (err) => failAll(`win32-desktop worker spawn error: ${err?.message || err}`));
      child.on("exit", (code) => failAll(`win32-desktop worker exited (code=${code})${w.stderrTail.trim() ? `: ${w.stderrTail.trim().slice(-300)}` : ""}`));
    });
    return w.readyPromise;
  }

  async function runWin32DesktopFallbackOneShot(psArgs, timeoutMs = 20000) {
    const { stdout } = await execPowershellAsync(
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", win32Script, ...psArgs],
      { timeout: timeoutMs }
    );
    const trimmed = String(stdout || "").trim();
    if (!trimmed) throw new Error("win32-desktop.ps1 returned empty output");
    return JSON.parse(trimmed);
  }

  async function sendPayloadToWorker(payload, timeoutMs) {
    const w = await ensureWin32DesktopWorker();
    const id = ++win32WorkerReqSeq;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        w.pending.delete(id);
        closeWin32DesktopWorker({ immediate: true });
        reject(new Error(`win32-desktop worker timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();
      w.pending.set(id, { resolve, reject, timer });
      try {
        w.child.stdin.write(JSON.stringify({ id, ...payload }) + "\n");
      } catch (writeErr) {
        w.pending.delete(id);
        clearTimeout(timer);
        closeWin32DesktopWorker({ immediate: true });
        reject(writeErr);
      }
    });
  }

  async function runQueuedWorkerDispatch(payload, { timeoutMs = 20000, fallbackPsArgs = null } = {}) {
    const prev = win32WorkerQueue;
    let release;
    win32WorkerQueue = new Promise((r) => { release = r; });
    await prev;
    try {
      const actionName = String(payload?.Action || "").trim().toLowerCase();
      const isIdempotent = IDEMPOTENT_WIN32_ACTIONS.has(actionName);
      let dispatchedToWorker = false;
      try {
        const w = await ensureWin32DesktopWorker();
        const id = ++win32WorkerReqSeq;
        return await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            w.pending.delete(id);
            closeWin32DesktopWorker({ immediate: true });
            reject(new Error(`win32-desktop worker timed out after ${timeoutMs}ms`));
          }, timeoutMs);
          if (typeof timer.unref === "function") timer.unref();
          w.pending.set(id, { resolve, reject, timer });
          try {
            w.child.stdin.write(JSON.stringify({ id, ...payload }) + "\n");
            dispatchedToWorker = true;
          } catch (writeErr) {
            w.pending.delete(id);
            clearTimeout(timer);
            closeWin32DesktopWorker({ immediate: true });
            reject(writeErr);
          }
        });
      } catch (workerErr) {
        // Never replay non-idempotent input actions (click/drag/type-text/hotkey/clipboard-write) after dispatch
        const isTransportFailure = /worker (?:startup|spawn|exited|closed|timed out)|EPIPE|ERR_STREAM/i.test(String(workerErr?.message || ""));
        const canFallback = (!dispatchedToWorker || isIdempotent) && isTransportFailure;
        if (canFallback) {
          if (fallbackPsArgs) {
            return await runWin32DesktopFallbackOneShot(fallbackPsArgs, timeoutMs);
          }
          // Direct JSON action: retry once on a fresh persistent worker for idempotent / pre-dispatch failures
          return await sendPayloadToWorker(payload, timeoutMs);
        }
        throw workerErr;
      }
    } finally {
      release();
    }
  }

  async function runWin32DesktopFallback(psArgs, timeoutMs = 20000) {
    const payload = psArgsToWorkerPayload(psArgs);
    return await runQueuedWorkerDispatch(payload, { timeoutMs, fallbackPsArgs: psArgs });
  }

  async function runWin32WorkerAction(payloadObj, timeoutMs = 20000) {
    if (!payloadObj || typeof payloadObj !== "object" || Array.isArray(payloadObj)) {
      throw new Error("runWin32WorkerAction requires a plain payload object");
    }
    return await runQueuedWorkerDispatch(payloadObj, { timeoutMs, fallbackPsArgs: null });
  }

  async function captureToTempPng({ pid, window_id }) {
    const file = path.join(tmpCapturesDir, `cap_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.png`);
    if (!getCuaStatus().binaryExists && canUseWin32DesktopFallback()) {
      const psArgs = ["-Action", "capture", "-OutPath", file];
      if (pid) psArgs.push("-TargetPid", String(pid));
      if (window_id) psArgs.push("-WindowId", String(window_id));
      const info = await runWin32DesktopFallback(psArgs, 20000);
      if (!fs.existsSync(file)) {
        throw new Error("Win32 native screenshot capture completed without producing output image");
      }
      return {
        file,
        originX: Number.isFinite(Number(info?.originX)) ? Number(info.originX) : 0,
        originY: Number.isFinite(Number(info?.originY)) ? Number(info.originY) : 0
      };
    }
    let res;
    if (pid && window_id) {
      res = await callCuaTool("get_window_state", {
        pid,
        window_id,
        include_accessibility_tree: false,
        include_screenshot: true,
        max_image_dimension: 0,
        screenshot_out_file: file
      });
    } else if (pid || window_id) {
      throw new Error("CUA window capture requires both pid and window_id (call desktop_list_windows first; refusing silent full-desktop fallback).");
    } else {
      res = await callCuaTool("get_desktop_state", {
        max_image_dimension: 0,
        screenshot_out_file: file
      });
    }
    if (res.isError || !fs.existsSync(file)) {
      const errText = res.content?.map((c) => c.text).filter(Boolean).join(" ") || "Screenshot capture failed";
      throw new Error(errText);
    }
    return { file, originX: 0, originY: 0 };
  }

  async function clickWithFallback({ pid, window_id, x, y, delivery_mode }) {
    const isWindow = Boolean(pid && window_id);
    const hasAnyWindowTarget = Boolean(pid || window_id);
    if (!getCuaStatus().binaryExists && canUseWin32DesktopFallback()) {
      try {
        const psArgs = ["-Action", "click", "-X", String(Math.round(x)), "-Y", String(Math.round(y))];
        if (hasAnyWindowTarget) {
          if (pid) psArgs.push("-TargetPid", String(pid));
          if (window_id) psArgs.push("-WindowId", String(window_id));
        }
        const res = await runWin32DesktopFallback(psArgs, 15000);
        return { content: [{ type: "text", text: JSON.stringify(res) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[win32-desktop click error] ${err?.message || err}` }], isError: true };
      }
    }
    const baseArgs = isWindow
      ? { pid, window_id, x, y, scope: "window", delivery_mode: delivery_mode || "background" }
      : { x, y, scope: "desktop", delivery_mode: delivery_mode || "foreground" };

    let clickRes = await callCuaTool("click", baseArgs);
    const msg = clickRes.content?.map((c) => c.text).filter(Boolean).join(" ") || "";
    if (clickRes.isError && !delivery_mode && /background_unavailable/i.test(msg)) {
      clickRes = await callCuaTool("click", { ...baseArgs, delivery_mode: "foreground" });
    }
    return clickRes;
  }

  return {
    runWin32DesktopFallback,
    runWin32WorkerAction,
    captureToTempPng,
    clickWithFallback,
    closeWin32DesktopWorker
  };
}
