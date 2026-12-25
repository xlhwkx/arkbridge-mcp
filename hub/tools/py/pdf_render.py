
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
