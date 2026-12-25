// RTK-inspired command output compactor: strips ANSI/spinner noise and folds repetitive PASS runs
// while preserving 100% of failure/error lines, stack traces, and final summary lines.

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const KEEP_IMPORTANT_RE = /(?:✖|✗|\bFAIL(?:ED|URE)?\b|\bERROR\b|Error:|Exception|AssertionError|Traceback|panic:|fatal:|^\s*at\s+\S+:\d+|\btests\s+\d+|\bpass\s+\d+|\bfail\s+\d+|\bSummary\b|^ExitCode:|^diff --git|^@@\s)/i;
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

export function compactCommandOutput(rawText, { mode = "auto", thresholdChars = 2500 } = {}) {
  const input = typeof rawText === "string" ? rawText : String(rawText ?? "");
  if (!input || mode === false || mode === "off") {
    return { text: input, compacted: false, savedPct: 0, beforeChars: input.length, afterChars: input.length };
  }

  const hadAnsi = ANSI_RE.test(input);
  ANSI_RE.lastIndex = 0;
  const hadSpinnerCr = /\r(?!\n)/.test(input);
  const forced = mode === true || mode === "on";

  if (!forced && !hadAnsi && !hadSpinnerCr && input.length < thresholdChars) {
    return { text: input, compacted: false, savedPct: 0, beforeChars: input.length, afterChars: input.length };
  }

  const cleaned = collapseCarriageReturns(hadAnsi ? input.replace(ANSI_RE, "") : input);
  const rawLines = cleaned.split("\n");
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
