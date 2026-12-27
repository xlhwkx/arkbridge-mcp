// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import { inferTaskTarget } from "./task-utils.mjs";

/**
 * OpenCode v2.3.1+ pattern with #66617 hard TTL guard:
 * Promote a still-running foreground child process into a tracked background task
 * instead of killing it on sync timeout, while enforcing a strict upper TTL reaper
 * so auto-backgrounded processes never leak zombies.
 */
export function promoteLiveChildToBackground({
  child,
  exe,
  args,
  cwd,
  timeoutMs,
  backgroundLabel,
  backgroundTtlMs,
  initialStdout,
  initialStderr,
  stdoutTotal,
  stderrLength,
  getCallStore,
  saveTask,
  emitLiveEvent,
  taskProcesses,
  killProcessTree,
  onBackgroundFinish
}) {
  const taskId = `shbg_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
  const callStore = typeof getCallStore === "function" ? getCallStore() : null;
  const safeTtlMs = Math.max(30_000, Math.min(900_000, Number(backgroundTtlMs) || 300_000));
  const label = backgroundLabel || `${exe} ${(args || []).join(" ")}`.slice(0, 100);

  const task = {
    id: taskId,
    status: "running",
    pid: child.pid || null,
    cwd,
    label,
    requestedBy: callStore?.clientId || "local",
    requestedPrincipal: callStore?.principal || "local",
    requestedTool: callStore?.toolName || "exec_run",
    target: inferTaskTarget("shbg", backgroundLabel || exe, exe),
    startedAt: new Date().toISOString(),
    finishedAt: null,
    exitCode: null,
    stdoutTail: initialStdout,
    stderrTail: initialStderr,
    stdoutTotalChars: stdoutTotal,
    stderrTotalChars: stderrLength
  };
  saveTask(task);
  emitLiveEvent?.("task_update", {
    id: taskId,
    taskId,
    status: "running",
    requestedBy: task.requestedBy,
    target: task.target,
    label: task.label,
    pid: task.pid,
    elapsedMs: Math.round(timeoutMs),
    exitCode: null,
    stdoutTail: task.stdoutTail.slice(-400),
    stderrTail: task.stderrTail.slice(-400)
  });

  let bgDone = false;
  const ttlTimer = setTimeout(async () => {
    if (bgDone) return;
    bgDone = true;
    await killProcessTree(child.pid, child);
    task.status = "timeout";
    task.exitCode = 124;
    task.finishedAt = new Date().toISOString();
    task.stderrTail = (task.stderrTail + `\n[Hard background TTL (${Math.round(safeTtlMs / 1000)}s) reached; process tree terminated]`).slice(-8000);
    taskProcesses.delete(taskId);
    saveTask(task);
    emitLiveEvent?.("task_update", { id: taskId, taskId, status: "timeout", exitCode: 124, label: task.label, pid: task.pid });
    try { onBackgroundFinish?.(); } catch {}
  }, safeTtlMs);
  if (typeof ttlTimer.unref === "function") ttlTimer.unref();

  taskProcesses.set(taskId, { child, task, timer: ttlTimer });
  child.stdout?.on("data", (chunk) => {
    if (bgDone) return;
    const s = String(chunk);
    task.stdoutTotalChars += s.length;
    task.stdoutTail = (task.stdoutTail + s).slice(-24000);
  });
  child.stderr?.on("data", (chunk) => {
    if (bgDone) return;
    const s = String(chunk);
    task.stderrTotalChars += s.length;
    task.stderrTail = (task.stderrTail + s).slice(-8000);
  });
  child.once("close", (code) => {
    if (bgDone) return;
    bgDone = true;
    clearTimeout(ttlTimer);
    task.exitCode = code ?? 0;
    task.status = code === 0 ? "done" : "error";
    task.finishedAt = new Date().toISOString();
    taskProcesses.delete(taskId);
    saveTask(task);
    emitLiveEvent?.("task_update", { id: taskId, taskId, status: task.status, exitCode: task.exitCode, label: task.label, pid: task.pid });
    try { onBackgroundFinish?.(); } catch {}
  });

  const promoNotice = `[Promoted to background taskId=${taskId} after ${Math.round(timeoutMs / 1000)}s (hard TTL ${Math.round(safeTtlMs / 1000)}s). Poll via task_query(action='task_status', taskId='${taskId}').]`;
  return {
    exitCode: 0,
    timedOut: true,
    promotedToBackground: true,
    taskId,
    isError: false,
    stdout: initialStdout,
    stderr: initialStderr ? `${initialStderr}\n${promoNotice}` : promoNotice
  };
}
