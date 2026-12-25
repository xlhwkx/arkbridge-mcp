import vm from "node:vm";
import { CODE_MODE_SCHEMA, extractMcpText } from "./helpers.mjs";

export function registerCodeModeTool(server, { audit, redact, recordCallProgress, invokeInternalTool, getRegisteredToolNames }) {
  server.tool(
    "code_mode",
    "Run a short async JS script to programmatically call, loop, branch, filter, and compose Hub tools (hub.call/hub.parallel/hub.mcp/hub.tools) in ONE MCP round-trip, returning only distilled output.",
    CODE_MODE_SCHEMA,
    async ({ code, maxCalls, timeoutSec, maxOutputChars }, extra) => {
      audit("code_mode", { codeLen: code.length, maxCalls, timeoutSec });
      if (extra?.__hubCodeMode) {
        return { content: [{ type: "text", text: "[code_mode error] Recursive code_mode invocation is forbidden." }], isError: true };
      }
      const t0 = Date.now();
      const timeoutMs = timeoutSec * 1000;
      const deadline = t0 + timeoutMs;
      let callsMade = 0;
      const toolTrace = [];
      const logs = [];
      let logsChars = 0;
      const MAX_LOGS_CHARS = 4000;

      const pushLog = (...parts) => {
        if (logsChars >= MAX_LOGS_CHARS) return;
        const line = parts.map((p) => {
          if (typeof p === "string") return p;
          try { return JSON.stringify(p); } catch { return String(p); }
        }).join(" ");
        const slice = line.slice(0, MAX_LOGS_CHARS - logsChars);
        logs.push(slice);
        logsChars += slice.length;
      };

      const assertWithinBudget = (toolName) => {
        if (Date.now() > deadline) {
          throw new Error(`code_mode timed out after ${timeoutSec}s`);
        }
        if (toolName === "code_mode" || toolName === "run_pipeline") {
          throw new Error(`Nested "${toolName}" is not allowed inside code_mode.`);
        }
        if (callsMade >= maxCalls) {
          throw new Error(`code_mode reached maxCalls limit (${maxCalls}).`);
        }
        callsMade += 1;
      };

      const hubApi = Object.freeze({
        tools: () => (typeof getRegisteredToolNames === "function" ? getRegisteredToolNames() : []),
        call: async (toolName, args = {}) => {
          const tn = String(toolName || "").trim();
          if (!tn) throw new Error("hub.call requires a non-empty tool name.");
          assertWithinBudget(tn);
          recordCallProgress?.(`[${callsMade}/${maxCalls}] ${tn}...`);
          const ct0 = Date.now();
          const res = await invokeInternalTool(tn, args && typeof args === "object" ? args : {}, { __hubCodeMode: true });
          const text = extractMcpText(res);
          let parsedJson = null;
          const trimmed = text.trim();
          if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
            try { parsedJson = JSON.parse(trimmed); } catch {}
          }
          const ok = !res?.isError;
          const ms = Date.now() - ct0;
          toolTrace.push({ tool: tn, ok, ms });
          recordCallProgress?.(`[${callsMade}/${maxCalls}] ${tn} ${ok ? "ok" : "err"} (${ms}ms)`);
          return { ok, isError: Boolean(res?.isError), text, json: parsedJson };
        },
        parallel: async (items = [], concurrency = 4) => {
          if (!Array.isArray(items)) throw new Error("hub.parallel expects an array of { tool, args }.");
          const conc = Math.max(1, Math.min(6, Number(concurrency) || 4));
          const results = new Array(items.length);
          let cursor = 0;
          const worker = async () => {
            while (cursor < items.length) {
              const idx = cursor++;
              const it = items[idx] || {};
              results[idx] = await hubApi.call(it.tool, it.args || {});
            }
          };
          await Promise.all(Array.from({ length: Math.min(conc, items.length) }, () => worker()));
          return results;
        },
        mcp: async (serverId, toolName, args = {}) => {
          return await hubApi.call("mcp_hub", {
            action: "call",
            server: String(serverId || ""),
            tool: String(toolName || ""),
            arguments: args && typeof args === "object" ? args : {}
          });
        }
      });

      const safeConsole = Object.freeze({
        log: pushLog,
        info: pushLog,
        warn: pushLog,
        error: pushLog
      });

      const sandbox = Object.assign(Object.create(null), {
        hub: hubApi,
        console: safeConsole,
        JSON, Math, Date, RegExp, Array, Object, Map, Set, URL, URLSearchParams,
        Promise, Number, String, Boolean, Error, TypeError, RangeError,
        parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent
      });
      const vmCtx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });

      let timer = null;
      try {
        const script = new vm.Script(`(async (hub, console) => {\n${code}\n})`, { filename: "code_mode.js" });
        const fn = script.runInContext(vmCtx, { timeout: Math.min(5000, timeoutMs) });
        const runPromise = Promise.resolve().then(() => fn(hubApi, safeConsole));
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`code_mode timed out after ${timeoutSec}s`)), timeoutMs);
          if (typeof timer.unref === "function") timer.unref();
        });
        const result = await Promise.race([runPromise, timeoutPromise]);
        const payload = {
          ok: true,
          elapsedMs: Date.now() - t0,
          toolCallsCount: callsMade,
          toolTrace: toolTrace.slice(0, 50),
          ...(logs.length ? { logs } : {}),
          result: result === undefined ? null : result
        };
        let serialized = redact(JSON.stringify(payload, null, 2));
        if (serialized.length > maxOutputChars) {
          serialized = `${serialized.slice(0, maxOutputChars)}\n...[truncated at ${maxOutputChars} chars]`;
        }
        return { content: [{ type: "text", text: serialized }] };
      } catch (err) {
        const payload = {
          ok: false,
          error: redact(String(err?.message || err)),
          elapsedMs: Date.now() - t0,
          toolCallsCount: callsMade,
          toolTrace: toolTrace.slice(0, 50),
          ...(logs.length ? { logs } : {})
        };
        return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError: true };
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  );
}
