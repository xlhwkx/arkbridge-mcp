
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
    if hasattr(md_inst, "convert_local"):
        result = md_inst.convert_local(fp)
    else:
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
