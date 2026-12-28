#!/usr/bin/env node
// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createTunnelSupervisor } from "./core/tunnel-supervisor.mjs";

const __filename = fileURLToPath(import.meta.url);
const ROOT_DIR = path.dirname(__filename);

// ArkBridge Zero-Downtime Blue-Green Master Supervisor
// Holds permanent listening sockets on :28790 (MCP Gateway) and :28791 (Studio & Dynamic Island)
// while hot-swapping server.mjs worker processes behind the scenes with 0.00ms port downtime
// and 0 Cloudflare 502 Bad Gateway interruptions.

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return {};
    return JSON.parse(fs.readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return {};
  }
}

function writeJsonAtomic(filePath, obj) {
  try {
    const tmp = `${filePath}.tmp_${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, filePath);
  } catch {}
}

export async function startArkBridgeAll(options = {}) {
  const dataDir = path.resolve(
    options.dataDir || process.env.ARKBRIDGE_DATA_DIR || process.env.GEMINI_HUB_DATA_DIR || ROOT_DIR
  );
  const cfgPath = path.join(dataDir, "config.json");
  const getConfig = () => readJsonSafe(cfgPath);

  const initCfg = getConfig();
  const desiredMcpPort = options.port !== undefined
    ? Number(options.port)
    : Number(process.env.ARKBRIDGE_PORT || process.env.HUB_PORT || initCfg.port || 28790);
  const desiredAdminPort = options.adminPort !== undefined
    ? Number(options.adminPort)
    : Number(process.env.ARKBRIDGE_ADMIN_PORT || process.env.HUB_ADMIN_PORT || initCfg.adminPort || 28791);

  const masterCsrfToken = crypto.randomBytes(24).toString("hex");
  const loopbackAgent = new http.Agent({ keepAlive: true, maxSockets: 128, keepAliveMsecs: 30_000 });

  let activeWorker = null;
  let generation = 0;
  let shuttingDown = false;
  let reloadPromise = null;
  const workerWaiters = new Set();

  function notifyWorkerWaiters(worker) {
    for (const waiter of workerWaiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(worker);
    }
    workerWaiters.clear();
  }

  function waitForActiveWorker(timeoutMs = 12_000) {
    if (activeWorker && activeWorker.ready) {
      return Promise.resolve(activeWorker);
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve,
        timer: setTimeout(() => {
          workerWaiters.delete(waiter);
          reject(new Error("Timed out waiting for active ArkBridge worker"));
        }, timeoutMs)
      };
      if (typeof waiter.timer.unref === "function") waiter.timer.unref();
      workerWaiters.add(waiter);
    });
  }

  function proxyRequest(req, res, selectPort) {
    req.socket?.setNoDelay?.(true);
    waitForActiveWorker(12_000)
      .then((worker) => {
        const targetPort = selectPort(worker);
        if (!targetPort) {
          if (!res.headersSent) {
            res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: "Upstream port unavailable" }));
          }
          return;
        }
        const canRetryIdempotent = req.method === "GET" || req.method === "HEAD";
        const dispatchUpstream = (useKeepAlive) => {
          const upstreamReq = http.request(
            {
              host: "127.0.0.1",
              port: targetPort,
              method: req.method,
              path: req.url,
              headers: req.headers,
              agent: useKeepAlive ? loopbackAgent : false
            },
            (upstreamRes) => {
              const isSse = String(upstreamRes.headers["content-type"] || "").includes("text/event-stream");
              if (isSse) res.socket?.setNoDelay?.(true);
              res.writeHead(upstreamRes.statusCode || 200, upstreamRes.headers);
              if (isSse) res.flushHeaders?.();
              upstreamRes.pipe(res);
            }
          );

          upstreamReq.on("error", (err) => {
            if (useKeepAlive && canRetryIdempotent && !res.headersSent && err?.code === "ECONNRESET") {
              dispatchUpstream(false);
              return;
            }
            if (!res.headersSent) {
              res.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
              res.end(JSON.stringify({ error: `Worker proxy error: ${err?.message || err}` }));
            } else {
              try { res.end(); } catch {}
            }
          });

          res.on("close", () => {
            if (!res.writableEnded) {
              try { upstreamReq.destroy(); } catch {}
            }
          });

          if (canRetryIdempotent) {
            upstreamReq.end();
          } else {
            req.pipe(upstreamReq);
          }
        };

        dispatchUpstream(true);
      })
      .catch((err) => {
        if (!res.headersSent) {
          res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: err?.message || "ArkBridge worker unavailable" }));
        }
      });
  }

  const mcpGateway = http.createServer((req, res) => {
    proxyRequest(req, res, (w) => w.port);
  });
  mcpGateway.keepAliveTimeout = 65_000;
  mcpGateway.headersTimeout = 66_000;
  mcpGateway.requestTimeout = 620_000;

  const adminGateway = http.createServer(async (req, res) => {
    const remote = String(req.socket?.remoteAddress || "");
    if (remote && !["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(remote)) {
      res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Loopback access only" }));
      return;
    }
    if (req.method === "POST" && req.url === "/api/internal/reload") {
      try {
        const out = await reloadWorker("http-api");
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(out));
      } catch (err) {
        res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: String(err?.message || err) }));
      }
      return;
    }
    if (req.method === "GET" && req.url === "/api/internal/master-status") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({
        ok: true,
        mode: "blue-green-master",
        masterPid: process.pid,
        generation,
        activeWorkerPid: activeWorker?.pid || null,
        mcpPort: boundMcpPort,
        adminPort: boundAdminPort
      }));
      return;
    }
    proxyRequest(req, res, (w) => w.adminPort);
  });
  adminGateway.keepAliveTimeout = 65_000;
  adminGateway.headersTimeout = 66_000;
  adminGateway.requestTimeout = 620_000;

  await new Promise((resolve, reject) => {
    mcpGateway.once("error", reject);
    mcpGateway.listen(desiredMcpPort, "127.0.0.1", resolve);
  });
  const boundMcpPort = mcpGateway.address()?.port || desiredMcpPort;

  await new Promise((resolve, reject) => {
    adminGateway.once("error", reject);
    adminGateway.listen(desiredAdminPort, "127.0.0.1", resolve);
  });
  const boundAdminPort = adminGateway.address()?.port || desiredAdminPort;

  const tunnelSupervisor = createTunnelSupervisor({
    dataDir,
    rootDir: ROOT_DIR,
    getConfig,
    argv: options.argv || process.argv,
    port: boundMcpPort,
    onStatusChange: (status) => {
      try {
        activeWorker?.child?.send?.({ type: "arkbridge:tunnel-status", status });
      } catch {}
    },
    onHeartbeat: (status) => {
      try {
        activeWorker?.child?.send?.({ type: "arkbridge:tunnel-status", status, silent: true });
      } catch {}
    }
  });

  const masterStatePath = path.join(dataDir, "arkbridge-master.json");
  const reloadSignalPath = path.join(dataDir, ".reload-signal");
  const reloadAckPath = path.join(dataDir, ".reload-ack.json");

  function persistMasterState() {
    writeJsonAtomic(masterStatePath, {
      mode: "blue-green-master",
      pid: process.pid,
      execPath: process.execPath,
      mcpPort: boundMcpPort,
      adminPort: boundAdminPort,
      generation,
      activeWorkerPid: activeWorker?.pid || null,
      activeWorkerPort: activeWorker?.port || null,
      activeWorkerAdminPort: activeWorker?.adminPort || null,
      updatedAt: new Date().toISOString()
    });
  }

  function spawnWorkerInstance() {
    const serverEntry = path.join(ROOT_DIR, "server.mjs");
    return new Promise((resolve, reject) => {
      const child = fork(
        serverEntry,
        ["--port", "0", "--admin-port", "0", "--data-dir", dataDir],
        {
          cwd: dataDir,
          env: {
            ...process.env,
            ARKBRIDGE_BLUEGREEN_WORKER: "1",
            ARKBRIDGE_ADMIN_CSRF: masterCsrfToken,
            ARKBRIDGE_PUBLIC_MCP_PORT: String(boundMcpPort),
            ARKBRIDGE_PUBLIC_ADMIN_PORT: String(boundAdminPort),
            ARKBRIDGE_DATA_DIR: dataDir
          },
          stdio: ["ignore", "inherit", "inherit", "ipc"],
          windowsHide: true
        }
      );

      let settled = false;
      const bootTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill(); } catch {}
        reject(new Error("Timed out waiting for ArkBridge worker IPC ready handshake (15s)"));
      }, 15_000);
      if (typeof bootTimer.unref === "function") bootTimer.unref();

      const onMsg = (msg) => {
        if (!msg || msg.type !== "arkbridge:worker-ready" || settled) return;
        settled = true;
        clearTimeout(bootTimer);
        child.off("message", onMsg);
        const workerObj = {
          ready: true,
          child,
          pid: child.pid,
          port: Number(msg.port),
          adminPort: Number(msg.adminPort),
          version: msg.version || "1.0.0",
          draining: false
        };
        try {
          child.send({ type: "arkbridge:tunnel-status", status: tunnelSupervisor.getStatus() });
        } catch {}
        attachWorkerLifecycle(workerObj);
        resolve(workerObj);
      };

      child.on("message", onMsg);
      child.once("exit", (code, sig) => {
        if (!settled) {
          settled = true;
          clearTimeout(bootTimer);
          reject(new Error(`ArkBridge worker exited during boot (code=${code}, signal=${sig})`));
        }
      });
    });
  }

  function attachWorkerLifecycle(workerObj) {
    workerObj.child.on("message", (msg) => {
      if (msg && msg.type === "arkbridge:reconfigure-tunnel") {
        const st = tunnelSupervisor.reconfigure();
        try { workerObj.child.send({ type: "arkbridge:tunnel-status", status: st }); } catch {}
      }
    });
    workerObj.child.once("exit", () => {
      workerObj.ready = false;
      if (activeWorker === workerObj && !shuttingDown && !workerObj.draining) {
        activeWorker = null;
        setTimeout(() => {
          if (!shuttingDown && !activeWorker) {
            reloadWorker("crash-self-heal").catch((err) => {
              console.error("[ArkBridge Master] Worker self-heal failed:", err?.message || err);
            });
          }
        }, 120).unref?.();
      }
    });
  }

  function retireWorkerGracefully(oldWorker) {
    if (!oldWorker || !oldWorker.child) return;
    oldWorker.draining = true;
    try {
      if (oldWorker.child.connected) {
        oldWorker.child.send({ type: "arkbridge:close-sse" });
      }
    } catch {}
    const drainTimer = setTimeout(() => {
      try {
        if (oldWorker.child.connected) {
          oldWorker.child.send({ type: "arkbridge:drain-shutdown" });
        } else {
          oldWorker.child.kill();
        }
      } catch {
        try { oldWorker.child.kill(); } catch {}
      }
      const forceKillTimer = setTimeout(() => {
        try { oldWorker.child.kill("SIGKILL"); } catch {}
      }, 5_000);
      if (typeof forceKillTimer.unref === "function") forceKillTimer.unref();
    }, 2_200);
    if (typeof drainTimer.unref === "function") drainTimer.unref();
  }

  async function reloadWorker(reason = "manual", signalToken = "") {
    if (reloadPromise) return await reloadPromise;
    reloadPromise = (async () => {
      const nextWorker = await spawnWorkerInstance();
      const prevWorker = activeWorker;
      activeWorker = nextWorker;
      generation += 1;
      notifyWorkerWaiters(nextWorker);
      persistMasterState();
      const ack = {
        ok: true,
        reason,
        signalToken,
        generation,
        masterPid: process.pid,
        activeWorkerPid: nextWorker.pid,
        previousWorkerPid: prevWorker?.pid || null,
        version: nextWorker.version,
        reloadedAt: new Date().toISOString()
      };
      writeJsonAtomic(reloadAckPath, ack);
      if (prevWorker && prevWorker !== nextWorker) {
        retireWorkerGracefully(prevWorker);
      }
      return ack;
    })();

    try {
      return await reloadPromise;
    } catch (err) {
      writeJsonAtomic(reloadAckPath, {
        ok: false,
        reason,
        signalToken,
        generation,
        activeWorkerPid: activeWorker?.pid || null,
        error: String(err?.message || err),
        reloadedAt: new Date().toISOString()
      });
      throw err;
    } finally {
      reloadPromise = null;
    }
  }

  // Boot Generation 1 worker & start Cloudflare Tunnel supervisor
  await reloadWorker("initial-boot");
  tunnelSupervisor.start();
  try {
    activeWorker?.child?.send?.({ type: "arkbridge:tunnel-status", status: tunnelSupervisor.getStatus() });
  } catch {}

  let lastSignalToken = "";
  try {
    if (fs.existsSync(reloadSignalPath)) {
      lastSignalToken = fs.readFileSync(reloadSignalPath, "utf8").trim();
    }
  } catch {}

  const signalPollTimer = setInterval(() => {
    if (shuttingDown || reloadPromise) return;
    try {
      if (!fs.existsSync(reloadSignalPath)) return;
      const tok = fs.readFileSync(reloadSignalPath, "utf8").trim();
      if (tok && tok !== lastSignalToken) {
        lastSignalToken = tok;
        reloadWorker("signal-file", tok).catch((err) => {
          console.error("[ArkBridge Master] Hot-swap reload error:", err?.message || err);
        });
      }
    } catch {}
  }, 350);
  if (typeof signalPollTimer.unref === "function") signalPollTimer.unref();

  console.log(
    `[ArkBridge Blue-Green Master] Ready on 127.0.0.1:${boundMcpPort} (Studio :${boundAdminPort}) -> Worker Gen#${generation} PID=${activeWorker?.pid}`
  );

  const stopAll = async ({ preserveNamedTunnel = true } = {}) => {
    shuttingDown = true;
    clearInterval(signalPollTimer);
    try { fs.unlinkSync(masterStatePath); } catch {}
    try { tunnelSupervisor.stop({ preserveNamedTunnel }); } catch {}
    try { adminGateway.closeAllConnections?.(); adminGateway.close(); } catch {}
    try { mcpGateway.closeAllConnections?.(); mcpGateway.close(); } catch {}
    try { loopbackAgent.destroy(); } catch {}
    const w = activeWorker;
    activeWorker = null;
    if (w?.child) {
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          try { w.child.kill(); } catch {}
          resolve();
        }, 3_000);
        w.child.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
        try {
          if (w.child.connected) w.child.send({ type: "arkbridge:drain-shutdown" });
          else w.child.kill();
        } catch {
          try { w.child.kill(); } catch {}
          resolve();
        }
      });
    }
  };

  return {
    mode: "blue-green-master",
    port: boundMcpPort,
    adminPort: boundAdminPort,
    mcpGateway,
    adminGateway,
    tunnelSupervisor,
    reloadWorker,
    getGeneration: () => generation,
    getActiveWorkerPid: () => activeWorker?.pid || null,
    stopAll
  };
}

const IS_DIRECT_CLI = Boolean(
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)
);

if (IS_DIRECT_CLI) {
  startArkBridgeAll().then((daemon) => {
    if (daemon?.stopAll) {
      process.once("SIGINT", () => { daemon.stopAll().finally(() => process.exit(0)); });
      process.once("SIGTERM", () => { daemon.stopAll().finally(() => process.exit(0)); });
    }
  }).catch((err) => {
    console.error("[ArkBridge Supervisor] Startup failed:", err);
    process.exit(1);
  });
}
