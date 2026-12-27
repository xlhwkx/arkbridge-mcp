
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
    "python": ["def $NAME($$$A):\n    $$$B", "async def $NAME($$$A):\n    $$$B", "class $NAME($$$A):\n    $$$B", "class $NAME:\n    $$$B"],
    "go": ["func $NAME($$$A) $$$B", "func ($R) $NAME($$$A) $$$B"],
    "rust": ["fn $NAME($$$A) $$$B"],
    "csharp": ["class $NAME { $$$B }", "$T $NAME($$$A) { $$$B }"],
    "java": ["class $NAME { $$$B }"]
}
CALL_RE = re.compile(r"\b([A-Za-z_][A-Za-z0-9_]{2,})\s*\(")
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
