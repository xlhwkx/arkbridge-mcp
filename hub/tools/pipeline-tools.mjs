// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import { z } from "zod";

const READ_ONLY_DAG_TOOLS = new Set([
  "list_dir", "read_file", "batch_read", "find_files", "grep_search",
  "code_outline", "batch_outline", "batch_search", "system_inspect",
  "git_inspect", "project_bootstrap", "ast_grep", "code_graph",
  "doc_search", "data_query", "everything_search", "repo_pack",
  "fs_read", "fs_search", "code_intel", "devops_doctor", "vault_query"
]);

const TEMPLATE_RE = /\{\{\s*steps\.([a-zA-Z0-9_-]+)\.(text|json(?:\.[a-zA-Z0-9_.-]+)?)\s*\}\}/g;

function extractStepDependencies(value, interpolate = true) {
  if (!interpolate) return new Set();
  const deps = new Set();
  const walk = (v) => {
    if (typeof v === "string") {
      let m;
      TEMPLATE_RE.lastIndex = 0;
      while ((m = TEMPLATE_RE.exec(v)) !== null) deps.add(m[1]);
    } else if (Array.isArray(v)) {
      for (const item of v) walk(item);
    } else if (v && typeof v === "object") {
      for (const val of Object.values(v)) walk(val);
    }
  };
  walk(value);
  return deps;
}

function resolveJsonPath(obj, dotPath) {
  if (!dotPath) return obj;
  let cur = obj;
  for (const part of dotPath.split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = cur[part];
  }
  return cur;
}

function interpolateValue(value, stepOutputs) {
  if (typeof value === "string") {
    return value.replace(TEMPLATE_RE, (_full, stepId, expr) => {
      if (!stepOutputs.has(stepId)) {
        throw new Error(`Pipeline references unresolved step "${stepId}"`);
      }
      const entry = stepOutputs.get(stepId);
      if (expr === "text") return entry.text;
      if (!entry.hasValidJson) {
        throw new Error(`Step "${stepId}" did not produce valid JSON for {{steps.${stepId}.${expr}}}`);
      }
      const subPath = expr === "json" ? "" : expr.slice(5);
      const val = resolveJsonPath(entry.json, subPath);
      if (val === undefined) throw new Error(`Undefined JSON path "${subPath}" in step "${stepId}"`);
      return typeof val === "string" ? val : JSON.stringify(val);
    });
  }
  if (Array.isArray(value)) return value.map((v) => interpolateValue(v, stepOutputs));
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = interpolateValue(v, stepOutputs);
    return out;
  }
  return value;
}

export function registerPipelineTools(server, ctx) {
  const { audit, invokeInternalTool } = ctx;

  server.tool(
    "run_pipeline",
    "Execute a multi-step local tool DAG in a single round-trip; independent read-only steps run concurrently.",
    {
      steps: z.array(z.object({
        id: z.string().optional(),
        tool: z.string(),
        arguments: z.record(z.string(), z.any()).optional(),
        interpolate: z.boolean().optional(),
        continueOnError: z.boolean().optional()
      })).min(1).max(20),
      finalStepId: z.string().optional(),
      maxOutputChars: z.number().int().min(512).max(120000).optional()
    },
    async ({ steps, finalStepId, maxOutputChars = 32000 }, extra) => {
      const normalized = steps.map((s, idx) => {
        const id = String(s.id ?? idx).trim();
        if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error(`Invalid pipeline step id "${id}"`);
        if (s.tool === "run_pipeline") throw new Error("Nested run_pipeline recursion is disallowed.");
        return {
          idx,
          id,
          tool: s.tool,
          args: s.arguments || {},
          interpolate: s.interpolate !== false,
          continueOnError: Boolean(s.continueOnError)
        };
      });

      const knownIds = new Set(normalized.map((s) => s.id));
      for (const s of normalized) {
        const deps = extractStepDependencies(s.args, s.interpolate);
        for (const dep of deps) {
          if (!knownIds.has(dep)) throw new Error(`Unresolved pipeline step reference "${dep}" in step "${s.id}"`);
        }
        s.deps = deps;
      }

      audit?.("run_pipeline", { stepCount: normalized.length });

      const outputs = new Map();
      const summaries = [];
      const mediaBlocks = [];
      let totalMediaCount = 0;
      let cursor = 0;

      const executeOne = async (step) => {
        const resolvedArgs = step.interpolate ? interpolateValue(step.args, outputs) : step.args;
        const t0 = Date.now();
        const res = await invokeInternalTool(step.tool, resolvedArgs, extra);
        const durationMs = Date.now() - t0;
        const texts = [];
        for (const blk of res?.content || []) {
          if (blk?.type === "text" && typeof blk.text === "string") texts.push(blk.text);
          else if (blk?.type === "image" || blk?.type === "audio") {
            totalMediaCount += 1;
            if (mediaBlocks.length < 8) mediaBlocks.push(blk);
          }
        }
        const combinedText = texts.join("\n");
        let parsedJson = null;
        let hasValidJson = false;
        try {
          parsedJson = JSON.parse(combinedText);
          hasValidJson = true;
        } catch {}

        outputs.set(step.id, { text: combinedText, json: parsedJson, hasValidJson, isError: Boolean(res?.isError) });
        summaries.push({ id: step.id, tool: step.tool, ok: !res?.isError, durationMs });
        return res;
      };

      while (cursor < normalized.length) {
        const head = normalized[cursor];
        const isPureReadBatch = READ_ONLY_DAG_TOOLS.has(head.tool) && head.deps.size === 0;
        if (isPureReadBatch) {
          const batch = [];
          while (
            cursor < normalized.length &&
            READ_ONLY_DAG_TOOLS.has(normalized[cursor].tool) &&
            [...normalized[cursor].deps].every((d) => outputs.has(d))
          ) {
            batch.push(normalized[cursor]);
            cursor += 1;
          }
          const batchResults = await Promise.all(batch.map((s) => executeOne(s)));
          const failedIdx = batchResults.findIndex((r, i) => r?.isError && !batch[i].continueOnError);
          if (failedIdx !== -1) {
            return {
              content: [{ type: "text", text: JSON.stringify({ ok: false, abortedAt: batch[failedIdx].id, steps: summaries }, null, 2) }],
              isError: true
            };
          }
        } else {
          const res = await executeOne(head);
          cursor += 1;
          if (res?.isError && !head.continueOnError) {
            return {
              content: [{ type: "text", text: JSON.stringify({ ok: false, abortedAt: head.id, steps: summaries, error: outputs.get(head.id)?.text }, null, 2) }],
              isError: true
            };
          }
        }
      }

      const targetId = finalStepId && outputs.has(finalStepId) ? finalStepId : normalized.at(-1).id;
      let finalOutput = outputs.get(targetId)?.text || "";
      const droppedMediaCount = Math.max(0, totalMediaCount - mediaBlocks.length);
      if (droppedMediaCount > 0) {
        finalOutput += `\n[Media notice: attached ${mediaBlocks.length}/${totalMediaCount} media items; ${droppedMediaCount} omitted]`;
      }

      const envelope = {
        ok: true,
        steps: summaries,
        finalStepId: targetId,
        attachedMediaCount: mediaBlocks.length,
        totalMediaCount,
        droppedMediaCount,
        mediaTruncated: droppedMediaCount > 0,
        finalOutput
      };
      let serialized = JSON.stringify(envelope, null, 2);
      if (serialized.length > maxOutputChars) {
        const allowance = Math.max(128, maxOutputChars - (serialized.length - finalOutput.length) - 64);
        envelope.finalOutput = finalOutput.slice(0, allowance) + "...[truncated]";
        serialized = JSON.stringify(envelope);
      }

      return {
        content: [{ type: "text", text: serialized }, ...mediaBlocks]
      };
    }
  );
}
