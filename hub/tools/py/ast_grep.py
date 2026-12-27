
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
    out = re.sub(r"\$\$\$([A-Z_][A-Z0-9_]*)", sub_multi, repl)
    def sub_single(m):
        name = m.group(1)
        hit = node.get_match(name)
        return hit.text() if hit is not None else m.group(0)
    return re.sub(r"\$([A-Z_][A-Z0-9_]*)", sub_single, out)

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
