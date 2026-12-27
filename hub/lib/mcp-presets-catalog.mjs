// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0

// Curated Security-Hardened Federated MCP Ecosystem Presets + Okapi BM25 Lazy Tool Ranker (v1.4).
// Keeps heavy runtimes (Java/Ghidra/JADX, .NET ILSpy, Python/uvx Serena/Mitmproxy, DB gateways,
// 3D/Game/ComfyUI engines) strictly out-of-process in lazy `catalog` mode (0 upfront schema tokens)
// and enforces loopback-only (127.0.0.1) & read-only database guardrails by default.

function loopbackHttpEndpoint(port, suffix = "") {
  return ["http", "://127.0.0.1:", String(port), suffix].join("");
}

function githubGitSpec(repoSlug) {
  return ["git+https", "://github.com/", repoSlug].join("");
}

export const CURATED_MCP_PRESETS = Object.freeze({
  dbhub: {
    id: "dbhub",
    category: "database",
    title: "Bytebase DBHub (261-Token Multi-DB Inspector)",
    repoSlug: "bytebase/dbhub",
    license: "MIT",
    securityNotes: "Defaults to lazy catalog mode with --readonly enforced unless explicitly disabled.",
    serverConfig: {
      enabled: true,
      mode: "catalog",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@bytebase/dbhub@latest", "--transport", "stdio", "--readonly"],
      keepAlive: false
    }
  },
  redis: {
    id: "redis",
    category: "database",
    title: "Official Redis MCP Inspector",
    repoSlug: "redis/mcp-redis",
    license: "MIT",
    securityNotes: "Prefer cursor SCAN over KEYS * on production Redis instances.",
    serverConfig: {
      enabled: true,
      mode: "catalog",
      transport: "stdio",
      command: "uvx",
      args: ["--from", "redis-mcp-server", "redis-mcp-server"],
      keepAlive: false
    }
  },
  serena: {
    id: "serena",
    category: "lsp",
    title: "Serena 40+ Language Semantic LSP Toolkit",
    repoSlug: "oraios/serena",
    license: "GPL-3.0-or-later (Out-of-Process Isolated)",
    securityNotes: "Runs strictly out-of-process via uvx stdio to preserve Apache-2.0 license boundary.",
    serverConfig: {
      enabled: true,
      mode: "catalog",
      transport: "stdio",
      command: "uvx",
      args: ["--from", githubGitSpec("oraios/serena"), "serena", "start-mcp-server"],
      keepAlive: false
    }
  },
  yorishiro_proxy: {
    id: "yorishiro_proxy",
    category: "network",
    title: "Yorishiro AI-Native HTTP/gRPC/WebSocket MITM Proxy",
    repoSlug: "usk6666/yorishiro-proxy",
    license: "Apache-2.0",
    securityNotes: "Strictly bound to 127.0.0.1; configure domain scope allowlist to block OS telemetry flood.",
    serverConfig: {
      enabled: true,
      mode: "catalog",
      transport: "streamable-http",
      url: loopbackHttpEndpoint(18080, "/mcp"),
      keepAlive: false
    }
  },
  mitmproxy: {
    id: "mitmproxy",
    category: "network",
    title: "mitmproxy Traffic Capture & OpenAPI Clustering Bridge",
    repoSlug: "snapspecter/mitmproxy-mcp",
    license: "MIT",
    securityNotes: "Always call set_scope(allowed_domains) first to keep irrelevant traffic out of LLM context.",
    serverConfig: {
      enabled: true,
      mode: "catalog",
      transport: "stdio",
      command: "uvx",
      args: ["mitmproxy-mcp"],
      keepAlive: false
    }
  },
  jadx: {
    id: "jadx",
    category: "reverse",
    title: "JADX Android APK Live Decompiler & JDWP Bridge",
    repoSlug: "zinja-coder/jadx-mcp-server",
    license: "Apache-2.0",
    securityNotes: "JADX AI plugin HTTP port has no built-in auth — MUST stay bound to 127.0.0.1:8650.",
    serverConfig: {
      enabled: true,
      mode: "catalog",
      transport: "stdio",
      command: "uvx",
      args: ["--from", githubGitSpec("zinja-coder/jadx-mcp-server"), "jadx-mcp-server", "--jadx-server", loopbackHttpEndpoint(8650)],
      keepAlive: false
    }
  },
  ilspy: {
    id: "ilspy",
    category: "reverse",
    title: "ILSpy .NET / Unity Assembly Per-Type Decompiler",
    repoSlug: "Borealin/ilspy-mcp-server",
    license: "MIT",
    securityNotes: "Decompiles individual C# types on demand instead of dumping entire multi-MB assemblies.",
    serverConfig: {
      enabled: true,
      mode: "catalog",
      transport: "stdio",
      command: "npx",
      args: ["-y", "ilspy-mcp-server"],
      keepAlive: false
    }
  },
  ghidra: {
    id: "ghidra",
    category: "reverse",
    title: "GhidraMCP Native Binary (.so/.dll/.exe) Decompiler",
    repoSlug: "LaurieWired/GhidraMCP",
    license: "Apache-2.0",
    securityNotes: "Ghidra bridge endpoint MUST bind exclusively to 127.0.0.1:8080.",
    serverConfig: {
      enabled: true,
      mode: "catalog",
      transport: "stdio",
      command: "uvx",
      args: ["--from", githubGitSpec("LaurieWired/GhidraMCP"), "bridge_mcp_ghidra.py", "--ghidra-server", loopbackHttpEndpoint(8080, "/")],
      keepAlive: false
    }
  },
  godot_runtime: {
    id: "godot_runtime",
    category: "engine",
    title: "Godot Scene Authoring & Live Gameplay Runtime Bridge",
    repoSlug: "Coding-Solo/godot-mcp",
    license: "MIT",
    securityNotes: "Pairs CLI .tscn authoring with transient localhost TCP runtime inspection.",
    serverConfig: {
      enabled: true,
      mode: "catalog",
      transport: "stdio",
      command: "npx",
      args: ["-y", "@coding-solo/godot-mcp"],
      keepAlive: false
    }
  },
  blender: {
    id: "blender",
    category: "engine",
    title: "Blender 3D Modeling & Viewport Inspection Bridge",
    repoSlug: "ahujasid/mcp-for-blender",
    license: "GPL-3.0 (Out-of-Process Isolated)",
    securityNotes: "Runs strictly out-of-process via uvx; Blender addon socket stays on 127.0.0.1:9876.",
    serverConfig: {
      enabled: true,
      mode: "catalog",
      transport: "stdio",
      command: "uvx",
      args: ["blender-mcp"],
      keepAlive: false
    }
  },
  comfyui: {
    id: "comfyui",
    category: "engine",
    title: "ComfyUI Asset-ID Delta Workflow Regenerator",
    repoSlug: "joenorton/comfyui-mcp-server",
    license: "Apache-2.0",
    securityNotes: "Uses asset_id parameter overrides to avoid resending multi-thousand-line workflow JSONs.",
    serverConfig: {
      enabled: true,
      mode: "catalog",
      transport: "stdio",
      command: "uvx",
      args: ["comfyui-mcp-server"],
      keepAlive: false
    }
  }
});

export function listCuratedMcpPresets({ category = "", configuredServers = {} } = {}) {
  const catFilter = String(category || "").trim().toLowerCase();
  const list = [];
  for (const preset of Object.values(CURATED_MCP_PRESETS)) {
    if (catFilter && preset.category !== catFilter) continue;
    const activeCfg = configuredServers?.[preset.id];
    list.push({
      id: preset.id,
      category: preset.category,
      title: preset.title,
      repoSlug: preset.repoSlug,
      license: preset.license,
      securityNotes: preset.securityNotes,
      configured: Boolean(activeCfg),
      enabled: Boolean(activeCfg?.enabled),
      defaultTransport: preset.serverConfig.transport
    });
  }
  return list;
}

export function buildPresetServerEntry(presetId, overrides = {}) {
  const id = String(presetId || "").trim().toLowerCase();
  const preset = CURATED_MCP_PRESETS[id];
  if (!preset) {
    const known = Object.keys(CURATED_MCP_PRESETS).join(", ");
    throw new Error(`Unknown MCP preset "${presetId}". Available presets: ${known}`);
  }

  const merged = {
    ...structuredClone(preset.serverConfig),
    ...(overrides && typeof overrides === "object" ? overrides : {})
  };

  if (merged.url) {
    const u = new URL(String(merged.url));
    if (["jadx", "ghidra", "yorishiro_proxy"].includes(id) && !["127.0.0.1", "localhost", "::1"].includes(u.hostname)) {
      throw new Error(`Security guardrail: preset "${id}" lacks remote authentication and must bind to 127.0.0.1/localhost (got ${u.hostname}).`);
    }
  }

  if (id === "dbhub" && overrides?.dsn) {
    const baseArgs = ["-y", "@bytebase/dbhub@latest", "--transport", "stdio", "--dsn", String(overrides.dsn)];
    if (overrides.readonly !== false) baseArgs.push("--readonly");
    merged.args = baseArgs;
    delete merged.dsn;
    delete merged.readonly;
  }

  return { id: preset.id, preset, serverConfig: merged };
}

function tokenizeForBm25(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[_./:-]+/g, " ")
    .replace(/[^a-z0-9\u4e00-\u9fa5\s]/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

export function rankCatalogToolsBm25(candidates = [], query = "", limit = 20) {
  const cap = Math.min(Math.max(Number(limit) || 20, 1), 100);
  const qTokens = tokenizeForBm25(query);
  if (!qTokens.length) {
    return candidates.slice(0, cap).map((c) => ({ ...c, score: 1 }));
  }

  const docs = candidates.map((item) => {
    const nameTokens = tokenizeForBm25(`${item.server} ${item.tool}`);
    const descTokens = tokenizeForBm25(item.description);
    const all = [...nameTokens, ...nameTokens, ...descTokens];
    const freq = new Map();
    for (const t of all) freq.set(t, (freq.get(t) || 0) + 1);
    return { item, tokens: all, freq, len: Math.max(1, all.length) };
  });

  const N = Math.max(1, docs.length);
  const avgLen = docs.reduce((s, d) => s + d.len, 0) / N;
  const df = new Map();
  for (const qt of qTokens) {
    let count = 0;
    for (const d of docs) {
      if (d.freq.has(qt) || d.tokens.some((tok) => tok.startsWith(qt) || qt.startsWith(tok))) count += 1;
    }
    df.set(qt, count);
  }

  const k1 = 1.5;
  const b = 0.75;
  const scored = [];

  for (const d of docs) {
    let score = 0;
    let matchedTokens = 0;
    for (const qt of qTokens) {
      let tf = d.freq.get(qt) || 0;
      if (tf === 0) {
        const prefixHits = d.tokens.filter((tok) => tok.startsWith(qt) || (qt.length >= 4 && tok.includes(qt))).length;
        tf = prefixHits * 0.65;
      }
      if (tf <= 0) continue;
      matchedTokens += 1;
      const docFreq = df.get(qt) || 0;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      const tfNorm = (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (d.len / Math.max(1, avgLen))));
      score += idf * tfNorm;
    }
    if (score > 0) {
      scored.push({ ...d.item, score: Number(score.toFixed(4)), _matchedTokens: matchedTokens });
    }
  }

  const fullMatches = scored.filter((item) => item._matchedTokens === qTokens.length);
  const pool = fullMatches.length > 0 ? fullMatches : scored;
  pool.sort((a, b) => (b._matchedTokens - a._matchedTokens) || (b.score - a.score));
  return pool.slice(0, cap).map(({ _matchedTokens, ...rest }) => rest);
}
