import vm from "node:vm";
import { CODE_MODE_SCHEMA, extractMcpText } from "./helpers.mjs";

let quickJsRuntimePromise = null;
async function getQuickJsRunner() {
  if (!quickJsRuntimePromise) {
    quickJsRuntimePromise = (async () => {
      try {
        const [{ loadAsyncQuickJs }, variantMod] = await Promise.all([
          import("@sebastianwessel/quickjs"),
          import("@jitl/quickjs-wasmfile-release-asyncify")
        ]);
        const variant = variantMod?.default || variantMod;
        return await loadAsyncQuickJs(variant);
      } catch {
        return null;
      }
    })();
  }
  return await quickJsRuntimePromise;
}

async function executeInQuickJsWasm({ code, hubApi, pushLog, timeoutMs, timeoutSec }) {
  const qjs = await getQuickJsRunner();
  if (!qjs || typeof qjs.runSandboxed !== "function") return null;

  const wrappedCode = `
const hub = Object.freeze({
  tools: () => env.__hub_tools(),
  call: (toolName, args) => env.__hub_call(String(toolName || ""), args && typeof args === "object" ? args : {}),
  parallel: (items, concurrency) => env.__hub_parallel(Array.isArray(items) ? items : [], Number(concurrency) || 4),
  mcp: (serverId, toolName, args) => env.__hub_mcp(String(serverId || ""), String(toolName || ""), args && typeof args === "object" ? args : {})
});
const console = Object.freeze({
  log: (...a) => env.__hub_log(a),
  info: (...a) => env.__hub_log(a),
  warn: (...a) => env.__hub_log(a),
  error: (...a) => env.__hub_log(a)
});
const __run = async (hub, console) => {
${code}
};
const __out = await __run(hub, console);
export default __out === undefined ? null : __out;
`;

  let timer = null;
  try {
    const runPromise = qjs.runSandboxed(
      async ({ evalCode }) => await evalCode(wrappedCode),
      {
        executionTimeout: timeoutMs,
        allowFetch: false,
        allowFs: false,
        env: {
          __hub_tools: () => hubApi.tools(),
          __hub_call: async (toolName, args) => await hubApi.call(toolName, args),
          __hub_parallel: async (items, concurrency) => await hubApi.parallel(items, concurrency),
          __hub_mcp: async (serverId, toolName, args) => await hubApi.mcp(serverId, toolName, args),
          __hub_log: (parts) => pushLog(...(Array.isArray(parts) ? parts : [parts]))
        }
      }
    );
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`code_mode timed out after ${timeoutSec}s`)), timeoutMs + 250);
      if (typeof timer.unref === "function") timer.unref();
    });
    const res = await Promise.race([runPromise, timeoutPromise]);
    if (!res?.ok) {
      const errMsg = res?.error?.message || (typeof res?.error === "string" ? res.error : JSON.stringify(res?.error || "QuickJS execution error"));
      throw new Error(errMsg);
    }
    return { engine: "quickjs-wasm", value: res.data };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function executeInNodeVm({ code, hubApi, safeConsole, timeoutMs, timeoutSec }) {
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
    const value = await Promise.race([runPromise, timeoutPromise]);
    return { engine: "node-vm", value };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function registerCodeModeTool(server, { audit, redact, recordCallProgress, invokeInternalTool, getRegisteredToolNames }) {
  server.tool(
    "code_mode",
    "Run a short async JS script in a QuickJS WebAssembly sandbox (with node:vm fallback) to programmatically call, loop, branch, filter, and compose Hub tools (hub.call/hub.parallel/hub.mcp/hub.tools) in ONE MCP round-trip, returning only distilled output.",
    CODE_MODE_SCHEMA,
    async ({ code, steps, stopOnError, maxCalls, timeoutSec, maxOutputChars }, extra) => {
      if ((!code || !String(code).trim()) && Array.isArray(steps) && steps.length > 0) {
        return await invokeInternalTool("run_pipeline", { steps, stopOnError }, extra);
      }
      if (!code || !String(code).trim()) {
        return { content: [{ type: "text", text: "[code_mode error] Provide either 'code' (async JS body) or 'steps' (pipeline array)." }], isError: true };
      }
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

      let usedEngine = "quickjs-wasm";
      try {
        let outcome = await executeInQuickJsWasm({ code, hubApi, pushLog, timeoutMs, timeoutSec });
        if (!outcome) {
          usedEngine = "node-vm";
          outcome = await executeInNodeVm({ code, hubApi, safeConsole, timeoutMs, timeoutSec });
        }
        const payload = {
          ok: true,
          sandboxEngine: outcome.engine,
          elapsedMs: Date.now() - t0,
          toolCallsCount: callsMade,
          toolTrace: toolTrace.slice(0, 50),
          ...(logs.length ? { logs } : {}),
          result: outcome.value === undefined ? null : outcome.value
        };
        let serialized = redact(JSON.stringify(payload, null, 2));
        if (serialized.length > maxOutputChars) {
          serialized = `${serialized.slice(0, maxOutputChars)}\n...[truncated at ${maxOutputChars} chars]`;
        }
        return { content: [{ type: "text", text: serialized }] };
      } catch (err) {
        const payload = {
          ok: false,
          sandboxEngine: usedEngine,
          error: redact(String(err?.message || err)),
          elapsedMs: Date.now() - t0,
          toolCallsCount: callsMade,
          toolTrace: toolTrace.slice(0, 50),
          ...(logs.length ? { logs } : {})
        };
        return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError: true };
      }
    }
  );
}
