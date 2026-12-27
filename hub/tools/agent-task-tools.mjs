// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { compactCommandOutput } from "../lib/output-compactor.mjs";
import {
  checkLocalAgentDispatchGate,
  stripDangerousWriteFlags,
  wrapPromptWithRoleContract,
  createIsolatedWorktree,
  verifyAndApplyWorktree,
  removeIsolatedWorktree,
  listSwarmWorktrees,
  recordSwarmRun,
  getSwarmRoiReport,
  normalizeSwarmConfig,
  getActiveSwarmWave,
  startSwarmWave,
  finishSwarmWave
} from "../lib/swarm-orchestrator.mjs";

function jsonContent(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

function errorContent(message) {
  return { isError: true, content: [{ type: "text", text: String(message || "Task tool error") }] };
}

function discoverAntigravityConversations({ brainDir, userHome, limit = 30 }) {
  const candidates = [];
  const roots = [
    brainDir,
    userHome ? path.join(userHome, ".gemini", "antigravity", "brain") : "",
    userHome ? path.join(userHome, ".antigravity", "conversations") : ""
  ].filter(Boolean);

  const seenIds = new Set();
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    try {
      for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
        if (!ent.isDirectory() && !ent.name.endsWith(".json") && !ent.name.endsWith(".jsonl")) continue;
        const id = ent.isDirectory() ? ent.name : ent.name.replace(/\.(?:json|jsonl)$/i, "");
        if (!id || seenIds.has(id)) continue;
        const full = path.join(root, ent.name);
        try {
          const st = fs.statSync(full);
          seenIds.add(id);
          candidates.push({
            conversationId: id,
            path: full,
            isDirectory: ent.isDirectory(),
            updatedAt: new Date(st.mtimeMs).toISOString(),
            mtimeMs: st.mtimeMs
          });
        } catch {}
      }
    } catch {}
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates.slice(0, Math.min(Math.max(Number(limit) || 30, 1), 200));
}

function readAntigravityTranscript({ conv, tailLines = 80, redactText = (s) => s, isSensitivePathSafe = () => false }) {
  if (!conv || !conv.path || isSensitivePathSafe(conv.path)) {
    throw new Error("Conversation transcript not found or restricted.");
  }
  let targetFile = conv.path;
  if (conv.isDirectory) {
    const names = ["transcript.jsonl", "messages.jsonl", "conversation.json", "task.md", "summary.md"];
    const found = names.map((n) => path.join(conv.path, n)).find((f) => fs.existsSync(f));
    if (!found) {
      const anyMdOrJson = fs.readdirSync(conv.path)
        .filter((f) => /\.(?:jsonl?|md|txt)$/i.test(f))
        .map((f) => path.join(conv.path, f))[0];
      if (!anyMdOrJson) throw new Error(`No readable transcript files inside ${conv.conversationId}`);
      targetFile = anyMdOrJson;
    } else {
      targetFile = found;
    }
  }
  const raw = fs.readFileSync(targetFile, "utf8");
  const lines = raw.split(/\r?\n/);
  const cap = Math.min(Math.max(Number(tailLines) || 80, 1), 500);
  const sliced = lines.slice(-cap).join("\n");
  return {
    ok: true,
    conversationId: conv.conversationId,
    totalLines: lines.length,
    returnedLines: Math.min(lines.length, cap),
    transcript: redactText(sliced)
  };
}

export function registerAgentAndTaskTools(server, ctx) {
  const {
    DATA_DIR,
    USER_HOME = os.homedir(),
    BRAIN_DIR = "",
    getConfig = () => ({}),
    getEffectiveDefaultCwd = () => process.cwd(),
    resolvePathSafe = (p) => path.resolve(p),
    isSensitivePathSafe = () => false,
    audit = () => {},
    redactText = (s) => s,
    isValidTaskId = (id) => /^[a-zA-Z0-9_-]{3,80}$/.test(String(id || "")),
    launchAntigravityTask,
    launchGeminiCliTask,
    buildAgentRegistry,
    expandAgentArgs,
    spawnAsyncJob,
    loadTask,
    listLiveTasks,
    cancelLiveTask,
    sliceIncremental,
    taskProcesses,
    getMemoryPaths,
    canClientAccessSharedMemory = () => true,
    localMemorySafe,
    recordPulse = null,
    emitLiveEvent = null
  } = ctx;

  function emitSwarmWaveStart({ cfg, mode = "", title = "", workers = [] }) {
    const wave = startSwarmWave({ config: cfg, mode, title, workers });
    const isEn = String(cfg?.uiLanguage || "").toLowerCase().startsWith("en");
    if (typeof recordPulse === "function" && wave) {
      recordPulse({
        id: wave.waveId,
        phase: "start",
        source: "swarm",
        scene: "swarm",
        label: isEn ? `${wave.workerCount} subagents active` : `${wave.workerCount} 路子智能体协同中`,
        detail: wave.title,
        startedMs: wave.startedMs,
        ttlMs: 240_000
      });
    }
    if (typeof emitLiveEvent === "function" && wave) {
      emitLiveEvent("swarm_wave", { phase: "start", activeWave: wave });
    }
    return wave;
  }

  function emitSwarmWaveEnd({ cfg, waveId = "", issuesCaught = 0, verifyPassed = -1, summary = "", ok = true }) {
    const res = finishSwarmWave({
      dataDir: DATA_DIR,
      config: cfg,
      waveId,
      issuesCaught,
      verifyPassed,
      summary,
      ok
    });
    const isEn = String(cfg?.uiLanguage || "").toLowerCase().startsWith("en");
    if (typeof recordPulse === "function") {
      recordPulse({
        id: res.waveId || "swarm_wave",
        phase: "end",
        source: "swarm",
        scene: "swarm",
        label: isEn ? `Completed ${res.workerCount}-agent wave` : `已完成 ${res.workerCount} 路协同`,
        detail: res.summary,
        durationMs: res.durationMs,
        ok: res.ok !== false
      });
    }
    if (typeof emitLiveEvent === "function") {
      emitLiveEvent("swarm_wave", { phase: "end", activeWave: null, summary: res });
    }
    return res;
  }

  function trackLocalAgentWaveDispatch({ cfg, engineLabel, role, promptText }) {
    const roleZh = { scout: "并行查找", reviewer: "独立复核", builder: "协同处理" };
    const prev = getActiveSwarmWave();
    const nextWorker = {
      role: `${engineLabel} · ${roleZh[role] || "协同"}`,
      task: String(promptText || "本机协同处理").replace(/\s+/g, " ").trim().slice(0, 72)
    };
    const mergedWorkers = prev && prev.mode === "hybrid_swarm"
      ? [...(prev.workers || []).map((w) => ({ role: w.role, task: w.task })), nextWorker]
      : [nextWorker];
    return emitSwarmWaveStart({
      cfg,
      mode: "hybrid_swarm",
      title: prev?.title || nextWorker.task,
      workers: mergedWorkers
    });
  }

  // 1. dispatch_agent
  server.tool(
    "dispatch_agent",
    "List available local CLI coding agents or dispatch a prompt asynchronously to a user-authorized agent with role guardrails and optional Git Worktree isolation.",
    {
      action: z.enum(["list", "run"]).optional().default("run"),
      agent: z.string().optional().describe("Agent ID (e.g. claude, codex, cline, opencode, aider, agy, gemini)"),
      role: z.enum(["scout", "reviewer", "builder"]).optional().describe("Subagent role: 'scout'/'reviewer' strip write flags; 'builder' supports isolateWorktree"),
      intentSpec: z.string().optional().describe("Immutable user intent specification anchor"),
      isolateWorktree: z.boolean().optional().describe("Isolate 'builder' inside an external sibling Git Worktree"),
      swarmDepth: z.number().int().min(0).max(5).optional(),
      prompt: z.string().optional(),
      cwd: z.string().optional(),
      model: z.string().optional(),
      extraArgs: z.array(z.string()).optional()
    },
    async (args) => {
      const cfg = typeof getConfig === "function" ? (getConfig() || {}) : {};
      const normSwarm = normalizeSwarmConfig(cfg);
      const registry = typeof buildAgentRegistry === "function" ? buildAgentRegistry() : {};
      if (args.action === "list" || !args.prompt) {
        const agents = Object.entries(registry).map(([id, info]) => ({
          id,
          available: Boolean(info?.available ?? info?.bin),
          enabledBySwitch: normSwarm.multiAgentMode === "hybrid_swarm" && normSwarm.enabledLocalAgents.includes(id),
          command: info?.bin || info?.command || id,
          description: info?.description || ""
        }));
        return jsonContent({
          ok: true,
          multiAgentMode: normSwarm.multiAgentMode,
          enabledLocalAgents: normSwarm.enabledLocalAgents,
          count: agents.length,
          agents
        });
      }

      const rawAgentId = String(args.agent || "gemini").trim().toLowerCase();
      const canonicalAgentId = rawAgentId === "antigravity" ? "agy" : (rawAgentId === "gemini_cli" ? "gemini" : rawAgentId);
      const role = args.role || "scout";
      const gate = checkLocalAgentDispatchGate({
        config: cfg,
        agentId: canonicalAgentId,
        role,
        swarmDepth: args.swarmDepth ?? Number(process.env.ARKBRIDGE_SWARM_DEPTH || 0)
      });
      if (!gate.allowed) {
        audit("dispatch_agent_blocked", { agent: canonicalAgentId, role, code: gate.code, mode: normSwarm.multiAgentMode });
        return errorContent(gate.message);
      }

      const wrappedPrompt = wrapPromptWithRoleContract({
        prompt: args.prompt,
        role: gate.role,
        intentSpec: args.intentSpec || ""
      });

      if (canonicalAgentId === "agy") {
        if (typeof launchAntigravityTask !== "function") return errorContent("Antigravity launcher unavailable");
        const task = await launchAntigravityTask({
          prompt: wrappedPrompt,
          workspaceDir: args.cwd,
          model: args.model
        });
        recordSwarmRun({
          dataDir: DATA_DIR,
          mode: "hybrid_swarm",
          role: gate.role,
          engine: "agy",
          taskId: task?.id || "",
          intentSummary: args.intentSpec || args.prompt,
          workerTokensEst: Math.ceil(wrappedPrompt.length / 4),
          quotaMultiplier: 3.2,
          outcome: "dispatched"
        });
        audit("dispatch_agent", { agent: "antigravity", role: gate.role, taskId: task?.id });
        trackLocalAgentWaveDispatch({ cfg, engineLabel: "Antigravity", role: gate.role, promptText: args.intentSpec || args.prompt });
        return jsonContent({ ok: true, agent: "antigravity", role: gate.role, task });
      }
      if (canonicalAgentId === "gemini") {
        if (typeof launchGeminiCliTask !== "function") return errorContent("Gemini CLI launcher unavailable");
        const task = await launchGeminiCliTask({
          prompt: wrappedPrompt,
          cwd: args.cwd,
          model: args.model
        });
        recordSwarmRun({
          dataDir: DATA_DIR,
          mode: "hybrid_swarm",
          role: gate.role,
          engine: "gemini",
          taskId: task?.id || "",
          intentSummary: args.intentSpec || args.prompt,
          workerTokensEst: Math.ceil(wrappedPrompt.length / 4),
          quotaMultiplier: 3.0,
          outcome: "dispatched"
        });
        audit("dispatch_agent", { agent: "gemini_cli", role: gate.role, taskId: task?.id });
        trackLocalAgentWaveDispatch({ cfg, engineLabel: "Gemini CLI", role: gate.role, promptText: args.intentSpec || args.prompt });
        return jsonContent({ ok: true, agent: "gemini_cli", role: gate.role, task });
      }

      const entry = registry[canonicalAgentId];
      if (!entry || (!entry.bin && !entry.command)) {
        return errorContent(`Agent "${canonicalAgentId}" is not installed or configured.`);
      }
      let targetCwd = args.cwd ? resolvePathSafe(args.cwd) : getEffectiveDefaultCwd();
      let worktreeInfo = null;
      if (gate.role === "builder" && args.isolateWorktree) {
        worktreeInfo = createIsolatedWorktree({
          dataDir: DATA_DIR,
          repoDir: targetCwd,
          role: "builder",
          engine: canonicalAgentId,
          intentSummary: args.intentSpec || args.prompt
        });
        targetCwd = worktreeInfo.worktreePath;
      }

      const cmd = entry.bin || entry.command;
      const baseArgs = typeof expandAgentArgs === "function"
        ? expandAgentArgs(entry.args || [], { prompt: wrappedPrompt, model: args.model || "", cwd: targetCwd })
        : [...(entry.args || []), wrappedPrompt];
      const combinedArgs = Array.isArray(args.extraArgs) ? [...baseArgs, ...args.extraArgs] : baseArgs;
      const finalArgs = gate.readOnlyRole ? stripDangerousWriteFlags(combinedArgs) : combinedArgs;

      const task = spawnAsyncJob({
        kind: `agent:${canonicalAgentId}`,
        prefix: `agent_${canonicalAgentId}`,
        command: cmd,
        exe: cmd,
        args: finalArgs,
        cwd: targetCwd,
        env: { ...process.env, ARKBRIDGE_SWARM_DEPTH: "1" },
        label: `[${gate.role}] ${canonicalAgentId}: ${String(args.prompt).slice(0, 64)}`
      });
      recordSwarmRun({
        dataDir: DATA_DIR,
        mode: "hybrid_swarm",
        role: gate.role,
        engine: canonicalAgentId,
        taskId: task?.id || "",
        intentSummary: args.intentSpec || args.prompt,
        workerTokensEst: Math.ceil(wrappedPrompt.length / 4),
        quotaMultiplier: 3.5,
        outcome: "dispatched",
        notes: worktreeInfo ? `Isolated in worktree ${worktreeInfo.worktreeId} (${worktreeInfo.branch})` : `Role=${gate.role}`
      });
      audit("dispatch_agent", { agent: canonicalAgentId, role: gate.role, taskId: task?.id, cwd: targetCwd, worktreeId: worktreeInfo?.worktreeId || null });
      trackLocalAgentWaveDispatch({ cfg, engineLabel: canonicalAgentId, role: gate.role, promptText: args.intentSpec || args.prompt });
      return jsonContent({
        ok: true,
        agent: canonicalAgentId,
        role: gate.role,
        readOnlyEnforced: gate.readOnlyRole,
        worktree: worktreeInfo,
        taskId: task?.id,
        status: task?.status || "running",
        task
      });
    }
  );

  // 2. dispatch_antigravity
  server.tool(
    "dispatch_antigravity",
    "Launch an asynchronous local Antigravity task on a target workspace directory (governed by user Multi-Agent Switch).",
    {
      prompt: z.string(),
      workspaceDir: z.string().optional(),
      model: z.string().optional(),
      effort: z.string().optional(),
      role: z.enum(["scout", "reviewer", "builder"]).optional(),
      intentSpec: z.string().optional()
    },
    async (args) => {
      const cfg = typeof getConfig === "function" ? (getConfig() || {}) : {};
      const gate = checkLocalAgentDispatchGate({ config: cfg, agentId: "agy", role: args.role || "scout" });
      if (!gate.allowed) return errorContent(gate.message);
      if (typeof launchAntigravityTask !== "function") {
        return errorContent("Antigravity task launcher is not configured.");
      }
      const task = await launchAntigravityTask({
        ...args,
        prompt: wrapPromptWithRoleContract({ prompt: args.prompt, role: gate.role, intentSpec: args.intentSpec || "" })
      });
      recordSwarmRun({
        dataDir: DATA_DIR,
        mode: "hybrid_swarm",
        role: gate.role,
        engine: "agy",
        taskId: task?.id || "",
        intentSummary: args.intentSpec || args.prompt,
        quotaMultiplier: 3.2,
        outcome: "dispatched"
      });
      audit("dispatch_antigravity", { taskId: task?.id, role: gate.role });
      return jsonContent({ ok: true, role: gate.role, taskId: task?.id, task });
    }
  );

  // 3. dispatch_gemini_cli
  server.tool(
    "dispatch_gemini_cli",
    "Launch an asynchronous local Gemini CLI agent task (governed by user Multi-Agent Switch).",
    {
      prompt: z.string(),
      cwd: z.string().optional(),
      model: z.string().optional(),
      role: z.enum(["scout", "reviewer", "builder"]).optional(),
      intentSpec: z.string().optional()
    },
    async (args) => {
      const cfg = typeof getConfig === "function" ? (getConfig() || {}) : {};
      const gate = checkLocalAgentDispatchGate({ config: cfg, agentId: "gemini", role: args.role || "scout" });
      if (!gate.allowed) return errorContent(gate.message);
      if (typeof launchGeminiCliTask !== "function") {
        return errorContent("Gemini CLI launcher is not configured.");
      }
      const task = await launchGeminiCliTask({
        ...args,
        prompt: wrapPromptWithRoleContract({ prompt: args.prompt, role: gate.role, intentSpec: args.intentSpec || "" })
      });
      recordSwarmRun({
        dataDir: DATA_DIR,
        mode: "hybrid_swarm",
        role: gate.role,
        engine: "gemini",
        taskId: task?.id || "",
        intentSummary: args.intentSpec || args.prompt,
        quotaMultiplier: 3.0,
        outcome: "dispatched"
      });
      audit("dispatch_gemini_cli", { taskId: task?.id, role: gate.role });
      return jsonContent({ ok: true, role: gate.role, taskId: task?.id, task });
    }
  );

  // 4. list_tasks
  server.tool(
    "list_tasks",
    "List recent and running asynchronous background tasks managed by ArkBridge.",
    {
      status: z.string().optional().describe("Optional status filter (running, completed, failed, cancelled)"),
      limit: z.number().int().min(1).max(200).optional().default(30)
    },
    async ({ status, limit }) => {
      const all = typeof listLiveTasks === "function" ? listLiveTasks({ limit: limit || 30 }) : [];
      const filtered = status
        ? all.filter((t) => String(t?.status || "").toLowerCase() === String(status).toLowerCase())
        : all;
      return jsonContent({ ok: true, count: filtered.length, tasks: filtered.slice(0, limit || 30) });
    }
  );

  // 5. get_task_status
  server.tool(
    "get_task_status",
    "Inspect status, exit code, and incremental stdout/stderr slices of a background task.",
    {
      taskId: z.string(),
      stdoutOffset: z.number().int().min(0).optional().default(0),
      stderrOffset: z.number().int().min(0).optional().default(0),
      compact: z.boolean().optional().default(true)
    },
    async ({ taskId, stdoutOffset, stderrOffset, compact }) => {
      if (!isValidTaskId(taskId)) return errorContent(`Invalid taskId: ${taskId}`);
      const task = typeof loadTask === "function" ? loadTask(taskId) : null;
      if (!task) return errorContent(`Task not found: ${taskId}`);

      const rawStdout = String(task.stdout || "");
      const rawStderr = String(task.stderr || "");
      const outSlice = typeof sliceIncremental === "function"
        ? sliceIncremental(rawStdout, stdoutOffset)
        : { chunk: rawStdout.slice(stdoutOffset || 0), nextOffset: rawStdout.length };
      const errSlice = typeof sliceIncremental === "function"
        ? sliceIncremental(rawStderr, stderrOffset)
        : { chunk: rawStderr.slice(stderrOffset || 0), nextOffset: rawStderr.length };

      const stdoutText = compact ? compactCommandOutput(outSlice.chunk).text : outSlice.chunk;
      return jsonContent({
        ok: true,
        id: task.id,
        kind: task.kind,
        status: task.status,
        exitCode: task.exitCode ?? null,
        startedAt: task.startedAt,
        finishedAt: task.finishedAt ?? null,
        stdout: redactText(stdoutText),
        stderr: redactText(errSlice.chunk),
        stdoutOffset: outSlice.nextOffset,
        stderrOffset: errSlice.nextOffset
      });
    }
  );

  // 6. wait_task
  server.tool(
    "wait_task",
    "Wait up to maxWaitSec for one or more background tasks to finish, optionally writing stdin input.",
    {
      taskId: z.string().optional(),
      taskIds: z.array(z.string()).optional(),
      maxWaitSec: z.number().int().min(1).max(55).optional().default(15),
      sendInput: z.string().optional()
    },
    async ({ taskId, taskIds, maxWaitSec, sendInput }) => {
      const ids = [...new Set([taskId, ...(Array.isArray(taskIds) ? taskIds : [])].filter(Boolean))];
      if (ids.length === 0) return errorContent("Provide taskId or taskIds.");

      if (sendInput && ids.length === 1 && taskProcesses?.has(ids[0])) {
        const proc = taskProcesses.get(ids[0]);
        try {
          proc?.stdin?.write(sendInput.endsWith("\n") ? sendInput : `${sendInput}\n`);
        } catch {}
      }

      const deadline = Date.now() + Math.min(Math.max(Number(maxWaitSec) || 15, 1), 55) * 1000;
      while (Date.now() < deadline) {
        const snapshots = ids.map((id) => (typeof loadTask === "function" ? loadTask(id) : null)).filter(Boolean);
        if (snapshots.length === ids.length && snapshots.every((t) => t.status !== "running")) {
          break;
        }
        await new Promise((r) => setTimeout(r, 200));
      }

      const results = ids.map((id) => {
        const t = typeof loadTask === "function" ? loadTask(id) : null;
        if (!t) return { id, found: false };
        return {
          id: t.id,
          found: true,
          status: t.status,
          exitCode: t.exitCode ?? null,
          stdoutTail: redactText(String(t.stdout || "").slice(-4000)),
          stderrTail: redactText(String(t.stderr || "").slice(-2000))
        };
      });
      return jsonContent({ ok: true, tasks: results });
    }
  );

  // 7. cancel_task
  server.tool(
    "cancel_task",
    "Terminate a running background task and its child process tree.",
    {
      taskId: z.string()
    },
    async ({ taskId }) => {
      if (!isValidTaskId(taskId)) return errorContent(`Invalid taskId: ${taskId}`);
      if (typeof cancelLiveTask !== "function") return errorContent("Task cancellation unavailable.");
      const res = await cancelLiveTask(taskId);
      audit("cancel_task", { taskId, ok: Boolean(res?.ok) });
      return jsonContent(res || { ok: false, taskId });
    }
  );

  // 8. local_memory
  server.tool(
    "local_memory",
    "Read, search, append, or run hybrid SQLite FTS5 + vector semantic recall/remember on local project memory.",
    {
      action: z.enum(["read", "append", "search", "remember", "recall", "forget", "stats", "session_commit"]).default("recall"),
      query: z.string().optional(),
      entry: z.string().optional(),
      id: z.string().optional(),
      scope: z.string().optional(),
      category: z.string().optional(),
      entityKey: z.string().optional(),
      supersedesId: z.string().optional(),
      softInvalidate: z.boolean().optional(),
      tags: z.array(z.string()).optional(),
      items: z.array(z.object({
        content: z.string(),
        scope: z.string().optional(),
        category: z.string().optional(),
        entityKey: z.string().optional(),
        supersedesId: z.string().optional(),
        tags: z.array(z.string()).optional()
      })).optional(),
      limit: z.number().int().min(1).max(50).optional().default(10),
      tailLines: z.number().int().min(0).max(500).optional().default(120)
    },
    async (args) => {
      if (!canClientAccessSharedMemory()) {
        return errorContent("Client policy restricts access to shared local memory.");
      }
      const memPaths = typeof getMemoryPaths === "function"
        ? getMemoryPaths()
        : { memoryPath: path.join(DATA_DIR, "MEMORY.md") };
      const out = await localMemorySafe({
        ...args,
        dataDir: DATA_DIR,
        memoryPath: memPaths.memoryPath,
        redactText
      });
      return jsonContent(out);
    }
  );

  // 9. list_antigravity_conversations
  server.tool(
    "list_antigravity_conversations",
    "List recent local Antigravity agent conversation sessions.",
    {
      limit: z.number().int().min(1).max(200).optional().default(30)
    },
    async ({ limit }) => {
      const conversations = discoverAntigravityConversations({
        brainDir: BRAIN_DIR,
        userHome: USER_HOME,
        limit
      });
      return jsonContent({
        ok: true,
        count: conversations.length,
        conversations: conversations.map(({ conversationId, updatedAt, isDirectory }) => ({
          conversationId,
          updatedAt,
          isDirectory
        }))
      });
    }
  );

  // 10. read_conversation_transcript
  server.tool(
    "read_conversation_transcript",
    "Read the tail lines of a local Antigravity conversation transcript with secret redaction.",
    {
      conversationId: z.string(),
      tailLines: z.number().int().min(1).max(500).optional().default(80)
    },
    async ({ conversationId, tailLines }) => {
      const safeId = String(conversationId || "").trim();
      if (!safeId || /[\\/:*?"<>|]/.test(safeId) || safeId.includes("..")) {
        return errorContent("Invalid conversationId.");
      }
      const list = discoverAntigravityConversations({
        brainDir: BRAIN_DIR,
        userHome: USER_HOME,
        limit: 200
      });
      const match = list.find((c) => c.conversationId === safeId);
      if (!match) return errorContent(`Conversation not found: ${safeId}`);
      const res = readAntigravityTranscript({
        conv: match,
        tailLines,
        redactText,
        isSensitivePathSafe
      });
      return jsonContent(res);
    }
  );

  // 11. swarm_roi_report (read-only internal delegate for task_query(action='swarm_roi'))
  server.tool(
    "swarm_roi_report",
    "Inspect empirical multi-agent collaboration ROI metrics, shielded parent context tokens, defects caught, and verification gate pass rate.",
    {
      limit: z.number().int().min(1).max(100).optional().default(20)
    },
    async ({ limit }) => {
      const cfg = typeof getConfig === "function" ? (getConfig() || {}) : {};
      const swarm = normalizeSwarmConfig(cfg);
      const roi = getSwarmRoiReport({ dataDir: DATA_DIR, limit: limit || 20 });
      return jsonContent({
        ok: true,
        multiAgentMode: swarm.multiAgentMode,
        modeTitle: swarm.modeMeta.title,
        quotaCostLabel: swarm.modeMeta.quotaCostLabel,
        enabledLocalAgents: swarm.enabledLocalAgents,
        swarmRequireVerifyGate: swarm.swarmRequireVerifyGate,
        roi
      });
    }
  );

  // 12. swarm_worktree_manage (internal delegate for agent_dispatch(action='worktree') & task_query(action='list_worktrees'))
  server.tool(
    "swarm_worktree_manage",
    "List, verify, apply (gated by verifyCommand), or safely discard Windows-isolated Git Worktrees.",
    {
      worktreeAction: z.enum(["list", "verify", "apply", "discard"]).default("list"),
      worktreeId: z.string().optional(),
      verifyCommand: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional().default(25)
    },
    async ({ worktreeAction, worktreeId, verifyCommand, limit }) => {
      const cfg = typeof getConfig === "function" ? (getConfig() || {}) : {};
      const swarm = normalizeSwarmConfig(cfg);
      if (worktreeAction === "list") {
        const worktrees = listSwarmWorktrees({ dataDir: DATA_DIR, includeRemoved: false, limit: limit || 25 });
        return jsonContent({ ok: true, count: worktrees.length, worktrees });
      }
      if (!worktreeId) return errorContent("worktreeId is required for verify, apply, or discard.");
      try {
        if (worktreeAction === "discard") {
          const out = removeIsolatedWorktree({ dataDir: DATA_DIR, worktreeId });
          audit("swarm_worktree_discard", { worktreeId });
          return jsonContent(out);
        }
        const applyChanges = worktreeAction === "apply";
        const out = verifyAndApplyWorktree({
          dataDir: DATA_DIR,
          worktreeId,
          verifyCommand: verifyCommand || "",
          applyChanges,
          requireVerifyGate: swarm.swarmRequireVerifyGate
        });
        audit(`swarm_worktree_${worktreeAction}`, { worktreeId, ok: out.ok, verifyPassed: out.verifyPassed });
        if (!out.ok) return errorContent(out.message || "Worktree verification gate blocked apply.");
        return jsonContent(out);
      } catch (err) {
        return errorContent(err?.message || String(err));
      }
    }
  );

  // 13. swarm_record_outcome (internal delegate for agent_dispatch(action='record_outcome'))
  server.tool(
    "swarm_record_outcome",
    "Record empirical quality outcome (issuesCaught, verifyPassed, notes) into swarm-eval.sqlite.",
    {
      role: z.string().optional().default("reviewer"),
      engine: z.string().optional().default("gemini_web_subagent"),
      taskId: z.string().optional().default(""),
      intentSummary: z.string().optional().default(""),
      issuesCaught: z.number().int().min(0).optional().default(0),
      verifyPassed: z.boolean().optional(),
      notes: z.string().optional().default("")
    },
    async (args) => {
      const cfg = typeof getConfig === "function" ? (getConfig() || {}) : {};
      const swarm = normalizeSwarmConfig(cfg);
      const rec = recordSwarmRun({
        dataDir: DATA_DIR,
        mode: swarm.multiAgentMode === "off" ? "web_native" : swarm.multiAgentMode,
        role: args.role || "reviewer",
        engine: args.engine || "gemini_web_subagent",
        taskId: args.taskId || "",
        intentSummary: args.intentSummary || "",
        issuesCaught: args.issuesCaught ?? 0,
        verifyPassed: typeof args.verifyPassed === "boolean" ? args.verifyPassed : -1,
        quotaMultiplier: swarm.modeMeta.estimatedMultiplier,
        outcome: "evaluated",
        notes: args.notes || ""
      });
      return jsonContent({ ok: true, recorded: rec });
    }
  );

  // 14. swarm_wave_lifecycle (internal delegate for agent_dispatch(action='wave_start'|'wave_end'))
  server.tool(
    "swarm_wave_lifecycle",
    "Start or finish a live multi-agent collaboration wave so ArkBridge Studio reflects active web/local subagents in real time.",
    {
      phase: z.enum(["start", "end"]).default("start"),
      waveId: z.string().optional().default(""),
      title: z.string().optional().default(""),
      workers: z.array(z.object({
        role: z.string().optional().default("并行助手"),
        task: z.string()
      })).optional().default([]),
      issuesCaught: z.number().int().min(0).optional().default(0),
      verifyPassed: z.boolean().optional(),
      summary: z.string().optional().default("")
    },
    async (args) => {
      const cfg = typeof getConfig === "function" ? (getConfig() || {}) : {};
      if (args.phase === "end") {
        const out = emitSwarmWaveEnd({
          cfg,
          waveId: args.waveId || "",
          issuesCaught: args.issuesCaught ?? 0,
          verifyPassed: typeof args.verifyPassed === "boolean" ? args.verifyPassed : -1,
          summary: args.summary || args.title || "",
          ok: true
        });
        audit("swarm_wave_end", { waveId: out.waveId, workerCount: out.workerCount, durationMs: out.durationMs, issuesCaught: out.issuesCaught });
        return jsonContent(out);
      }
      const wave = emitSwarmWaveStart({
        cfg,
        title: args.title || "",
        workers: args.workers || []
      });
      audit("swarm_wave_start", { waveId: wave?.waveId, workerCount: wave?.workerCount, title: wave?.title });
      return jsonContent({ ok: true, phase: "start", activeWave: wave });
    }
  );
}
