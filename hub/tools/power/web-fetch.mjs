import { WEB_FETCH_SCHEMA, fetchDirectLoopback, htmlToMarkdownClean, isLoopbackHost } from "./helpers.mjs";

export function registerWebFetchTool(server, { audit, redact }) {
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
}
