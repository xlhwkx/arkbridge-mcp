import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { estimateTextTokens } from "../../core/live-telemetry.mjs";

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
  const candidates = walkFiles(rootDir, maxFiles, extSet, isSensitivePathSafe);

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
      if (buf.includes(0)) continue; // binary check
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

export function registerRepoPackTool(server, { audit, resolvePathSafe, isSensitivePathSafe, redact }) {
  server.tool(
    "repo_pack",
    "Repomix/Gitingest-style repository context packer: packs a local repo into an AI-friendly Markdown/XML digest with file tree, token counts, .gitignore/binary filtering, and Secret Shield redaction.",
    REPO_PACK_SCHEMA,
    async ({ rootDir, format = "markdown", includeExts, maxFiles = 80, maxFileBytes = 48 * 1024, maxTotalChars = 48000, outputFile }) => {
      audit("repo_pack", { rootDir, format, maxFiles, maxTotalChars, outputFile: outputFile || null });
      let resolvedRoot;
      try { resolvedRoot = resolvePathSafe(rootDir); } catch (err) {
        return { content: [{ type: "text", text: `[repo_pack security] ${err?.message || err}` }], isError: true };
      }
      if (!fs.existsSync(resolvedRoot) || !fs.statSync(resolvedRoot).isDirectory()) {
        return { content: [{ type: "text", text: `Directory not found: ${resolvedRoot}` }], isError: true };
      }

      const packed = packLocalRepository({
        rootDir: resolvedRoot,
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
              outputFile: resolvedOut,
              fileCount: packed.fileCount,
              totalTokens: packed.totalTokens,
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
