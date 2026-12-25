import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

export const EVERYTHING_SEARCH_SCHEMA = {
  query: z.string().min(1).describe("Filename or Everything search query (e.g. '*.pdf', 'report 2026', 'ext:ts;mjs auth')"),
  pathScope: z.string().optional().describe("Optional directory to scope results (required when allowAllPaths is false unless query is inside allowedRoots)"),
  rootDir: z.string().optional().describe("Alias for pathScope"),
  ext: z.string().optional().describe("Optional file extension filter without dot, e.g. 'pdf' or 'ts;tsx'"),
  regex: z.boolean().default(false),
  sortBy: z.enum(["name", "size", "date_modified"]).default("date_modified"),
  limit: z.number().int().min(1).max(200).default(50)
};

export function findEverythingCli(hubDir = "") {
  const candidates = [
    hubDir ? path.join(hubDir, "bin", "es.exe") : "",
    "C:\\Program Files\\Everything\\es.exe",
    "C:\\Program Files (x86)\\Everything\\es.exe",
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Microsoft", "WindowsApps", "es.exe") : ""
  ].filter(Boolean);
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch {}
  }
  const pathDirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const d of pathDirs) {
    const p = path.join(d, "es.exe");
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  return null;
}

export function registerEverythingSearchTool(server, {
  DATA_DIR,
  DEFAULT_CWD,
  audit,
  getConfig,
  resolvePathSafe,
  isSensitivePathSafe,
  execFileAsync,
  resolveRipgrepPath
}) {
  server.tool(
    "everything_search",
    "Instant PC-wide Windows file search via Everything CLI (es.exe) with automatic ripgrep fallback and allowedRoots/sensitivePathGuard enforcement.",
    EVERYTHING_SEARCH_SCHEMA,
    async ({ query, pathScope, rootDir, ext, regex = false, sortBy = "date_modified", limit = 50 }, extra) => {
      const effectiveScope = pathScope || rootDir;
      audit("everything_search", { query: String(query).slice(0, 80), pathScope: effectiveScope, ext, regex, sortBy, limit });
      const cfg = getConfig ? getConfig() : {};
      let resolvedScope = "";
      if (effectiveScope) {
        try {
          resolvedScope = resolvePathSafe(effectiveScope);
        } catch (err) {
          return { content: [{ type: "text", text: `[everything_search security] ${err?.message || err}` }], isError: true };
        }
      }

      const esExe = process.platform === "win32" ? findEverythingCli(DATA_DIR) : null;
      if (esExe) {
        const esArgs = ["-n", String(Math.min(limit * 2, 400)), "-s"];
        if (regex) esArgs.push("-r");
        if (sortBy === "size") esArgs.push("-sort-size-descending");
        else if (sortBy === "date_modified") esArgs.push("-sort-date-modified-descending");
        else esArgs.push("-sort-name-ascending");
        if (resolvedScope) esArgs.push("-path", resolvedScope);
        const fullQuery = ext ? `ext:${String(ext).replace(/^\.+/, "")} ${query}` : query;
        esArgs.push(fullQuery);

        try {
          const { stdout } = await execFileAsync(esExe, esArgs, {
            timeout: 12000,
            windowsHide: true,
            signal: extra?.signal
          });
          const rawLines = String(stdout || "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          const filtered = [];
          let blockedCount = 0;
          for (const p of rawLines) {
            if (isSensitivePathSafe && isSensitivePathSafe(p)) { blockedCount += 1; continue; }
            if (!cfg.allowAllPaths) {
              try { resolvePathSafe(p); } catch { blockedCount += 1; continue; }
            }
            filtered.push(p);
            if (filtered.length >= limit) break;
          }
          return {
            content: [{
              type: "text",
              text: JSON.stringify({
                ok: true,
                engine: "everything-es",
                query: fullQuery,
                scope: resolvedScope || "pc-wide",
                count: filtered.length,
                blockedByPolicy: blockedCount,
                matches: filtered
              }, null, 2)
            }]
          };
        } catch (err) {
          const errText = String(err?.stderr || err?.message || err);
          if (!resolvedScope) {
            return {
              content: [{
                type: "text",
                text: JSON.stringify({
                  ok: false,
                  engine: "everything-es",
                  error: `Everything CLI failed (is Everything.exe running in background?): ${errText.slice(0, 260)}`,
                  hint: "Start Everything.exe or pass pathScope to use ripgrep fallback."
                }, null, 2)
              }],
              isError: true
            };
          }
        }
      }

      // Scoped fallback via ripgrep --files when es.exe is unavailable
      const fallbackRoot = resolvedScope || DEFAULT_CWD || process.cwd();
      let safeRoot = fallbackRoot;
      try { safeRoot = resolvePathSafe(fallbackRoot); } catch (err) {
        return { content: [{ type: "text", text: `[everything_search security] ${err?.message || err}` }], isError: true };
      }

      const rgPath = typeof resolveRipgrepPath === "function" ? resolveRipgrepPath(cfg.rgPath || "") : null;
      if (!rgPath) {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              ok: false,
              engine: "none",
              error: "Everything CLI (es.exe) and ripgrep (rg) are not installed.",
              installHint: "winget install voidtools.Everything.Cli"
            }, null, 2)
          }],
          isError: true
        };
      }

      try {
        const qTokens = !regex ? String(query).toLowerCase().split(/\s+/).filter(Boolean) : [];
        const rgArgs = [
          "--files", "--hidden",
          "--glob", "!.git/**",
          "--glob", "!**/node_modules/**",
          "--glob", "!**/target/**",
          "--glob", "!**/Library/**",
          "--glob", "!**/Temp/**"
        ];
        if (!regex && qTokens.length > 0 && !/[*?[\]{}!]/.test(qTokens[0])) {
          rgArgs.push("--iglob", `*${qTokens[0]}*`);
        }
        let stdout = "";
        try {
          ({ stdout } = await execFileAsync(rgPath, rgArgs, {
            cwd: safeRoot,
            timeout: 15000,
            maxBuffer: 32 * 1024 * 1024,
            windowsHide: true,
            signal: extra?.signal
          }));
        } catch (rgErr) {
          // ripgrep exits with code 1 when 0 files match --iglob
          if (rgErr?.code === 1) stdout = "";
          else throw rgErr;
        }
        const extSet = ext ? new Set(String(ext).toLowerCase().split(/[;,]/).map((e) => `.${e.replace(/^\.+/, "").trim()}`).filter(Boolean)) : null;
        const matcher = regex ? new RegExp(query, "i") : null;
        const matches = [];
        for (const rel of String(stdout || "").split(/\r?\n/)) {
          if (!rel) continue;
          const abs = path.join(safeRoot, rel);
          if (isSensitivePathSafe && isSensitivePathSafe(abs)) continue;
          if (extSet && !extSet.has(path.extname(rel).toLowerCase())) continue;
          const ok = matcher ? matcher.test(rel) : qTokens.every((t) => rel.toLowerCase().includes(t));
          if (ok) {
            matches.push(abs);
            if (matches.length >= limit) break;
          }
        }
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              ok: true,
              engine: "ripgrep-fallback",
              installHint: "Install voidtools Everything + es.exe (winget install voidtools.Everything.Cli) for sub-10ms PC-wide search.",
              scope: safeRoot,
              count: matches.length,
              matches
            }, null, 2)
          }]
        };
      } catch (err) {
        return { content: [{ type: "text", text: `[everything_search fallback error] ${err?.message || err}` }], isError: true };
      }
    }
  );
}
