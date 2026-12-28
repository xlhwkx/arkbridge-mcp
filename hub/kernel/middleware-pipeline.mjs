// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import { classifyCapabilityModule } from "../tools/tool-groups.mjs";
import { guardMcpResultBudget } from "../lib/output-compactor.mjs";
import { projectJsonFields, encodeShapeGatedToon } from "../lib/toon-encoder.mjs";

const ENVELOPE_OR_WARNING_NOISE_RE = /^(?:Runtime:\s*\S+|ExitCode:\s*-?\d+|Status:\s*\S+|---\s*(?:STDOUT|STDERR)\s*---|\[(?:Error-First|Head\+Tail|RTK compact|Truncated|Omitted)\b.*\]|\.\.\.\s*\[\d+\s+chars omitted.*\]\s*\.\.\.|WARNING:\s+(?:Restricted methods will be blocked|A terminally deprecated method|sun\.misc\.Unsafe)|\(node:\d+\)\s+(?:\[DEP\d+\]|ExperimentalWarning))\s*$/i;
const HIGH_SIGNAL_ERROR_LINE_RE = /error|fail|exception|panic|fatal|syntaxerror|typeerror|referenceerror|not found|enoent|eacces|eperm|denied|forbidden|timed out|timeout|conflict|ambiguous|cannot find|unrecognized|blocked by|policy_decision_deny|失败|错误|异常|找不到|拒绝|超时/i;

function pickBestDiagnosticLine(rawText) {
  if (!rawText) return "";
  const stderrIdx = rawText.indexOf("--- STDERR ---");
  const stdoutIdx = rawText.indexOf("--- STDOUT ---");
  const sections = [];
  if (stderrIdx >= 0) {
    sections.push(rawText.slice(stderrIdx + "--- STDERR ---".length));
    if (stdoutIdx >= 0 && stdoutIdx < stderrIdx) {
      sections.push(rawText.slice(stdoutIdx + "--- STDOUT ---".length, stderrIdx));
    }
  }
  sections.push(rawText);

  let firstClean = "";
  for (const sec of sections) {
    const cleanLines = sec
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !ENVELOPE_OR_WARNING_NOISE_RE.test(l));
    if (!firstClean && cleanLines.length > 0) firstClean = cleanLines[0];
    const matched = cleanLines.find((l) => HIGH_SIGNAL_ERROR_LINE_RE.test(l));
    if (matched) return matched;
  }
  return firstClean;
}

export function extractResultMetricsAndError(toolName, args, result, blockedBy = "", explicitErr = "") {
  let inChars = 0;
  try { inChars = JSON.stringify(args || {}).length; } catch {}
  let outChars = 0;
  let firstText = "";
  if (Array.isArray(result?.content)) {
    for (const b of result.content) {
      if (b?.type === "text" && typeof b.text === "string") {
        outChars += b.text.length;
        if (!firstText && b.text.trim()) firstText = b.text.trim();
      } else if (b?.type === "image") {
        outChars += 1032;
      }
    }
  }
  const estTokens = Math.max(1, Math.ceil((inChars + outChars) / 3.8));
  const isOk = !result?.isError;
  if (isOk && !explicitErr && !blockedBy) {
    return { inChars, outChars, estTokens, errorCode: "", errorSummary: "" };
  }

  let summary = String(explicitErr || "").trim();
  const exitMatch = /(?:^|\n)ExitCode:\s*(-?\d+)(?:\r?\n|$)/i.exec(firstText);
  const exitCodeNum = exitMatch ? Number(exitMatch[1]) : null;

  if (!summary && firstText) {
    if (firstText.startsWith("{")) {
      try {
        const parsed = JSON.parse(firstText);
        summary = String(parsed?.error || parsed?.message || parsed?.rollbackError || "").trim();
        if (!summary && parsed?.allPassed === false && Array.isArray(parsed.results)) {
          const failedCheck = parsed.results.find((r) => r && r.ok === false) || parsed.results[0];
          if (failedCheck) {
            const checkDetail = pickBestDiagnosticLine(
              String(failedCheck.error || failedCheck.stderr || failedCheck.output || "")
            );
            summary = `Check "${failedCheck.name || "unnamed"}" failed${checkDetail ? `: ${checkDetail}` : ` (exitCode=${failedCheck.exitCode ?? 1})`}`;
          }
        }
      } catch {}
    }
    if (!summary) {
      const bestLine = pickBestDiagnosticLine(firstText);
      if (bestLine) {
        summary = exitCodeNum === 124 && !/timeout|timed out|124/i.test(bestLine)
          ? `ExitCode 124 (timed out): ${bestLine}`
          : bestLine;
      } else if (exitCodeNum === 124) {
        summary = "ExitCode 124 (process timed out)";
      } else if (exitCodeNum !== null) {
        summary = `Process exited with code ${exitCodeNum}`;
      } else {
        summary = firstText.split(/\r?\n/)[0] || "Tool returned isError=true";
      }
    }
  }
  summary = summary.replace(/\s+/g, " ").slice(0, 420);

  let errorCode = "TOOL_ERROR";
  if (blockedBy) errorCode = `BLOCKED_${String(blockedBy).toUpperCase().replace(/[^A-Z0-9_]/g, "_")}`;
  else if (/target text not found|matched \d+ times|ambiguous|maximum \d+ edits/i.test(summary)) errorCode = "EDIT_MISMATCH";
  else if (/not recognized as|commandnotfound|enoent.*spawn|cannot find path|找不到/i.test(summary)) errorCode = "ENV_OR_PATH_MISSING";
  else if (/file not found|directory not found|enoent/i.test(summary)) errorCode = "NOT_FOUND";
  else if (/timeout|timed out|exitcode\s*:?\s*124/i.test(summary) || exitCodeNum === 124) errorCode = "TIMEOUT";
  else if (/syntaxerror|unexpected token|brace|parse/i.test(summary)) errorCode = "SYNTAX_ERROR";
  else if (/sha-256 conflict|idempotency key conflict/i.test(summary)) errorCode = "CONFLICT";

  return { inChars, outChars, estTokens, errorCode, errorSummary: summary };
}

// ArkBridge Microkernel — 7-Stage Onion Middleware Pipeline
// Stage 1: W3C Trace Context (SEP-414) + OTel Latency Histogram + Live Telemetry
// Stage 2: Two-Boundary Principal Isolation (strips inbound auth secrets from downstream ctx)
// Stage 3: Principal × Action × Resource Authorizer (PolicyEngine + PathGuard + Client Scopes)
// Stage 4: Per-Resource Fine-Grained Mutex Locker
// Stage 5: Domain / Plugin / Federated Tool Handler Execution
// Stage 6: Outbound SecretShield Redaction
// Stage 7: NIST AU-3 Structured Audit Persistence (SQLite WAL + JSONL)

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;
const HISTOGRAM_BOUNDS_MS = [5, 25, 100, 500, 2000, 10000];

export function parseW3cTraceparent(raw) {
  const s = String(raw || "").trim();
  const m = TRACEPARENT_RE.exec(s);
  if (!m) return null;
  if (/^0+$/.test(m[1]) || /^0+$/.test(m[2])) return null;
  return {
    version: "00",
    traceId: m[1].toLowerCase(),
    parentSpanId: m[2].toLowerCase(),
    traceFlags: m[3].toLowerCase(),
    raw: `00-${m[1].toLowerCase()}-${m[2].toLowerCase()}-${m[3].toLowerCase()}`
  };
}

export function createChildTraceContext(incomingRaw = "") {
  const parsed = parseW3cTraceparent(incomingRaw);
  const traceId = parsed ? parsed.traceId : crypto.randomBytes(16).toString("hex");
  const spanId = crypto.randomBytes(8).toString("hex");
  const traceFlags = parsed ? parsed.traceFlags : "01";
  return {
    traceId,
    spanId,
    parentSpanId: parsed ? parsed.parentSpanId : null,
    traceFlags,
    traceparent: `00-${traceId}-${spanId}-${traceFlags}`
  };
}

export function composeOnionMiddleware(stages) {
  if (!Array.isArray(stages) || stages.some((fn) => typeof fn !== "function")) {
    throw new Error("composeOnionMiddleware requires an array of middleware functions");
  }
  return function runPipeline(ctx, terminal) {
    let index = -1;
    function dispatch(i) {
      if (i <= index) {
        return Promise.reject(new Error("Middleware next() invoked multiple times"));
      }
      index = i;
      const fn = i === stages.length ? terminal : stages[i];
      if (!fn) return Promise.resolve(ctx.result);
      try {
        return Promise.resolve(fn(ctx, () => dispatch(i + 1)));
      } catch (err) {
        return Promise.reject(err);
      }
    }
    return dispatch(0);
  };
}

function summarizeAuditArgs(args) {
  if (!args || typeof args !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(args)) {
    if (/secret|token|password|pin|authorization|cookie/i.test(k)) {
      out[k] = "[OMITTED]";
    } else if (typeof v === "string") {
      out[k] = v.length > 180 ? `${v.slice(0, 180)}...(${v.length} chars)` : v;
    } else if (Array.isArray(v)) {
      out[k] = `[Array(${v.length})]`;
    } else if (v && typeof v === "object") {
      out[k] = "{Object}";
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function createLatencyHistogram() {
  const buckets = HISTOGRAM_BOUNDS_MS.map((le) => ({ le, count: 0 }));
  let infCount = 0;
  let sumMs = 0;
  let total = 0;

  return {
    observe(durationMs) {
      const ms = Math.max(0, Number(durationMs) || 0);
      total += 1;
      sumMs += ms;
      for (const b of buckets) {
        if (ms <= b.le) b.count += 1;
      }
      infCount += 1;
    },
    snapshot() {
      return {
        count: total,
        sumMs: Math.round(sumMs),
        avgMs: total > 0 ? Number((sumMs / total).toFixed(2)) : 0,
        buckets: [
          ...buckets.map((b) => ({ leMs: b.le, count: b.count })),
          { leMs: "+Inf", count: infCount }
        ]
      };
    }
  };
}

export function normalizeCommonToolArgAliases(toolName, rawArgs) {
  if (!rawArgs || typeof rawArgs !== "object" || Array.isArray(rawArgs)) return rawArgs;
  const t = String(toolName || "");
  let out = null;
  const copy = () => {
    if (!out) out = { ...rawArgs };
    return out;
  };
  const mapAlias = (fromKey, toKey) => {
    if (rawArgs[fromKey] !== undefined && rawArgs[toKey] === undefined) {
      const target = copy();
      target[toKey] = rawArgs[fromKey];
      delete target[fromKey];
    }
  };
  if (t === "fs_read" || t === "read_file" || t === "fs_edit" || t === "edit_file" || t === "write_file" || t === "code_intel") {
    mapAlias("path", "filePath");
    mapAlias("file_path", "filePath");
    mapAlias("start_line", "startLine");
    mapAlias("end_line", "endLine");
  }
  if (t === "fs_edit" || t === "edit_file") {
    mapAlias("old_str", "target");
    mapAlias("old_string", "target");
    mapAlias("new_str", "replacement");
    mapAlias("new_string", "replacement");
  }
  if (t === "fs_search" || t === "grep_search") {
    mapAlias("pattern", "query");
    mapAlias("root_dir", "rootDir");
    mapAlias("dir", "rootDir");
  }
  if (t === "exec_run" || t === "run_powershell") {
    mapAlias("cmd", "command");
  }
  return out || rawArgs;
}

export function createKernelExecutionPipeline({
  getConfig = () => ({}),
  evaluatePolicy,
  validatePaths = null,
  resolvePathForGuard = null,
  isSensitivePath = null,
  getToolGroup = () => null,
  isToolEnabledForGroups = () => true,
  resolveLockSlot = () => null,
  resourceLocker = null,
  privacyMasker = null,
  redactResult = (r) => ({ result: r, redactedCount: 0 }),
  sqliteAudit = null,
  jsonAudit = null,
  nerveEngine = null,
  spillDir = "",
  onTelemetryStart = null,
  onTelemetryFinish = null
} = {}) {
  const histogram = createLatencyHistogram();

  // Stage 1: W3C Trace Context + Latency Histogram + Live Telemetry Hooks
  async function stageTelemetryTrace(ctx, next) {
    const incomingTp = ctx.extra?._meta?.traceparent || ctx.callStore?.traceparent || "";
    ctx.trace = createChildTraceContext(incomingTp);
    ctx.startedAtMs = performance.now();
    ctx.startedIso = new Date().toISOString();
    if (!ctx.isInternalDelegation && ctx.args && typeof ctx.args === "object" && !Array.isArray(ctx.args)) {
      if (ctx.args._want !== undefined || ctx.args._format !== undefined) {
        ctx.wantSpec = typeof ctx.args._want === "string" ? ctx.args._want.trim() : "";
        ctx.outputFormat = typeof ctx.args._format === "string" ? ctx.args._format.trim().toLowerCase() : "";
        const nextArgs = { ...ctx.args };
        delete nextArgs._want;
        delete nextArgs._format;
        ctx.args = nextArgs;
      }
    }
    if (nerveEngine && !ctx.isInternalDelegation) {
      try { nerveEngine.prepareCall(ctx); } catch {}
    }
    const callToken = typeof onTelemetryStart === "function"
      ? onTelemetryStart(ctx)
      : null;
    ctx.callId = callToken || ctx.callStore?.activeCallId || "";
    try {
      const res = await next();
      return res;
    } finally {
      ctx.durationMs = Math.max(0, Math.round(performance.now() - ctx.startedAtMs));
      histogram.observe(ctx.durationMs);
      if (nerveEngine && !ctx.isInternalDelegation && !ctx._nerveCompleted) {
        try {
          nerveEngine.processCompletedCall(ctx);
          ctx._nerveCompleted = true;
        } catch {}
      }
      if (typeof onTelemetryFinish === "function") {
        try { onTelemetryFinish(ctx, callToken); } catch {}
      }
    }
  }

  // Stage 2: Two-Boundary Principal Isolation
  async function stageTwoBoundaryAuth(ctx, next) {
    const principal = String(ctx.callStore?.principal || ctx.principal || "local:stdio").trim();
    if (!principal) {
      ctx.blockedBy = "auth";
      ctx.ok = false;
      ctx.result = {
        isError: true,
        content: [{ type: "text", text: "Unauthorized: missing authenticated principal." }]
      };
      return ctx.result;
    }
    ctx.principal = principal;
    // Strip any raw bearer or header credentials from extra before downstream tool execution
    if (ctx.extra && typeof ctx.extra === "object" && ctx.extra.requestInfo?.headers) {
      const cleanHeaders = { ...ctx.extra.requestInfo.headers };
      delete cleanHeaders.authorization;
      delete cleanHeaders.cookie;
      ctx.extra = {
        ...ctx.extra,
        requestInfo: { ...ctx.extra.requestInfo, headers: cleanHeaders }
      };
    }
    return await next();
  }

  // Stage 3: Principal × Action × Resource Authorizer
  async function stageParAuthorizer(ctx, next) {
    const cfg = getConfig() || {};
    const store = ctx.callStore || null;

    // 3a. Client-scoped tool / group ACLs
    if (Array.isArray(store?.allowedTools) && store.allowedTools.length > 0) {
      if (!store.allowedTools.includes(ctx.toolName)) {
        ctx.blockedBy = "client_acl";
        ctx.ok = false;
        ctx.result = {
          isError: true,
          content: [{ type: "text", text: `Forbidden: client token is not permitted to invoke "${ctx.toolName}".` }]
        };
        return ctx.result;
      }
    }
    const effectiveGroups = Array.isArray(store?.allowedToolGroups) && store.allowedToolGroups.length > 0
      ? store.allowedToolGroups
      : cfg.enabledToolGroups;
    if (!ctx.isInternalDelegation && Array.isArray(effectiveGroups) && effectiveGroups.length > 0) {
      if (!isToolEnabledForGroups(ctx.toolName, effectiveGroups)) {
        const grp = getToolGroup(ctx.toolName) || "unknown";
        ctx.blockedBy = `group:${grp}`;
        ctx.ok = false;
        ctx.result = {
          isError: true,
          content: [{ type: "text", text: `Forbidden: tool "${ctx.toolName}" belongs to disabled group "${grp}".` }]
        };
        return ctx.result;
      }
    }
    if (!ctx.isInternalDelegation && Array.isArray(cfg.disabledModules) && cfg.disabledModules.length > 0) {
      const modId = classifyCapabilityModule(ctx.toolName);
      if (cfg.disabledModules.includes(modId)) {
        ctx.blockedBy = `module:${modId}`;
        ctx.ok = false;
        ctx.result = {
          isError: true,
          content: [{ type: "text", text: `Forbidden: capability module "${modId}" is currently disabled.` }]
        };
        return ctx.result;
      }
    }

    // 3b. PolicyEngine (Action capability check: securityProfile, pauseWrites, readOnlyMode, disableShell)
    if (typeof evaluatePolicy === "function") {
      const decision = evaluatePolicy(ctx.toolName, ctx.args || {}, cfg);
      if (decision && decision.allowed === false) {
        ctx.blockedBy = decision.blockedBy || "policy";
        ctx.ok = false;
        ctx.result = {
          isError: true,
          content: [{ type: "text", text: decision.reason || `Policy denied "${ctx.toolName}".` }]
        };
        return ctx.result;
      }
    }

    // 3c. Resource PathGuard pre-validation
    if (typeof validatePaths === "function" && typeof resolvePathForGuard === "function") {
      try {
        validatePaths(ctx.toolName, ctx.args || {}, {
          resolvePath: (p) => resolvePathForGuard(p, store),
          isSensitivePath: typeof isSensitivePath === "function" ? isSensitivePath : () => false
        });
      } catch (pathErr) {
        ctx.blockedBy = "path_guard";
        ctx.ok = false;
        ctx.result = {
          isError: true,
          content: [{ type: "text", text: `Resource access denied: ${pathErr?.message || pathErr}` }]
        };
        return ctx.result;
      }
    }

    return await next();
  }

  // Stage 4: Per-Resource Fine-Grained Mutex Locker
  async function stageResourceMutex(ctx, next) {
    if (!resourceLocker || ctx.isInternalDelegation) {
      return await next();
    }
    const slot = resolveLockSlot(ctx.toolName, ctx.args || {});
    if (!slot) {
      return await next();
    }
    const clientId = String(ctx.callStore?.clientId || ctx.principal || "local");
    const lease = await resourceLocker.acquire(slot, clientId, ctx.toolName);
    try {
      return await next();
    } finally {
      try { lease?.release?.(); } catch {}
    }
  }

  // Stage 5: Domain / Plugin / Federated Tool Executor (with Reversible Privacy Placeholder Unmasking)
  async function stageExecutor(ctx, next) {
    try {
      let execArgs = ctx.args || {};
      if (privacyMasker && !ctx.isInternalDelegation) {
        const unmasked = privacyMasker.unmaskArgs(execArgs);
        if (unmasked.restored > 0) {
          execArgs = unmasked.value;
          ctx.restoredPlaceholders = unmasked.restored;
        }
      }
      const rawOut = await ctx.handler(execArgs, ctx.extra || {});
      ctx.result = rawOut && typeof rawOut === "object" && Array.isArray(rawOut.content)
        ? rawOut
        : { content: [{ type: "text", text: typeof rawOut === "string" ? rawOut : JSON.stringify(rawOut ?? null, null, 2) }] };
      ctx.ok = !ctx.result.isError;
      if (!ctx.ok && !ctx.errorMessage) {
        const probe = extractResultMetricsAndError(ctx.toolName, ctx.args, ctx.result, ctx.blockedBy, "");
        ctx.errorMessage = probe.errorSummary;
        ctx.errorCode = probe.errorCode;
      }
    } catch (err) {
      ctx.ok = false;
      ctx.errorMessage = String(err?.message || err || "Tool execution failed");
      ctx.result = {
        isError: true,
        content: [{ type: "text", text: `Error in ${ctx.toolName}: ${ctx.errorMessage}` }]
      };
    }
    ctx.durationMs = Math.max(0, Math.round(performance.now() - (ctx.startedAtMs || performance.now())));
    if (nerveEngine && !ctx.isInternalDelegation && !ctx._nerveCompleted) {
      try {
        nerveEngine.processCompletedCall(ctx);
        ctx._nerveCompleted = true;
      } catch {}
    }
    return await next();
  }

  // Stage 6: Outbound Field Projection / Shape-Gated TOON + Token Budget Guard + Privacy + SecretShield
  async function stageSecretShield(ctx, next) {
    const cfg = getConfig() || {};
    const wantSpec = ctx.wantSpec || "";
    const outFmt = ctx.outputFormat || (cfg.autoToon === true ? "toon" : "");
    if (!ctx.isInternalDelegation && ctx.result && !ctx.result.isError && (wantSpec || outFmt === "toon") && Array.isArray(ctx.result.content)) {
      ctx.result = {
        ...ctx.result,
        content: ctx.result.content.map((block) => {
          if (!block || block.type !== "text" || typeof block.text !== "string") return block;
          const trimmed = block.text.trim();
          if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return block;
          try {
            let parsed = JSON.parse(trimmed);
            if (wantSpec) parsed = projectJsonFields(parsed, wantSpec);
            if (outFmt === "toon") {
              const toonRes = encodeShapeGatedToon(parsed);
              return { ...block, text: toonRes.encoded };
            }
            return { ...block, text: JSON.stringify(parsed) };
          } catch {
            return block;
          }
        })
      };
    }
    if (!ctx.isInternalDelegation && ctx.result && cfg.resultBudgetGuard !== false) {
      const budgetMax = Number(cfg.maxResultChars) > 4000 ? Number(cfg.maxResultChars) : 26_000;
      const guarded = guardMcpResultBudget(ctx.result, {
        toolName: ctx.toolName,
        maxChars: budgetMax,
        spillDir
      });
      if (guarded.folded) {
        ctx.result = guarded.result;
        ctx.budgetFoldedChars = guarded.savedChars;
      }
    }
    if (privacyMasker && cfg.privacyMasking === true && ctx.result && !ctx.isInternalDelegation) {
      const masked = privacyMasker.maskMcpResult(ctx.result);
      if (masked && masked.result) {
        ctx.result = masked.result;
        ctx.redactedCount = (ctx.redactedCount || 0) + (Number(masked.maskedCount) || 0);
      }
    }
    if (cfg.secretShield !== false && ctx.result) {
      const shielded = redactResult(ctx.result, { enabled: true });
      if (shielded && shielded.result) {
        ctx.result = shielded.result;
        ctx.redactedCount = (ctx.redactedCount || 0) + (Number(shielded.redactedCount) || 0);
      }
    }
    return await next();
  }

  // Outer Onion Audit Stage: wraps Auth + Authorizer + Mutex + Executor + SecretShield
  // so 100% of BOTH permitted AND denied/blocked calls are recorded in NIST AU-3 SQLite WAL.
  async function stageAudit(ctx, next) {
    try {
      return await next();
    } finally {
      if (ctx.isInternalDelegation) {
        // Top-level CQRS facade call records the single authoritative audit row.
      } else {
        const durationMs = Math.max(0, Math.round(performance.now() - (ctx.startedAtMs || performance.now())));
        const diag = extractResultMetricsAndError(
          ctx.toolName,
          ctx.args,
          ctx.result,
          ctx.blockedBy,
          ctx.errorMessage || ""
        );
        const detail = {
          ...summarizeAuditArgs(ctx.args),
          traceId: ctx.trace?.traceId || "",
          spanId: ctx.trace?.spanId || ""
        };
        if (diag.errorSummary) {
          detail.error = diag.errorSummary.slice(0, 320);
          detail.errorCode = diag.errorCode;
        }
        if (ctx.budgetFoldedChars > 0) {
          detail.budgetFoldedChars = ctx.budgetFoldedChars;
        }
        if (sqliteAudit) {
          try {
            sqliteAudit.record(ctx.toolName, detail, {
              ok: Boolean(ctx.ok),
              durationMs,
              principal: ctx.principal || ctx.callStore?.principal || "local",
              blockedBy: ctx.blockedBy || "",
              redactedCount: ctx.redactedCount || 0,
              errorCode: diag.errorCode,
              errorSummary: diag.errorSummary,
              inChars: diag.inChars,
              outChars: diag.outChars,
              estTokens: diag.estTokens
            });
          } catch {}
        }
        if (typeof jsonAudit === "function") {
          try {
            jsonAudit(ctx.toolName, {
              ok: Boolean(ctx.ok),
              durationMs,
              principal: ctx.principal || ctx.callStore?.principal || "local",
              blockedBy: ctx.blockedBy || undefined,
              errorCode: diag.errorCode || undefined,
              error: diag.errorSummary ? diag.errorSummary.slice(0, 240) : undefined,
              inChars: diag.inChars,
              outChars: diag.outChars,
              estTokens: diag.estTokens,
              traceId: ctx.trace?.traceId
            });
          } catch {}
        }
      }
    }
  }

  const pipeline = composeOnionMiddleware([
    stageTelemetryTrace,
    stageAudit,
    stageTwoBoundaryAuth,
    stageParAuthorizer,
    stageResourceMutex,
    stageExecutor,
    stageSecretShield
  ]);

  async function executeTool({
    toolName,
    args = {},
    extra = {},
    handler,
    callStore = null,
    principal = "",
    isInternalDelegation = false
  }) {
    const normalizedArgs = normalizeCommonToolArgAliases(toolName, args);
    const ctx = {
      toolName,
      args: normalizedArgs,
      extra,
      handler,
      callStore,
      principal,
      isInternalDelegation,
      ok: true,
      blockedBy: "",
      redactedCount: 0,
      durationMs: 0,
      result: null
    };
    await pipeline(ctx, async () => ctx.result);
    return ctx.result;
  }

  return {
    executeTool,
    getHistogramSnapshot: () => histogram.snapshot()
  };
}
