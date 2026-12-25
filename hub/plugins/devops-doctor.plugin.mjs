import { defineHubPlugin, z } from "../core/plugin-loader.mjs";
import {
  runHubDoctor,
  inspectContainers,
  readContainerLogs,
  inspectWslStatus,
  createLocalScheduleStore
} from "../lib/devops-doctor.mjs";

const scheduleStores = new Map();

function getScheduleStoreForCtx(ctx) {
  const dataDir = ctx?.DATA_DIR || ctx?.domains?.env?.DATA_DIR;
  if (!dataDir) throw new Error("DATA_DIR unavailable in plugin context");
  if (!scheduleStores.has(dataDir)) {
    const autoStart = !Boolean(ctx?.IS_STDIO_MODE);
    const store = createLocalScheduleStore({
      dataDir,
      autoStart,
      resolvePathSafe: ctx?.resolvePathSafe,
      audit: ctx?.audit,
      redactText: ctx?.redactText,
      runCommand: async ({ command, cwd, timeoutMs }) => {
        if (typeof ctx?.runWarmShell === "function") {
          return await ctx.runWarmShell({ command, cwd, timeoutMs });
        }
        if (typeof ctx?.execPowershellAsync === "function") {
          return await ctx.execPowershellAsync(command, { cwd, timeout: timeoutMs });
        }
        throw new Error("Shell execution backend unavailable");
      }
    });
    scheduleStores.set(dataDir, store);
  }
  return scheduleStores.get(dataDir);
}

export default defineHubPlugin({
  id: "devops-doctor",
  name: "360-Degree Self-Diagnostic Doctor, Container Inspector & Local Scheduler",
  version: "6.2.0",
  description: "Read-only Hub toolchain/security/SQLite health doctor, Docker/Podman/WSL2 container & log inspector, and persistent local interval/file-watch automation scheduler.",
  tools: [
    {
      name: "devops_doctor",
      group: "mcp_hub",
      readOnly: true,
      exposeInCqrs: true,
      description: "[gh] Read-only DevOps & Hub health inspector: doctor (360-degree toolchain, security posture, SQLite WAL quick_check & remediation score), containers (Docker/Podman ps), container_logs (sanitized tail), wsl_status, or list_schedules.",
      schema: {
        action: z.enum(["doctor", "containers", "container_logs", "wsl_status", "list_schedules"]).default("doctor"),
        engine: z.enum(["auto", "docker", "podman"]).optional(),
        all: z.boolean().optional().describe("Include stopped containers for action='containers' (default true)"),
        container: z.string().optional().describe("Container name or ID for action='container_logs'"),
        tail: z.number().int().min(1).max(1000).optional().describe("Lines to tail for container_logs (default 120)"),
        since: z.string().optional().describe("Duration or ISO filter for container_logs, e.g. '15m' or '1h'")
      },
      handler: async (args, { ctx }) => {
        const act = args.action || "doctor";
        if (act === "doctor") {
          return await runHubDoctor(ctx);
        }
        if (act === "containers") {
          return await inspectContainers({
            engine: args.engine || "auto",
            all: args.all !== false,
            execFileAsync: ctx?.execFileAsync
          });
        }
        if (act === "container_logs") {
          return await readContainerLogs({
            container: args.container,
            tail: args.tail || 120,
            since: args.since || "",
            engine: args.engine || "auto",
            execFileAsync: ctx?.execFileAsync,
            redactText: ctx?.redactText
          });
        }
        if (act === "wsl_status") {
          return await inspectWslStatus({ execFileAsync: ctx?.execFileAsync });
        }
        const store = getScheduleStoreForCtx(ctx);
        const jobs = store.listJobs();
        return { ok: true, count: jobs.length, jobs };
      }
    },
    {
      name: "local_scheduler",
      group: "mcp_hub",
      readOnly: false,
      mutating: true,
      requiresPower: true,
      exposeInCqrs: true,
      description: "[gh] Persistent local automation scheduler (stored in local-schedules.json): upsert interval or file_watch triggers, run_now (with SHA-256 execution receipt), toggle, or remove.",
      schema: {
        action: z.enum(["upsert", "run_now", "toggle", "remove"]).default("upsert"),
        id: z.string().describe("Unique schedule ID (e.g. 'nightly-backup', 'watch-schema')"),
        trigger: z.enum(["interval", "file_watch"]).optional(),
        intervalSec: z.number().int().min(15).max(604800).optional(),
        watchPath: z.string().optional().describe("File or directory path to watch when trigger='file_watch'"),
        command: z.string().optional().describe("Local shell command to run when triggered"),
        cwd: z.string().optional(),
        timeoutSec: z.number().int().min(5).max(120).optional(),
        enabled: z.boolean().optional(),
        description: z.string().optional()
      },
      handler: async (args, { ctx }) => {
        if (ctx?.getConfig?.()?.disableShell) {
          throw new Error("local_scheduler is disabled when disableShell=true.");
        }
        const store = getScheduleStoreForCtx(ctx);
        if (args.action === "upsert") {
          return store.upsertJob(args);
        }
        if (args.action === "toggle") {
          return store.toggleJob(args.id, args.enabled !== false);
        }
        if (args.action === "remove") {
          return store.removeJob(args.id);
        }
        return await store.runJobNow(args.id, { reason: "manual_tool_call" });
      }
    }
  ]
});
