import { z } from "zod";

// CQRS Domain Facade Tools (v6.0.0)
// Strict Command-Query Responsibility Segregation:
// - Pure Read/Query facades carry readOnlyHint=true (0 confirmation prompts in Gemini / Claude / MCP clients).
// - Mutating/Execution facades delegate through invokeInternalTool() so 100% of PolicyEngine, PathGuard,
//   ResourceLocker, Checkpoints, and SecretShield protections apply without duplicating business logic.

function stripUndefined(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function normalizeCompletedExecResult(res) {
  if (!res?.isError) return res;
  const txt = String(res.content?.[0]?.text || "");
  const m = /(?:^|\n)ExitCode:\s*(-?\d+)(?:\r?\n|$)/.exec(txt);
  if (!m) return res;
  const code = Number(m[1]);
  // ExitCode 124 signals process timeout and must remain isError: true;
  // normal non-zero command exits (test failures, compiler errors, grep 1) are valid completed runs.
  if (!Number.isFinite(code) || code === 124) return res;
  return { ...res, isError: false };
}

export function registerCqrsFacadeTools(server, ctx) {
  const { invokeInternalTool } = ctx;

  const delegate = async (atomicName, args, extra) => {
    return await invokeInternalTool(atomicName, stripUndefined(args), extra);
  };

  // 1. [READ-ONLY] fs_read -> read_file | batch_read | list_dir | read_document | search_output | read_output
  server.tool(
    "fs_read",
    "Read-only file, directory, document & spilled-payload reader: read_file (line range, symbol jump, or SHA-256 delta), batch_read, list_dir, read_document (PDF/OCR/DOCX/XLSX/PPTX/HTML/EPUB/ZIP -> Markdown), search_output (SQLite FTS5 BM25 search inside >26KB spilled payloads), or read_output (line slice of spilled payloadId).",
    {
      action: z.enum(["read_file", "batch_read", "list_dir", "read_document", "search_output", "read_output"]).default("read_file"),
      filePath: z.string().optional().describe("Absolute path for read_file or read_document"),
      dirPath: z.string().optional().describe("Absolute directory path for list_dir"),
      payloadId: z.string().optional().describe("Spilled FTS5 payloadId (e.g. 'pay_...') for search_output or read_output"),
      query: z.string().optional().describe("BM25 search query when action='search_output'"),
      startLine: z.number().int().min(1).optional(),
      endLine: z.number().int().min(1).optional(),
      symbol: z.string().optional().describe("Function/class name jump for read_file"),
      force: z.boolean().optional().describe("Bypass session SHA-256 read delta cache and return full text"),
      delta: z.boolean().optional().describe("Enable session SHA-256 UNCHANGED/diff delta caching for read_file"),
      hashline: z.boolean().optional().describe("Tag each line as <line>:<3-char-hash>| <text> for token-saving edit_hashline"),
      items: z.array(z.object({
        filePath: z.string(),
        startLine: z.number().int().min(1).optional(),
        endLine: z.number().int().min(1).optional()
      })).optional().describe("Files list for batch_read"),
      page: z.number().int().min(1).optional().describe("Page number for read_document"),
      pageChars: z.number().int().min(1000).max(32000).optional(),
      maxEntries: z.number().int().min(1).max(300).optional()
    },
    async (args, extra) => {
      if (args.action === "search_output" || args.action === "read_output") {
        return await delegate("payload_spill_query", {
          action: args.action,
          payloadId: args.payloadId,
          query: args.query,
          startLine: args.startLine,
          endLine: args.endLine,
          limit: args.maxEntries
        }, extra);
      }
      if (args.action === "list_dir") {
        return await delegate("list_dir", { dirPath: args.dirPath || args.filePath, maxEntries: args.maxEntries }, extra);
      }
      if (args.action === "batch_read") {
        return await delegate("batch_read", { items: args.items || [] }, extra);
      }
      if (args.action === "read_document") {
        return await delegate("read_document", { filePath: args.filePath, page: args.page, pageChars: args.pageChars }, extra);
      }
      return await delegate("read_file", {
        filePath: args.filePath,
        startLine: args.startLine,
        endLine: args.endLine,
        symbol: args.symbol,
        force: args.force,
        delta: args.delta,
        hashline: args.hashline
      }, extra);
    }
  );

  // 2. [READ-ONLY] fs_search -> grep | find_files | everything | batch | docs
  server.tool(
    "fs_search",
    "Read-only unified search: grep (ripgrep text/regex), find_files (glob), everything (Windows Everything CLI PC-wide + rg fallback), batch (up to 10 grep/find/git queries), or docs (BM25 + sqlite-vec Markdown search).",
    {
      action: z.enum(["grep", "find_files", "everything", "batch", "docs"]).default("grep"),
      rootDir: z.string().optional().describe("Root directory (or pathScope for everything)"),
      query: z.string().optional().describe("Search pattern, filename glob, or natural-language doc query"),
      fileGlob: z.string().optional(),
      ext: z.string().optional().describe("Extension filter for everything (e.g. 'ts;mjs')"),
      isRegex: z.boolean().optional(),
      caseSensitive: z.boolean().optional(),
      contextLines: z.number().int().min(0).max(5).optional(),
      filesOnly: z.boolean().optional(),
      includeIgnored: z.boolean().optional().describe("Include .gitignore-ignored files (default false for fast repo search)"),
      maxResults: z.number().int().min(1).max(200).optional(),
      queries: z.array(z.record(z.string(), z.any())).optional().describe("Batch queries for action='batch'")
    },
    async (args, extra) => {
      if (args.action === "find_files") {
        return await delegate("find_files", {
          rootDir: args.rootDir,
          pattern: args.query || args.fileGlob || "*",
          includeIgnored: args.includeIgnored,
          maxResults: args.maxResults
        }, extra);
      }
      if (args.action === "everything") {
        return await delegate("everything_search", {
          query: args.query || "*",
          pathScope: args.rootDir,
          ext: args.ext,
          regex: Boolean(args.isRegex),
          limit: args.maxResults || 50
        }, extra);
      }
      if (args.action === "batch") {
        const batchQueries = (args.queries || []).map((q) => (
          q && typeof q === "object" && !q.rootDir && (q.path || args.rootDir)
            ? { ...q, rootDir: q.path || args.rootDir }
            : q
        ));
        return await delegate("batch_search", { queries: batchQueries }, extra);
      }
      if (args.action === "docs") {
        return await delegate("doc_search", {
          rootDir: args.rootDir,
          query: args.query,
          limit: args.maxResults ? Math.min(30, args.maxResults) : 10
        }, extra);
      }
      return await delegate("grep_search", {
        rootDir: args.rootDir,
        query: args.query,
        fileGlob: args.fileGlob,
        isRegex: args.isRegex,
        caseSensitive: args.caseSensitive,
        contextLines: args.contextLines,
        filesOnly: args.filesOnly,
        includeIgnored: args.includeIgnored,
        maxResults: args.maxResults
      }, extra);
    }
  );

  // 3. [READ-ONLY] code_intel -> outline | batch_outline | read_symbol | list_symbols | graph | ast_search | lsp_*
  server.tool(
    "code_intel",
    "Read-only structural & LSP semantic code intelligence: outline, read_symbol, list_symbols, batch_outline, graph (AST call graph), ast_search, or lazy LSP queries (lsp_status, lsp_definition, lsp_references, lsp_hover, lsp_diagnostics).",
    {
      action: z.enum([
        "outline", "batch_outline", "read_symbol", "list_symbols", "graph", "ast_search",
        "lsp_status", "lsp_definition", "lsp_references", "lsp_hover", "lsp_diagnostics"
      ]).default("outline"),
      filePath: z.string().optional(),
      filePaths: z.array(z.string()).optional(),
      rootDir: z.string().optional(),
      graphAction: z.enum(["overview", "callers", "callees", "impact"]).optional().default("overview"),
      symbol: z.string().optional().describe("Target symbol name for read_symbol, LSP queries, or graph callers/callees/impact"),
      line: z.number().int().min(1).optional().describe("1-based line for LSP definition/references/hover"),
      character: z.number().int().min(1).optional().describe("1-based column for LSP definition/references/hover"),
      maxLines: z.number().int().min(20).max(1200).optional().describe("Max lines for read_symbol (default 450)"),
      pattern: z.string().optional().describe("ast-grep pattern with $VAR / $$$ARGS metavariables"),
      language: z.string().optional(),
      maxResults: z.number().int().min(1).max(200).optional()
    },
    async (args, extra) => {
      if (args.action.startsWith("lsp_")) {
        return await delegate("lsp_query", {
          action: args.action.slice(4),
          filePath: args.filePath,
          rootDir: args.rootDir,
          symbol: args.symbol,
          line: args.line,
          character: args.character,
          maxResults: args.maxResults
        }, extra);
      }
      if (args.action === "read_symbol" || args.action === "list_symbols") {
        return await delegate("read_symbol", {
          mode: args.action,
          filePath: args.filePath,
          symbol: args.symbol,
          maxLines: args.maxLines,
          maxItems: args.maxResults
        }, extra);
      }
      if (args.action === "batch_outline") {
        return await delegate("batch_outline", { filePaths: args.filePaths || [] }, extra);
      }
      if (args.action === "graph") {
        return await delegate("code_graph", {
          action: args.graphAction || "overview",
          rootDir: args.rootDir,
          symbol: args.symbol,
          filePath: args.filePath
        }, extra);
      }
      if (args.action === "ast_search") {
        // Strictly read-only: never pass rewrite or dryRun=false
        return await delegate("ast_grep", {
          action: "search",
          rootDir: args.rootDir || args.filePath,
          pattern: args.pattern,
          language: args.language,
          maxResults: args.maxResults
        }, extra);
      }
      return await delegate("code_outline", { filePath: args.filePath }, extra);
    }
  );

  // 4. [WRITE] fs_edit -> edit_file | edit_hashline | write_file | batch_edit | edit_symbol | ast_rewrite
  server.tool(
    "fs_edit",
    "Atomic file creation & code editing with Checkpoint backup, instant post-edit syntax diagnostics, optional verifyCommand, and rollbackOnFail: edit_file, edit_hashline (line:hash anchor edits from fs_read(hashline=true)), write_file, batch_edit (up to 60 hunks), edit_symbol, rename_symbol (safe multi-file symbol rename with dryRun preview), or ast_rewrite.",
    {
      action: z.enum(["edit_file", "edit_hashline", "write_file", "batch_edit", "edit_symbol", "rename_symbol", "ast_rewrite"]).default("edit_file"),
      filePath: z.string().optional(),
      symbol: z.string().optional().describe("Symbol name to replace when action='edit_symbol'"),
      target: z.string().optional().describe("Exact or whitespace/blankline-fuzzy substring to replace for edit_file"),
      replacement: z.string().optional().describe("Replacement text for edit_file or ast_rewrite"),
      hashEdits: z.array(z.object({
        startRef: z.string().describe("Anchor '<line>:<3-char-hash>' from fs_read(hashline=true)"),
        endRef: z.string().optional().describe("Optional inclusive end anchor '<line>:<3-char-hash>'"),
        mode: z.enum(["replace", "insert_after"]).optional(),
        replacement: z.string().optional()
      })).optional().describe("Anchored edits for action='edit_hashline'"),
      content: z.string().optional().describe("Full UTF-8 content for write_file"),
      append: z.boolean().optional(),
      replaceAll: z.boolean().optional(),
      dryRun: z.boolean().optional(),
      returnDiff: z.boolean().optional(),
      rollbackOnFail: z.boolean().optional(),
      verifyCommand: z.string().optional(),
      verifyCwd: z.string().optional(),
      edits: z.array(z.object({
        filePath: z.string(),
        target: z.string(),
        replacement: z.string(),
        replaceAll: z.boolean().optional()
      })).optional().describe("Multi-file replacements for batch_edit"),
      rootDir: z.string().optional().describe("Target directory for ast_rewrite"),
      pattern: z.string().optional().describe("ast-grep match pattern for ast_rewrite"),
      language: z.string().optional()
    },
    async (args, extra) => {
      if (args.action === "edit_hashline") {
        return await delegate("edit_hashline", {
          filePath: args.filePath,
          hashEdits: args.hashEdits || [],
          dryRun: args.dryRun
        }, extra);
      }
      if (args.action === "write_file") {
        return await delegate("write_file", {
          filePath: args.filePath,
          content: args.content ?? "",
          append: args.append
        }, extra);
      }
      if (args.action === "batch_edit") {
        return await delegate("batch_edit", {
          edits: args.edits || [],
          dryRun: args.dryRun,
          returnDiff: args.returnDiff,
          rollbackOnFail: args.rollbackOnFail,
          verify: args.verifyCommand ? { command: args.verifyCommand, cwd: args.verifyCwd } : undefined
        }, extra);
      }
      if (args.action === "edit_symbol") {
        return await delegate("edit_symbol", {
          filePath: args.filePath,
          symbol: args.symbol || args.target,
          replacement: args.replacement ?? args.content ?? "",
          dryRun: args.dryRun,
          returnDiff: args.returnDiff
        }, extra);
      }
      if (args.action === "rename_symbol") {
        return await delegate("rename_symbol", {
          rootDir: args.rootDir,
          filePath: args.filePath,
          oldName: args.symbol || args.target,
          newName: args.replacement,
          dryRun: args.dryRun ?? true
        }, extra);
      }
      if (args.action === "ast_rewrite") {
        return await delegate("ast_grep", {
          action: "rewrite",
          rootDir: args.rootDir || args.filePath,
          pattern: args.pattern,
          rewrite: args.replacement,
          language: args.language,
          dryRun: args.dryRun ?? false
        }, extra);
      }
      return await delegate("edit_file", {
        filePath: args.filePath,
        target: args.target,
        replacement: args.replacement,
        replaceAll: args.replaceAll,
        dryRun: args.dryRun,
        returnDiff: args.returnDiff,
        rollbackOnFail: args.rollbackOnFail,
        verifyCommand: args.verifyCommand,
        verifyCwd: args.verifyCwd
      }, extra);
    }
  );

  // 5. [EXEC/WRITE] exec_run -> shell | script | checks | diagnostics | terminal | process | render_artifact | web_fetch
  server.tool(
    "exec_run",
    "Unified execution & artifact runner: shell (warm PowerShell), script (Node/Python), checks (concurrent verification), diagnostics (tsc/eslint), terminal (persistent UTF-8 REPL), process (ports/detached/stop), render_artifact (Typst/Mermaid), or web_fetch.",
    {
      action: z.enum(["shell", "script", "checks", "diagnostics", "terminal", "process", "render_artifact", "web_fetch"]).default("shell"),
      command: z.string().optional().describe("PowerShell command for shell, or commandLine for process(start_detached)"),
      cwd: z.string().optional(),
      timeoutSec: z.number().int().min(5).max(120).optional(),
      asyncMode: z.boolean().optional(),
      runtime: z.enum(["node", "python"]).optional(),
      code: z.string().optional().describe("Script source for script, input for terminal(send), or Mermaid/Typst source"),
      esm: z.boolean().optional(),
      checks: z.array(z.object({
        name: z.string().optional(),
        command: z.string(),
        cwd: z.string().optional(),
        timeoutSec: z.number().int().min(5).max(55).optional()
      })).optional(),
      terminalAction: z.enum(["start", "send", "read", "interrupt", "close", "list"]).optional(),
      sessionId: z.string().optional(),
      shell: z.enum(["powershell", "pwsh", "cmd", "bash", "python", "node"]).optional(),
      processAction: z.enum(["list_ports", "start_detached", "stop_pid", "safe_cleanup"]).optional(),
      pid: z.number().int().optional(),
      ports: z.array(z.number().int()).optional(),
      waitForPort: z.number().int().min(1).max(65535).optional().describe("TCP port to poll for readiness after start_detached"),
      healthUrl: z.string().optional().describe("HTTP URL to poll for readiness after start_detached"),
      engine: z.enum(["typst", "mermaid"]).optional(),
      inputPath: z.string().optional(),
      outputPath: z.string().optional(),
      format: z.enum(["pdf", "png", "svg"]).optional(),
        url: z.string().optional().describe("Target URL for web_fetch"),
      focusQuery: z.string().optional().describe("Optional BM25 focus query for web_fetch fit_markdown section filtering"),
      method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]).optional(),
      headers: z.record(z.string(), z.string()).optional(),
      body: z.string().optional(),
      renderJs: z.boolean().optional()
    },
    async (args, extra) => {
      if (args.action === "script") {
        return normalizeCompletedExecResult(await delegate("run_script", {
          runtime: args.runtime || "node",
          code: args.code || "",
          esm: args.esm,
          cwd: args.cwd,
          timeoutSec: args.timeoutSec,
          asyncMode: args.asyncMode
        }, extra));
      }
      if (args.action === "checks") {
        return await delegate("run_checks", { checks: args.checks || [], timeoutSec: args.timeoutSec }, extra);
      }
      if (args.action === "diagnostics") {
        return await delegate("project_diagnostics", { projectDir: args.cwd || ".", timeoutSec: args.timeoutSec }, extra);
      }
      if (args.action === "terminal") {
        return await delegate("terminal_session", {
          action: args.terminalAction || "list",
          sessionId: args.sessionId,
          shell: args.shell,
          cwd: args.cwd,
          input: args.code || args.command
        }, extra);
      }
      if (args.action === "process") {
        return await delegate("manage_process", {
          action: args.processAction || "list_ports",
          commandLine: args.command,
          cwd: args.cwd,
          pid: args.pid,
          ports: args.ports,
          waitForPort: args.waitForPort,
          healthUrl: args.healthUrl
        }, extra);
      }
      if (args.action === "render_artifact") {
        return await delegate("render_artifact", {
          engine: args.engine || "mermaid",
          content: args.code,
          sourcePath: args.inputPath,
          outputPath: args.outputPath
        }, extra);
      }
      if (args.action === "web_fetch") {
        return await delegate("web_fetch", {
          url: args.url,
          method: args.method || "GET",
          headers: args.headers,
          body: args.body,
          focusQuery: args.focusQuery,
          renderJs: args.renderJs
        }, extra);
      }
      return normalizeCompletedExecResult(await delegate("run_shell", {
        command: args.command || "",
        cwd: args.cwd,
        timeoutSec: args.timeoutSec,
        asyncMode: args.asyncMode
      }, extra));
    }
  );

  // 6. [READ-ONLY] desktop_observe -> list_windows | window_state | desktop_state | ui_tree | ocr_find | find_image | vision_inspect
  server.tool(
    "desktop_observe",
    "Read-only Windows desktop observation: list_windows, window_state (bounds + screenshot), desktop_state (full screenshot), ui_tree (FlaUI UIA3 accessibility tree), ui_ground (OmniParser/OpenCV Set-of-Mark visual control detector for DirectX/Canvas/Game windows), ocr_find (local ZH+EN OCR boxes), find_image (NCC template locate), or vision_inspect.",
    {
      action: z.enum(["list_windows", "window_state", "desktop_state", "ui_tree", "ui_ground", "ocr_find", "find_image", "vision_inspect"]).default("list_windows"),
      window_id: z.string().optional(),
      title_contains: z.string().optional(),
      include_screenshot: z.boolean().optional(),
      query: z.string().optional().describe("Target text for ocr_find or prompt for vision_inspect"),
      template_path: z.string().optional().describe("PNG/JPG template for find_image"),
      image_path: z.string().optional().describe("Optional local image for vision_inspect"),
      maxDepth: z.number().int().min(1).max(12).optional(),
      maxNodes: z.number().int().min(1).max(800).optional(),
      roi: z.object({
        x: z.number().int(),
        y: z.number().int(),
        width: z.number().int(),
        height: z.number().int()
      }).optional()
    },
    async (args, extra) => {
      if (args.action === "window_state") {
        return await delegate("desktop_get_window_state", {
          window_id: args.window_id,
          title_contains: args.title_contains,
          include_screenshot: args.include_screenshot ?? true,
          roi: args.roi
        }, extra);
      }
      if (args.action === "desktop_state") {
        return await delegate("desktop_get_desktop_state", { roi: args.roi }, extra);
      }
      if (args.action === "ui_tree") {
        return await delegate("desktop_ui_tree", {
          window_id: args.window_id,
          title_contains: args.title_contains,
          maxDepth: args.maxDepth,
          maxNodes: args.maxNodes
        }, extra);
      }
      if (args.action === "ui_ground") {
        return await delegate("desktop_ui_ground", {
          window_id: args.window_id,
          title_contains: args.title_contains,
          imagePath: args.image_path,
          filterQuery: args.query,
          maxNodes: args.maxNodes
        }, extra);
      }
      if (args.action === "ocr_find") {
        // Strictly read-only: force click=false
        return await delegate("desktop_ocr_find", {
          query: args.query,
          window_id: args.window_id,
          title_contains: args.title_contains,
          roi: args.roi,
          click: false
        }, extra);
      }
      if (args.action === "find_image") {
        return await delegate("desktop_find_image", {
          template_path: args.template_path,
          window_id: args.window_id,
          title_contains: args.title_contains,
          click: false
        }, extra);
      }
      if (args.action === "vision_inspect") {
        return await delegate("vision_inspect", {
          prompt: args.query || "Describe UI elements and coordinates.",
          imagePath: args.image_path,
          window_id: args.window_id,
          title_contains: args.title_contains,
          click: false
        }, extra);
      }
      return await delegate("desktop_list_windows", { title_contains: args.title_contains }, extra);
    }
  );

  // 7. [WRITE] desktop_act -> bring_to_front | click | drag | scroll | type_text | hotkey | clipboard | ocr_click | image_click | ui_invoke | annotate
  server.tool(
    "desktop_act",
    "Windows desktop interaction & UIA3 automation: bring_to_front, click, drag, scroll, type_text, hotkey, clipboard, ocr_click, image_click, ui_invoke (FlaUI UIA3 control invoke/toggle/set_value), or annotate (Skydive overlay & Double-Esc stop).",
    {
      action: z.enum([
        "bring_to_front", "click", "drag", "scroll", "type_text", "hotkey",
        "clipboard", "ocr_click", "image_click", "ui_invoke", "annotate"
      ]),
      window_id: z.string().optional(),
      title_contains: z.string().optional(),
      x: z.number().optional(),
      y: z.number().optional(),
      from_x: z.number().optional(),
      from_y: z.number().optional(),
      to_x: z.number().optional(),
      to_y: z.number().optional(),
      button: z.enum(["left", "right", "middle"]).optional(),
      double_click: z.boolean().optional(),
      direction: z.enum(["up", "down", "left", "right"]).optional(),
      amount: z.number().int().optional(),
      text: z.string().optional(),
      keys: z.array(z.string()).optional(),
      clipboardAction: z.enum(["read", "write"]).optional(),
      query: z.string().optional().describe("Target text for ocr_click or element name for ui_invoke"),
      template_path: z.string().optional(),
      automationId: z.string().optional(),
      controlType: z.string().optional(),
      uiAction: z.enum(["invoke", "toggle", "select", "set_value", "focus", "expand", "collapse"]).optional(),
      annotateAction: z.enum(["draw", "clear", "status", "reset_stop"]).optional(),
      shapes: z.array(z.record(z.string(), z.any())).optional()
    },
    async (args, extra) => {
      switch (args.action) {
        case "bring_to_front":
          return await delegate("desktop_bring_to_front", { window_id: args.window_id, title_contains: args.title_contains }, extra);
        case "click":
          return await delegate("desktop_click", { x: args.x, y: args.y, window_id: args.window_id, title_contains: args.title_contains, button: args.button, double_click: args.double_click }, extra);
        case "drag":
          return await delegate("desktop_drag", { from_x: args.from_x, from_y: args.from_y, to_x: args.to_x, to_y: args.to_y, window_id: args.window_id, title_contains: args.title_contains }, extra);
        case "scroll":
          return await delegate("desktop_scroll", { direction: args.direction || "down", amount: args.amount, x: args.x, y: args.y, window_id: args.window_id, title_contains: args.title_contains }, extra);
        case "type_text":
          return await delegate("desktop_type_text", { text: args.text || "", x: args.x, y: args.y, window_id: args.window_id, title_contains: args.title_contains }, extra);
        case "hotkey":
          return await delegate("desktop_hotkey", { keys: args.keys || [], window_id: args.window_id, title_contains: args.title_contains }, extra);
        case "clipboard":
          return await delegate("desktop_clipboard", { action: args.clipboardAction || (args.text !== undefined ? "write" : "read"), text: args.text }, extra);
        case "ocr_click":
          return await delegate("desktop_ocr_find", { query: args.query, window_id: args.window_id, title_contains: args.title_contains, click: true }, extra);
        case "image_click":
          return await delegate("desktop_find_image", { template_path: args.template_path, window_id: args.window_id, title_contains: args.title_contains, click: true }, extra);
        case "ui_invoke":
          return await delegate("desktop_ui_invoke", {
            window_id: args.window_id,
            title_contains: args.title_contains,
            name: args.query,
            automationId: args.automationId,
            controlType: args.controlType,
            action: args.uiAction || "invoke",
            value: args.text
          }, extra);
        case "annotate":
          return await delegate("desktop_annotate", { action: args.annotateAction || "status", shapes: args.shapes }, extra);
        default:
          throw new Error(`Unsupported desktop_act action: ${args.action}`);
      }
    }
  );

  // 8. [READ-ONLY] task_query -> list_tasks | task_status | list_conversations | read_transcript | swarm_roi | list_worktrees
  server.tool(
    "task_query",
    "Read-only background task, local agent transcript & multi-agent ROI inspector: list_tasks, task_status, list_conversations, read_transcript, swarm_roi, or list_worktrees.",
    {
      action: z.enum(["list_tasks", "task_status", "list_conversations", "read_transcript", "swarm_roi", "list_worktrees"]).default("list_tasks"),
      taskId: z.string().optional(),
      status: z.string().optional(),
      stdoutOffset: z.number().int().min(0).optional(),
      stderrOffset: z.number().int().min(0).optional(),
      conversationId: z.string().optional(),
      limit: z.number().int().min(1).max(200).optional()
    },
    async (args, extra) => {
      if (args.action === "swarm_roi") {
        return await delegate("swarm_roi_report", { limit: args.limit }, extra);
      }
      if (args.action === "list_worktrees") {
        return await delegate("swarm_worktree_manage", { worktreeAction: "list", limit: args.limit }, extra);
      }
      if (args.action === "task_status") {
        return await delegate("get_task_status", {
          taskId: args.taskId,
          stdoutOffset: args.stdoutOffset,
          stderrOffset: args.stderrOffset
        }, extra);
      }
      if (args.action === "list_conversations") {
        return await delegate("list_antigravity_conversations", { limit: args.limit }, extra);
      }
      if (args.action === "read_transcript") {
        return await delegate("read_conversation_transcript", {
          conversationId: args.conversationId,
          tailLines: args.limit
        }, extra);
      }
      return await delegate("list_tasks", { status: args.status, limit: args.limit }, extra);
    }
  );

  // 9. [WRITE/EXEC] agent_dispatch -> dispatch | antigravity | gemini_cli | wait | cancel | worktree | wave_start | wave_end | record_outcome
  server.tool(
    "agent_dispatch",
    "Dispatch & govern subagents, live console multi-agent wave telemetry, isolated Git Worktrees & ROI ledger: dispatch, antigravity, gemini_cli, wait, cancel, worktree, wave_start (light up ArkBridge Studio when starting parallel web subagents), wave_end, or record_outcome.",
    {
      action: z.enum(["dispatch", "antigravity", "gemini_cli", "wait", "cancel", "worktree", "wave_start", "wave_end", "record_outcome"]).default("dispatch"),
      agent: z.string().optional().describe("Agent ID for action='dispatch' (e.g. claude, codex, agy, gemini)"),
      role: z.enum(["scout", "reviewer", "builder"]).optional().describe("Subagent role: 'scout'/'reviewer' auto-strip write flags; 'builder' supports isolateWorktree"),
      intentSpec: z.string().optional().describe("Immutable user intent specification passed verbatim to prevent multi-hop drift"),
      isolateWorktree: z.boolean().optional().describe("Run 'builder' inside an external sibling Git Worktree sandbox"),
      worktreeAction: z.enum(["list", "verify", "apply", "discard"]).optional().describe("Lifecycle action when action='worktree'"),
      worktreeId: z.string().optional().describe("Target worktreeId for action='worktree'"),
      verifyCommand: z.string().optional().describe("Verification command (e.g. 'npm test') required before applying worktree changes"),
      waveId: z.string().optional().describe("Optional waveId returned by wave_start"),
      workers: z.array(z.object({
        role: z.string().optional().describe("Short Chinese role label shown in ArkBridge Studio, e.g. '架构复核'"),
        task: z.string().describe("Concise Chinese task description for this parallel subagent")
      })).optional().describe("Parallel subagent list for action='wave_start'"),
      issuesCaught: z.number().int().min(0).optional().describe("Empirical defect count caught by subagent review for wave_end / record_outcome"),
      verifyPassed: z.boolean().optional().describe("Whether verification passed for wave_end / record_outcome"),
      notes: z.string().optional().describe("Concise empirical evaluation note for wave_end / record_outcome"),
      prompt: z.string().optional(),
      cwd: z.string().optional(),
      model: z.string().optional(),
      taskId: z.string().optional(),
      taskIds: z.array(z.string()).optional(),
      maxWaitSec: z.number().int().min(1).max(55).optional(),
      sendInput: z.string().optional()
    },
    async (args, extra) => {
      if (args.action === "wave_start" || args.action === "wave_end") {
        return await delegate("swarm_wave_lifecycle", {
          phase: args.action === "wave_start" ? "start" : "end",
          waveId: args.waveId || "",
          title: args.prompt || args.intentSpec || args.notes || "",
          workers: args.workers || [],
          issuesCaught: args.issuesCaught ?? 0,
          verifyPassed: args.verifyPassed,
          summary: args.notes || args.prompt || ""
        }, extra);
      }
      if (args.action === "worktree") {
        return await delegate("swarm_worktree_manage", {
          worktreeAction: args.worktreeAction || "list",
          worktreeId: args.worktreeId,
          verifyCommand: args.verifyCommand
        }, extra);
      }
      if (args.action === "record_outcome") {
        return await delegate("swarm_record_outcome", {
          role: args.role || "reviewer",
          engine: args.agent || "gemini_web_subagent",
          taskId: args.taskId || "",
          intentSummary: args.intentSpec || args.prompt || "",
          issuesCaught: args.issuesCaught ?? 0,
          verifyPassed: args.verifyPassed,
          notes: args.notes || ""
        }, extra);
      }
      if (args.action === "antigravity") {
        return await delegate("dispatch_antigravity", { prompt: args.prompt, workspaceDir: args.cwd, model: args.model, role: args.role, intentSpec: args.intentSpec }, extra);
      }
      if (args.action === "gemini_cli") {
        return await delegate("dispatch_gemini_cli", { prompt: args.prompt, cwd: args.cwd, model: args.model, role: args.role, intentSpec: args.intentSpec }, extra);
      }
      if (args.action === "wait") {
        return await delegate("wait_task", {
          taskId: args.taskId,
          taskIds: args.taskIds,
          maxWaitSec: args.maxWaitSec || 15,
          sendInput: args.sendInput
        }, extra);
      }
      if (args.action === "cancel") {
        return await delegate("cancel_task", { taskId: args.taskId }, extra);
      }
      return await delegate("dispatch_agent", {
        action: args.prompt ? "run" : "list",
        agent: args.agent,
        role: args.role,
        intentSpec: args.intentSpec,
        isolateWorktree: args.isolateWorktree,
        prompt: args.prompt,
        cwd: args.cwd,
        model: args.model
      }, extra);
    }
  );

  // 10. [READ-ONLY] memory_recall -> recall | stats | read | search
  server.tool(
    "memory_recall",
    "Pure read-only project & semantic memory retrieval (zero confirmation prompt): recall (SQLite WAL + FTS5 + sqlite-vec hybrid semantic search), stats, read (MEMORY.md), or search (MEMORY.md).",
    {
      action: z.enum(["recall", "stats", "read", "search"]).default("recall"),
      query: z.string().optional(),
      scope: z.string().optional(),
      category: z.string().optional(),
      entityKey: z.string().optional().describe("Optional entity key for bi-temporal fact lookup"),
      includeHistory: z.boolean().optional().describe("Include superseded historical facts (default false returns active valid facts only)"),
      asOf: z.string().optional().describe("Optional ISO timestamp for point-in-time bi-temporal recall"),
      limit: z.number().int().min(1).max(50).optional(),
      tailLines: z.number().int().min(0).max(500).optional()
    },
    async (args, extra) => {
      return await delegate("local_memory", {
        action: args.action,
        query: args.query,
        scope: args.scope,
        category: args.category,
        entityKey: args.entityKey,
        includeHistory: args.includeHistory,
        asOf: args.asOf,
        limit: args.limit,
        tailLines: args.tailLines
      }, extra);
    }
  );

  // 11. [WRITE] memory_write -> remember | session_commit | forget | append
  server.tool(
    "memory_write",
    "Persist or delete project & bi-temporal semantic memories: remember (SQLite WAL + FTS5 + sqlite-vec + entityKey/supersedesId auto-invalidation), session_commit (batch structured preferences/entities/events/experiences with dedup & supersession), forget (delete or soft-invalidate by ID), or append (shared MEMORY.md note).",
    {
      action: z.enum(["remember", "session_commit", "forget", "append"]).default("remember"),
      entry: z.string().optional().describe("Memory content to store for remember or append"),
      id: z.string().optional().describe("Memory ID to upsert or forget"),
      scope: z.string().optional(),
      category: z.string().optional(),
      entityKey: z.string().optional().describe("Optional canonical subject key (e.g. 'arkbridge:port'); updating automatically marks older conflicting facts invalid_at=now without losing history"),
      supersedesId: z.string().optional().describe("Optional older memory ID that this new fact supersedes"),
      softInvalidate: z.boolean().optional().describe("Mark invalid_at=now instead of hard delete when action='forget'"),
      tags: z.array(z.string()).optional(),
      items: z.array(z.object({
        content: z.string(),
        scope: z.string().optional(),
        category: z.enum(["preference", "entity", "event", "experience", "case", "fact"]).optional(),
        entityKey: z.string().optional(),
        supersedesId: z.string().optional(),
        tags: z.array(z.string()).optional()
      })).optional().describe("Batch typed memories for action='session_commit'")
    },
    async (args, extra) => {
      return await delegate("local_memory", {
        action: args.action,
        entry: args.entry,
        id: args.id,
        scope: args.scope,
        category: args.category,
        entityKey: args.entityKey,
        supersedesId: args.supersedesId,
        softInvalidate: args.softInvalidate,
        tags: args.tags,
        items: args.items
      }, extra);
    }
  );
}
