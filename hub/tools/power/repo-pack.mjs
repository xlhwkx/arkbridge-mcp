// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { estimateTextTokens } from "../../core/live-telemetry.mjs";
import { buildRepoSkeletonOrPageRankMap } from "../../lib/repo-pagerank-map.mjs";
import { buildSubagentBriefPacket } from "../../lib/swarm-orchestrator.mjs";

const DEFAULT_SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "build", "out", "bin", "obj", ".venv", "venv",
  "__pycache__", ".next", ".nuxt", "target", "coverage", ".idea", ".vs"
]);

const SKIP_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".bmp", ".svg", ".mp3", ".mp4", ".wav", ".avi", ".mov",
  ".zip", ".tar", ".gz", ".7z", ".rar", ".pdf", ".exe", ".dll", ".so", ".dylib", ".pdb", ".wasm",
  ".sqlite", ".db", ".ttf", ".otf", ".woff", ".woff2", ".eot", ".pyc", ".class", ".jar"
]);

const SKIP_BASENAMES = new Set(["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "Cargo.lock", "poetry.lock", "uv.lock"]);

export const REPO_PACK_SCHEMA = {
  rootDir: z.string().min(1).describe("Absolute path to local repository or directory to pack"),
  mode: z.enum(["full", "skeleton", "pagerank_map", "subagent_brief"]).default("full").describe("Packing mode: 'full' (verbatim files), 'skeleton' (Repomix-style AST signatures, ~75% token cut), 'pagerank_map' (Personalized PageRank call skeleton), or 'subagent_brief' (AST shard + git diff + immutable intentSpec for web-native subagents)"),
  focusFiles: z.array(z.string()).optional().describe("Optional active file paths to personalize PageRank ranking or git diff scope"),
  intentSpec: z.string().optional().describe("Immutable user intent specification anchor for mode='subagent_brief'"),
  role: z.enum(["scout", "reviewer", "architect"]).optional().describe("Target subagent role for mode='subagent_brief' (default 'scout')"),
  includeGitDiff: z.boolean().optional().default(true).describe("Include bounded git status & unified diff in 'subagent_brief' mode"),
  tokenBudget: z.number().int().min(256).max(32000).optional().describe("Target max tokens for 'pagerank_map' / 'subagent_brief' mode (default 2048)"),
  format: z.enum(["markdown", "xml"]).default("markdown"),
  includeExts: z.array(z.string()).optional().describe("Optional whitelist of extensions, e.g. ['.ts', '.mjs', '.md']"),
  maxFiles: z.number().int().min(1).max(300).default(80),
  maxFileBytes: z.number().int().min(1024).max(256 * 1024).default(48 * 1024),
  maxTotalChars: z.number().int().min(4000).max(200000).default(48000),
  outputFile: z.string().optional().describe("Optional absolute file path to write full packed digest instead of returning truncated inline text")
};

function walkFiles(rootDir, maxFiles, includeExtsSet, isSensitivePathSafe) {
  const results = [];
  const stack = [""];
  while (stack.length && results.length < maxFiles * 3) {
    const relDir = stack.pop();
    const absDir = relDir ? path.join(rootDir, relDir) : rootDir;
    let entries;
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); } catch { continue; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const rel = relDir ? path.posix.join(relDir, ent.name) : ent.name;
      const abs = path.join(absDir, ent.name);
      if (isSensitivePathSafe && isSensitivePathSafe(abs)) continue;
      if (ent.isDirectory()) {
        if (!DEFAULT_SKIP_DIRS.has(ent.name)) stack.push(rel);
      } else if (ent.isFile()) {
        if (SKIP_BASENAMES.has(ent.name)) continue;
        const ext = path.extname(ent.name).toLowerCase();
        if (SKIP_EXTS.has(ext)) continue;
        if (includeExtsSet && !includeExtsSet.has(ext)) continue;
        results.push({ rel, abs });
      }
    }
  }
  return results.sort((a, b) => a.rel.localeCompare(b.rel));
}

export function packLocalRepository({
  rootDir,
  mode = "full",
  focusFiles = [],
  tokenBudget = 2048,
  format = "markdown",
  includeExts = null,
  maxFiles = 80,
  maxFileBytes = 48 * 1024,
  maxTotalChars = 48000,
  isSensitivePathSafe = null,
  redact = (s) => s
}) {
  const extSet = Array.isArray(includeExts) && includeExts.length
    ? new Set(includeExts.map((e) => (e.startsWith(".") ? e.toLowerCase() : `.${e.toLowerCase()}`)))
    : null;
  const scanCap = mode === "full" ? maxFiles : Math.max(maxFiles, 200);
  const candidates = walkFiles(rootDir, scanCap, extSet, isSensitivePathSafe);

  if (mode === "skeleton" || mode === "pagerank_map") {
    const loaded = [];
    for (const item of candidates) {
      if (loaded.length >= scanCap) break;
      let st;
      try { st = fs.statSync(item.abs); } catch { continue; }
      if (st.size === 0 || st.size > Math.max(maxFileBytes, 256 * 1024)) continue;
      try {
        const buf = fs.readFileSync(item.abs);
        if (buf.includes(0)) continue;
        loaded.push({
          rel: item.rel,
          abs: item.abs,
          size: st.size,
          mtimeMs: st.mtimeMs,
          raw: redact(buf.toString("utf8"))
        });
      } catch {}
    }
    const mapped = buildRepoSkeletonOrPageRankMap({
      rootDir,
      files: loaded,
      mode,
      focusFiles,
      tokenBudget,
      format
    });
    return {
      ok: true,
      rootDir,
      mode,
      format,
      fileCount: mapped.fileCount,
      totalTokens: mapped.estimatedTokens,
      rawTokens: mapped.rawTokens,
      savedPct: mapped.savedPct,
      totalChars: mapped.digest.length,
      truncated: false,
      digest: mapped.digest
    };
  }

  const fileSummaries = [];
  const bodyChunks = [];
  let totalChars = 0;
  let totalTokens = 0;
  let truncated = false;

  for (const item of candidates) {
    if (fileSummaries.length >= maxFiles) { truncated = true; break; }
    let st;
    try { st = fs.statSync(item.abs); } catch { continue; }
    if (st.size > maxFileBytes) continue;
    let raw;
    try {
      const buf = fs.readFileSync(item.abs);
      if (buf.includes(0)) continue;
      raw = redact(buf.toString("utf8"));
    } catch { continue; }

    const fileTokens = estimateTextTokens(raw);
    const chunk = format === "xml"
      ? `<file path="${item.rel}" tokens="${fileTokens}">\n${raw}\n</file>\n`
      : `## ${item.rel} (~${fileTokens} tok)\n\`\`\`\n${raw}\n\`\`\`\n\n`;

    if (totalChars + chunk.length > maxTotalChars && fileSummaries.length > 0) {
      truncated = true;
      break;
    }
    fileSummaries.push({ path: item.rel, bytes: st.size, tokens: fileTokens });
    bodyChunks.push(chunk);
    totalChars += chunk.length;
    totalTokens += fileTokens;
  }

  const treeText = fileSummaries.map((f) => `- ${f.path} (~${f.tokens} tok)`).join("\n");
  const header = format === "xml"
    ? `<repository root="${path.basename(rootDir)}" files="${fileSummaries.length}" totalTokens="${totalTokens}" truncated="${truncated}">\n<tree>\n${treeText}\n</tree>\n<files>\n`
    : `# Repository Digest: ${path.basename(rootDir)}\nFiles: ${fileSummaries.length} | Est. Tokens: ~${totalTokens}${truncated ? " (truncated by budget)" : ""}\n\n## File Tree\n${treeText}\n\n`;
  const footer = format === "xml" ? `</files>\n</repository>\n` : "";

  return {
    ok: true,
    rootDir,
    mode: "full",
    format,
    fileCount: fileSummaries.length,
    candidateCount: candidates.length,
    totalTokens,
    totalChars: header.length + totalChars + footer.length,
    truncated,
    files: fileSummaries,
    digest: header + bodyChunks.join("") + footer
  };
}

export function registerRepoPackTool(server, { DATA_DIR, getConfig, audit, resolvePathSafe, isSensitivePathSafe, redact }) {
  server.tool(
    "repo_pack",
    "Repomix/Aider-style repository context packer: supports 'full' digest, 'skeleton' AST signature compression (~75% token savings), 'pagerank_map' PageRank skeleton, and 'subagent_brief' (0-external-quota web subagent brief with AST shard + git diff + immutable intentSpec).",
    REPO_PACK_SCHEMA,
    async ({ rootDir, mode = "full", focusFiles = [], intentSpec = "", role = "scout", includeGitDiff = true, tokenBudget = 2048, format = "markdown", includeExts, maxFiles = 80, maxFileBytes = 48 * 1024, maxTotalChars = 48000, outputFile }) => {
      audit("repo_pack", { rootDir, mode, role: mode === "subagent_brief" ? role : undefined, tokenBudget, format, maxFiles, maxTotalChars, outputFile: outputFile || null });
      let resolvedRoot;
      try { resolvedRoot = resolvePathSafe(rootDir); } catch (err) {
        return { content: [{ type: "text", text: `[repo_pack security] ${err?.message || err}` }], isError: true };
      }
      if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
        return { content: [{ type: "text", text: `Directory not found: ${resolvedRoot}` }], isError: true };
      }

      const packed = mode === "subagent_brief"
        ? buildSubagentBriefPacket({
            rootDir: resolvedRoot,
            intentSpec,
            role,
            focusFiles,
            tokenBudget,
            includeGitDiff,
            isSensitivePathSafe,
            redact,
            dataDir: DATA_DIR || "",
            config: typeof getConfig === "function" ? getConfig() : {}
          })
        : packLocalRepository({
            rootDir: resolvedRoot,
            mode,
            focusFiles,
            tokenBudget,
            format,
            includeExts,
            maxFiles,
            maxFileBytes,
            maxTotalChars: outputFile ? Math.max(maxTotalChars, 200000) : maxTotalChars,
            isSensitivePathSafe,
            redact
          });

      if (outputFile) {
        let resolvedOut;
        try { resolvedOut = resolvePathSafe(outputFile); } catch (err) {
          return { content: [{ type: "text", text: `[repo_pack outputFile security] ${err?.message || err}` }], isError: true };
        }
        fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
        fs.writeFileSync(resolvedOut, packed.digest, "utf8");
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              ok: true,
              mode: packed.mode,
              outputFile: resolvedOut,
              fileCount: packed.fileCount,
              totalTokens: packed.totalTokens,
              savedPct: packed.savedPct,
              totalChars: packed.totalChars,
              truncated: packed.truncated
            }, null, 2)
          }]
        };
      }

      return { content: [{ type: "text", text: packed.digest }] };
    }
  );
}
