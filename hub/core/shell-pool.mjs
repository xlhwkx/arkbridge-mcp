import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { killProcessTreeBestEffort, stripPowershellClixml } from "../lib/exec-utils.mjs";
import { buildEnrichedChildEnv } from "../lib/toolchain-env.mjs";

const IS_WIN = process.platform === "win32";
const PROGRESS_THROTTLE_MS = 250;
const WORKER_READY_TIMEOUT_MS = 12_000;
const MAX_LINE_BUFFER_BYTES = 32 * 1024 * 1024;
const MAX_CONSECUTIVE_START_FAILURES = 3;
const START_FAILURE_COOLDOWN_MS = 30_000;

function extractProgressTail(rawText, maxLines = 2, maxChars = 160) {
  const s = String(rawText || "");
  if (!s) return "";
  const lines = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return "";
  const picked = lines.slice(-maxLines).join("\n");
  return picked.length > maxChars ? picked.slice(0, maxChars - 1) + "…" : picked;
}

function buildWorkerBootstrapLine(readyToken) {
  // Single-line PowerShell 5.1 resident loop fed to `powershell.exe -Command -`.
  // Pre-warms JSON, Base64, Location, and ScriptBlock pipelines once at startup
  // so even the very first real command hits <15ms warm execution latency.
  return [
    "try { $null = & chcp.com 65001 2>$null } catch {}",
    "$__hub_u8=[System.Text.UTF8Encoding]::new($false)",
    "[Console]::InputEncoding=$__hub_u8",
    "[Console]::OutputEncoding=$__hub_u8",
    "$OutputEncoding=$__hub_u8",
    "$ProgressPreference='SilentlyContinue'",
    "$null=(ConvertFrom-Json '{\"a\":1}')",
    "$null=[Convert]::ToBase64String($__hub_u8.GetBytes('x'))",
    "try { Push-Location -LiteralPath (Get-Location).ProviderPath; Pop-Location } catch {}",
    "$null=(& ([scriptblock]::Create('\"\"')) *>&1 | ForEach-Object { $_ })",
    `[Console]::Out.WriteLine('${readyToken}')`,
    "[Console]::Out.Flush()",
    "$__hub_basePath = $env:PATH",
    "while ($null -ne ($__hub_line=[Console]::In.ReadLine())) { " +
      "if (-not $__hub_line) { continue }; " +
      "$__hub_req=$null; " +
      "try { $__hub_req=ConvertFrom-Json $__hub_line } catch { continue }; " +
      "if ($__hub_req.quit) { break }; " +
      "$__hub_nonce=[string]$__hub_req.nonce; " +
      "$__hub_cwd=[string]$__hub_req.cwd; " +
      "$__hub_ec=0; $__hub_pushed=$false; $__hub_hadPsErr=$false; " +
      "$global:LASTEXITCODE=0; $ErrorActionPreference='Continue'; $ProgressPreference='SilentlyContinue'; " +
      "try { " +
        "if ($__hub_cwd) { " +
          "if (-not (Test-Path -LiteralPath $__hub_cwd -PathType Container)) { throw ('Working directory not found: ' + $__hub_cwd) }; " +
          "Push-Location -LiteralPath $__hub_cwd -ErrorAction Stop; $__hub_pushed=$true; " +
          "$__hub_extraBins=@(); $__hub_probe=$__hub_cwd; " +
          "for ($__i=0; $__i -lt 4 -and $__hub_probe; $__i++) { " +
            "$__nm=Join-Path $__hub_probe 'node_modules\\.bin'; if (Test-Path -LiteralPath $__nm -PathType Container) { $__hub_extraBins += $__nm }; " +
            "$__vv=Join-Path $__hub_probe '.venv\\Scripts'; if (Test-Path -LiteralPath $__vv -PathType Container) { $__hub_extraBins += $__vv }; " +
            "$__par=Split-Path -Parent $__hub_probe; if (-not $__par -or $__par -eq $__hub_probe) { break }; $__hub_probe=$__par " +
          "}; " +
          "if ($__hub_extraBins.Count -gt 0) { $env:PATH = (($__hub_extraBins -join ';') + ';' + $__hub_basePath) } " +
        "}; " +
        "$__hub_cmd=$__hub_u8.GetString([Convert]::FromBase64String([string]$__hub_req.cmdB64)); " +
        "$__hub_sb=[scriptblock]::Create($__hub_cmd); " +
        "& $__hub_sb *>&1 | ForEach-Object { " +
          "if ($_ -is [System.Management.Automation.ErrorRecord]) { " +
            "$__hub_s=$_.ToString(); " +
            "if ($_.FullyQualifiedErrorId -ne 'NativeCommandError' -and $_.FullyQualifiedErrorId -ne 'NativeCommandErrorMessage') { $__hub_hadPsErr=$true }; " +
            "[Console]::Out.WriteLine('E:' + [Convert]::ToBase64String($__hub_u8.GetBytes($__hub_s + \"`n\"))) " +
          "} elseif ($_ -is [System.Management.Automation.WarningRecord]) { " +
            "[Console]::Out.WriteLine('E:' + [Convert]::ToBase64String($__hub_u8.GetBytes('WARNING: ' + $_.Message + \"`n\"))) " +
          "} elseif ($_ -is [System.Management.Automation.InformationRecord]) { " +
            "[Console]::Out.WriteLine('O:' + [Convert]::ToBase64String($__hub_u8.GetBytes($_.ToString() + \"`n\"))) " +
          "} elseif ($_ -is [string]) { " +
            "[Console]::Out.WriteLine('O:' + [Convert]::ToBase64String($__hub_u8.GetBytes($_ + \"`n\"))) " +
          "} elseif ($null -ne $_) { " +
            "$__hub_s=($_ | Out-String).TrimEnd(\"`r\", \"`n\"); " +
            "[Console]::Out.WriteLine('O:' + [Convert]::ToBase64String($__hub_u8.GetBytes($__hub_s + \"`n\"))) " +
          "}; " +
          "[Console]::Out.Flush() " +
        "}; " +
        "if ($global:LASTEXITCODE -and $global:LASTEXITCODE -ne 0) { $__hub_ec=[int]$global:LASTEXITCODE } " +
        "elseif ($__hub_hadPsErr) { $__hub_ec=1 } " +
      "} catch { " +
        "$__hub_em=($_ | Out-String).TrimEnd(\"`r\", \"`n\"); " +
        "if (-not $__hub_em) { $__hub_em=$_.Exception.Message }; " +
        "[Console]::Out.WriteLine('E:' + [Convert]::ToBase64String($__hub_u8.GetBytes($__hub_em + \"`n\"))); " +
        "[Console]::Out.Flush(); " +
        "$__hub_ec=if ($global:LASTEXITCODE -and $global:LASTEXITCODE -ne 0) { [int]$global:LASTEXITCODE } else { 1 } " +
      "} finally { " +
        "$env:PATH = $__hub_basePath; " +
        "if ($__hub_pushed) { try { Pop-Location -ErrorAction SilentlyContinue } catch {} } " +
      "}; " +
      "[Console]::Out.WriteLine('__HUB_SH_DONE_' + $__hub_nonce + ':' + $__hub_ec + '__'); " +
      "[Console]::Out.Flush() " +
    "}"
  ].join("; ") + "\n";
}

export function createWarmShellPool({ defaultCwd, maxIdleMs = 1_800_000, maxUsesPerWorker = 200 } = {}) {
  let poolClosed = false;
  let worker = null;
  let activeJob = null;
  let reservingStart = false;
  let refillTimer = null;
  let consecutiveStartFailures = 0;
  let lastStartFailureMs = 0;

  const stats = {
    warmHits: 0,
    fallbacksBusy: 0,
    fallbacksUnavailable: 0,
    timeouts: 0,
    aborts: 0,
    workerRestarts: 0,
    workerStarts: 0
  };

  function resolveWorkerIdleCwd() {
    try {
      const root = path.parse(os.tmpdir()).root;
      if (root && fs.existsSync(root)) return root;
    } catch {}
    return os.tmpdir();
  }

  function resolveCommandDefaultCwd() {
    try {
      if (defaultCwd && fs.existsSync(defaultCwd) && fs.statSync(defaultCwd).isDirectory()) {
        return defaultCwd;
      }
    } catch {}
    return process.cwd();
  }

  function clearIdleTimer(w) {
    if (w && w.idleTimer) {
      clearTimeout(w.idleTimer);
      w.idleTimer = null;
    }
  }

  function resetIdleTimer(w) {
    if (!w || w !== worker || w.closed || poolClosed) return;
    clearIdleTimer(w);
    if (maxIdleMs > 0) {
      w.idleTimer = setTimeout(() => {
        if (worker === w && !activeJob && !reservingStart) {
          disposeWorker(w, { immediate: false, refill: false });
        }
      }, maxIdleMs);
      if (typeof w.idleTimer.unref === "function") w.idleTimer.unref();
    }
  }

  function scheduleRefill(delayMs = 20) {
    if (!IS_WIN || poolClosed) return;
    if (refillTimer) return;
    if (consecutiveStartFailures >= MAX_CONSECUTIVE_START_FAILURES && (Date.now() - lastStartFailureMs) < START_FAILURE_COOLDOWN_MS) {
      return;
    }
    refillTimer = setTimeout(() => {
      refillTimer = null;
      if (poolClosed) return;
      if (!worker || worker.closed) {
        startWorker().catch(() => {});
      }
    }, delayMs);
    if (typeof refillTimer.unref === "function") refillTimer.unref();
  }

  function disposeWorker(w, { immediate = true, refill = false } = {}) {
    if (!w) return;
    const wasCurrent = worker === w;
    w.disposedByHost = true;
    w.closed = true;
    clearIdleTimer(w);
    if (w.readyTimer) {
      clearTimeout(w.readyTimer);
      w.readyTimer = null;
    }
    if (wasCurrent) worker = null;

    const proc = w.child;
    const pid = proc?.pid;
    if (immediate) {
      try { proc?.stdin?.destroy(); } catch {}
      try { proc?.stdout?.destroy(); } catch {}
      try { proc?.stderr?.destroy(); } catch {}
      try { proc?.unref?.(); } catch {}
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        killProcessTreeBestEffort(pid, proc);
      }
    } else {
      try {
        if (proc?.stdin && !proc.stdin.destroyed && proc.stdin.writable) {
          proc.stdin.write("{\"quit\":true}\n");
          proc.stdin.end();
        }
      } catch {}
      const killTimer = setTimeout(() => {
        if (proc && proc.exitCode === null && proc.signalCode === null) {
          killProcessTreeBestEffort(pid, proc);
        }
      }, 400);
      if (typeof killTimer.unref === "function") killTimer.unref();
    }

    if (refill && !poolClosed) {
      stats.workerRestarts += 1;
      scheduleRefill(20);
    }
  }

  function startWorker() {
    if (!IS_WIN || poolClosed) return Promise.resolve(null);
    if (worker && !worker.closed) {
      if (worker.ready) return Promise.resolve(worker);
      if (worker.readyPromise) return worker.readyPromise;
    }
    if (consecutiveStartFailures >= MAX_CONSECUTIVE_START_FAILURES && (Date.now() - lastStartFailureMs) < START_FAILURE_COOLDOWN_MS) {
      return Promise.resolve(null);
    }

    const readyToken = `__HUB_SH_READY_${crypto.randomBytes(8).toString("hex")}__`;
    let child;
    try {
      child = spawn(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "-"],
        {
          cwd: resolveWorkerIdleCwd(),
          env: buildEnrichedChildEnv({ cwd: resolveCommandDefaultCwd() }),
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"]
        }
      );
    } catch {
      consecutiveStartFailures += 1;
      lastStartFailureMs = Date.now();
      return Promise.resolve(null);
    }

    stats.workerStarts += 1;
    const w = {
      child,
      ready: false,
      closed: false,
      disposedByHost: false,
      uses: 0,
      lineBuf: "",
      idleTimer: null,
      readyTimer: null,
      readyPromise: null
    };
    worker = w;

    w.readyPromise = new Promise((resolve) => {
      let settled = false;
      const settleReady = (val) => {
        if (settled) return;
        settled = true;
        if (w.readyTimer) {
          clearTimeout(w.readyTimer);
          w.readyTimer = null;
        }
        resolve(val);
      };

      w.readyTimer = setTimeout(() => {
        consecutiveStartFailures += 1;
        lastStartFailureMs = Date.now();
        disposeWorker(w, { immediate: true, refill: false });
        settleReady(null);
      }, WORKER_READY_TIMEOUT_MS);
      if (typeof w.readyTimer.unref === "function") w.readyTimer.unref();

      const handleWorkerGone = (exitCode) => {
        const hadReady = w.ready;
        const disposedByHost = w.disposedByHost;
        const job = activeJob && activeJob.worker === w ? activeJob : null;
        if (!hadReady && !disposedByHost && !w.closed) {
          consecutiveStartFailures += 1;
          lastStartFailureMs = Date.now();
        }
        if (worker === w) worker = null;
        w.closed = true;
        clearIdleTimer(w);
        settleReady(null);

        if (job) {
          // Process exited mid-command (e.g. command ran `exit N` or worker crashed)
          const code = typeof exitCode === "number" ? exitCode : 1;
          job.finishOnWorkerExit(code);
          if (!poolClosed && !disposedByHost) {
            stats.workerRestarts += 1;
            scheduleRefill(20);
          }
        } else if (hadReady && !disposedByHost && !poolClosed) {
          stats.workerRestarts += 1;
          scheduleRefill(50);
        }
      };

      const processLine = (rawLine) => {
        const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
        if (!line) return;
        if (!w.ready) {
          if (line === readyToken) {
            w.ready = true;
            consecutiveStartFailures = 0;
            resetIdleTimer(w);
            settleReady(w);
          }
          return;
        }
        const job = activeJob && activeJob.worker === w ? activeJob : null;
        if (!job) return;

        if (line.startsWith(job.donePrefix) && line.endsWith("__")) {
          const codeStr = line.slice(job.donePrefix.length, -2);
          if (/^-?\d+$/.test(codeStr)) {
            job.finishSuccess(parseInt(codeStr, 10));
            return;
          }
        }
        if (line.startsWith("O:")) {
          try {
            const decoded = Buffer.from(line.slice(2), "base64").toString("utf8");
            job.appendStdout(decoded);
          } catch {}
          return;
        }
        if (line.startsWith("E:")) {
          try {
            const decoded = Buffer.from(line.slice(2), "base64").toString("utf8");
            job.appendStderr(decoded);
          } catch {}
          return;
        }
        // Raw stdout written directly via [Console]::WriteLine bypassing PS pipeline
        job.appendStdout(`${line}\n`);
      };

      child.stdin.on("error", () => {
        if (!w.closed) {
          disposeWorker(w, { immediate: true, refill: false });
          handleWorkerGone(1);
        }
      });

      child.stdout.setEncoding("utf8").on("data", (chunk) => {
        w.lineBuf += chunk;
        if (w.lineBuf.length > MAX_LINE_BUFFER_BYTES) {
          w.lineBuf = "";
          const job = activeJob && activeJob.worker === w ? activeJob : null;
          disposeWorker(w, { immediate: true, refill: true });
          if (job) {
            job.appendStderr("\n[Warm shell worker output line exceeded 32MB buffer cap; worker recycled]");
            job.finishOnWorkerExit(1);
          }
          return;
        }
        let nlIdx;
        while ((nlIdx = w.lineBuf.indexOf("\n")) >= 0) {
          const line = w.lineBuf.slice(0, nlIdx);
          w.lineBuf = w.lineBuf.slice(nlIdx + 1);
          processLine(line);
        }
      });

      child.stderr.setEncoding("utf8").on("data", (chunk) => {
        const job = activeJob && activeJob.worker === w ? activeJob : null;
        if (job && chunk) job.appendStderr(chunk);
      });

      child.on("error", () => {
        if (!w.closed) {
          w.closed = true;
          handleWorkerGone(1);
        }
      });

      child.on("close", (code) => {
        if (w.lineBuf) {
          const rem = w.lineBuf;
          w.lineBuf = "";
          processLine(rem);
        }
        handleWorkerGone(code);
      });

      try {
        child.stdin.write(buildWorkerBootstrapLine(readyToken));
      } catch {
        consecutiveStartFailures += 1;
        lastStartFailureMs = Date.now();
        disposeWorker(w, { immediate: true, refill: false });
        settleReady(null);
      }
    });

    return w.readyPromise;
  }

  async function prewarm() {
    if (!IS_WIN || poolClosed) return false;
    const w = await startWorker();
    return Boolean(w && w.ready && !w.closed);
  }

  async function run({
    command,
    cwd,
    timeoutMs = 30_000,
    maxOutputChars = 32_000,
    signal = null,
    onProgressTail = null
  } = {}) {
    if (!IS_WIN || poolClosed) {
      stats.fallbacksUnavailable += 1;
      return null;
    }
    if (signal?.aborted) {
      stats.aborts += 1;
      return {
        exitCode: 130,
        timedOut: false,
        aborted: true,
        isError: true,
        stdout: "",
        stderr: "[Aborted: client disconnected before process launch]",
        warmHit: true
      };
    }
    // Concurrency safety: never serialize behind an active command or in-flight startup claim
    if (activeJob || reservingStart) {
      stats.fallbacksBusy += 1;
      return null;
    }

    let w = worker && worker.ready && !worker.closed ? worker : null;
    if (!w) {
      reservingStart = true;
      try {
        const waitMs = Math.min(Number(timeoutMs) > 0 ? Number(timeoutMs) : 5000, 6000);
        const startPromise = startWorker();
        w = await new Promise((resolve) => {
          let done = false;
          const finishWait = (val) => {
            if (done) return;
            done = true;
            if (waitTimer) clearTimeout(waitTimer);
            if (signal && onAbortWait) {
              try { signal.removeEventListener("abort", onAbortWait); } catch {}
            }
            resolve(val);
          };
          const waitTimer = setTimeout(() => finishWait(null), waitMs);
          if (typeof waitTimer.unref === "function") waitTimer.unref();
          const onAbortWait = () => finishWait(null);
          if (signal) signal.addEventListener("abort", onAbortWait, { once: true });
          startPromise.then((readyW) => finishWait(readyW), () => finishWait(null));
        });
      } finally {
        reservingStart = false;
      }
      if (signal?.aborted) {
        stats.aborts += 1;
        return {
          exitCode: 130,
          timedOut: false,
          aborted: true,
          isError: true,
          stdout: "",
          stderr: "[Aborted: client disconnected before command dispatch]",
          warmHit: true
        };
      }
      if (!w || !w.ready || w.closed || poolClosed || activeJob) {
        stats.fallbacksUnavailable += 1;
        return null;
      }
    }

    clearIdleTimer(w);
    const effectiveMaxOut = Number(maxOutputChars) > 0 ? Number(maxOutputChars) : 32_000;
    const maxStderrChars = Math.max(4000, Math.min(16_000, effectiveMaxOut));
    const headBudget = Math.max(1000, Math.floor(effectiveMaxOut * 0.4));
    const tailBudget = Math.max(1000, effectiveMaxOut - headBudget);
    const nonce = crypto.randomBytes(16).toString("hex");
    const donePrefix = `__HUB_SH_DONE_${nonce}:`;
    const resolvedCwd = cwd || resolveCommandDefaultCwd();

    return await new Promise((resolve) => {
      let settled = false;
      let stdoutHead = "";
      let stdoutTail = "";
      let stdoutTotal = 0;
      let stderr = "";
      let timer = null;
      let progressTimer = null;
      let progressBuf = "";
      let lastProgressEmitMs = 0;
      let onAbort = null;

      const emitProgressNow = () => {
        if (typeof onProgressTail !== "function" || settled) return;
        lastProgressEmitMs = Date.now();
        const tail = extractProgressTail(progressBuf, 2, 160);
        if (tail) {
          try { onProgressTail(tail); } catch {}
        }
      };

      const noteProgress = (chunk) => {
        if (typeof onProgressTail !== "function" || settled || !chunk) return;
        progressBuf = (progressBuf + chunk).slice(-1024);
        const now = Date.now();
        const elapsed = now - lastProgressEmitMs;
        if (elapsed >= PROGRESS_THROTTLE_MS) {
          if (progressTimer) { clearTimeout(progressTimer); progressTimer = null; }
          emitProgressNow();
        } else if (!progressTimer) {
          progressTimer = setTimeout(() => {
            progressTimer = null;
            emitProgressNow();
          }, PROGRESS_THROTTLE_MS - elapsed);
          if (typeof progressTimer.unref === "function") progressTimer.unref();
        }
      };

      const appendStdout = (s) => {
        if (!s || settled) return;
        stdoutTotal += s.length;
        noteProgress(s);
        if (stdoutHead.length < headBudget) {
          const take = s.slice(0, headBudget - stdoutHead.length);
          stdoutHead += take;
          const rest = s.slice(take.length);
          if (rest) stdoutTail += rest;
        } else {
          stdoutTail += s;
        }
        if (stdoutHead.length + stdoutTail.length > effectiveMaxOut) {
          stdoutTail = stdoutTail.slice(-tailBudget);
        }
      };

      const appendStderr = (s) => {
        if (!s || settled) return;
        stderr += s;
        if (stderr.length > maxStderrChars) stderr = stderr.slice(-maxStderrChars);
        noteProgress(s);
      };

      const buildFinalStdout = () => {
        if (stdoutTotal <= effectiveMaxOut) return stdoutHead + stdoutTail;
        const omitted = Math.max(0, stdoutTotal - stdoutHead.length - stdoutTail.length);
        return `${stdoutHead}\n... [${omitted} chars omitted from middle (total ${stdoutTotal})] ...\n${stdoutTail}`;
      };

      const cleanupTimers = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (progressTimer) { clearTimeout(progressTimer); progressTimer = null; }
        if (signal && onAbort) {
          try { signal.removeEventListener("abort", onAbort); } catch {}
          onAbort = null;
        }
        if (activeJob === job) activeJob = null;
      };

      const job = {
        worker: w,
        donePrefix,
        appendStdout,
        appendStderr,
        finishSuccess: (exitCode) => {
          if (settled) return;
          settled = true;
          cleanupTimers();
          stats.warmHits += 1;
          w.uses += 1;
          const finalStdout = buildFinalStdout();
          const finalStderr = stripPowershellClixml(stderr);
          if (w.uses >= maxUsesPerWorker) {
            disposeWorker(w, { immediate: false, refill: true });
          } else {
            resetIdleTimer(w);
          }
          resolve({
            exitCode,
            timedOut: false,
            isError: exitCode !== 0,
            stdout: finalStdout,
            stderr: finalStderr,
            warmHit: true
          });
        },
        finishOnWorkerExit: (exitCode) => {
          if (settled) return;
          settled = true;
          cleanupTimers();
          stats.warmHits += 1;
          resolve({
            exitCode,
            timedOut: false,
            isError: exitCode !== 0,
            stdout: buildFinalStdout(),
            stderr: stripPowershellClixml(stderr),
            warmHit: true
          });
        },
        finishCancelled: (reason) => {
          if (settled) return;
          settled = true;
          cleanupTimers();
          const isTimeout = reason === "timeout";
          const isAbort = reason === "abort";
          if (isTimeout) stats.timeouts += 1;
          if (isAbort) stats.aborts += 1;
          const note = isTimeout
            ? `\n[Timed out after ${Math.round(timeoutMs / 1000)}s; process tree terminated]`
            : (isAbort ? "\n[Aborted: client disconnected; process tree terminated]" : "\n[Warm shell pool closed]");
          const finalStderr = stripPowershellClixml((stderr + note).slice(-maxStderrChars));
          disposeWorker(w, { immediate: true, refill: !poolClosed });
          resolve({
            exitCode: isAbort ? 130 : (isTimeout ? 124 : 1),
            timedOut: isTimeout,
            ...(isAbort ? { aborted: true } : {}),
            isError: true,
            stdout: buildFinalStdout(),
            stderr: finalStderr,
            warmHit: true
          });
        }
      };

      activeJob = job;

      if (signal) {
        onAbort = () => job.finishCancelled("abort");
        signal.addEventListener("abort", onAbort, { once: true });
      }

      if (Number(timeoutMs) > 0) {
        timer = setTimeout(() => job.finishCancelled("timeout"), Number(timeoutMs));
        if (typeof timer.unref === "function") timer.unref();
      }

      const payloadLine = JSON.stringify({
        cwd: resolvedCwd,
        cmdB64: Buffer.from(String(command ?? ""), "utf8").toString("base64"),
        nonce
      }) + "\n";

      try {
        w.child.stdin.write(payloadLine);
      } catch {
        if (!settled) {
          settled = true;
          cleanupTimers();
          disposeWorker(w, { immediate: true, refill: !poolClosed });
          stats.fallbacksUnavailable += 1;
          resolve(null);
        }
      }
    });
  }

  function close() {
    poolClosed = true;
    if (refillTimer) {
      clearTimeout(refillTimer);
      refillTimer = null;
    }
    if (activeJob) {
      activeJob.finishCancelled("closed");
    }
    if (worker) {
      disposeWorker(worker, { immediate: true, refill: false });
    }
  }

  function getStats() {
    return {
      platform: process.platform,
      enabled: IS_WIN && !poolClosed,
      ...stats,
      workerReady: Boolean(worker && worker.ready && !worker.closed),
      workerBusy: Boolean(activeJob || reservingStart),
      workerUses: worker ? worker.uses : 0,
      workerPid: worker?.child?.pid || null
    };
  }

  return { prewarm, run, close, getStats };
}
