import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { z } from "zod";
import { runStructuredPython } from "../lib/python-bridge.mjs";
import { searchLocalDocs } from "../lib/doc-search.mjs";

const CODE_MODE_SCHEMA = {
  code: z.string().min(1).max(32000).describe("Async JS function body using hub.call(tool, args), hub.parallel([{tool, args}], concurrency), hub.mcp(server, tool, args), hub.tools(). Return final distilled result."),
  maxCalls: z.number().int().min(1).max(50).optional().default(25),
  timeoutSec: z.number().int().min(5).max(55).optional().default(25),
  maxOutputChars: z.number().int().min(2000).max(32000).optional().default(20000)
};

const AST_LANGUAGES = [
  "javascript", "typescript", "tsx", "python", "go", "rust",
  "c", "cpp", "csharp", "java", "html", "css", "json"
];

const AST_LANG_EXTS = {
  javascript: new Set([".js", ".mjs", ".cjs", ".jsx"]),
  typescript: new Set([".ts", ".mts", ".cts"]),
  tsx: new Set([".tsx"]),
  python: new Set([".py"]),
  go: new Set([".go"]),
  rust: new Set([".rs"]),
  c: new Set([".c", ".h"]),
  cpp: new Set([".cpp", ".cc", ".cxx", ".hpp", ".hh", ".h"]),
  csharp: new Set([".cs"]),
  java: new Set([".java"]),
  html: new Set([".html", ".htm"]),
  css: new Set([".css"]),
  json: new Set([".json"])
};

const AST_SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "build", "bin", "obj", "out",
  "target", ".next", "vendor", "__pycache__", ".venv", "venv"
]);

const AST_GREP_SCHEMA = {
  action: z.enum(["search", "rewrite"]).default("search"),
  rootDir: z.string().describe("Absolute file or directory path"),
  language: z.enum(AST_LANGUAGES),
  pattern: z.string().min(1).max(2000).describe("AST pattern with metavariables like $VAR or $$$ARGS"),
  replacement: z.string().max(4000).optional().describe("AST replacement template (required for action='rewrite')"),
  dryRun: z.boolean().optional().default(true).describe("Preview rewrites without modifying files (default true)"),
  maxResults: z.number().int().min(1).max(200).optional().default(60),
  maxFiles: z.number().int().min(1).max(500).optional().default(200)
};

const READ_DOCUMENT_SCHEMA = {
  filePath: z.string().describe("Absolute path to PDF, DOCX, XLSX, PPTX, HTML, EPUB, CSV, XML, or ZIP file"),
  offsetChars: z.number().int().min(0).optional().default(0),
  maxChars: z.number().int().min(500).max(32000).optional().default(16000),
  ocrFallback: z.boolean().optional().default(true).describe("Auto-render & WinRT OCR scanned image-only PDFs when text extraction is empty"),
  maxOcrPages: z.number().int().min(1).max(15).optional().default(5)
};

const CODE_GRAPH_SCHEMA = {
  action: z.enum(["overview", "callers", "callees", "impact"]).default("overview"),
  rootDir: z.string().describe("Absolute repository/folder path"),
  symbol: z.string().optional().describe("Function/class/method symbol name (required for callers/callees/impact)"),
  depth: z.number().int().min(1).max(3).optional().default(2).describe("Traversal hops for callers/callees/impact (1-3)"),
  maxFiles: z.number().int().min(1).max(400).optional().default(200)
};

const WEB_FETCH_SCHEMA = {
  url: z.string().describe("HTTP/HTTPS URL (supports localhost/127.0.0.1 APIs & public docs)"),
  method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]).optional().default("GET"),
  headers: z.record(z.string(), z.string()).optional(),
  body: z.any().optional().describe("Request body (JSON object or string) for POST/PUT/PATCH"),
  extractMarkdown: z.boolean().optional().default(true).describe("Convert HTML responses to clean compact Markdown (default true)"),
  timeoutSec: z.number().int().min(2).max(45).optional().default(15),
  maxChars: z.number().int().min(500).max(32000).optional().default(16000)
};

const DOC_SEARCH_SCHEMA = {
  rootDir: z.string().describe("Absolute directory containing .md/.txt/.rst documents"),
  query: z.string().min(1).max(300).describe("BM25 search query (English or Chinese)"),
  limit: z.number().int().min(1).max(30).optional().default(10),
  maxFiles: z.number().int().min(1).max(500).optional().default(300)
};

const DATA_QUERY_SCHEMA = {
  sql: z.string().min(1).max(8000).describe("Read-only DuckDB SQL query (SELECT/WITH/DESCRIBE/SHOW/SUMMARIZE/EXPLAIN)"),
  filePath: z.string().optional().describe("Optional single local file (.csv/.tsv/.jsonl/.json/.parquet/.sqlite/.db) bound as table 'data'"),
  files: z.record(z.string(), z.string()).optional().describe("Optional map of { tableAlias: absoluteFilePath } for multi-file SQL JOINs"),
  maxRows: z.number().int().min(1).max(500).optional().default(100),
  format: z.enum(["markdown", "json"]).optional().default("markdown")
};

const PY_AST_GREP_SCRIPT = `
import sys, os, re, json, base64
try:
    from ast_grep_py import SgRoot
except ImportError:
    print("__HUB_JSON__:" + json.dumps({"ok": False, "error": "Python package ast-grep-py is not installed. Run: uv pip install ast-grep-py"}))
    sys.exit(0)

req = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8"))
action = req.get("action", "search")
lang = req.get("language", "javascript")
pattern = req.get("pattern", "")
replacement = req.get("replacement", "")
dry_run = bool(req.get("dryRun", True))
max_results = int(req.get("maxResults", 60))
files = req.get("files", [])

def expand_repl(node, repl, src_bytes):
    def sub_multi(m):
        name = m.group(1)
        ms = node.get_multiple_matches(name)
        if not ms:
            return ""
        s_idx = ms[0].range().start.index
        e_idx = ms[-1].range().end.index
        return src_bytes[s_idx:e_idx].decode("utf-8", "replace")
    out = re.sub(r"\\$\\$\\$([A-Z_][A-Z0-9_]*)", sub_multi, repl)
    def sub_single(m):
        name = m.group(1)
        hit = node.get_match(name)
        return hit.text() if hit is not None else m.group(0)
    return re.sub(r"\\$([A-Z_][A-Z0-9_]*)", sub_single, out)

matches = []
rewrites = []
files_scanned = 0
truncated = False

for fp in files:
    try:
        with open(fp, "r", encoding="utf-8", errors="replace") as f:
            src = f.read()
    except Exception:
        continue
    files_scanned += 1
    try:
        root = SgRoot(src, lang).root()
        nodes = root.find_all(pattern=pattern)
    except BaseException as e:
        print("__HUB_JSON__:" + json.dumps({"ok": False, "error": f"ast_grep parse/pattern error on {os.path.basename(fp)}: {e}"}))
        sys.exit(0)

    if not nodes:
        continue

    if action == "search":
        for n in nodes:
            if len(matches) >= max_results:
                truncated = True
                break
            rng = n.range()
            txt = n.text()
            if len(txt) > 300:
                txt = txt[:300] + "..."
            matches.append({
                "file": fp,
                "line": rng.start.line + 1,
                "endLine": rng.end.line + 1,
                "col": rng.start.column + 1,
                "text": txt
            })
        if truncated:
            break
    else:
        src_b = src.encode("utf-8")
        ordered = sorted(nodes, key=lambda x: (x.range().start.index, -(x.range().end.index)))
        non_overlapping = []
        last_end = -1
        for n in ordered:
            rng = n.range()
            if rng.start.index < last_end:
                continue
            non_overlapping.append(n)
            last_end = rng.end.index
        edits = []
        previews = []
        for n in non_overlapping:
            repl_txt = expand_repl(n, replacement, src_b)
            edits.append(n.replace(repl_txt))
            if len(previews) < 5:
                rng = n.range()
                previews.append({
                    "line": rng.start.line + 1,
                    "before": n.text()[:180],
                    "after": repl_txt[:180]
                })
        new_src = root.commit_edits(edits)
        if new_src != src:
            entry = {
                "file": fp,
                "replacementsCount": len(edits),
                "previews": previews
            }
            if not dry_run:
                entry["newContent"] = new_src
            rewrites.append(entry)
            if len(rewrites) >= max_results:
                truncated = True
                break

res = {
    "ok": True,
    "action": action,
    "language": lang,
    "filesScanned": files_scanned,
    "truncated": truncated
}
if action == "search":
    res["matchCount"] = len(matches)
    res["matches"] = matches
else:
    res["dryRun"] = dry_run
    res["filesChanged"] = len(rewrites)
    res["totalReplacements"] = sum(r["replacementsCount"] for r in rewrites)
    res["rewrites"] = rewrites

print("__HUB_JSON__:" + json.dumps(res, ensure_ascii=False))
`;

const PY_READ_DOCUMENT_SCRIPT = `
import sys, os, json, base64, builtins
try:
    from markitdown import MarkItDown
except ImportError:
    print("__HUB_JSON__:" + json.dumps({"ok": False, "error": "Python package markitdown is not installed. Run: uv pip install 'markitdown[pdf,docx,pptx,xlsx]'"}))
    sys.exit(0)

req = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8"))
fp = req["filePath"]
offset = max(0, int(req.get("offsetChars", 0)))
max_chars = max(500, min(32000, int(req.get("maxChars", 16000))))

md_inst = getattr(builtins, "_hub_markitdown_inst", None)
if md_inst is None:
    md_inst = MarkItDown(enable_plugins=False)
    builtins._hub_markitdown_inst = md_inst

try:
    result = md_inst.convert(fp)
    full_text = str(getattr(result, "text_content", "") or "")
    title = str(getattr(result, "title", "") or "")
    total = len(full_text)
    chunk = full_text[offset:offset + max_chars]
    next_off = offset + len(chunk)
    out = {
        "ok": True,
        "title": title,
        "totalChars": total,
        "offsetChars": offset,
        "returnedChars": len(chunk),
        "hasMore": next_off < total,
        "nextOffsetChars": next_off if next_off < total else None,
        "markdown": chunk
    }
except Exception as e:
    out = {"ok": False, "error": f"MarkItDown conversion failed: {e}"}

print("__HUB_JSON__:" + json.dumps(out, ensure_ascii=False))
`;

const PY_PDF_RENDER_SCRIPT = `
import sys, os, json, base64
try:
    import pypdfium2 as pdfium
except ImportError:
    print("__HUB_JSON__:" + json.dumps({"ok": False, "error": "pypdfium2 not installed"}))
    sys.exit(0)

req = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8"))
fp = req["filePath"]
out_dir = req["outDir"]
prefix = req["prefix"]
max_pages = max(1, min(15, int(req.get("maxPages", 5))))
os.makedirs(out_dir, exist_ok=True)
pages = []
total_pages = 0
pdf = None
try:
    pdf = pdfium.PdfDocument(fp)
    total_pages = len(pdf)
    count = min(total_pages, max_pages)
    for idx in range(count):
        page = pdf[idx]
        bmp = page.render(scale=2.0)
        pil_img = bmp.to_pil()
        out_path = os.path.join(out_dir, f"{prefix}_p{idx + 1}.png")
        pil_img.save(out_path, format="PNG")
        pages.append({"page": idx + 1, "path": out_path})
        try:
            page.close()
        except Exception:
            pass
    out = {"ok": True, "totalPages": total_pages, "rendered": pages}
except Exception as e:
    out = {"ok": False, "error": f"PDF render failed: {e}"}
finally:
    if pdf is not None:
        try: pdf.close()
        except Exception: pass
print("__HUB_JSON__:" + json.dumps(out, ensure_ascii=False))
`;

const PY_CODE_GRAPH_SCRIPT = `
import sys, os, re, json, base64
from collections import defaultdict, deque
try:
    from ast_grep_py import SgRoot
except ImportError:
    print("__HUB_JSON__:" + json.dumps({"ok": False, "error": "ast-grep-py not installed"}))
    sys.exit(0)

req = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8"))
cache_path = req["cachePath"]
action = req.get("action", "overview")
symbol = str(req.get("symbol") or "").strip()
depth = max(1, min(3, int(req.get("depth", 2))))
files = req.get("files", [])

cache = {"version": 1, "files": {}}
if cache_path and os.path.exists(cache_path):
    try:
        with open(cache_path, "r", encoding="utf-8") as cf:
            loaded = json.load(cf)
            if isinstance(loaded, dict) and loaded.get("version") == 1 and isinstance(loaded.get("files"), dict):
                cache = loaded
    except Exception:
        pass

DEF_PATTERNS = {
    "javascript": ["function $NAME($$$A) { $$$B }", "async function $NAME($$$A) { $$$B }", "class $NAME { $$$B }", "const $NAME = ($$$A) => $$$B", "const $NAME = async ($$$A) => $$$B", "$NAME($$$A) { $$$B }"],
    "typescript": ["function $NAME($$$A) { $$$B }", "async function $NAME($$$A) { $$$B }", "class $NAME { $$$B }", "const $NAME = ($$$A) => $$$B", "const $NAME = async ($$$A) => $$$B"],
    "tsx": ["function $NAME($$$A) { $$$B }", "async function $NAME($$$A) { $$$B }", "class $NAME { $$$B }", "const $NAME = ($$$A) => $$$B"],
    "python": ["def $NAME($$$A):\\n    $$$B", "async def $NAME($$$A):\\n    $$$B", "class $NAME($$$A):\\n    $$$B", "class $NAME:\\n    $$$B"],
    "go": ["func $NAME($$$A) $$$B", "func ($R) $NAME($$$A) $$$B"],
    "rust": ["fn $NAME($$$A) $$$B"],
    "csharp": ["class $NAME { $$$B }", "$T $NAME($$$A) { $$$B }"],
    "java": ["class $NAME { $$$B }"]
}
CALL_RE = re.compile(r"\\b([A-Za-z_][A-Za-z0-9_]{2,})\\s*\\(")
SKIP_NAMES = {"if","for","while","switch","catch","return","typeof","sizeof","new","async","await","function","class","def","func","super","constructor","require","import","export","from","print","console","String","Number","Boolean","Array","Object","Error","Promise","Math","JSON","Date","RegExp","Map","Set","len","str","int","dict","list","set","range","enumerate","isinstance","hasattr","getattr","setattr"}

current_rels = set()
updated_files = 0
for item in files:
    rel = item["rel"]
    fp = item["path"]
    mtime = item["mtimeMs"]
    size = item["size"]
    lang = item["lang"]
    current_rels.add(rel)
    prev = cache["files"].get(rel)
    if prev and abs(prev.get("mtimeMs", 0) - mtime) <= 1 and prev.get("size") == size:
        continue
    updated_files += 1
    try:
        with open(fp, "r", encoding="utf-8", errors="replace") as f:
            src = f.read()
    except Exception:
        continue
    defs = []
    seen_def = set()
    try:
        root = SgRoot(src, lang).root()
        for pat in DEF_PATTERNS.get(lang, []):
            try:
                for n in root.find_all(pattern=pat):
                    nm_node = n.get_match("NAME")
                    if nm_node is None:
                        continue
                    nm = nm_node.text().strip()
                    if not nm or nm in SKIP_NAMES or len(nm) > 80:
                        continue
                    rng = n.range()
                    key = (nm, rng.start.line + 1)
                    if key in seen_def:
                        continue
                    seen_def.add(key)
                    body_txt = n.text()
                    calls = sorted({m.group(1) for m in CALL_RE.finditer(body_txt) if m.group(1) != nm and m.group(1) not in SKIP_NAMES})[:80]
                    defs.append({"name": nm, "line": rng.start.line + 1, "endLine": rng.end.line + 1, "calls": calls})
            except BaseException:
                continue
    except BaseException:
        pass
    file_calls = sorted({m.group(1) for m in CALL_RE.finditer(src) if m.group(1) not in SKIP_NAMES})[:200]
    cache["files"][rel] = {"mtimeMs": mtime, "size": size, "lang": lang, "defs": defs, "calls": file_calls}

for stale in [k for k in list(cache["files"].keys()) if k not in current_rels]:
    del cache["files"][stale]

if updated_files > 0 and cache_path:
    try:
        os.makedirs(os.path.dirname(cache_path), exist_ok=True)
        tmp_c = cache_path + ".tmp"
        with open(tmp_c, "w", encoding="utf-8") as cf:
            json.dump(cache, cf, ensure_ascii=False)
        os.replace(tmp_c, cache_path)
    except Exception:
        pass

def_locations = defaultdict(list)
callees_map = defaultdict(set)
callers_map = defaultdict(set)
file_refs = defaultdict(set)

for rel, fdata in cache["files"].items():
    for d in fdata.get("defs", []):
        nm = d["name"]
        def_locations[nm].append({"file": rel, "line": d["line"], "endLine": d["endLine"]})
        for callee in d.get("calls", []):
            callees_map[nm].add(callee)
            callers_map[callee].add(nm)
    for c in fdata.get("calls", []):
        file_refs[c].add(rel)

defined_set = set(def_locations.keys())
# Restrict graph edges to symbols defined inside the repo for crisp call graphs
repo_callers = {k: sorted(v & defined_set) for k, v in callers_map.items() if k in defined_set}
repo_callees = {k: sorted(v & defined_set) for k, v in callees_map.items() if k in defined_set}

if action == "overview":
    hotspots = sorted(
        [{"symbol": s, "inDegree": len(repo_callers.get(s, [])), "outDegree": len(repo_callees.get(s, [])), "files": len(file_refs.get(s, [])), "definedIn": def_locations[s][:2]} for s in defined_set],
        key=lambda x: (-x["inDegree"], -x["files"], x["symbol"])
    )[:20]
    out = {
        "ok": True,
        "action": "overview",
        "filesIndexed": len(cache["files"]),
        "updatedFiles": updated_files,
        "symbolsCount": len(defined_set),
        "edgesCount": sum(len(v) for v in repo_callees.values()),
        "topHubSymbols": hotspots
    }
else:
    if not symbol:
        out = {"ok": False, "error": f"'symbol' is required for action='{action}'."}
    else:
        target = symbol if symbol in defined_set else next((s for s in defined_set if s.lower() == symbol.lower()), None)
        if not target:
            sugg = [s for s in sorted(defined_set) if symbol.lower() in s.lower()][:8]
            out = {"ok": False, "error": f"Symbol '{symbol}' not found in code graph.", "suggestions": sugg}
        else:
            def bfs(adj, start, max_d):
                visited = {start: 0}
                q = deque([(start, 0)])
                layers = defaultdict(list)
                while q:
                    cur, d = q.popleft()
                    if d >= max_d:
                        continue
                    for nxt in adj.get(cur, []):
                        if nxt not in visited:
                            visited[nxt] = d + 1
                            layers[d + 1].append({"symbol": nxt, "via": cur, "definedIn": def_locations[nxt][:2]})
                            q.append((nxt, d + 1))
                return {f"hop_{k}": v[:40] for k, v in sorted(layers.items())}, sorted(set(visited.keys()) - {start})

            if action == "callers":
                layers, all_nodes = bfs(repo_callers, target, depth)
                out = {"ok": True, "action": "callers", "symbol": target, "definedIn": def_locations[target], "updatedFiles": updated_files, "totalCallers": len(all_nodes), "layers": layers, "referencedInFiles": sorted(file_refs.get(target, set()))[:30]}
            elif action == "callees":
                layers, all_nodes = bfs(repo_callees, target, depth)
                out = {"ok": True, "action": "callees", "symbol": target, "definedIn": def_locations[target], "updatedFiles": updated_files, "totalCallees": len(all_nodes), "layers": layers}
            else:
                up_layers, up_nodes = bfs(repo_callers, target, depth)
                down_layers, down_nodes = bfs(repo_callees, target, 1)
                impacted_files = set(file_refs.get(target, set()))
                for loc in def_locations[target]:
                    impacted_files.add(loc["file"])
                for u in up_nodes:
                    for loc in def_locations[u]:
                        impacted_files.add(loc["file"])
                    impacted_files.update(file_refs.get(u, set()))
                sorted_files = sorted(impacted_files)
                test_files = [f for f in sorted_files if ("test" in f.lower() or "spec" in f.lower())]
                out = {
                    "ok": True,
                    "action": "impact",
                    "symbol": target,
                    "definedIn": def_locations[target],
                    "updatedFiles": updated_files,
                    "upstreamCallersCount": len(up_nodes),
                    "upstreamLayers": up_layers,
                    "directCalleesCount": len(down_nodes),
                    "directCallees": down_layers.get("hop_1", [])[:20],
                    "impactedFilesCount": len(sorted_files),
                    "impactedFiles": sorted_files[:40],
                    "impactedTestFiles": test_files[:20]
                }

print("__HUB_JSON__:" + json.dumps(out, ensure_ascii=False))
`;

const PY_DATA_QUERY_SCRIPT = `
import sys, os, json, base64, sqlite3, re
try:
    import duckdb
except ImportError:
    print("__HUB_JSON__:" + json.dumps({"ok": False, "error": "Python package duckdb is not installed. Run: uv pip install duckdb"}))
    sys.exit(0)

req = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8"))
sql = req["sql"]
bindings = req.get("bindings", [])
max_rows = max(1, min(500, int(req.get("maxRows", 100))))
fmt = req.get("format", "markdown")

def fmt_val(v):
    if v is None:
        return ""
    if isinstance(v, (dict, list)):
        return json.dumps(v, ensure_ascii=False, default=str)
    s = str(v)
    return s.replace("\\r", " ").replace("\\n", " ")

con = duckdb.connect(":memory:")
loaded_tables = []
try:
    for item in bindings:
        alias = item["alias"]
        fp = item["path"]
        ext = os.path.splitext(fp)[1].lower()
        q_alias = '"' + alias.replace('"', '""') + '"'
        if ext in (".csv", ".tsv"):
            con.execute(f"CREATE TABLE {q_alias} AS SELECT * FROM read_csv_auto(?, ignore_errors=true)", [fp])
            loaded_tables.append(alias)
        elif ext in (".jsonl", ".ndjson", ".json"):
            con.execute(f"CREATE TABLE {q_alias} AS SELECT * FROM read_json_auto(?, ignore_errors=true)", [fp])
            loaded_tables.append(alias)
        elif ext == ".parquet":
            con.execute(f"CREATE TABLE {q_alias} AS SELECT * FROM read_parquet(?)", [fp])
            loaded_tables.append(alias)
        elif ext in (".sqlite", ".sqlite3", ".db"):
            uri = "file:" + fp.replace("\\\\", "/") + "?mode=ro"
            scon = sqlite3.connect(uri, uri=True)
            try:
                cur = scon.cursor()
                tbls = [r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").fetchall()]
                for tname in tbls[:25]:
                    safe_t = re.sub(r"[^a-zA-Z0-9_]", "_", tname)
                    target_name = alias if (len(tbls) == 1 and alias != "data") else (f"{alias}_{safe_t}" if len(bindings) > 1 else safe_t)
                    qt = '"' + target_name.replace('"', '""') + '"'
                    src_q = '"' + tname.replace('"', '""') + '"'
                    cols_info = cur.execute(f"PRAGMA table_info({src_q})").fetchall()
                    if not cols_info:
                        continue
                    col_defs = ", ".join('"' + c[1].replace('"', '""') + '" VARCHAR' for c in cols_info)
                    con.execute(f"CREATE TABLE {qt} ({col_defs})")
                    rows_sq = cur.execute(f"SELECT * FROM {src_q} LIMIT 50000").fetchall()
                    if rows_sq:
                        placeholders = ", ".join(["?"] * len(cols_info))
                        con.executemany(f"INSERT INTO {qt} VALUES ({placeholders})", [[None if x is None else str(x) for x in r] for r in rows_sq])
                    loaded_tables.append(target_name)
            finally:
                scon.close()
        else:
            con.execute(f"CREATE TABLE {q_alias} AS SELECT * FROM read_csv_auto(?, ignore_errors=true)", [fp])
            loaded_tables.append(alias)

    # HARD SANDBOX LOCK: disable ALL filesystem/network/extension access before running user SQL!
    con.execute("SET enable_external_access = false")

    cur = con.execute(sql)
    cols = [d[0] for d in (cur.description or [])]
    fetched = cur.fetchmany(max_rows + 1)
    truncated = len(fetched) > max_rows
    rows = fetched[:max_rows]

    if fmt == "json":
        json_rows = [{cols[i]: (r[i] if isinstance(r[i], (int, float, bool)) or r[i] is None else str(r[i])) for i in range(len(cols))} for r in rows]
        out = {
            "ok": True,
            "tables": loaded_tables,
            "columns": cols,
            "rowCount": len(rows),
            "truncated": truncated,
            "rows": json_rows
        }
    else:
        lines = []
        if cols:
            lines.append("| " + " | ".join(str(c).replace("|", "\\\\|") for c in cols) + " |")
            lines.append("| " + " | ".join(["---"] * len(cols)) + " |")
            for r in rows:
                lines.append("| " + " | ".join(fmt_val(v).replace("|", "\\\\|")[:180] for v in r) + " |")
        out = {
            "ok": True,
            "tables": loaded_tables,
            "columns": cols,
            "rowCount": len(rows),
            "truncated": truncated,
            "markdown": "\\n".join(lines) if lines else "(0 rows)"
        }
except Exception as e:
    out = {"ok": False, "error": str(e), "tables": loaded_tables}
finally:
    try:
        con.close()
    except Exception:
        pass

print("__HUB_JSON__:" + json.dumps(out, ensure_ascii=False, default=str))
`;

function isSensitiveCheck(isSensitivePathSafe, targetPath) {
  if (typeof isSensitivePathSafe !== "function") return false;
  try {
    const res = isSensitivePathSafe(targetPath);
    return typeof res === "boolean" ? res : Boolean(res?.blocked);
  } catch {
    return true;
  }
}

function collectAstCandidateFiles(rootDir, language, maxFiles, { resolvePathSafe, isSensitivePathSafe }) {
  const resolved = resolvePathSafe(rootDir);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Path not found: ${resolved}`);
  }
  const st = fs.statSync(resolved);
  if (st.isFile()) {
    if (st.size > 2 * 1024 * 1024) throw new Error(`File exceeds 2MB AST limit: ${resolved}`);
    if (isSensitiveCheck(isSensitivePathSafe, resolved)) throw new Error(`Access denied (SensitivePathGuard): ${resolved}`);
    return [resolved];
  }
  const exts = AST_LANG_EXTS[language] || new Set();
  const out = [];
  const walk = (dir) => {
    if (out.length >= maxFiles) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= maxFiles) break;
      if (e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (AST_SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue;
        walk(full);
      } else if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        if (!exts.has(ext)) continue;
        try {
          const fst = fs.statSync(full);
          if (fst.size > 2 * 1024 * 1024) continue;
          const safe = resolvePathSafe(full);
          if (isSensitiveCheck(isSensitivePathSafe, safe)) continue;
          out.push(safe);
        } catch {}
      }
    }
  };
  walk(resolved);
  return out;
}

function assertReadOnlySingleSql(sql) {
  let stripped = String(sql || "").trim();
  // Strip leading SQL comments (-- ... or /* ... */)
  while (stripped) {
    if (stripped.startsWith("--")) {
      const nl = stripped.indexOf("\n");
      stripped = nl === -1 ? "" : stripped.slice(nl + 1).trim();
    } else if (stripped.startsWith("/*")) {
      const end = stripped.indexOf("*/");
      if (end === -1) throw new Error("Unterminated SQL block comment.");
      stripped = stripped.slice(end + 2).trim();
    } else {
      break;
    }
  }
  if (!stripped) throw new Error("SQL query is empty.");
  const firstWord = (stripped.match(/^([a-zA-Z_]+)/) || [])[1]?.toUpperCase() || "";
  const allowedLeading = new Set(["SELECT", "WITH", "DESCRIBE", "DESC", "SHOW", "SUMMARIZE", "EXPLAIN", "PRAGMA"]);
  if (!allowedLeading.has(firstWord)) {
    throw new Error(`Read-only SQL guard: statement starting with "${firstWord || "?"}" is blocked. Only SELECT/WITH/DESCRIBE/SHOW/SUMMARIZE/EXPLAIN/PRAGMA queries are allowed.`);
  }
  // Reject multi-statement queries (semicolon outside quotes followed by non-whitespace)
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < stripped.length; i++) {
    const ch = stripped[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && stripped[i + 1] === "'") { i++; continue; }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      if (inDouble && stripped[i + 1] === '"') { i++; continue; }
      inDouble = !inDouble;
    } else if (ch === ";" && !inSingle && !inDouble) {
      const tail = stripped.slice(i + 1).trim();
      if (tail.length > 0) {
        throw new Error("Read-only SQL guard: multiple semicolon-separated statements are not allowed.");
      }
    }
  }
  if (/\b(?:COPY|ATTACH|DETACH|INSTALL|LOAD|EXPORT|IMPORT|INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE|SET)\b/i.test(stripped.replace(/'(?:''|[^'])*'/g, "''"))) {
    // Allow WITH ... SELECT without mutating keywords; reject explicit DDL/DML/COPY/SET keywords outside strings
    const withoutStrings = stripped.replace(/'(?:''|[^'])*'/g, "''");
    const forbidden = withoutStrings.match(/\b(COPY|ATTACH|DETACH|INSTALL|LOAD|EXPORT|IMPORT|INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE|SET)\b/i);
    if (forbidden) {
      throw new Error(`Read-only SQL guard: keyword "${forbidden[1].toUpperCase()}" is not permitted in read-only data_query.`);
    }
  }
}

function extractMcpText(res) {
  if (!Array.isArray(res?.content)) return "";
  return res.content
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

const CODE_GRAPH_EXT_TO_LANG = {
  ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascript",
  ".ts": "typescript", ".mts": "typescript", ".cts": "typescript", ".tsx": "tsx",
  ".py": "python", ".go": "go", ".rs": "rust", ".cs": "csharp", ".java": "java"
};

function collectCodeGraphFiles(rootDir, maxFiles, { resolvePathSafe, isSensitivePathSafe }) {
  const resolved = resolvePathSafe(rootDir);
  if (!fs.existsSync(resolved)) throw new Error(`Path not found: ${resolved}`);
  const st = fs.statSync(resolved);
  const out = [];
  if (st.isFile()) {
    const lang = CODE_GRAPH_EXT_TO_LANG[path.extname(resolved).toLowerCase()];
    if (lang && st.size <= 1_048_576 && !isSensitiveCheck(isSensitivePathSafe, resolved)) {
      out.push({ path: resolved, rel: path.basename(resolved), mtimeMs: st.mtimeMs, size: st.size, lang });
    }
    return { resolvedRoot: path.dirname(resolved), files: out };
  }
  const walk = (dir) => {
    if (out.length >= maxFiles) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (out.length >= maxFiles) break;
      if (e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (AST_SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue;
        walk(full);
      } else if (e.isFile()) {
        const lang = CODE_GRAPH_EXT_TO_LANG[path.extname(e.name).toLowerCase()];
        if (!lang) continue;
        try {
          const fst = fs.statSync(full);
          if (fst.size === 0 || fst.size > 1_048_576) continue;
          const safe = resolvePathSafe(full);
          if (isSensitiveCheck(isSensitivePathSafe, safe)) continue;
          out.push({ path: safe, rel: path.relative(resolved, safe).replace(/\\/g, "/"), mtimeMs: fst.mtimeMs, size: fst.size, lang });
        } catch {}
      }
    }
  };
  walk(resolved);
  return { resolvedRoot: resolved, files: out };
}

function isLoopbackHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h.endsWith(".localhost");
}

function htmlToMarkdownClean(html) {
  let s = String(html || "");
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  s = s.replace(/<(script|style|noscript|svg|nav|footer|iframe|template)[^>]*>[\s\S]*?<\/\1>/gi, "\n");
  s = s.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, lvl, inner) => `\n${"#".repeat(Number(lvl))} ${inner.replace(/<[^>]+>/g, " ").trim()}\n`);
  s = s.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner) => `\n\`\`\`\n${inner.replace(/<[^>]+>/g, "")}\n\`\`\`\n`);
  s = s.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_, inner) => `\`${inner.replace(/<[^>]+>/g, "").trim()}\``);
  s = s.replace(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, txt) => {
    const cleanTxt = txt.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    return cleanTxt ? `[${cleanTxt}](${href})` : href;
  });
  s = s.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_, inner) => `\n- ${inner.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()}`);
  s = s.replace(/<tr[^>]*>([\s\S]*?)<\/tr>/gi, (_, inner) => {
    const cells = [];
    inner.replace(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/gi, (__, c) => {
      cells.push(c.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim());
      return "";
    });
    return cells.length ? `\n| ${cells.join(" | ")} |` : "\n";
  });
  s = s.replace(/<(?:p|div|section|article|br|hr)[^>]*>/gi, "\n");
  s = s.replace(/<[^>]+>/g, " ");
  s = s
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
  return s
    .split(/\r?\n/)
    .map((l) => l.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function fetchDirectLoopback(targetUrl, { method, headers, bodyBuf, timeoutMs, maxBytes }) {
  return new Promise((resolve, reject) => {
    const mod = targetUrl.protocol === "https:" ? https : http;
    const req = mod.request(targetUrl, { method, headers }, (res) => {
      const chunks = [];
      let total = 0;
      let capped = false;
      res.on("data", (chunk) => {
        if (total + chunk.length > maxBytes) {
          const take = Math.max(0, maxBytes - total);
          if (take > 0) chunks.push(chunk.subarray(0, take));
          total = maxBytes;
          capped = true;
          res.destroy();
          return;
        }
        chunks.push(chunk);
        total += chunk.length;
      });
      const done = () => {
        resolve({
          status: res.statusCode || 0,
          statusText: res.statusMessage || "",
          contentType: String(res.headers["content-type"] || ""),
          text: Buffer.concat(chunks).toString("utf8"),
          bodyBytes: total,
          capped
        });
      };
      res.on("end", done);
      res.on("close", done);
    });
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Request timed out after ${Math.round(timeoutMs / 1000)}s`));
    });
    req.on("error", reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

export function registerPowerTools(server, ctx) {
  const {
    DATA_DIR,
    TRASH_DIR,
    TMP_CAPTURES_DIR,
    DEFAULT_CWD,
    getConfig,
    audit,
    resolvePathSafe,
    isSensitivePathSafe,
    redactText,
    runWarmPython,
    runWin32WorkerAction,
    recordCallProgress,
    execFileAsync,
    checkpointStore,
    invokeInternalTool,
    getRegisteredToolNames
  } = ctx;
  const redact = typeof redactText === "function" ? redactText : (s) => s;
  const backupDir = path.join(DATA_DIR || path.dirname(TRASH_DIR || process.cwd()), "edit_backups");

  // 1. Programmatic Tool Composition (Code Mode)
  server.tool(
    "code_mode",
    "Run a short async JS script to programmatically call, loop, branch, filter, and compose Hub tools (hub.call/hub.parallel/hub.mcp/hub.tools) in ONE MCP round-trip, returning only distilled output.",
    CODE_MODE_SCHEMA,
    async ({ code, maxCalls, timeoutSec, maxOutputChars }, extra) => {
      audit("code_mode", { codeLen: code.length, maxCalls, timeoutSec });
      if (extra?.__hubCodeMode) {
        return { content: [{ type: "text", text: "[code_mode error] Recursive code_mode invocation is forbidden." }], isError: true };
      }
      const t0 = Date.now();
      const timeoutMs = timeoutSec * 1000;
      const deadline = t0 + timeoutMs;
      let callsMade = 0;
      const toolTrace = [];
      const logs = [];
      let logsChars = 0;
      const MAX_LOGS_CHARS = 4000;

      const pushLog = (...parts) => {
        if (logsChars >= MAX_LOGS_CHARS) return;
        const line = parts.map((p) => {
          if (typeof p === "string") return p;
          try { return JSON.stringify(p); } catch { return String(p); }
        }).join(" ");
        const slice = line.slice(0, MAX_LOGS_CHARS - logsChars);
        logs.push(slice);
        logsChars += slice.length;
      };

      const assertWithinBudget = (toolName) => {
        if (Date.now() > deadline) {
          throw new Error(`code_mode timed out after ${timeoutSec}s`);
        }
        if (toolName === "code_mode" || toolName === "run_pipeline") {
          throw new Error(`Nested "${toolName}" is not allowed inside code_mode.`);
        }
        if (callsMade >= maxCalls) {
          throw new Error(`code_mode reached maxCalls limit (${maxCalls}).`);
        }
        callsMade += 1;
      };

      const hubApi = Object.freeze({
        tools: () => (typeof getRegisteredToolNames === "function" ? getRegisteredToolNames() : []),
        call: async (toolName, args = {}) => {
          const tn = String(toolName || "").trim();
          if (!tn) throw new Error("hub.call requires a non-empty tool name.");
          assertWithinBudget(tn);
          recordCallProgress?.(`[${callsMade}/${maxCalls}] ${tn}...`);
          const ct0 = Date.now();
          const res = await invokeInternalTool(tn, args && typeof args === "object" ? args : {}, { __hubCodeMode: true });
          const text = extractMcpText(res);
          let parsedJson = null;
          const trimmed = text.trim();
          if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
            try { parsedJson = JSON.parse(trimmed); } catch {}
          }
          const ok = !res?.isError;
          const ms = Date.now() - ct0;
          toolTrace.push({ tool: tn, ok, ms });
          recordCallProgress?.(`[${callsMade}/${maxCalls}] ${tn} ${ok ? "ok" : "err"} (${ms}ms)`);
          return { ok, isError: Boolean(res?.isError), text, json: parsedJson };
        },
        parallel: async (items = [], concurrency = 4) => {
          if (!Array.isArray(items)) throw new Error("hub.parallel expects an array of { tool, args }.");
          const conc = Math.max(1, Math.min(6, Number(concurrency) || 4));
          const results = new Array(items.length);
          let cursor = 0;
          const worker = async () => {
            while (cursor < items.length) {
              const idx = cursor++;
              const it = items[idx] || {};
              results[idx] = await hubApi.call(it.tool, it.args || {});
            }
          };
          await Promise.all(Array.from({ length: Math.min(conc, items.length) }, () => worker()));
          return results;
        },
        mcp: async (serverId, toolName, args = {}) => {
          return await hubApi.call("mcp_hub", {
            action: "call",
            server: String(serverId || ""),
            tool: String(toolName || ""),
            arguments: args && typeof args === "object" ? args : {}
          });
        }
      });

      const safeConsole = Object.freeze({
        log: pushLog,
        info: pushLog,
        warn: pushLog,
        error: pushLog
      });

      const sandbox = Object.assign(Object.create(null), {
        hub: hubApi,
        console: safeConsole,
        JSON, Math, Date, RegExp, Array, Object, Map, Set, URL, URLSearchParams,
        Promise, Number, String, Boolean, Error, TypeError, RangeError,
        parseInt, parseFloat, isNaN, isFinite, encodeURIComponent, decodeURIComponent
      });
      const vmCtx = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });

      let timer = null;
      try {
        const script = new vm.Script(`(async (hub, console) => {\n${code}\n})`, { filename: "code_mode.js" });
        const fn = script.runInContext(vmCtx, { timeout: Math.min(5000, timeoutMs) });
        const runPromise = Promise.resolve().then(() => fn(hubApi, safeConsole));
        const timeoutPromise = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`code_mode timed out after ${timeoutSec}s`)), timeoutMs);
          if (typeof timer.unref === "function") timer.unref();
        });
        const result = await Promise.race([runPromise, timeoutPromise]);
        const payload = {
          ok: true,
          elapsedMs: Date.now() - t0,
          toolCallsCount: callsMade,
          toolTrace: toolTrace.slice(0, 50),
          ...(logs.length ? { logs } : {}),
          result: result === undefined ? null : result
        };
        let serialized = redact(JSON.stringify(payload, null, 2));
        if (serialized.length > maxOutputChars) {
          serialized = `${serialized.slice(0, maxOutputChars)}\n...[truncated at ${maxOutputChars} chars]`;
        }
        return { content: [{ type: "text", text: serialized }] };
      } catch (err) {
        const payload = {
          ok: false,
          error: redact(String(err?.message || err)),
          elapsedMs: Date.now() - t0,
          toolCallsCount: callsMade,
          toolTrace: toolTrace.slice(0, 50),
          ...(logs.length ? { logs } : {})
        };
        return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }], isError: true };
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  );

  // 2. Structural AST Search & Safe Refactor (ast-grep)
  server.tool(
    "ast_grep",
    "Structural AST code search & syntax-aware rewrite via ast-grep (13 languages, metavariables $VAR/$$$ARGS, ignores comments/strings; rewrite defaults dryRun=true with atomic checkpoint backup).",
    AST_GREP_SCHEMA,
    async ({ action, rootDir, language, pattern, replacement, dryRun, maxResults, maxFiles }) => {
      audit("ast_grep", { action, rootDir, language, dryRun, pattern: pattern.slice(0, 80) });
      try {
        if (action === "rewrite" && (replacement === undefined || replacement === null)) {
          return { content: [{ type: "text", text: "[ast_grep] 'replacement' is required for action='rewrite'." }], isError: true };
        }
        const files = collectAstCandidateFiles(rootDir, language, maxFiles, { resolvePathSafe, isSensitivePathSafe });
        if (files.length === 0) {
          return { content: [{ type: "text", text: JSON.stringify({ ok: true, action, language, filesScanned: 0, matches: [], message: "No matching source files found." }, null, 2) }] };
        }

        const cfg = getConfig() || {};
        const pyRes = await runStructuredPython({
          script: PY_AST_GREP_SCRIPT,
          payload: { action, language, pattern, replacement: replacement ?? "", dryRun, maxResults, files },
          runWarmPython,
          execFileAsync,
          pythonPath: cfg.pythonPath || "",
          cwd: DEFAULT_CWD,
          timeoutMs: 30_000,
          maxOutputChars: 8 * 1024 * 1024
        });
        if (!pyRes.ok || !pyRes.data?.ok) {
          return { content: [{ type: "text", text: `[ast_grep error] ${redact(pyRes.data?.error || pyRes.error || "Unknown AST error")}` }], isError: true };
        }

        const data = pyRes.data;
        if (action === "rewrite" && !dryRun && Array.isArray(data.rewrites) && data.rewrites.length > 0) {
          fs.mkdirSync(backupDir, { recursive: true });
          const cpFiles = [];
          const written = [];
          const stamp = `${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
          for (let i = 0; i < data.rewrites.length; i++) {
            const rw = data.rewrites[i];
            if (typeof rw.newContent !== "string") continue;
            const safePath = resolvePathSafe(rw.file);
            const origBuf = fs.readFileSync(safePath);
            let origMode = null;
            try { origMode = fs.statSync(safePath).mode & 0o777; } catch {}
            const sha256 = crypto.createHash("sha256").update(origBuf).digest("hex");
            const bakName = `${path.basename(safePath)}.ast_${stamp}_${i}.bak`;
            const bakPath = path.join(backupDir, bakName);
            fs.writeFileSync(bakPath, origBuf, { mode: 0o600 });
            fs.writeFileSync(`${bakPath}.json`, JSON.stringify({
              originalPath: safePath,
              ...(origMode !== null ? { originalMode: origMode } : {}),
              savedAt: new Date().toISOString(),
              bytes: origBuf.length,
              sha256
            }), { encoding: "utf8", mode: 0o600 });
            const tmpPath = `${safePath}.ast_tmp_${stamp}_${i}`;
            fs.writeFileSync(tmpPath, rw.newContent, "utf8");
            fs.renameSync(tmpPath, safePath);
            cpFiles.push({ filePath: safePath, backupPath: bakPath, sha256Before: sha256 });
            written.push({ file: safePath, replacementsCount: rw.replacementsCount, previews: rw.previews });
          }
          let checkpointId = null;
          if (cpFiles.length > 0 && checkpointStore?.recordCheckpoint) {
            const cp = checkpointStore.recordCheckpoint({ tool: "ast_grep", files: cpFiles });
            checkpointId = cp?.id || null;
          }
          const summary = {
            ok: true,
            action: "rewrite",
            dryRun: false,
            language,
            filesScanned: data.filesScanned,
            filesChanged: written.length,
            totalReplacements: data.totalReplacements,
            checkpointId,
            warmHit: pyRes.warmHit,
            rewrites: written
          };
          return { content: [{ type: "text", text: redact(JSON.stringify(summary, null, 2)) }] };
        }

        const out = { ...data, warmHit: pyRes.warmHit };
        let text = redact(JSON.stringify(out, null, 2));
        if (text.length > 28000) text = `${text.slice(0, 28000)}\n...[truncated at 28000 chars]`;
        return { content: [{ type: "text", text }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[ast_grep error] ${redact(String(err?.message || err))}` }], isError: true };
      }
    }
  );

  // 3. Universal Document-to-Markdown Reader (MarkItDown + Scanned-PDF WinRT OCR Fallback)
  server.tool(
    "read_document",
    "Convert local PDF (with automatic WinRT OCR fallback for scanned PDFs), DOCX, XLSX, PPTX, HTML, EPUB, CSV, XML, or ZIP into clean paginated Markdown (read-only, allowedRoots enforced).",
    READ_DOCUMENT_SCHEMA,
    async ({ filePath, offsetChars, maxChars, ocrFallback, maxOcrPages }) => {
      audit("read_document", { filePath, offsetChars, maxChars, ocrFallback, maxOcrPages });
      try {
        const resolved = resolvePathSafe(filePath);
        if (!fs.existsSync(resolved)) {
          return { content: [{ type: "text", text: `[read_document] File not found: ${resolved}` }], isError: true };
        }
        const st = fs.statSync(resolved);
        if (!st.isFile()) {
          return { content: [{ type: "text", text: `[read_document] Path is not a regular file: ${resolved}` }], isError: true };
        }
        if (st.size > 50 * 1024 * 1024) {
          return { content: [{ type: "text", text: `[read_document] File exceeds 50MB size limit (${(st.size / (1024 * 1024)).toFixed(1)}MB).` }], isError: true };
        }

        const cfg = getConfig() || {};
        const pyRes = await runStructuredPython({
          script: PY_READ_DOCUMENT_SCRIPT,
          payload: { filePath: resolved, offsetChars, maxChars },
          runWarmPython,
          execFileAsync,
          pythonPath: cfg.pythonPath || "",
          cwd: DEFAULT_CWD,
          timeoutMs: 30_000,
          maxOutputChars: 512 * 1024
        });
        if (!pyRes.ok || !pyRes.data?.ok) {
          return { content: [{ type: "text", text: `[read_document error] ${redact(pyRes.data?.error || pyRes.error || "Conversion failed")}` }], isError: true };
        }
        const d = pyRes.data;
        const isPdf = path.extname(resolved).toLowerCase() === ".pdf";
        const extractedCompactLen = String(d.markdown || "").replace(/\s+/g, "").length;

        if (isPdf && ocrFallback !== false && offsetChars === 0 && extractedCompactLen < 40 && typeof runWin32WorkerAction === "function") {
          const outDir = TMP_CAPTURES_DIR || path.join(DATA_DIR || os.tmpdir(), "tmp_captures");
          const prefix = `pdf_ocr_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`;
          const renderedPaths = [];
          try {
            recordCallProgress?.("检测到扫描件 PDF，正在渲染页面用于 WinRT OCR...");
            const rendRes = await runStructuredPython({
              script: PY_PDF_RENDER_SCRIPT,
              payload: { filePath: resolved, outDir, prefix, maxPages: maxOcrPages },
              runWarmPython,
              execFileAsync,
              pythonPath: cfg.pythonPath || "",
              cwd: DEFAULT_CWD,
              timeoutMs: 30_000,
              maxOutputChars: 128 * 1024
            });
            if (rendRes.ok && rendRes.data?.ok && Array.isArray(rendRes.data.rendered) && rendRes.data.rendered.length > 0) {
              const pageMd = [];
              for (const item of rendRes.data.rendered) {
                renderedPaths.push(item.path);
                recordCallProgress?.(`OCR 识别 PDF 第 ${item.page}/${rendRes.data.rendered.length} 页...`);
                const ocrRes = await runWin32WorkerAction({ Action: "ocr", ImagePath: item.path, NoCache: true }, 15000);
                const lines = Array.isArray(ocrRes?.lines)
                  ? ocrRes.lines.map((l) => String(l?.text ?? l?.Text ?? l ?? "").trim()).filter(Boolean)
                  : (typeof ocrRes?.text === "string" ? [ocrRes.text.trim()].filter(Boolean) : []);
                pageMd.push(`## Page ${item.page} (WinRT OCR)\n${lines.length ? lines.join("\n") : "(no text detected)"}`);
              }
              const combined = pageMd.join("\n\n");
              const chunk = combined.slice(0, maxChars);
              const hasMore = combined.length > chunk.length;
              const header = [
                `Document: ${resolved} (${(st.size / 1024).toFixed(1)} KB)`,
                `Engine: WinRT OCR fallback (${rendRes.data.rendered.length}/${rendRes.data.totalPages} pages)`,
                `Chars: 0-${chunk.length}/${combined.length}${hasMore ? ` (truncated at ${maxChars} chars)` : ""}`
              ].join("\n");
              return { content: [{ type: "text", text: `${header}\n\n${redact(chunk)}` }] };
            }
          } catch {}
          finally {
            for (const p of renderedPaths) {
              try { fs.rmSync(p, { force: true }); } catch {}
            }
          }
        }

        const header = [
          `Document: ${resolved} (${(st.size / 1024).toFixed(1)} KB)`,
          `Chars: ${d.offsetChars}-${d.offsetChars + d.returnedChars}/${d.totalChars}${d.hasMore ? ` (more available; next offsetChars=${d.nextOffsetChars})` : ""}`,
          ...(d.title ? [`Title: ${d.title}`] : [])
        ].join("\n");
        const safeMd = redact(d.markdown || "");
        return { content: [{ type: "text", text: `${header}\n\n${safeMd}` }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[read_document error] ${redact(String(err?.message || err))}` }], isError: true };
      }
    }
  );

  // 4. Zero-Setup Read-Only DuckDB SQL Analytics over Local Files
  server.tool(
    "data_query",
    "Run fast read-only DuckDB SQL analytics (GROUP BY, JOIN, P95, SUMMARIZE) directly over local CSV/TSV/JSONL/JSON/Parquet/SQLite files with strict allowedRoots & external-access sandbox lock.",
    DATA_QUERY_SCHEMA,
    async ({ sql, filePath, files, maxRows, format }) => {
      audit("data_query", { filePath: filePath || null, fileCount: files ? Object.keys(files).length : 0, maxRows, format, sql: sql.slice(0, 120) });
      try {
        assertReadOnlySingleSql(sql);
        const bindings = [];
        const seenAliases = new Set();
        const addBinding = (alias, rawPath) => {
          if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/.test(alias)) {
            throw new Error(`Invalid SQL table alias "${alias}". Use letters, digits, and underscores only.`);
          }
          const key = alias.toLowerCase();
          if (seenAliases.has(key)) throw new Error(`Duplicate table alias: "${alias}"`);
          seenAliases.add(key);
          const resolved = resolvePathSafe(rawPath);
          if (!fs.existsSync(resolved)) throw new Error(`Data file not found: ${resolved}`);
          const st = fs.statSync(resolved);
          if (!st.isFile()) throw new Error(`Data path is not a regular file: ${resolved}`);
          if (st.size > 512 * 1024 * 1024) throw new Error(`Data file exceeds 512MB limit: ${resolved}`);
          bindings.push({ alias, path: resolved });
        };

        if (filePath) addBinding("data", filePath);
        if (files && typeof files === "object") {
          for (const [alias, fp] of Object.entries(files)) {
            addBinding(alias, fp);
          }
        }

        const cfg = getConfig() || {};
        const pyRes = await runStructuredPython({
          script: PY_DATA_QUERY_SCRIPT,
          payload: { sql, bindings, maxRows, format },
          runWarmPython,
          execFileAsync,
          pythonPath: cfg.pythonPath || "",
          cwd: DEFAULT_CWD,
          timeoutMs: 30_000,
          maxOutputChars: 512 * 1024
        });
        if (!pyRes.ok || !pyRes.data?.ok) {
          return { content: [{ type: "text", text: `[data_query error] ${redact(pyRes.data?.error || pyRes.error || "Query failed")}` }], isError: true };
        }
        const d = pyRes.data;
        if (format === "json") {
          let txt = redact(JSON.stringify({ ...d, warmHit: pyRes.warmHit }, null, 2));
          if (txt.length > 24000) txt = `${txt.slice(0, 24000)}\n...[truncated at 24000 chars]`;
          return { content: [{ type: "text", text: txt }] };
        }
        const meta = `Tables: ${d.tables?.length ? d.tables.join(", ") : "(none)"} | Rows: ${d.rowCount}${d.truncated ? ` (truncated at ${maxRows})` : ""} | ${pyRes.durationMs}ms`;
        let md = redact(`${meta}\n\n${d.markdown || "(0 rows)"}`);
        if (md.length > 24000) md = `${md.slice(0, 24000)}\n...[truncated at 24000 chars]`;
        return { content: [{ type: "text", text: md }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[data_query error] ${redact(String(err?.message || err))}` }], isError: true };
      }
    }
  );

  // 5. Codebase Call Graph & Impact Analysis (ast-grep-py + incremental cache)
  server.tool(
    "code_graph",
    "Build/query an incremental AST call graph (overview, callers, callees, impact) across JS/TS/Python/Go/Rust/C#/Java to map upstream callers and affected files in 1 call.",
    CODE_GRAPH_SCHEMA,
    async ({ action, rootDir, symbol, depth, maxFiles }) => {
      audit("code_graph", { action, rootDir, symbol: symbol || null, depth });
      try {
        const { resolvedRoot, files } = collectCodeGraphFiles(rootDir, maxFiles, { resolvePathSafe, isSensitivePathSafe });
        if (files.length === 0) {
          return { content: [{ type: "text", text: JSON.stringify({ ok: true, action, filesIndexed: 0, message: "No supported source files found." }, null, 2) }] };
        }
        recordCallProgress?.(`code_graph(${action}): 扫描 ${files.length} 个源码文件...`);
        const hash = crypto.createHash("sha1").update(resolvedRoot.toLowerCase()).digest("hex").slice(0, 12);
        const cachePath = path.join(DATA_DIR || path.dirname(TRASH_DIR || process.cwd()), `code-graph-${hash}.json`);
        const cfg = getConfig() || {};
        const pyRes = await runStructuredPython({
          script: PY_CODE_GRAPH_SCRIPT,
          payload: { cachePath, action, symbol: symbol || "", depth, files },
          runWarmPython,
          execFileAsync,
          pythonPath: cfg.pythonPath || "",
          cwd: DEFAULT_CWD,
          timeoutMs: 30_000,
          maxOutputChars: 2 * 1024 * 1024
        });
        if (!pyRes.ok || !pyRes.data?.ok) {
          return { content: [{ type: "text", text: `[code_graph error] ${redact(pyRes.data?.error || pyRes.error || "Graph query failed")}` }], isError: true };
        }
        let text = redact(JSON.stringify({ ...pyRes.data, warmHit: pyRes.warmHit, elapsedMs: pyRes.durationMs }, null, 2));
        if (text.length > 26000) text = `${text.slice(0, 26000)}\n...[truncated at 26000 chars]`;
        return { content: [{ type: "text", text }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[code_graph error] ${redact(String(err?.message || err))}` }], isError: true };
      }
    }
  );

  // 6. Local/Public HTTP Fetch & Clean HTML-to-Markdown Converter
  server.tool(
    "web_fetch",
    "Fetch localhost/LAN APIs (bypasses proxy) or public web pages, converting HTML into clean compact Markdown with Secret Shield redaction (GET/HEAD read-only; POST/PUT/PATCH/DELETE guarded).",
    WEB_FETCH_SCHEMA,
    async ({ url, method, headers, body, extractMarkdown, timeoutSec, maxChars }) => {
      const m = String(method || "GET").toUpperCase();
      const safeHeaderNames = headers && typeof headers === "object" ? Object.keys(headers) : [];
      audit("web_fetch", { method: m, url: String(url || "").slice(0, 160), headerNames: safeHeaderNames });
      try {
        let parsed;
        try { parsed = new URL(String(url || "").trim()); } catch {
          return { content: [{ type: "text", text: `[web_fetch] Invalid URL: ${url}` }], isError: true };
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          return { content: [{ type: "text", text: `[web_fetch] Only http:// and https:// URLs are allowed (got ${parsed.protocol}).` }], isError: true };
        }
        const hostLow = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
        if (hostLow === "169.254.169.254" || hostLow === "metadata.google.internal" || hostLow === "metadata.goog") {
          return { content: [{ type: "text", text: `[web_fetch] Blocked cloud metadata endpoint: ${hostLow}` }], isError: true };
        }

        const reqHeaders = {};
        if (headers && typeof headers === "object") {
          for (const [k, v] of Object.entries(headers)) {
            if (!/[\r\n]/.test(k) && !/[\r\n]/.test(String(v ?? ""))) {
              reqHeaders[k] = String(v ?? "");
            }
          }
        }
        let bodyBuf = null;
        if (body !== undefined && body !== null && m !== "GET" && m !== "HEAD") {
          if (typeof body === "string") {
            bodyBuf = Buffer.from(body, "utf8");
          } else {
            bodyBuf = Buffer.from(JSON.stringify(body), "utf8");
            if (!Object.keys(reqHeaders).some((k) => k.toLowerCase() === "content-type")) {
              reqHeaders["Content-Type"] = "application/json";
            }
          }
          reqHeaders["Content-Length"] = String(bodyBuf.byteLength);
        }

        const t0 = Date.now();
        const timeoutMs = timeoutSec * 1000;
        const MAX_BODY_BYTES = 4 * 1024 * 1024;
        let resp;
        if (isLoopbackHost(parsed.hostname)) {
          resp = await fetchDirectLoopback(parsed, { method: m, headers: reqHeaders, bodyBuf, timeoutMs, maxBytes: MAX_BODY_BYTES });
        } else {
          const r = await fetch(parsed.href, {
            method: m,
            headers: reqHeaders,
            ...(bodyBuf ? { body: bodyBuf } : {}),
            signal: AbortSignal.timeout(timeoutMs)
          });
          const buf = Buffer.from(await r.arrayBuffer());
          const capped = buf.byteLength > MAX_BODY_BYTES;
          const sliced = capped ? buf.subarray(0, MAX_BODY_BYTES) : buf;
          resp = {
            status: r.status,
            statusText: r.statusText,
            contentType: r.headers.get("content-type") || "",
            text: sliced.toString("utf8"),
            bodyBytes: buf.byteLength,
            capped
          };
        }
        const elapsedMs = Date.now() - t0;
        let contentOut = resp.text;
        const isHtml = /text\/html|application\/xhtml/i.test(resp.contentType);
        if (extractMarkdown && isHtml) {
          contentOut = htmlToMarkdownClean(contentOut);
        }
        contentOut = redact(contentOut);
        const truncated = resp.capped || contentOut.length > maxChars;
        if (contentOut.length > maxChars) {
          contentOut = `${contentOut.slice(0, maxChars)}\n...[truncated at ${maxChars} chars]`;
        }
        const headerLine = `HTTP ${resp.status} ${resp.statusText} | ${m} ${parsed.origin}${parsed.pathname} | ${elapsedMs}ms | ${resp.bodyBytes}B${isHtml && extractMarkdown ? " (Markdown)" : ""}`;
        return {
          content: [{ type: "text", text: `${headerLine}\n\n${contentOut}` }],
          ...(resp.status >= 400 ? { isError: true } : {})
        };
      } catch (err) {
        return { content: [{ type: "text", text: `[web_fetch error] ${redact(String(err?.message || err))}` }], isError: true };
      }
    }
  );

  // 7. Local Markdown/Docs BM25 Search (Node 24 built-in node:sqlite FTS5)
  server.tool(
    "doc_search",
    "Fast incremental BM25 search across local .md/.txt/.rst documentation using Node 24 built-in SQLite FTS5 (heading-aware chunks, English + Chinese support, zero GPU/daemon).",
    DOC_SEARCH_SCHEMA,
    async ({ rootDir, query, limit, maxFiles }) => {
      audit("doc_search", { rootDir, query: query.slice(0, 80), limit });
      try {
        const res = searchLocalDocs({
          rootDir,
          query,
          dataDir: DATA_DIR || path.dirname(TRASH_DIR || process.cwd()),
          limit,
          maxFiles,
          resolvePathSafe,
          isSensitivePathSafe,
          redactText: redact
        });
        return { content: [{ type: "text", text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        return { content: [{ type: "text", text: `[doc_search error] ${redact(String(err?.message || err))}` }], isError: true };
      }
    }
  );
}
