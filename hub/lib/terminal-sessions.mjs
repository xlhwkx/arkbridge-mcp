// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { killProcessTreeBestEffort, stripPowershellClixml } from "./exec-utils.mjs";
import { sanitizeChildEnv } from "../security-core.mjs";

const MAX_BUFFER_CHARS = 256_000;

function resolveInteractiveShell(shellName = "") {
  const s = String(shellName || "").toLowerCase();
  const isWin = process.platform === "win32";
  if (s === "python") {
    return { cmd: isWin ? "python.exe" : "python3", args: ["-i", "-u"], kind: "python" };
  }
  if (s === "node") {
    return { cmd: process.execPath, args: ["-i"], kind: "node" };
  }
  if (s === "cmd" && isWin) {
    return { cmd: "cmd.exe", args: ["/Q"], kind: "cmd" };
  }
  if (s === "bash" || (!isWin && !s)) {
    return { cmd: "bash", args: ["--norc", "--noprofile"], kind: "bash" };
  }
  if (s === "pwsh") {
    return { cmd: isWin ? "pwsh.exe" : "pwsh", args: ["-NoLogo", "-NoProfile"], kind: "powershell" };
  }
  return {
    cmd: isWin ? "powershell.exe" : "bash",
    args: isWin ? ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass"] : ["--norc"],
    kind: isWin ? "powershell" : "bash"
  };
}

export function createTerminalSessionManager({ redactText = (s) => s, maxSessions = 12 } = {}) {
  const sessions = new Map();

  function appendChunk(sess, text) {
    if (!text) return;
    sess.buffer += text;
    if (sess.buffer.length > MAX_BUFFER_CHARS) {
      const trim = sess.buffer.length - MAX_BUFFER_CHARS;
      sess.buffer = sess.buffer.slice(trim);
      sess.readCursor = Math.max(0, sess.readCursor - trim);
    }
    for (const notify of sess.waiters) notify();
  }

  async function startSession({ id = "", shell = "powershell", cwd = process.cwd(), env = {} } = {}) {
    const sessionId = String(id || `term_${crypto.randomBytes(4).toString("hex")}`).trim();
    if (sessions.has(sessionId)) {
      const existing = sessions.get(sessionId);
      if (!existing.exited) {
        return { ok: true, id: sessionId, reused: true, shell: existing.kind, pid: existing.child.pid };
      }
      sessions.delete(sessionId);
    }
    if (sessions.size >= maxSessions) {
      throw new Error(`Maximum concurrent terminal sessions (${maxSessions}) reached.`);
    }

    const spec = resolveInteractiveShell(shell);
    const child = spawn(spec.cmd, spec.args, {
      cwd,
      env: sanitizeChildEnv({ ...env, PYTHONIOENCODING: "utf-8" }),
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });

    const sess = {
      id: sessionId,
      kind: spec.kind,
      cwd,
      child,
      buffer: "",
      readCursor: 0,
      exited: false,
      exitCode: null,
      startedAt: new Date().toISOString(),
      waiters: new Set()
    };

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => appendChunk(sess, d));
    child.stderr.on("data", (d) => appendChunk(sess, stripPowershellClixml(d)));
    child.on("close", (code) => {
      sess.exited = true;
      sess.exitCode = code;
      for (const notify of sess.waiters) notify();
    });

    if (spec.kind === "powershell") {
      child.stdin.write(
        "$ProgressPreference='SilentlyContinue'; try { $null = chcp.com 65001 } catch {}; [Console]::InputEncoding=[Text.UTF8Encoding]::new($false); [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $OutputEncoding=[Console]::OutputEncoding\n"
      );
    }

    sessions.set(sessionId, sess);
    return { ok: true, id: sessionId, reused: false, shell: spec.kind, pid: child.pid, cwd };
  }

  async function sendInput({ id, input = "", maxWaitMs = 4000 } = {}) {
    const sess = sessions.get(String(id || ""));
    if (!sess) throw new Error(`Terminal session not found: ${id}`);
    if (sess.exited) return { ok: false, id: sess.id, exited: true, exitCode: sess.exitCode, output: "" };

    const marker = `__ARK_DONE_${crypto.randomBytes(4).toString("hex")}__`;
    const startOffset = sess.buffer.length;
    const rawCmd = String(input ?? "");
    const useSentinel = ["powershell", "bash", "cmd"].includes(sess.kind) && rawCmd.trim().length > 0;

    let payload = rawCmd.endsWith("\n") ? rawCmd : `${rawCmd}\n`;
    if (useSentinel) {
      if (sess.kind === "powershell") payload = `${rawCmd}\nWrite-Output '${marker}'\n`;
      else if (sess.kind === "bash") payload = `${rawCmd}\necho '${marker}'\n`;
      else if (sess.kind === "cmd") payload = `${rawCmd}\necho ${marker}\r\n`;
    }

    sess.child.stdin.write(payload, "utf8");

    const deadline = Date.now() + Math.min(Math.max(Number(maxWaitMs) || 4000, 100), 60000);
    while (Date.now() < deadline && !sess.exited) {
      const slice = sess.buffer.slice(startOffset);
      if (useSentinel && slice.includes(marker)) break;
      if (!useSentinel && slice.length > 0) {
        await new Promise((r) => setTimeout(r, 120));
        break;
      }
      await new Promise((resolve) => {
        const timer = setTimeout(() => { sess.waiters.delete(onWake); resolve(); }, 200);
        function onWake() { clearTimeout(timer); sess.waiters.delete(onWake); resolve(); }
        sess.waiters.add(onWake);
      });
    }

    let delta = sess.buffer.slice(startOffset);
    sess.readCursor = sess.buffer.length;
    if (useSentinel) {
      delta = delta
        .split(/\r?\n/)
        .filter((line) => !line.includes(marker))
        .join("\n")
        .trim();
    }

    return {
      ok: true,
      id: sess.id,
      exited: sess.exited,
      exitCode: sess.exitCode,
      output: redactText(delta)
    };
  }

  function readOutput({ id, maxChars = 16000 } = {}) {
    const sess = sessions.get(String(id || ""));
    if (!sess) throw new Error(`Terminal session not found: ${id}`);
    const safeMax = Math.min(Math.max(Number(maxChars) || 16000, 256), 64000);
    // Redact entire unread window first so straddling secrets across pagination boundaries never leak
    const fullUnreadSafe = redactText(sess.buffer.slice(sess.readCursor));
    const chunk = fullUnreadSafe.slice(0, safeMax);
    const consumedRatio = fullUnreadSafe.length > 0 ? chunk.length / fullUnreadSafe.length : 1;
    sess.readCursor = Math.min(
      sess.buffer.length,
      sess.readCursor + Math.floor((sess.buffer.length - sess.readCursor) * consumedRatio)
    );
    const unreadChars = Math.max(0, fullUnreadSafe.length - chunk.length);
    return {
      ok: true,
      id: sess.id,
      exited: sess.exited,
      exitCode: sess.exitCode,
      output: chunk,
      unreadChars
    };
  }

  function interruptSession({ id } = {}) {
    const sess = sessions.get(String(id || ""));
    if (!sess) throw new Error(`Terminal session not found: ${id}`);
    try { sess.child.stdin.write("\x03"); } catch {}
    return { ok: true, id: sess.id };
  }

  async function closeSession({ id } = {}) {
    const key = String(id || "");
    const sess = sessions.get(key);
    if (!sess) return { ok: false, id: key, closed: false };
    sessions.delete(key);
    const proc = sess.child;
    const waitExit = (!sess.exited && proc && proc.exitCode === null)
      ? Promise.race([
        new Promise((r) => proc.once("close", r)),
        new Promise((r) => setTimeout(r, 1500))
      ])
      : Promise.resolve();
    try { proc?.stdin?.end?.(); } catch {}
    killProcessTreeBestEffort(proc?.pid, proc);
    await waitExit;
    return { ok: true, id: key, closed: true };
  }

  function listSessions() {
    return [...sessions.values()].map((s) => ({
      id: s.id,
      shell: s.kind,
      pid: s.child?.pid || null,
      cwd: s.cwd,
      exited: s.exited,
      exitCode: s.exitCode,
      startedAt: s.startedAt,
      unreadChars: Math.max(0, s.buffer.length - s.readCursor)
    }));
  }

  async function closeAll() {
    for (const id of [...sessions.keys()]) {
      await closeSession({ id });
    }
  }

  return {
    startSession,
    sendInput,
    readOutput,
    interruptSession,
    closeSession,
    listSessions,
    closeAll
  };
}
