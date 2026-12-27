// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import { z } from "zod";

export function registerTerminalTools(server, ctx) {
  const { terminalSessions, audit, resolvePathSafe, getEffectiveDefaultCwd } = ctx;

  server.tool(
    "terminal_session",
    "Manage persistent UTF-8 REPL / terminal sessions (start, send, read, interrupt, close, list).",
    {
      action: z.enum(["start", "send", "read", "interrupt", "close", "list"]).default("list"),
      sessionId: z.string().optional(),
      id: z.string().optional(),
      shell: z.enum(["powershell", "pwsh", "cmd", "bash", "python", "node"]).optional(),
      cwd: z.string().optional(),
      input: z.string().optional(),
      maxWaitMs: z.number().int().min(100).max(60000).optional(),
      maxChars: z.number().int().min(256).max(64000).optional()
    },
    async (args) => {
      const act = args.action || "list";
      const sid = args.sessionId || args.id || "";
      audit?.("terminal_session", { action: act, id: sid });

      if (act === "list") {
        return { content: [{ type: "text", text: JSON.stringify({ ok: true, sessions: terminalSessions.listSessions() }, null, 2) }] };
      }
      if (act === "start") {
        const targetCwd = args.cwd ? resolvePathSafe(args.cwd) : getEffectiveDefaultCwd();
        const res = await terminalSessions.startSession({ id: sid, shell: args.shell, cwd: targetCwd });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      }
      if (act === "send") {
        const res = await terminalSessions.sendInput({ id: sid, input: args.input || "", maxWaitMs: args.maxWaitMs });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      }
      if (act === "read") {
        const res = terminalSessions.readOutput({ id: sid, maxChars: args.maxChars });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      }
      if (act === "interrupt") {
        const res = terminalSessions.interruptSession({ id: sid });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      }
      const res = await terminalSessions.closeSession({ id: sid });
      return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
    }
  );
}
