import fs from "node:fs";
import os from "node:os";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { killProcessTreeBestEffort } from "../lib/exec-utils.mjs";
import { sanitizeChildEnv, redactSecrets } from "../security-core.mjs";

const IS_WIN = process.platform === "win32";
const READY_TOKEN = "__HUB_PY_READY__";
const PROGRESS_THROTTLE_MS = 250;
const WORKER_READY_TIMEOUT_MS = 12_000;
const MAX_LINE_BUFFER_BYTES = 32 * 1024 * 1024;
const MAX_CONSECUTIVE_START_FAILURES = 3;
const START_FAILURE_COOLDOWN_MS = 30_000;

const PY_WORKER_SCRIPT = [
  "import sys, os, io, json, base64, traceback",
  "_real_in = sys.stdin",
  "_real_out = sys.stdout",
  "_real_err = sys.stderr",
  "_idle_dir = os.getcwd()",
  "class _BytesProxy:",
  "    def __init__(self, tw): self._tw = tw",
  "    def write(self, b):",
  "        if not b: return 0",
  "        raw = bytes(b)",
  "        self._tw.write(raw.decode('utf-8', 'replace'))",
  "        return len(raw)",
  "    def flush(self): self._tw.flush()",
  "class _FrameWriter:",
  "    encoding = 'utf-8'",
  "    errors = 'replace'",
  "    def __init__(self, prefix):",
  "        self._prefix = prefix",
  "        self._buf = []",
  "        self._buf_len = 0",
  "        self.buffer = _BytesProxy(self)",
  "    def write(self, data):",
  "        if not data: return 0",
  "        s = bytes(data).decode('utf-8', 'replace') if isinstance(data, (bytes, bytearray)) else str(data)",
  "        if not s: return 0",
  "        self._buf.append(s)",
  "        self._buf_len += len(s)",
  "        if '\\n' in s or self._buf_len >= 4096:",
  "            self.flush()",
  "        return len(s)",
  "    def writelines(self, lines):",
  "        for ln in lines: self.write(ln)",
  "    def flush(self):",
  "        if not self._buf: return",
  "        chunk = ''.join(self._buf)",
  "        self._buf.clear()",
  "        self._buf_len = 0",
  "        b64 = base64.b64encode(chunk.encode('utf-8', 'replace')).decode('ascii')",
  "        _real_out.write(self._prefix + b64 + '\\n')",
  "        _real_out.flush()",
  "    def isatty(self): return False",
  "    def fileno(self): raise io.UnsupportedOperation('fileno')",
  "_real_out.write('__HUB_PY_READY__\\n')",
  "_real_out.flush()",
  "while True:",
  "    _line = _real_in.readline()",
  "    if not _line: break",
  "    _line = _line.strip()",
  "    if not _line: continue",
  "    try: _req = json.loads(_line)",
  "    except Exception: continue",
  "    if _req.get('quit'): break",
  "    _nonce = str(_req.get('nonce') or '')",
  "    _cwd = str(_req.get('cwd') or '')",
  "    _raw_args = _req.get('args') or []",
  "    _args = [str(a) for a in _raw_args] if isinstance(_raw_args, list) else []",
  "    _out_w = _FrameWriter('O:')",
  "    _err_w = _FrameWriter('E:')",
  "    _orig_argv = sys.argv",
  "    _orig_path_obj = sys.path",
  "    _orig_path_copy = list(sys.path)",
  "    _ec = 0",
  "    _ns = {'__name__': '__main__', '__file__': '<run_script>'}",
  "    try:",
  "        sys.stdin = io.StringIO('')",
  "        sys.stdout = _out_w",
  "        sys.stderr = _err_w",
  "        sys.argv = ['<run_script>'] + _args",
  "        if _cwd:",
  "            sys.path.insert(0, _cwd)",
  "            os.chdir(_cwd)",
  "        _code = base64.b64decode(str(_req.get('codeB64') or '')).decode('utf-8')",
  "        exec(compile(_code, '<run_script>', 'exec'), _ns)",
  "    except SystemExit as _se:",
  "        _c = _se.code",
  "        if _c is None: _ec = 0",
  "        elif isinstance(_c, bool): _ec = int(_c)",
  "        elif isinstance(_c, int): _ec = _c",
  "        else:",
  "            _err_w.write(str(_c) + '\\n')",
  "            _ec = 1",
  "    except BaseException:",
  "        traceback.print_exc(file=_err_w)",
  "        _ec = 1",
  "    finally:",
  "        try:",
  "            if sys.stdout is not _out_w and hasattr(sys.stdout, 'flush'): sys.stdout.flush()",
  "        except Exception: pass",
  "        try:",
  "            if sys.stderr is not _err_w and hasattr(sys.stderr, 'flush'): sys.stderr.flush()",
  "        except Exception: pass",
  "        try: _out_w.flush()",
  "        except Exception: pass",
  "        try: _err_w.flush()",
  "        except Exception: pass",
  "        _ns.clear()",
  "        sys.stdin = _real_in",
  "        sys.stdout = _real_out",
  "        sys.stderr = _real_err",
  "        sys.argv = _orig_argv",
  "        sys.path = _orig_path_obj",
  "        sys.path[:] = _orig_path_copy",
  "        try: os.chdir(_idle_dir)",
  "        except Exception: pass",
  "    _real_out.write('__HUB_PY_DONE_' + _nonce + ':' + str(_ec) + '__\\n')",
  "    _real_out.flush()"
].join("\n");

function extractProgressTail(rawText, maxLines = 2, maxChars = 160) {
  const s = String(rawText || "");
  if (!s) return "";
  const lines = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return "";
  const picked = lines.slice(-maxLines).join("\n");
  return picked.length > maxChars ? picked.slice(0, maxChars - 1) + "…" : picked;
}

export function createWarmPythonPool({
  getPythonPath,
  defaultCwd,
  maxIdleMs = 1_800_000,
  maxUsesPerWorker = 200
} = {}) {
  let poolClosed = false;
  let worker = null;
  let activeJob = null;
  let reservingStart = false;
  let refillTimer = null;
  let consecutiveStartFailures = 0;
  let lastStartFailureMs = 0;
  let lastAttemptedExe = "";

  const stats = {
    warmHits: 0,
    fallbacksBusy: 0,
    fallbacksUnavailable: 0,
    timeouts: 0,
    aborts: 0,
    workerRestarts: 0,
    workerStarts: 0
  };

  function resolvePythonExe() {
    try {
      const configured = typeof getPythonPath === "function" ? String(getPythonPath() || "").trim() : "";
      if (configured) return configured;
    } catch {}
    return IS_WIN ? "python" : "python3";
  }

  function resolveWorkerIdleCwd() {
    if (IS_WIN) {
      try {
        if (fs.existsSync("C:\\")) return "C:\\";
      } catch {}
    }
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
    if (poolClosed || refillTimer) return;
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
    if (poolClosed) return Promise.resolve(null);
    if (refillTimer) {
      clearTimeout(refillTimer);
      refillTimer = null;
    }
    const pythonExe = resolvePythonExe();
    if (pythonExe !== lastAttemptedExe) {
      lastAttemptedExe = pythonExe;
      consecutiveStartFailures = 0;
      lastStartFailureMs = 0;
    }
    if (worker && !worker.closed) {
      if (worker.pythonExe === pythonExe) {
        if (worker.ready) return Promise.resolve(worker);
        if (worker.readyPromise) return worker.readyPromise;
      } else if (!activeJob) {
        disposeWorker(worker, { immediate: false, refill: false });
      }
    }
    if (consecutiveStartFailures >= MAX_CONSECUTIVE_START_FAILURES && (Date.now() - lastStartFailureMs) < START_FAILURE_COOLDOWN_MS) {
      return Promise.resolve(null);
    }

    let child;
    try {
      child = spawn(
        pythonExe,
        ["-u", "-X", "utf8", "-c", PY_WORKER_SCRIPT],
        {
          cwd: resolveWorkerIdleCwd(),
          env: sanitizeChildEnv({
            PYTHONIOENCODING: "utf-8",
            PYTHONUTF8: "1"
          }),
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
      pythonExe,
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

      let goneHandled = false;
      const handleWorkerGone = (exitCode) => {
        if (goneHandled) return;
        goneHandled = true;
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
          if (line === READY_TOKEN) {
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
        // Raw stdout written directly to OS fd 1 bypassing sys.stdout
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
            job.appendStderr("\n[Warm Python worker output line exceeded 32MB buffer cap; worker recycled]");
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
          consecutiveStartFailures += 1;
          lastStartFailureMs = Date.now();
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
    });

    return w.readyPromise;
  }

  async function prewarm() {
    if (poolClosed) return false;
    const w = await startWorker();
    return Boolean(w && w.ready && !w.closed);
  }

  async function run({
    code,
    args = [],
    cwd,
    timeoutMs = 30_000,
    maxOutputChars = 32_000,
    signal = null,
    onProgressTail = null
  } = {}) {
    if (poolClosed) {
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
    if (activeJob || reservingStart) {
      stats.fallbacksBusy += 1;
      return null;
    }

    const desiredExe = resolvePythonExe();
    let w = worker && worker.ready && !worker.closed && worker.pythonExe === desiredExe ? worker : null;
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
          stderr: "[Aborted: client disconnected before script dispatch]",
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
    const donePrefix = `__HUB_PY_DONE_${nonce}:`;
    const resolvedCwd = cwd || resolveCommandDefaultCwd();
    const safeArgs = Array.isArray(args) ? args.map((a) => String(a)) : [];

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
        const redactedBuf = redactSecrets(progressBuf, { enabled: true }).text;
        const tail = extractProgressTail(redactedBuf, 2, 160);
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
          const finalStderr = stderr;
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
            stderr,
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
            : (isAbort ? "\n[Aborted: client disconnected; process tree terminated]" : "\n[Warm Python pool closed]");
          const finalStderr = (stderr + note).slice(-maxStderrChars);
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
        codeB64: Buffer.from(String(code ?? ""), "utf8").toString("base64"),
        args: safeArgs,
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
      enabled: !poolClosed,
      pythonExe: worker?.pythonExe || resolvePythonExe(),
      ...stats,
      workerReady: Boolean(worker && worker.ready && !worker.closed),
      workerBusy: Boolean(activeJob || reservingStart),
      workerUses: worker ? worker.uses : 0,
      workerPid: worker?.child?.pid || null
    };
  }

  return { prewarm, run, close, getStats };
}
