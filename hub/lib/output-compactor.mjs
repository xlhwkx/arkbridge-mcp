// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compressSemanticCommandOutput } from "./cli-semantic-compressor.mjs";
import { indexSpilledPayload } from "./payload-spill-store.mjs";
import { tryDistillOversizedJsonPayload } from "./aci-enhancer.mjs";

// RTK-inspired command output compactor, Semantic CLI Dehydrator & SQLite FTS5 Spill-Over Guard:
// 1. Applies command-family semantic dehydration (test/git/lint/infra) + ANSI/spinner stripping.
// 2. Guards against >26KB single-call payloads that prematurely trigger Web LLM context compaction,
//    indexing the full verbatim text into a bounded SQLite WAL FTS5 table (`payloadId`) + local file
//    so targeted BM25 snippets or exact line ranges remain 100% retrievable via `fs_read`.

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const KEEP_IMPORTANT_RE = /(?:✖|✗|\bFAIL(?:ED|URE)?\b|\bERROR\\b|\bERROR\b|Error:|Exception|AssertionError|Traceback|panic:|fatal:|^\s*at\s+\S+:\d+|\btests\s+\d+|\bpass\s+\d+|\bfail\s+\d+|\bSummary\b|^ExitCode:|^diff --git|^@@\s)/i;
const PASS_LINE_RE = /^\s*(?:✔|✓|ok\s+\d+|PASS\b|PASSED\b|\.\.\.\s*ok\b|---\s*PASS:|test\s+.*\.\.\.\s*ok)/i;

function collapseCarriageReturns(raw) {
  if (!raw.includes("\r")) return raw;
  return raw
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      if (!line.includes("\r")) return line;
      const parts = line.split("\r").filter((p) => p.length > 0);
      return parts.length ? parts[parts.length - 1] : "";
    })
    .join("\n");
}

const ERROR_FRAME_RE = /(?:✖|✗|\bFAIL(?:ED|URE)?\b|\bERROR\b|Error:|Exception|AssertionError|Traceback|panic:|fatal:|SyntaxError|TypeError|ReferenceError|cannot find|undefined:|^\s*at\s+\S+:\d+|\.go:\d+:\d+:|\.ts\(\d+,\d+\):|error TS\d+|error\[E\d+\])/i;

export function distillFailureOutput(rawText, { maxChars = 4800, tailLines = 30 } = {}) {
  const input = typeof rawText === "string" ? rawText : String(rawText ?? "");
  if (!input || input.length <= maxChars) {
    return { text: input, distilled: false, savedPct: 0, beforeChars: input.length, afterChars: input.length };
  }
  const lines = input.split("\n");
  if (lines.length <= tailLines + 12) {
    return { text: input, distilled: false, savedPct: 0, beforeChars: input.length, afterChars: input.length };
  }
  const tailStart = Math.max(0, lines.length - tailLines);
  const pickedIdx = new Set();
  const frameBudget = Math.floor(maxChars * 0.58);
  let frameChars = 0;

  for (let i = 0; i < tailStart; i++) {
    if (ERROR_FRAME_RE.test(lines[i])) {
      for (let k = Math.max(0, i - 1); k <= Math.min(tailStart - 1, i + 2); k++) {
        if (!pickedIdx.has(k)) {
          const ln = lines[k];
          if (frameChars + ln.length + 1 > frameBudget) break;
          pickedIdx.add(k);
          frameChars += ln.length + 1;
        }
      }
      if (frameChars >= frameBudget) break;
    }
  }

  const orderedFrames = [...pickedIdx].sort((a, b) => a - b);
  const frameLines = [];
  let prev = -2;
  for (const idx of orderedFrames) {
    if (prev >= 0 && idx > prev + 1) frameLines.push("...");
    frameLines.push(`L${idx + 1}: ${lines[idx]}`);
    prev = idx;
  }

  const tailSlice = lines.slice(tailStart).join("\n");
  const header = frameLines.length > 0
    ? `[Error-First Digest: ${orderedFrames.length} error/stack lines extracted from ${lines.length} total lines]\n${frameLines.join("\n")}\n\n[Tail (last ${lines.length - tailStart} lines)]\n`
    : `[Error-First Tail (last ${lines.length - tailStart} of ${lines.length} lines)]\n`;

  const out = `${header}${tailSlice}`;
  if (out.length >= input.length * 0.92) {
    return { text: input, distilled: false, savedPct: 0, beforeChars: input.length, afterChars: input.length };
  }
  const savedPct = Math.round(((input.length - out.length) / input.length) * 100);
  const tagged = `${out}\n[Error-First compact: ${input.length} -> ${out.length} chars, -${savedPct}%]`;
  return { text: tagged, distilled: true, savedPct, beforeChars: input.length, afterChars: tagged.length };
}

export function compactCommandOutput(rawText, { mode = "auto", thresholdChars = 2500, command = "", isError = false } = {}) {
  const input = typeof rawText === "string" ? rawText : String(rawText ?? "");
  if (!input || mode === false || mode === "off") {
    return { text: input, compacted: false, savedPct: 0, beforeChars: input.length, afterChars: input.length };
  }

  const hadAnsi = ANSI_RE.test(input);
  ANSI_RE.lastIndex = 0;
  const hadSpinnerCr = /\r(?!\n)/.test(input);
  const forced = mode === true || mode === "on";

  const cleanedBase = collapseCarriageReturns(hadAnsi ? input.replace(ANSI_RE, "") : input);

  // Stage 0: Error-First Hydration for long failing outputs (preserves error frames + stack + tail)
  if (isError && cleanedBase.length > 4800) {
    const ef = distillFailureOutput(cleanedBase, { maxChars: 4800, tailLines: 30 });
    if (ef.distilled) {
      return {
        text: ef.text,
        compacted: true,
        family: "error-first",
        savedPct: ef.savedPct,
        beforeChars: input.length,
        afterChars: ef.afterChars
      };
    }
  }

  // Stage A: Command-family semantic dehydration (test/git/lint/infra) when command context is known
  if (command) {
    const sem = compressSemanticCommandOutput(cleanedBase, {
      command,
      bypass: false,
      minChars: forced ? 300 : Math.min(1200, thresholdChars)
    });
    if (sem.compressed) {
      const tagged = `${sem.text}\n[RTK compact (${sem.family}): ${input.length} -> ${sem.afterChars} chars, -${sem.savedPct}%]`;
      return {
        text: tagged,
        compacted: true,
        family: sem.family,
        savedPct: sem.savedPct,
        beforeChars: input.length,
        afterChars: tagged.length
      };
    }
  }

  if (!forced && !hadAnsi && !hadSpinnerCr && input.length < thresholdChars) {
    return { text: input, compacted: false, savedPct: 0, beforeChars: input.length, afterChars: input.length };
  }

  const rawLines = cleanedBase.split("\n");
  const outLines = [];

  // Pass 1: fold runs of >= 6 consecutive passing lines
  let passRun = [];
  const flushPassRun = () => {
    if (passRun.length === 0) return;
    if (passRun.length >= 6) {
      outLines.push(passRun[0]);
      outLines.push(`... [${passRun.length - 2} passing lines omitted by RTK compactor] ...`);
      outLines.push(passRun[passRun.length - 1]);
    } else {
      for (const l of passRun) outLines.push(l);
    }
    passRun = [];
  };

  for (const line of rawLines) {
    if (PASS_LINE_RE.test(line) && !KEEP_IMPORTANT_RE.test(line)) {
      passRun.push(line);
    } else {
      flushPassRun();
      outLines.push(line);
    }
  }
  flushPassRun();

  // Pass 2: collapse >= 4 identical consecutive lines & excessive blank runs
  const deduped = [];
  let i = 0;
  let blankStreak = 0;
  while (i < outLines.length) {
    const cur = outLines[i];
    if (cur.trim() === "") {
      blankStreak += 1;
      if (blankStreak <= 2) deduped.push("");
      i += 1;
      continue;
    }
    blankStreak = 0;
    let j = i + 1;
    while (j < outLines.length && outLines[j] === cur) j += 1;
    const count = j - i;
    if (count >= 4 && !KEEP_IMPORTANT_RE.test(cur)) {
      deduped.push(`${cur} [×${count}]`);
    } else {
      for (let k = i; k < j; k++) deduped.push(outLines[k]);
    }
    i = j;
  }

  let result = deduped.join("\n");
  const beforeChars = input.length;
  const afterChars = result.length;
  const savedChars = Math.max(0, beforeChars - afterChars);
  const savedPct = beforeChars > 0 ? Math.round((savedChars / beforeChars) * 100) : 0;

  if (savedChars >= 200 || savedPct >= 10) {
    result = `${result}\n[RTK compact: ${beforeChars} -> ${afterChars} chars, -${savedPct}%]`;
    return { text: result, compacted: true, savedPct, beforeChars, afterChars: result.length };
  }
  if (hadAnsi || hadSpinnerCr) {
    return { text: result, compacted: result !== input, savedPct, beforeChars, afterChars: result.length };
  }
  return { text: input, compacted: false, savedPct: 0, beforeChars, afterChars: beforeChars };
}

const BUDGET_EXEMPT_TOOLS = new Set(["repo_pack"]);
const JSON_DISTILL_EXEMPT_TOOLS = new Set(["repo_pack", "fs_read", "read_file", "batch_read", "read_output", "search_output"]);
const JSON_REVERSIBLE_MIN_CHARS = 13_500;

export function guardMcpResultBudget(
  result,
  {
    toolName = "",
    maxChars = 26_000,
    spillDir = ""
  } = {}
) {
  if (!result || !Array.isArray(result.content) || BUDGET_EXEMPT_TOOLS.has(toolName)) {
    return { result, folded: false, savedChars: 0, spillPath: null, payloadId: null };
  }
  const cap = Math.max(4000, Number(maxChars) || 26_000);
  const canJsonDistill = !JSON_DISTILL_EXEMPT_TOOLS.has(toolName);
  let folded = false;
  let savedChars = 0;
  let lastSpillPath = null;
  let lastPayloadId = null;

  const nextContent = result.content.map((block) => {
    if (!block || block.type !== "text" || typeof block.text !== "string") {
      return block;
    }
    const raw = block.text;
    const eligibleForJsonCheck = canJsonDistill && raw.length >= Math.min(cap, JSON_REVERSIBLE_MIN_CHARS) && /[\{\[]/.test(raw);
    if (raw.length <= cap && !eligibleForJsonCheck) {
      return block;
    }
    let body = raw;
    let contextTail = "";
    const ctxIdx = raw.lastIndexOf("\n\n[ARKBRIDGE_CONTEXT]");
    if (ctxIdx > 0) {
      body = raw.slice(0, ctxIdx);
      contextTail = raw.slice(ctxIdx);
    }
    if (body.length <= cap && !eligibleForJsonCheck) return block;

    const persistSpill = () => {
      let sp = null;
      let pid = null;
      try {
        const targetDir = spillDir || path.join(os.tmpdir(), "arkbridge-spill");
        fs.mkdirSync(targetDir, { recursive: true });
        const hash = crypto.createHash("sha1").update(body).digest("hex").slice(0, 10);
        sp = path.join(targetDir, `spill_${toolName || "tool"}_${Date.now()}_${hash}.txt`);
        fs.writeFileSync(sp, body, "utf8");
        lastSpillPath = sp;
        const indexed = indexSpilledPayload({
          spillDir: targetDir,
          toolName: toolName || "tool",
          body,
          spillPath: sp
        });
        if (indexed?.payloadId) {
          pid = indexed.payloadId;
          lastPayloadId = pid;
        }
      } catch {}
      return { spillPath: sp, payloadId: pid };
    };

    if (eligibleForJsonCheck) {
      // Test parse/distill first before creating spill file when body.length <= cap
      const probe = tryDistillOversizedJsonPayload(body, { minCharsToDistill: Math.min(cap, JSON_REVERSIBLE_MIN_CHARS) });
      if (probe) {
        const { spillPath, payloadId } = persistSpill();
        const distilled = tryDistillOversizedJsonPayload(body, {
          spillPath,
          payloadId,
          minCharsToDistill: Math.min(cap, JSON_REVERSIBLE_MIN_CHARS)
        }) || probe;
        const finalJsonText = `${distilled}${contextTail}`;
        folded = true;
        savedChars += Math.max(0, raw.length - finalJsonText.length);
        return { ...block, text: finalJsonText };
      }
      if (body.length <= cap) return block;
    }

    const { spillPath, payloadId } = persistSpill();

    const headBudget = Math.floor(cap * 0.52);
    const tailBudget = Math.floor(cap * 0.30);
    const head = body.slice(0, headBudget);
    const tail = body.slice(-tailBudget);
    const middle = body.slice(headBudget, body.length - tailBudget);

    const middleLines = middle.split("\n");
    const rescued = [];
    for (const ln of middleLines) {
      if (KEEP_IMPORTANT_RE.test(ln)) {
        rescued.push(ln.slice(0, 220));
        if (rescued.length >= 25) break;
      }
    }
    const rescuedBlock = rescued.length > 0
      ? `\n--- [Rescued ${rescued.length} error/summary lines from omitted middle] ---\n${rescued.join("\n")}\n`
      : "\n";

    const omittedChars = body.length - head.length - tail.length;
    const ftsHint = payloadId
      ? ` FTS5 PayloadId: ${payloadId} (BM25 search via fs_read(action="search_output", payloadId="${payloadId}", query="...") or slice via fs_read(action="read_output", payloadId="${payloadId}", startLine=..., endLine=...)).`
      : "";
    const spillHint = spillPath ? ` Full verbatim output (${body.length} chars) saved at: ${spillPath}.${ftsHint}` : "";
    const foldedBody =
      `${head}\n` +
      `... [RTK compact: ${body.length} -> ${head.length + tail.length + rescuedBlock.length} chars; omitted ${omittedChars} middle chars to prevent Web context compaction.${spillHint}] ...` +
      `${rescuedBlock}${tail}${contextTail}`;

    folded = true;
    savedChars += Math.max(0, raw.length - foldedBody.length);
    return { ...block, text: foldedBody };
  });

  if (!folded) return { result, folded: false, savedChars: 0, spillPath: null, payloadId: null };
  return {
    result: { ...result, content: nextContent },
    folded: true,
    savedChars,
    spillPath: lastSpillPath,
    payloadId: lastPayloadId
  };
}
