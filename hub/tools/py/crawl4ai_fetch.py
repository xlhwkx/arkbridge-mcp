import sys, json, base64, asyncio

try:
    from crawl4ai import AsyncWebCrawler, BrowserConfig, CrawlerRunConfig
except ImportError:
    print("__HUB_JSON__:" + json.dumps({
        "ok": False,
        "error": "Python package crawl4ai is not installed. Run: uv pip install crawl4ai && crawl4ai-setup"
    }))
    sys.exit(0)

req = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8"))
url = str(req.get("url") or "").strip()
timeout_ms = max(3000, min(45000, int(req.get("timeoutSec", 20)) * 1000))
max_chars = max(500, min(32000, int(req.get("maxChars", 16000))))

async def run():
    browser_cfg = BrowserConfig(headless=True, verbose=False)
    run_cfg = CrawlerRunConfig(page_timeout=timeout_ms, verbose=False)
    async with AsyncWebCrawler(config=browser_cfg) as crawler:
        res = await crawler.arun(url=url, config=run_cfg)
        if not getattr(res, "success", False):
            return {"ok": False, "error": str(getattr(res, "error_message", "") or "Crawl4AI failed to fetch page.")}
        md_obj = getattr(res, "markdown", None)
        if hasattr(md_obj, "fit_markdown") and md_obj.fit_markdown:
            md_text = str(md_obj.fit_markdown)
        elif hasattr(md_obj, "raw_markdown") and md_obj.raw_markdown:
            md_text = str(md_obj.raw_markdown)
        else:
            md_text = str(md_obj or "")
        return {
            "ok": True,
            "status": int(getattr(res, "status_code", 200) or 200),
            "markdown": md_text[:max_chars],
            "totalChars": len(md_text),
            "truncated": len(md_text) > max_chars
        }

try:
    out = asyncio.run(run())
except Exception as e:
    out = {"ok": False, "error": f"Crawl4AI runtime error: {e}"}

print("__HUB_JSON__:" + json.dumps(out, ensure_ascii=False))
