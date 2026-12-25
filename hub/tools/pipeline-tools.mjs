import { z } from "zod";

const FORBIDDEN_PATH_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const HUB_BATCH_TOOLS = new Set(["batch_read", "batch_search", "batch_outline"]);
const TASK_STATUS_TOOLS = new Set(["wait_task", "get_task_status"]);
const RAW_CONTENT_TOOLS = new Set(["read_file", "grep_search", "local_memory", "batch_read", "code_outline"]);

// Single-operation read-only tools safe for concurrent DAG layer execution (concurrency = 4).
// Note: HUB_BATCH_TOOLS (batch_read/batch_outline/batch_search) already batch internally and stay serialized
// to avoid nested fan-out amplification and preserve stopOnError semantics after an all-failed batch.
const ALWAYS_READ_ONLY_TOOLS = new Set([
  "list_dir",
  "read_file",
  "find_files",
  "grep_search",
  "code_outline",
  "project_bootstrap",
  "git_inspect",
  "system_inspect",
  "list_antigravity_conversations",
  "read_conversation_transcript",
  "get_task_status",
  "list_tasks",
  "desktop_list_windows",
  "desktop_get_window_state",
  "desktop_get_desktop_state",
  "desktop_ocr_find",
  "desktop_find_image",
  "vision_inspect",
  "local_skills",
  "read_document",
  "data_query",
  "code_graph",
  "doc_search"
]);

const READ_CONCURRENCY = 4;

function isReadOnlyPipelineStep(step) {
  const tool = String(step?.tool || "");
  if (ALWAYS_READ_ONLY_TOOLS.has(tool)) return true;
  const action = step?.arguments && typeof step.arguments === "object"
    ? String(step.arguments.action || "").toLowerCase()
    : "";
  if (tool === "local_memory") return !action || action === "read" || action === "search";
  if (tool === "mcp_hub") return !action || action === "list_servers" || action === "list_namespaces" || action === "search";
  if (tool === "dispatch_agent") return !action || action === "list" || action === "list_skills" || action === "read_skill";
  if (tool === "terminal_session") return action === "list";
  if (tool === "fs_manage") return action === "list_backups";
  if (tool === "ast_grep") return !action || action === "search" || step?.arguments?.dryRun !== false;
  if (tool === "web_fetch") {
    const m = String(step?.arguments?.method || "GET").toUpperCase();
    return m === "GET" || m === "HEAD";
  }
  return false;
}

function isStepTemplateExpr(expr) {
  return /^\s*steps(?:\.|$)/i.test(String(expr || ""));
}

function resolveDotPath(obj, dotPath) {
  if (!dotPath) return obj;
  let cur = obj;
  for (const seg of String(dotPath).split(".")) {
    if (FORBIDDEN_PATH_KEYS.has(seg)) return undefined;
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
    cur = cur[seg];
  }
  return cur;
}

function lookupTemplateExpr(expr, stepMap) {
  const m = String(expr || "").trim().match(/^steps\.([a-zA-Z0-9_-]+)(?:\.(text|ok|json(?:\.([a-zA-Z0-9_.-]+))?))?$/);
  if (!m) return undefined;
  const rec = stepMap.get(m[1]);
  if (!rec) return undefined;
  const field = m[2] || "text";
  if (field === "text") return rec.text;
  if (field === "ok") return rec.ok;
  if (field === "json") return rec.json;
  if (field.startsWith("json.")) return resolveDotPath(rec.json, m[3]);
  return undefined;
}

function extractImplicitStepRefs(val, outRefs = new Set()) {
  if (typeof val === "string") {
    const re = /\\\{\{|\{\{\s*([^}]+)\s*\}\}/g;
    let m;
    while ((m = re.exec(val)) !== null) {
      if (m[0] === "\\{{") continue;
      const expr = String(m[1] || "").trim();
      const stepMatch = expr.match(/^steps\.([a-zA-Z0-9_-]+)(?:\.|$)/);
      if (stepMatch) outRefs.add(stepMatch[1]);
    }
    return outRefs;
  }
  if (Array.isArray(val)) {
    for (const item of val) extractImplicitStepRefs(item, outRefs);
    return outRefs;
  }
  if (val && typeof val === "object") {
    for (const [k, v] of Object.entries(val)) {
      if (FORBIDDEN_PATH_KEYS.has(k)) continue;
      extractImplicitStepRefs(v, outRefs);
    }
  }
  return outRefs;
}

function interpolateValue(val, stepMap, unresolved = []) {
  if (typeof val === "string") {
    if (!val.startsWith("\\{{")) {
      const exact = val.match(/^\{\{\s*([^}]+)\s*\}\}$/);
      if (exact) {
        const resolved = lookupTemplateExpr(exact[1], stepMap);
        if (resolved !== undefined) return resolved;
        if (isStepTemplateExpr(exact[1])) unresolved.push(exact[0]);
        return val;
      }
    }
    return val.replace(/\\\{\{|\{\{\s*([^}]+)\s*\}\}/g, (full, expr) => {
      if (full === "\\{{") return "{{";
      const resolved = lookupTemplateExpr(expr, stepMap);
      if (resolved !== undefined) {
        return typeof resolved === "string" ? resolved : JSON.stringify(resolved);
      }
      if (isStepTemplateExpr(expr)) unresolved.push(full);
      return full;
    });
  }
  if (Array.isArray(val)) return val.map((item) => interpolateValue(item, stepMap, unresolved));
  if (val && typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (FORBIDDEN_PATH_KEYS.has(k)) continue;
      out[k] = interpolateValue(v, stepMap, unresolved);
    }
    return out;
  }
  return val;
}

function buildTopologicalLayers(steps, idToIndex) {
  const n = steps.length;
  const deps = Array.from({ length: n }, () => new Set());

  // 1. Explicit dependsOn + implicit {{steps.<id>...}} edges
  for (let i = 0; i < n; i++) {
    const st = steps[i];
    if (Array.isArray(st.dependsOn)) {
      for (const rawDep of st.dependsOn) {
        const key = String(rawDep ?? "").trim();
        if (!idToIndex.has(key)) {
          return {
            ok: false,
            error: `Step ${i} (id "${st.id || i}") has unknown dependsOn target "${key}".`
          };
        }
        const depIdx = idToIndex.get(key);
        if (depIdx === i) {
          return {
            ok: false,
            error: `Step ${i} (id "${st.id || i}") cannot depend on itself.`
          };
        }
        deps[i].add(depIdx);
      }
    }

    if (st.interpolate !== false && st.arguments) {
      const refs = extractImplicitStepRefs(st.arguments);
      for (const ref of refs) {
        if (!idToIndex.has(ref)) continue;
        const depIdx = idToIndex.get(ref);
        if (depIdx === i) continue;
        deps[i].add(depIdx);
      }
    }
  }

  // Helper: reachability check on existing edges to avoid creating synthetic barrier cycles against explicit forward DAG edges
  const canReach = (from, target) => {
    const stack = [from];
    const visited = new Set();
    while (stack.length) {
      const cur = stack.pop();
      if (cur === target) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      for (const d of deps[cur]) stack.push(d);
    }
    return false;
  };

  // 2. Read/write barrier edges so mutating/exec/unknown steps preserve strict linear ordering (no RAW/WAR/WAW hazards)
  let lastBarrierIdx = -1;
  let pendingReadIndices = [];
  for (let i = 0; i < n; i++) {
    if (isReadOnlyPipelineStep(steps[i])) {
      if (lastBarrierIdx >= 0 && !canReach(lastBarrierIdx, i)) {
        deps[i].add(lastBarrierIdx);
      }
      pendingReadIndices.push(i);
    } else {
      if (lastBarrierIdx >= 0 && !canReach(lastBarrierIdx, i)) {
        deps[i].add(lastBarrierIdx);
      }
      for (const r of pendingReadIndices) {
        if (!canReach(r, i)) {
          deps[i].add(r);
        }
      }
      lastBarrierIdx = i;
      pendingReadIndices = [];
    }
  }

  // 3. Kahn's topological layering
  const inDegree = new Array(n).fill(0);
  const adj = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++) {
    for (const d of deps[i]) {
      adj[d].push(i);
      inDegree[i]++;
    }
  }

  const layers = [];
  let placed = 0;
  let frontier = [];
  for (let i = 0; i < n; i++) {
    if (inDegree[i] === 0) frontier.push(i);
  }
  frontier.sort((a, b) => a - b);

  while (frontier.length > 0) {
    layers.push(frontier);
    placed += frontier.length;
    const next = [];
    for (const u of frontier) {
      for (const v of adj[u]) {
        inDegree[v]--;
        if (inDegree[v] === 0) next.push(v);
      }
    }
    next.sort((a, b) => a - b);
    frontier = next;
  }

  if (placed < n) {
    return {
      ok: false,
      error: "Cycle detected in pipeline step dependencies (dependsOn / template references)."
    };
  }

  return { ok: true, layers };
}

async function runWithConcurrency(items, concurrency, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      out[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return out;
}

export function registerPipelineTools(server, ctx) {
  const { audit, invokeInternalTool } = ctx;

  // 51. Declarative multi-step DAG pipeline orchestrator (safe Code Mode without vm/eval)
  server.tool(
    "run_pipeline",
    "Execute 1-15 Hub tool calls in a single MCP round-trip with automatic implicit DAG parallelization (independent read-only steps run up to 4x concurrently; write/exec steps run serially). Supports '{{steps.<id>.text}}', '{{steps.<id>.ok}}', '{{steps.<id>.json.field}}', '\\{{' escaping, per-step dependsOn/interpolate, totalTimeoutSec (default 45s), and finalStepId.",
    {
      steps: z.array(z.object({
        id: z.string().optional().describe("Optional step alias (e.g. 'search') for '{{steps.search.json...}}'"),
        tool: z.string().describe("Registered Hub tool name (cannot call 'run_pipeline' recursively)"),
        arguments: z.record(z.string(), z.any()).optional().default({}).describe("Tool arguments; supports '{{steps.<idxOrId>.text|ok|json.path}}' (use '\\{{' for literal '{{')"),
        dependsOn: z.array(z.string()).optional().describe("Optional explicit step IDs or 0-based index strings that must finish before this step"),
        interpolate: z.boolean().optional().default(true).describe("Enable '{{steps.*}}' interpolation on arguments (default true; set false for raw template/code literals)"),
        continueOnError: z.boolean().optional().default(false)
      })).min(1).max(15).describe("Steps to execute (independent read-only steps auto-parallelize by DAG layer)"),
      stopOnError: z.boolean().optional().default(true).describe("Stop pipeline on first failed step unless step.continueOnError=true"),
      returnAllSteps: z.boolean().optional().default(false).describe("Include compact text output for intermediate steps (default false: only summaries + final step output)"),
      maxOutputChars: z.number().int().min(1000).max(48000).optional().default(24000),
      totalTimeoutSec: z.number().int().min(5).max(180).optional().default(45).describe("Global pipeline timeout in seconds (default 45, max 180)"),
      finalStepId: z.string().optional().describe("Optional step alias or 0-based index whose output becomes finalOutput (defaults to last executed step)")
    },
    async ({
      steps,
      stopOnError = true,
      returnAllSteps = false,
      maxOutputChars = 24000,
      totalTimeoutSec = 45,
      finalStepId
    }, extra) => {
      audit("run_pipeline", { stepCount: steps.length, tools: steps.map((s) => s.tool).slice(0, 10) });
      const started = Date.now();
      const effectiveTotalTimeoutSec = Math.max(5, Math.min(180, Number(totalTimeoutSec) || 45));
      const deadlineMs = started + effectiveTotalTimeoutSec * 1000;

      const formatIdPreview = (raw) => {
        const s = String(raw);
        return s.length > 64 ? `${s.slice(0, 64)}... (${s.length} chars)` : s;
      };
      const buildValidationError = (errorMsg) => {
        const makeObj = (msg) => ({
          ok: false,
          error: msg,
          completedSteps: 0,
          executedSteps: 0,
          failedSteps: 0,
          totalSteps: steps.length,
          elapsedMs: Date.now() - started,
          steps: [],
          finalOutput: ""
        });
        let text = JSON.stringify(makeObj(errorMsg));
        if (text.length > maxOutputChars) {
          const skeletonLen = JSON.stringify(makeObj("")).length;
          const cap = Math.max(0, maxOutputChars - skeletonLen - 16);
          let clipped = errorMsg.length > cap ? `${errorMsg.slice(0, Math.max(0, cap - 3))}...` : errorMsg;
          text = JSON.stringify(makeObj(clipped));
          while (text.length > maxOutputChars && clipped.length > 0) {
            const over = text.length - maxOutputChars;
            const nextLen = Math.max(0, clipped.length - Math.max(over, Math.ceil(clipped.length * 0.25)));
            clipped = nextLen > 3 ? `${clipped.slice(0, nextLen - 3)}...` : clipped.slice(0, nextLen);
            text = JSON.stringify(makeObj(clipped));
          }
        }
        return { content: [{ type: "text", text }], isError: true };
      };

      // Validate optional step aliases up front: disallow pure-numeric, duplicate, or invalid path-breaking ids
      const seenStepIds = new Set();
      const idToIndex = new Map();
      for (let i = 0; i < steps.length; i++) {
        idToIndex.set(String(i), i);
        const rawId = steps[i].id;
        if (rawId === undefined || rawId === "") continue;
        if (typeof rawId !== "string" || rawId !== rawId.trim() || /^\d+$/.test(rawId) || !/^[A-Za-z0-9_-]{1,64}$/.test(rawId) || FORBIDDEN_PATH_KEYS.has(rawId)) {
          return buildValidationError(
            `Invalid step id "${formatIdPreview(rawId)}" at index ${i}: step aliases cannot be purely numeric (reserved for 0-based indices) and must match /^[A-Za-z0-9_-]{1,64}$/.`
          );
        }
        if (seenStepIds.has(rawId)) {
          return buildValidationError(
            `Duplicate step id "${formatIdPreview(rawId)}" at index ${i}: every step alias must be unique.`
          );
        }
        seenStepIds.add(rawId);
        idToIndex.set(rawId, i);
      }

      if (finalStepId !== undefined && finalStepId !== "") {
        const fKey = String(finalStepId).trim();
        if (!idToIndex.has(fKey)) {
          return buildValidationError(
            `Invalid finalStepId "${formatIdPreview(fKey)}": must match an existing step id or 0-based index.`
          );
        }
      }

      const dag = buildTopologicalLayers(steps, idToIndex);
      if (!dag.ok) {
        return buildValidationError(dag.error);
      }

      const pipelineAc = new AbortController();
      let pipelineTimedOut = false;
      const parentSignal = extra?.signal;
      const onParentAbort = () => {
        if (!pipelineAc.signal.aborted) pipelineAc.abort();
      };
      if (parentSignal?.aborted) {
        pipelineAc.abort();
      } else if (parentSignal && typeof parentSignal.addEventListener === "function") {
        parentSignal.addEventListener("abort", onParentAbort, { once: true });
      }
      const timeoutTimer = setTimeout(() => {
        pipelineTimedOut = true;
        if (!pipelineAc.signal.aborted) pipelineAc.abort();
      }, effectiveTotalTimeoutSec * 1000);
      if (typeof timeoutTimer.unref === "function") timeoutTimer.unref();

      const stepExtra = { ...(extra || {}), signal: pipelineAc.signal };

      const stepMap = new Map();
      const stepSummaryByIdx = new Map();
      const stepOutputByIdx = new Map();
      const stepMediaByIdx = new Map();
      let invokedSteps = 0;
      let failed = false;
      let stopped = false;
      let lastExecutedIdx = -1;
      let parallelized = false;
      const MAX_ATTACHED_MEDIA = 8;

      const executeSingleStep = async (i) => {
        const st = steps[i];
        const stepId = st.id || String(i);

        if (parentSignal?.aborted) {
          const errMsg = `Pipeline aborted by client before step ${i} (id "${stepId}").`;
          stepSummaryByIdx.set(i, { index: i, id: stepId, tool: st.tool, ok: false, aborted: true, error: errMsg });
          stepOutputByIdx.set(i, errMsg);
          stepMediaByIdx.set(i, []);
          lastExecutedIdx = i;
          failed = true;
          stopped = true;
          return { ok: false, hardStop: true };
        }

        if (pipelineTimedOut || Date.now() >= deadlineMs) {
          pipelineTimedOut = true;
          const errMsg = `Pipeline exceeded totalTimeoutSec (${effectiveTotalTimeoutSec}s) before step ${i} (id "${stepId}").`;
          stepSummaryByIdx.set(i, { index: i, id: stepId, tool: st.tool, ok: false, timedOut: true, error: errMsg });
          stepOutputByIdx.set(i, errMsg);
          stepMediaByIdx.set(i, []);
          lastExecutedIdx = i;
          failed = true;
          stopped = true;
          return { ok: false, hardStop: true };
        }

        if (st.tool === "run_pipeline") {
          const errMsg = "Recursive run_pipeline calls are not allowed.";
          stepSummaryByIdx.set(i, { index: i, id: stepId, tool: st.tool, ok: false, error: errMsg });
          stepOutputByIdx.set(i, errMsg);
          stepMediaByIdx.set(i, []);
          lastExecutedIdx = i;
          failed = true;
          const hardStop = Boolean(stopOnError && !st.continueOnError);
          if (hardStop) stopped = true;
          return { ok: false, hardStop };
        }

        let resolvedArgs = st.arguments || {};
        if (st.interpolate !== false) {
          const unresolvedRefs = [];
          resolvedArgs = interpolateValue(resolvedArgs, stepMap, unresolvedRefs);
          if (unresolvedRefs.length > 0) {
            const uniqueRefs = [...new Set(unresolvedRefs)].map((r) => (r.length > 80 ? `${r.slice(0, 80)}...` : r));
            const errMsg = `Unresolved step reference(s) at step ${i} (id "${stepId}"): ${uniqueRefs.slice(0, 5).join(", ")}${uniqueRefs.length > 5 ? ` (+${uniqueRefs.length - 5} more)` : ""}`;
            stepSummaryByIdx.set(i, { index: i, id: stepId, tool: st.tool, ok: false, error: errMsg });
            stepOutputByIdx.set(i, errMsg);
            stepMediaByIdx.set(i, []);
            lastExecutedIdx = i;
            failed = true;
            const hardStop = Boolean(stopOnError && !st.continueOnError);
            if (hardStop) stopped = true;
            return { ok: false, hardStop };
          }
        }

        const t0 = Date.now();
        invokedSteps++;
        let res;
        let stepTimedOut = false;
        const remainingMs = Math.max(1, deadlineMs - Date.now());
        try {
          res = await new Promise((resolve, reject) => {
            const stepTimer = setTimeout(() => {
              stepTimedOut = true;
              pipelineTimedOut = true;
              if (!pipelineAc.signal.aborted) pipelineAc.abort();
              reject(new Error(`Pipeline exceeded totalTimeoutSec (${effectiveTotalTimeoutSec}s) during step ${i} (id "${stepId}")`));
            }, remainingMs);
            if (typeof stepTimer.unref === "function") stepTimer.unref();
            Promise.resolve(invokeInternalTool(st.tool, resolvedArgs, stepExtra)).then(
              (v) => { clearTimeout(stepTimer); resolve(v); },
              (e) => { clearTimeout(stepTimer); reject(e); }
            );
          });
        } catch (err) {
          res = { content: [{ type: "text", text: `[pipeline step error] ${err?.message || err}` }], isError: true };
        }

        const rawBlocks = Array.isArray(res?.content) ? res.content : [];
        const textBlocks = rawBlocks
          .filter((b) => b?.type === "text" && typeof b.text === "string")
          .map((b) => b.text);
        const nonTextBlocks = rawBlocks.filter((b) => b && typeof b === "object" && b.type !== "text");
        const mediaTypes = nonTextBlocks.map((b) => b.mimeType || b.type || "unknown");
        const text = textBlocks.join("\n");
        let parsedJson = undefined;
        if (textBlocks.length) {
          try { parsedJson = JSON.parse(textBlocks[0]); } catch {
            try { parsedJson = JSON.parse(text); } catch {}
          }
        }

        const isExternalMcpTool = String(st.tool || "").startsWith("mcp_ext_");
        let semanticFail = false;
        if (!isExternalMcpTool) {
          const allBatchResultsFailed = Boolean(
            HUB_BATCH_TOOLS.has(st.tool) &&
            parsedJson &&
            typeof parsedJson === "object" &&
            !Array.isArray(parsedJson) &&
            Array.isArray(parsedJson.results) &&
            parsedJson.results.length > 0 &&
            parsedJson.results.every((r) => r && typeof r === "object" && r.ok === false)
          );
          const handoffRequired = Boolean(
            parsedJson &&
            typeof parsedJson === "object" &&
            !Array.isArray(parsedJson) &&
            parsedJson.handoffRequired === true
          );
          const taskStatusFailed = Boolean(
            TASK_STATUS_TOOLS.has(st.tool) &&
            parsedJson &&
            typeof parsedJson === "object" &&
            !Array.isArray(parsedJson) &&
            (
              ["failed", "timeout", "orphaned", "cancelled", "not_found"].includes(String(parsedJson.status || "").toLowerCase()) ||
              (typeof parsedJson.exitCode === "number" && parsedJson.exitCode !== 0) ||
              (Array.isArray(parsedJson.missingIds) && parsedJson.missingIds.length > 0) ||
              (Array.isArray(parsedJson.missingTaskIds) && parsedJson.missingTaskIds.length > 0 && (!Array.isArray(parsedJson.tasks) || parsedJson.tasks.length === 0)) ||
              (Array.isArray(parsedJson.tasks) && parsedJson.tasks.length > 0 && parsedJson.tasks.some((t) => t?.found === false || ["failed", "timeout", "orphaned", "cancelled", "not_found"].includes(String(t?.status || "").toLowerCase()) || (typeof t?.exitCode === "number" && t.exitCode !== 0)))
            )
          );
          semanticFail = Boolean(
            (!RAW_CONTENT_TOOLS.has(st.tool) &&
              parsedJson &&
              typeof parsedJson === "object" &&
              !Array.isArray(parsedJson) &&
              (parsedJson.ok === false || parsedJson.allPassed === false)) ||
            allBatchResultsFailed ||
            handoffRequired ||
            taskStatusFailed
          );
        }

        const ok = !res?.isError && !semanticFail && !stepTimedOut;
        const rec = {
          text,
          json: parsedJson,
          ok,
          mediaBlocks: nonTextBlocks,
          ...(nonTextBlocks.length ? { mediaCount: nonTextBlocks.length, mediaTypes } : {})
        };
        stepMap.set(String(i), rec);
        if (st.id) stepMap.set(st.id, rec);
        stepMediaByIdx.set(i, nonTextBlocks);
        lastExecutedIdx = i;

        const summary = {
          index: i,
          id: stepId,
          tool: st.tool,
          ok,
          durationMs: Date.now() - t0,
          outputChars: text.length,
          ...(stepTimedOut ? { timedOut: true } : {}),
          ...(nonTextBlocks.length ? { mediaCount: nonTextBlocks.length, mediaTypes } : {})
        };
        stepSummaryByIdx.set(i, summary);
        stepOutputByIdx.set(i, (returnAllSteps || !ok) ? text : null);
        if (!ok) {
          failed = true;
          const hardStop = Boolean(stepTimedOut || (stopOnError && !st.continueOnError));
          if (hardStop) stopped = true;
          return { ok: false, hardStop };
        }
        return { ok: true, hardStop: false };
      };

      try {
        for (const layer of dag.layers) {
          if (stopped) break;
          const readIndices = layer.filter((idx) => isReadOnlyPipelineStep(steps[idx]));
          const serialIndices = layer.filter((idx) => !isReadOnlyPipelineStep(steps[idx]));

          if (readIndices.length > 1) {
            parallelized = true;
            await runWithConcurrency(readIndices, READ_CONCURRENCY, async (idx) => {
              if (stopped) return;
              await executeSingleStep(idx);
            });
            // Keep deterministic lastExecutedIdx as highest executed index in parallel layer
            const executedInLayer = readIndices.filter((idx) => stepSummaryByIdx.has(idx));
            if (executedInLayer.length > 0) {
              lastExecutedIdx = Math.max(...executedInLayer);
            }
          } else if (readIndices.length === 1) {
            await executeSingleStep(readIndices[0]);
          }

          for (const idx of serialIndices) {
            if (stopped) break;
            await executeSingleStep(idx);
          }
        }
      } finally {
        clearTimeout(timeoutTimer);
        if (parentSignal && typeof parentSignal.removeEventListener === "function") {
          parentSignal.removeEventListener("abort", onParentAbort);
        }
      }

      // Collect summaries & outputs sorted by original step index
      const executedIndices = [...stepSummaryByIdx.keys()].sort((a, b) => a - b);
      const stepSummaries = executedIndices.map((idx) => stepSummaryByIdx.get(idx));
      const stepFullOutputs = executedIndices.map((idx) => stepOutputByIdx.get(idx));

      const allMediaBlocks = [];
      let totalAllMediaCount = 0;
      for (const idx of executedIndices) {
        const blocks = stepMediaByIdx.get(idx) || [];
        totalAllMediaCount += blocks.length;
        for (const blk of blocks) {
          if (allMediaBlocks.length < MAX_ATTACHED_MEDIA) allMediaBlocks.push(blk);
        }
      }

      let targetFinalIdx = lastExecutedIdx;
      if (finalStepId !== undefined && finalStepId !== "") {
        const wantedIdx = idToIndex.get(String(finalStepId).trim());
        if (wantedIdx !== undefined && stepSummaryByIdx.has(wantedIdx)) {
          targetFinalIdx = wantedIdx;
        }
      }

      const finalRec = targetFinalIdx >= 0 ? stepMap.get(String(targetFinalIdx)) : null;
      const lastText = finalRec
        ? finalRec.text
        : (targetFinalIdx >= 0 ? (stepOutputByIdx.get(targetFinalIdx) || "") : "");
      const lastMediaBlocks = targetFinalIdx >= 0 ? (stepMediaByIdx.get(targetFinalIdx) || []) : [];

      const succeededSteps = stepSummaries.filter((s) => s.ok).length;
      const failedSteps = stepSummaries.length - succeededSteps;
      const totalMediaCount = returnAllSteps ? totalAllMediaCount : lastMediaBlocks.length;
      const attachedMedia = (returnAllSteps ? allMediaBlocks : lastMediaBlocks).slice(0, MAX_ATTACHED_MEDIA);
      const droppedMediaCount = Math.max(0, totalMediaCount - attachedMedia.length);
      const mediaTruncated = droppedMediaCount > 0;

      let rawFinalOutput = lastText;
      if (!rawFinalOutput && totalMediaCount > 0) {
        const types = attachedMedia.map((b) => b.mimeType || b.type || "binary").join(", ");
        rawFinalOutput = mediaTruncated
          ? `[${attachedMedia.length}/${totalMediaCount} non-text content block(s) attached (${droppedMediaCount} omitted due to ${MAX_ATTACHED_MEDIA}-block cap): ${types}]`
          : `[${attachedMedia.length} non-text content block(s) attached: ${types}]`;
      }

      const buildPayload = (stepsArr, finalStr, { outputTruncated = false, omittedStepsCount = 0 } = {}) => ({
        ok: !failed,
        completedSteps: succeededSteps,
        executedSteps: stepSummaries.length,
        invokedSteps,
        failedSteps,
        totalSteps: steps.length,
        elapsedMs: Date.now() - started,
        ...(parallelized ? { parallelized: true } : {}),
        ...(pipelineTimedOut ? { timedOut: true } : {}),
        ...(totalMediaCount > 0 ? { attachedMediaCount: attachedMedia.length, totalMediaCount } : {}),
        ...(mediaTruncated ? { droppedMediaCount, mediaTruncated: true, mediaLimit: MAX_ATTACHED_MEDIA } : {}),
        ...(outputTruncated ? { outputTruncated: true } : {}),
        ...(omittedStepsCount > 0 ? { omittedStepsCount } : {}),
        steps: stepsArr,
        finalOutput: finalStr
      });

      const clipText = (str, cap) => {
        if (cap <= 0) return "";
        if (str.length <= cap) return str;
        const suffix = "...[truncated]";
        if (cap <= suffix.length) return str.slice(0, cap);
        return str.slice(0, cap - suffix.length) + suffix;
      };

      const stepIndicesWithOutput = stepFullOutputs
        .map((v, idx) => (v !== null ? idx : -1))
        .filter((idx) => idx >= 0);

      // Fit compact JSON payload strictly within maxOutputChars
      let outputTruncated = false;
      const renderCompactFit = () => {
        outputTruncated = false;
        const serialize = (obj) => JSON.stringify(obj);
        const baseSteps = stepSummaries.map((s) => ({ ...s }));
        const skeletonLen = serialize(buildPayload(baseSteps, "", { outputTruncated: true })).length;
        if (skeletonLen > maxOutputChars) return null;

        let remaining = Math.max(0, maxOutputChars - skeletonLen - 40);
        const totalDesiredSteps = stepIndicesWithOutput.reduce((sum, idx) => sum + stepFullOutputs[idx].length, 0);
        const totalDesired = totalDesiredSteps + rawFinalOutput.length;

        let finalBudget;
        const perStepAllocations = new Map();
        if (totalDesired <= remaining) {
          finalBudget = rawFinalOutput.length;
          for (const idx of stepIndicesWithOutput) {
            perStepAllocations.set(idx, stepFullOutputs[idx].length);
          }
        } else {
          outputTruncated = true;
          if (stepIndicesWithOutput.length === 0) {
            finalBudget = remaining;
          } else {
            finalBudget = Math.min(rawFinalOutput.length, Math.floor(remaining * (returnAllSteps ? 0.45 : 0.7)));
            let stepPool = Math.max(0, remaining - finalBudget);
            const sortedIdx = [...stepIndicesWithOutput].sort((a, b) => stepFullOutputs[a].length - stepFullOutputs[b].length);
            for (let sIdx = 0; sIdx < sortedIdx.length; sIdx++) {
              const idx = sortedIdx[sIdx];
              const desired = stepFullOutputs[idx].length;
              const share = Math.max(0, Math.floor(stepPool / (sortedIdx.length - sIdx)));
              const alloc = Math.min(desired, share);
              perStepAllocations.set(idx, alloc);
              stepPool -= alloc;
            }
            if (stepPool > 0 && finalBudget < rawFinalOutput.length) {
              finalBudget = Math.min(rawFinalOutput.length, finalBudget + stepPool);
            }
          }
        }

        const builtSteps = baseSteps.map((s, idx) => {
          const full = stepFullOutputs[idx];
          if (full === null) return s;
          const cap = perStepAllocations.get(idx) ?? 0;
          if (cap <= 0) {
            if (full.length > 0) outputTruncated = true;
            return s;
          }
          if (full.length > cap) outputTruncated = true;
          return { ...s, output: clipText(full, cap) };
        });

        let finalStr = clipText(rawFinalOutput, finalBudget);
        if (finalStr.length < rawFinalOutput.length) outputTruncated = true;

        let outText = serialize(buildPayload(builtSteps, finalStr, { outputTruncated }));
        let guard = 0;
        while (outText.length > maxOutputChars && guard < 12) {
          guard++;
          outputTruncated = true;
          const excess = outText.length - maxOutputChars;
          if (finalStr.length > 0) {
            const cutBy = Math.min(finalStr.length, Math.max(excess, Math.ceil(finalStr.length * 0.25)));
            finalStr = clipText(finalStr, Math.max(0, finalStr.length - cutBy));
          } else {
            let trimmedAny = false;
            for (let k = builtSteps.length - 1; k >= 0; k--) {
              if (typeof builtSteps[k].output === "string" && builtSteps[k].output.length > 0) {
                const nextCap = Math.max(0, Math.floor(builtSteps[k].output.length * 0.5) - 8);
                if (nextCap === 0) delete builtSteps[k].output;
                else builtSteps[k].output = clipText(builtSteps[k].output, nextCap);
                trimmedAny = true;
              }
            }
            if (!trimmedAny) return null;
          }
          outText = serialize(buildPayload(builtSteps, finalStr, { outputTruncated }));
        }
        return outText.length <= maxOutputChars ? outText : null;
      };

      let payloadText = renderCompactFit();
      if (payloadText === null) {
        outputTruncated = true;
        const keptSteps = stepSummaries.map((s) => ({ index: s.index, id: s.id, tool: s.tool, ok: s.ok, ...(s.mediaCount ? { mediaCount: s.mediaCount } : {}) }));
        let omitted = 0;
        let finalStr = clipText(rawFinalOutput, Math.min(rawFinalOutput.length, Math.floor(maxOutputChars * 0.3)));
        payloadText = JSON.stringify(buildPayload(keptSteps, finalStr, { outputTruncated: true, omittedStepsCount: omitted }));
        while (payloadText.length > maxOutputChars && keptSteps.length > 0) {
          keptSteps.shift();
          omitted++;
          payloadText = JSON.stringify(buildPayload(keptSteps, finalStr, { outputTruncated: true, omittedStepsCount: omitted }));
        }
        while (payloadText.length > maxOutputChars && finalStr.length > 0) {
          const overshoot = payloadText.length - maxOutputChars;
          const nextLen = Math.max(0, finalStr.length - Math.max(overshoot, 24));
          finalStr = nextLen > 0 ? clipText(finalStr, nextLen) : "";
          payloadText = JSON.stringify(buildPayload(keptSteps, finalStr, { outputTruncated: true, omittedStepsCount: omitted }));
        }
      }

      return {
        content: [
          { type: "text", text: payloadText },
          ...attachedMedia
        ],
        ...(failed ? { isError: true } : {})
      };
    }
  );
}
