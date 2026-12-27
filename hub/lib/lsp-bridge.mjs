// Copyright 2026 ArkBridge MCP Contributors. SPDX-License-Identifier: Apache-2.0
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { buildEnrichedChildEnv } from "./toolchain-env.mjs";
import { detectSymbolLanguage, scanSymbolsFromText } from "./code-symbols.mjs";
import { runInstantSyntaxDiagnostics } from "./post-edit-diagnostics.mjs";

// Clean-room Native Lazy LSP (Language Server Protocol) JSON-RPC Bridge + Cross-File AST Fallback (Apache-2.0).
// - Lazily spawns language servers on first request (`typescript-language-server`, `pyright-langserver`/`pylsp`,
//   `gopls`, `csharp-ls`/`OmniSharp`, `kotlin-language-server`, `rust-analyzer`, or Godot GDScript TCP :6005)
//   and auto-terminates idle instances after 5 minutes (0 MB idle resident overhead).
// - Whenever a host does not have a specific language's external LSP binary installed yet, seamlessly falls back
//   to a deterministic Cross-File Symbol + Word-Boundary Ripgrep/FS Resolver for `definition`, `references`,
//   `hover`, and atomic dry-run/checkpointed `rename_symbol` across the workspace!

const IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const activeSessions = new Map(); // `${lang}::${rootDir}` -> LspClientSession

const LSP_SERVER_SPECS = {
  typescript: {
    languageId: "typescript",
    candidates: ["typescript-language-server"],
    args: ["--stdio"],
    installHint: "npm install -g typescript typescript-language-server"
  },
  javascript: {
    languageId: "javascript",
    candidates: ["typescript-language-server"],
    args: ["--stdio"],
    installHint: "npm install -g typescript typescript-language-server"
  },
  python: {
    languageId: "python",
    candidates: ["pyright-langserver", "pylsp"],
    argsFor: (bin) => (bin.includes("pyright") ? ["--stdio"] : []),
    installHint: "pip install pyright  (or: pip install python-lsp-server)"
  },
  go: {
    languageId: "go",
    candidates: ["gopls"],
    args: ["serve"],
    installHint: "go install golang.org/x/tools/gopls@latest"
  },
  csharp: {
    languageId: "csharp",
    candidates: ["csharp-ls", "OmniSharp"],
    argsFor: (bin) => (bin.toLowerCase().includes("omnisharp") ? ["-lsp"] : []),
    installHint: "dotnet tool install --global csharp-ls"
  },
  kotlin: {
    languageId: "kotlin",
    candidates: ["kotlin-language-server"],
    args: [],
    installHint: "winget install fwcd.kotlin-language-server"
  },
  rust: {
    languageId: "rust",
    candidates: ["rust-analyzer"],
    args: [],
    installHint: "rustup component add rust-analyzer"
  },
  gdscript: {
    languageId: "gdscript",
    tcpPort: 6005,
    candidates: [],
    installHint: "Open Godot Editor (GDScript LSP listens on 127.0.0.1:6005)"
  }
};

function detectLspFamily(filePath = "") {
  const ext = path.extname(String(filePath || "")).toLowerCase();
  if ([".ts", ".tsx", ".mts", ".cts"].includes(ext)) return "typescript";
  if ([".js", ".jsx", ".mjs", ".cjs"].includes(ext)) return "javascript";
  if (ext === ".py") return "python";
  if (ext === ".go") return "go";
  if (ext === ".cs") return "csharp";
  if (ext === ".kt" || ext === ".kts") return "kotlin";
  if (ext === ".rs") return "rust";
  if (ext === ".gd") return "gdscript";
  return detectSymbolLanguage(filePath) || "javascript";
}

function findExecutableInPath(binName, cwd) {
  const env = buildEnrichedChildEnv({ cwd });
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === "path") || "PATH";
  const dirs = String(env[pathKey] || "").split(path.delimiter).filter(Boolean);
  const suffixes = process.platform === "win32" ? [".cmd", ".exe", ".bat", ""] : [""];
  for (const d of dirs) {
    for (const sfx of suffixes) {
      const full = path.join(d, `${binName}${sfx}`);
      if (fs.existsSync(full)) return { full, env };
    }
  }
  return null;
}

class JsonRpcStreamFraming {
  constructor(writer, onMessage) {
    this.writer = writer;
    this.onMessage = onMessage;
    this.buffer = Buffer.alloc(0);
  }

  feed(chunk) {
    this.buffer = Buffer.concat([this.buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    while (true) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const headerStr = this.buffer.subarray(0, headerEnd).toString("ascii");
      const m = /Content-Length:\s*(\d+)/i.exec(headerStr);
      if (!m) {
        this.buffer = this.buffer.subarray(headerEnd + 4);
        continue;
      }
      const bodyLen = Number(m[1]);
      const frameEnd = headerEnd + 4 + bodyLen;
      if (this.buffer.length < frameEnd) break;
      const bodyStr = this.buffer.subarray(headerEnd + 4, frameEnd).toString("utf8");
      this.buffer = this.buffer.subarray(frameEnd);
      try {
        this.onMessage(JSON.parse(bodyStr));
      } catch {}
    }
  }

  send(payload) {
    const json = JSON.stringify(payload);
    const byteLen = Buffer.byteLength(json, "utf8");
    this.writer.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
  }
}

async function tryConnectLspSession(family, rootDir) {
  const key = `${family}::${path.resolve(rootDir)}`;
  const existing = activeSessions.get(key);
  if (existing && existing.alive) {
    existing.touch();
    return existing;
  }

  const spec = LSP_SERVER_SPECS[family];
  if (!spec) return null;

  let streamIn = null;
  let streamOut = null;
  let teardownFn = null;
  let serverLabel = "";

  if (spec.tcpPort) {
    const sock = await new Promise((resolve) => {
      const s = net.createConnection({ host: "127.0.0.1", port: spec.tcpPort }, () => resolve(s));
      s.setTimeout(600, () => { s.destroy(); resolve(null); });
      s.on("error", () => resolve(null));
    });
    if (!sock) return null;
    streamIn = sock;
    streamOut = sock;
    serverLabel = `tcp:127.0.0.1:${spec.tcpPort}`;
    teardownFn = () => { try { sock.destroy(); } catch {} };
  } else {
    let found = null;
    let chosenName = "";
    for (const cand of spec.candidates || []) {
      const hit = findExecutableInPath(cand, rootDir);
      if (hit) { found = hit; chosenName = cand; break; }
    }
    if (!found) return null;
    const args = typeof spec.argsFor === "function" ? spec.argsFor(chosenName) : (spec.args || []);
    const isCmdScript = process.platform === "win32" && /\.(cmd|bat)$/i.test(found.full);
    const child = spawn(
      isCmdScript ? "cmd.exe" : found.full,
      isCmdScript ? ["/d", "/s", "/c", found.full, ...args] : args,
      { cwd: rootDir, env: found.env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] }
    );
    streamIn = child.stdout;
    streamOut = child.stdin;
    serverLabel = chosenName;
    teardownFn = () => { try { child.kill(); } catch {} };
  }

  let nextId = 1;
  const pending = new Map();
  const diagnosticsCache = new Map();
  let idleTimer = null;

  const session = {
    key,
    family,
    serverLabel,
    languageId: spec.languageId,
    alive: true,
    openedDocs: new Map(), // uri -> version
    diagnosticsCache,
    touch() {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => session.close(), IDLE_TIMEOUT_MS);
      idleTimer.unref?.();
    },
    close() {
      if (!session.alive) return;
      session.alive = false;
      if (idleTimer) clearTimeout(idleTimer);
      activeSessions.delete(key);
      for (const [, p] of pending) p.reject(new Error("LSP session closed"));
      pending.clear();
      teardownFn?.();
    },
    request(method, params, timeoutMs = 8000) {
      session.touch();
      return new Promise((resolve, reject) => {
        const id = nextId++;
        const t = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`LSP ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        t.unref?.();
        pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
        framing.send({ jsonrpc: "2.0", id, method, params });
      });
    },
    notify(method, params) {
      session.touch();
      framing.send({ jsonrpc: "2.0", method, params });
    },
    syncDocument(absPath) {
      const uri = pathToFileURL(absPath).href;
      const text = fs.readFileSync(absPath, "utf8");
      const prevVer = session.openedDocs.get(uri) || 0;
      if (prevVer === 0) {
        session.openedDocs.set(uri, 1);
        session.notify("textDocument/didOpen", {
          textDocument: { uri, languageId: spec.languageId, version: 1, text }
        });
      } else {
        const nextVer = prevVer + 1;
        session.openedDocs.set(uri, nextVer);
        session.notify("textDocument/didChange", {
          textDocument: { uri, version: nextVer },
          contentChanges: [{ text }]
        });
      }
      return { uri, text };
    }
  };

  const framing = new JsonRpcStreamFraming(streamOut, (msg) => {
    if (msg.id !== undefined && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    } else if (msg.method === "textDocument/publishDiagnostics" && msg.params?.uri) {
      diagnosticsCache.set(msg.params.uri, msg.params.diagnostics || []);
    }
  });

  streamIn.on("data", (chunk) => framing.feed(chunk));
  streamIn.on("close", () => session.close());
  streamIn.on("error", () => session.close());

  try {
    await session.request("initialize", {
      processId: process.pid,
      rootUri: pathToFileURL(rootDir).href,
      capabilities: {
        textDocument: {
          hover: { contentFormat: ["markdown", "plaintext"] },
          definition: {},
          references: {},
          rename: { prepareSupport: true },
          publishDiagnostics: {}
        }
      }
    }, 10000);
    session.notify("initialized", {});
    session.touch();
    activeSessions.set(key, session);
    return session;
  } catch {
    session.close();
    return null;
  }
}

// --- Zero-Config Cross-File AST + Word-Boundary Resolver Fallback ---
const WALK_SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", "out", "bin", "obj", ".venv", "venv", "__pycache__", "target", ".next"]);
const SOURCE_EXTS = new Set([".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".vue", ".py", ".go", ".cs", ".kt", ".rs", ".gd", ".css"]);

function collectWorkspaceCodeFiles(rootDir, maxFiles = 350, isSensitivePathSafe = null) {
  const out = [];
  const stack = [rootDir];
  while (stack.length && out.length < maxFiles) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (out.length >= maxFiles) break;
      const full = path.join(dir, ent.name);
      if (isSensitivePathSafe && isSensitivePathSafe(full)) continue;
      if (ent.isDirectory()) {
        if (!WALK_SKIP_DIRS.has(ent.name) && !ent.name.startsWith(".")) stack.push(full);
      } else if (ent.isFile() && SOURCE_EXTS.has(path.extname(ent.name).toLowerCase())) {
        try {
          const st = fs.statSync(full);
          if (st.size > 0 && st.size <= 1_500_000) out.push(full);
        } catch {}
      }
    }
  }
  return out;
}

function resolveIdentifierAtPosition(filePath, line = 1, character = 1, explicitSymbol = "") {
  if (explicitSymbol && String(explicitSymbol).trim()) return String(explicitSymbol).trim();
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  const ln = lines[Math.max(0, Math.min(lines.length - 1, (Number(line) || 1) - 1))] || "";
  const col = Math.max(0, (Number(character) || 1) - 1);
  const re = /[A-Za-z_$][A-Za-z0-9_$]*/g;
  let m;
  while ((m = re.exec(ln)) !== null) {
    if (col >= m.index && col <= m.index + m[0].length) return m[0];
  }
  const first = /[A-Za-z_$][A-Za-z0-9_$]*/.exec(ln);
  return first ? first[0] : "";
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function getLspPoolStatus({ cwd = process.cwd() } = {}) {
  const availability = {};
  for (const [family, spec] of Object.entries(LSP_SERVER_SPECS)) {
    let binary = null;
    for (const c of spec.candidates || []) {
      const hit = findExecutableInPath(c, cwd);
      if (hit) { binary = hit.full; break; }
    }
    availability[family] = {
      installed: Boolean(binary),
      binary,
      tcpPort: spec.tcpPort || undefined,
      fallbackReady: true,
      installHint: binary ? undefined : spec.installHint
    };
  }
  const active = [...activeSessions.values()].map((s) => ({
    family: s.family,
    server: s.serverLabel,
    openDocuments: s.openedDocs.size
  }));
  return { ok: true, activeSessions: active, languages: availability };
}

export async function queryLspSemantic({
  action = "references", // "status" | "definition" | "references" | "hover" | "diagnostics"
  filePath = "",
  rootDir = "",
  symbol = "",
  line = 1,
  character = 1,
  maxResults = 80,
  isSensitivePathSafe = null
} = {}) {
  if (action === "status") {
    return getLspPoolStatus({ cwd: rootDir || (filePath ? path.dirname(filePath) : process.cwd()) });
  }
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`Target file not found: ${filePath}`);
  }
  const workspaceRoot = rootDir && fs.existsSync(rootDir) ? path.resolve(rootDir) : path.dirname(path.resolve(filePath));
  const family = detectLspFamily(filePath);
  const spec = LSP_SERVER_SPECS[family] || {};
  const session = await tryConnectLspSession(family, workspaceRoot);

  // Locate exact (line, character) if caller provided `symbol` name instead of line/col
  let targetLine = Math.max(1, Number(line) || 1);
  let targetChar = Math.max(1, Number(character) || 1);
  if (symbol) {
    const srcLines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
    const wordRe = new RegExp(`\\b${escapeRegExp(symbol)}\\b`);
    for (let i = 0; i < srcLines.length; i++) {
      const m = wordRe.exec(srcLines[i]);
      if (m) {
        targetLine = i + 1;
        targetChar = m.index + 1;
        break;
      }
    }
  }

  if (session) {
    try {
      const { uri } = session.syncDocument(filePath);
      const pos = { line: targetLine - 1, character: targetChar - 1 };

      if (action === "diagnostics") {
        await new Promise((r) => setTimeout(r, 180));
        const diags = session.diagnosticsCache.get(uri) || [];
        return {
          ok: true,
          backend: `lsp:${session.serverLabel}`,
          filePath,
          count: diags.length,
          diagnostics: diags.slice(0, maxResults).map((d) => ({
            line: (d.range?.start?.line ?? 0) + 1,
            column: (d.range?.start?.character ?? 0) + 1,
            severity: d.severity === 1 ? "error" : (d.severity === 2 ? "warning" : "info"),
            code: d.code,
            message: d.message
          }))
        };
      }

      if (action === "hover") {
        const res = await session.request("textDocument/hover", { textDocument: { uri }, position: pos });
        const contents = typeof res?.contents === "string"
          ? res.contents
          : (res?.contents?.value || JSON.stringify(res?.contents || ""));
        return { ok: true, backend: `lsp:${session.serverLabel}`, filePath, line: targetLine, character: targetChar, hover: contents };
      }

      if (action === "definition" || action === "references") {
        const method = action === "definition" ? "textDocument/definition" : "textDocument/references";
        const rawLocs = await session.request(method, {
          textDocument: { uri },
          position: pos,
          ...(action === "references" ? { context: { includeDeclaration: true } } : {})
        });
        const arr = Array.isArray(rawLocs) ? rawLocs : (rawLocs ? [rawLocs] : []);
        const locations = arr.slice(0, maxResults).map((loc) => {
          const targetUri = loc.uri || loc.targetUri;
          const rng = loc.range || loc.targetSelectionRange || loc.targetRange;
          const locPath = targetUri?.startsWith("file:") ? fileURLToPath(targetUri) : targetUri;
          const ln = (rng?.start?.line ?? 0) + 1;
          let preview = "";
          try {
            preview = (fs.readFileSync(locPath, "utf8").split(/\r?\n/)[ln - 1] || "").trim().slice(0, 160);
          } catch {}
          return { filePath: locPath, line: ln, column: (rng?.start?.character ?? 0) + 1, preview };
        });
        return { ok: true, backend: `lsp:${session.serverLabel}`, action, count: locations.length, locations };
      }
    } catch {
      // Fall through cleanly to Cross-File AST Resolver if LSP crashed or unsupported
    }
  }

  // Deterministic Cross-File AST + Word-Boundary Resolver Fallback
  const targetIdent = resolveIdentifierAtPosition(filePath, targetLine, targetChar, symbol);
  if (action === "diagnostics") {
    const diag = runInstantSyntaxDiagnostics(filePath);
    return {
      ok: true,
      backend: "ast-syntax-fallback",
      installHint: spec.installHint,
      filePath,
      ...diag
    };
  }
  if (!targetIdent) {
    return { ok: false, error: `No identifier found at ${filePath}:${targetLine}:${targetChar}` };
  }

  const files = collectWorkspaceCodeFiles(workspaceRoot, 350, isSensitivePathSafe);
  const definitions = [];
  const references = [];
  const identWordRe = new RegExp(`\\b${escapeRegExp(targetIdent)}\\b`, "g");

  for (const fp of files) {
    let content;
    try { content = fs.readFileSync(fp, "utf8"); } catch { continue; }
    if (!content.includes(targetIdent)) continue;

    const lang = detectSymbolLanguage(fp);
    if (lang) {
      const syms = scanSymbolsFromText(content, lang);
      for (const s of syms) {
        if (s.name === targetIdent) {
          definitions.push({
            filePath: fp,
            line: s.startLine,
            endLine: s.endLine,
            kind: s.kind,
            signature: s.signature
          });
        }
      }
    }

    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      identWordRe.lastIndex = 0;
      const m = identWordRe.exec(lines[i]);
      if (m) {
        references.push({
          filePath: fp,
          line: i + 1,
          column: m.index + 1,
          preview: lines[i].trim().slice(0, 160)
        });
        if (references.length >= maxResults) break;
      }
    }
    if (references.length >= maxResults) break;
  }

  if (action === "hover") {
    const def = definitions[0];
    let docLines = [];
    if (def) {
      try {
        const ls = fs.readFileSync(def.filePath, "utf8").split(/\r?\n/);
        const start = Math.max(0, def.line - 4);
        docLines = ls.slice(start, Math.min(ls.length, def.line + 4));
      } catch {}
    }
    return {
      ok: true,
      backend: "ast-index-fallback",
      installHint: spec.installHint,
      symbol: targetIdent,
      definition: def || null,
      referenceCount: references.length,
      hover: def ? `${def.kind} ${def.signature} (${path.basename(def.filePath)}:L${def.line}-L${def.endLine})\n${docLines.join("\n")}` : `Identifier "${targetIdent}" (${references.length} workspace references)`
    };
  }

  if (action === "definition") {
    return {
      ok: true,
      backend: "ast-index-fallback",
      installHint: spec.installHint,
      symbol: targetIdent,
      count: definitions.length,
      definitions,
      locations: definitions
    };
  }

  return {
    ok: true,
    backend: "ast-index-fallback",
    installHint: spec.installHint,
    symbol: targetIdent,
    definitions,
    count: references.length,
    locations: references
  };
}

function maskStringsAndCommentsForSafeRename(line) {
  // Replace string literals and trailing // or # comments with spaces of equal length so
  // word-boundary rename never corrupts string literals or inline comments!
  return line
    .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, (m) => " ".repeat(m.length))
    .replace(/(\/\/|#).*$/, (m) => " ".repeat(m.length));
}

export async function renameWorkspaceSymbolSafe({
  rootDir,
  filePath = "",
  oldName,
  newName,
  dryRun = true,
  maxFiles = 300,
  resolvePathSafe = (p) => path.resolve(p),
  isSensitivePathSafe = null,
  saveBackupFn = null
} = {}) {
  const fromSym = String(oldName || "").trim();
  const toSym = String(newName || "").trim();
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(fromSym)) {
    throw new Error(`Invalid source symbol identifier: "${fromSym}"`);
  }
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(toSym)) {
    throw new Error(`Invalid target symbol identifier: "${toSym}"`);
  }
  if (fromSym === toSym) {
    throw new Error("oldName and newName are identical.");
  }

  const baseRoot = rootDir ? resolvePathSafe(rootDir) : (filePath ? path.dirname(resolvePathSafe(filePath)) : process.cwd());
  const files = collectWorkspaceCodeFiles(baseRoot, maxFiles, isSensitivePathSafe);
  const wordRe = new RegExp(`\\b${escapeRegExp(fromSym)}\\b`, "g");

  const changes = [];
  let totalOccurrences = 0;

  for (const fp of files) {
    const safeFp = resolvePathSafe(fp);
    let raw;
    try { raw = fs.readFileSync(safeFp, "utf8"); } catch { continue; }
    if (!raw.includes(fromSym)) continue;

    const eol = raw.includes("\r\n") ? "\r\n" : "\n";
    const lines = raw.split(/\r?\n/);
    let fileHits = 0;
    const previews = [];

    const nextLines = lines.map((ln, idx) => {
      if (!ln.includes(fromSym)) return ln;
      const masked = maskStringsAndCommentsForSafeRename(ln);
      const matches = [];
      let m;
      wordRe.lastIndex = 0;
      while ((m = wordRe.exec(masked)) !== null) {
        matches.push(m.index);
      }
      if (!matches.length) return ln;

      let rebuilt = "";
      let cursor = 0;
      for (const pos of matches) {
        rebuilt += ln.slice(cursor, pos) + toSym;
        cursor = pos + fromSym.length;
        fileHits += 1;
      }
      rebuilt += ln.slice(cursor);
      if (previews.length < 4) {
        previews.push({ line: idx + 1, before: ln.trim().slice(0, 120), after: rebuilt.trim().slice(0, 120) });
      }
      return rebuilt;
    });

    if (fileHits > 0) {
      totalOccurrences += fileHits;
      const nextContent = nextLines.join(eol);
      const diag = runInstantSyntaxDiagnostics(safeFp, nextContent);
      changes.push({
        filePath: safeFp,
        occurrences: fileHits,
        previews,
        diagnostics: diag,
        nextContent
      });
    }
  }

  const badDiag = changes.find((c) => !c.diagnostics.ok);
  if (!dryRun && badDiag) {
    return {
      ok: false,
      abortedBeforeWrite: true,
      error: `Aborted multi-file rename because syntax check failed in ${badDiag.filePath}: ${badDiag.diagnostics.issues.map((i) => `L${i.line} ${i.message}`).join("; ")}`,
      filesMatched: changes.length
    };
  }

  const appliedFiles = [];
  if (!dryRun) {
    for (const ch of changes) {
      let backupPath = null;
      if (typeof saveBackupFn === "function") {
        backupPath = saveBackupFn(ch.filePath);
      }
      fs.writeFileSync(ch.filePath, ch.nextContent, "utf8");
      appliedFiles.push({
        filePath: ch.filePath,
        occurrences: ch.occurrences,
        backupPath,
        previews: ch.previews
      });
    }
  }

  return {
    ok: true,
    action: "rename_symbol",
    dryRun: Boolean(dryRun),
    oldName: fromSym,
    newName: toSym,
    rootDir: baseRoot,
    filesChanged: changes.length,
    totalOccurrences,
    files: dryRun
      ? changes.map(({ nextContent: _n, ...rest }) => rest)
      : appliedFiles
  };
}

export function closeAllLspSessions() {
  for (const s of [...activeSessions.values()]) {
    s.close();
  }
}
