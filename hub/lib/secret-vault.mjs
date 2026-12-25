import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

// Zero-Knowledge AES-256-GCM Credential Vault & Domain-Locked API Proxy (v6.2.0)
// Stores API secrets encrypted at rest in `<DATA_DIR>/secret-vault.enc.json` bound to strict
// domain allowlists (`allowedDomains`). Raw secrets are never returned to LLM callers, never
// followed across cross-origin redirects, and scrubbed from upstream echo responses.

const VALID_ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const VALID_DOMAIN_RULE_RE = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const LOCALHOST_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function isLoopbackHostname(hostname) {
  const h = String(hostname || "").trim().toLowerCase();
  if (LOCALHOST_HOSTS.has(h)) return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  return false;
}

export function isPrivateOrMetadataHostname(hostname) {
  const h = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (isLoopbackHostname(h)) return true;
  if (h === "0.0.0.0" || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(h)) return true; // Cloud metadata IMDS
  const m172 = h.match(/^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  if (/^(?:fc|fd|fe80:)/i.test(h)) return true;
  return false;
}

export function normalizeAllowedDomains(domains, { allowLocalhost = false } = {}) {
  if (!Array.isArray(domains) || domains.length === 0) {
    throw new Error("allowedDomains must be a non-empty array of exact hostnames or *.subdomain.tld patterns.");
  }
  const normalized = [];
  for (const raw of domains) {
    const rule = String(raw || "").trim().toLowerCase();
    if (!rule || rule === "*" || rule === "*.*") {
      throw new Error(`Wildcard domain "${raw}" is forbidden; bind credentials to explicit hostnames.`);
    }
    if (allowLocalhost && isLoopbackHostname(rule)) {
      if (!normalized.includes(rule)) normalized.push(rule);
      continue;
    }
    if (!VALID_DOMAIN_RULE_RE.test(rule)) {
      throw new Error(`Invalid domain rule "${raw}". Expected e.g. "api.github.com" or "*.supabase.co".`);
    }
    if (rule.startsWith("*.")) {
      const suffix = rule.slice(2);
      if (!suffix.includes(".")) {
        throw new Error(`Top-level wildcard "${raw}" is too broad; specify at least a second-level domain.`);
      }
    }
    if (!normalized.includes(rule)) normalized.push(rule);
  }
  return normalized;
}

export function isDomainAllowed(hostname, allowedDomains = []) {
  const host = String(hostname || "").trim().toLowerCase();
  if (!host || !Array.isArray(allowedDomains)) return false;
  for (const rawRule of allowedDomains) {
    const rule = String(rawRule || "").trim().toLowerCase();
    if (!rule) continue;
    if (rule.startsWith("*.")) {
      const base = rule.slice(2);
      if (host.length > base.length + 1 && host.endsWith(`.${base}`)) return true;
    } else if (host === rule) {
      return true;
    }
  }
  return false;
}

export function createSecretVault({ dataDir }) {
  if (!dataDir) throw new Error("createSecretVault requires dataDir");
  const vaultPath = path.join(dataDir, "secret-vault.enc.json");
  const keyPath = path.join(dataDir, ".vault-master.key");

  function getOrCreateMasterKey() {
    fs.mkdirSync(dataDir, { recursive: true });
    if (fs.existsSync(keyPath)) {
      const buf = Buffer.from(fs.readFileSync(keyPath, "utf8").trim(), "hex");
      if (buf.length === 32) return buf;
    }
    const fresh = crypto.randomBytes(32);
    fs.writeFileSync(keyPath, fresh.toString("hex"), { encoding: "utf8", mode: 0o600 });
    return fresh;
  }

  function readStore() {
    if (!fs.existsSync(vaultPath)) return { version: 1, entries: {} };
    try {
      const parsed = JSON.parse(fs.readFileSync(vaultPath, "utf8"));
      if (parsed && typeof parsed.entries === "object" && !Array.isArray(parsed.entries)) {
        return parsed;
      }
    } catch {}
    return { version: 1, entries: {} };
  }

  function writeStoreAtomic(store) {
    fs.mkdirSync(dataDir, { recursive: true });
    const tmp = `${vaultPath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, vaultPath);
  }

  function encryptSecret(plaintext) {
    const master = getOrCreateMasterKey();
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    const key = crypto.scryptSync(master, salt, 32);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const enc = Buffer.concat([cipher.update(String(plaintext), "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      salt: salt.toString("base64"),
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ciphertext: enc.toString("base64")
    };
  }

  function decryptSecret(envelope) {
    const master = getOrCreateMasterKey();
    const salt = Buffer.from(envelope.salt, "base64");
    const iv = Buffer.from(envelope.iv, "base64");
    const tag = Buffer.from(envelope.tag, "base64");
    const ciphertext = Buffer.from(envelope.ciphertext, "base64");
    const key = crypto.scryptSync(master, salt, 32);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  }

  function computeReceiptHmac(payloadStr) {
    const master = getOrCreateMasterKey();
    const receiptKey = crypto.createHmac("sha256", master).update("vault-receipt-v1").digest();
    return crypto.createHmac("sha256", receiptKey).update(payloadStr).digest("hex");
  }

  function sanitizeMeta(alias, entry) {
    return {
      alias,
      authScheme: entry.authScheme || "bearer",
      headerName: entry.headerName || "Authorization",
      queryParam: entry.queryParam || null,
      allowedDomains: [...(entry.allowedDomains || [])],
      allowLocalhost: Boolean(entry.allowLocalhost),
      description: entry.description || "",
      secretLength: Number(entry.secretLength) || 0,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt
    };
  }

  function listEntries() {
    const store = readStore();
    return Object.entries(store.entries).map(([alias, entry]) => sanitizeMeta(alias, entry));
  }

  function setSecret({
    alias,
    secret,
    fromEnv,
    authScheme = "bearer",
    headerName = "Authorization",
    queryParam = "",
    allowedDomains = [],
    allowLocalhost = false,
    description = ""
  } = {}) {
    const cleanAlias = String(alias || "").trim();
    if (!VALID_ALIAS_RE.test(cleanAlias)) {
      throw new Error(`Invalid vault alias "${alias}". Use 1-64 alphanumeric/._- chars.`);
    }
    let rawSecret = typeof secret === "string" ? secret : "";
    if (!rawSecret && fromEnv) {
      const envKey = String(fromEnv).trim();
      rawSecret = String(process.env[envKey] || "");
      if (!rawSecret) throw new Error(`Environment variable "${envKey}" is empty or unset.`);
    }
    if (!rawSecret || !rawSecret.trim()) {
      throw new Error("Secret value is required (pass `secret` or `fromEnv`).");
    }
    const scheme = String(authScheme || "bearer").trim().toLowerCase();
    if (!["bearer", "basic", "header", "query"].includes(scheme)) {
      throw new Error(`Unsupported authScheme "${authScheme}". Expected bearer, basic, header, or query.`);
    }
    if (scheme === "query" && !String(queryParam || "").trim()) {
      throw new Error('queryParam is required when authScheme="query".');
    }
    const domains = normalizeAllowedDomains(allowedDomains, { allowLocalhost: Boolean(allowLocalhost) });
    const store = readStore();
    const now = new Date().toISOString();
    const prev = store.entries[cleanAlias];
    const entry = {
      authScheme: scheme,
      headerName: String(headerName || "Authorization").trim() || "Authorization",
      queryParam: String(queryParam || "").trim(),
      allowedDomains: domains,
      allowLocalhost: Boolean(allowLocalhost),
      description: String(description || "").trim().slice(0, 240),
      secretLength: rawSecret.length,
      envelope: encryptSecret(rawSecret),
      createdAt: prev?.createdAt || now,
      updatedAt: now
    };
    store.entries[cleanAlias] = entry;
    writeStoreAtomic(store);
    return { ok: true, entry: sanitizeMeta(cleanAlias, entry) };
  }

  function deleteSecret(alias) {
    const cleanAlias = String(alias || "").trim();
    const store = readStore();
    if (!Object.prototype.hasOwnProperty.call(store.entries, cleanAlias)) {
      return { ok: false, deleted: false, alias: cleanAlias, reason: "not_found" };
    }
    delete store.entries[cleanAlias];
    writeStoreAtomic(store);
    return { ok: true, deleted: true, alias: cleanAlias };
  }

  function verifyDomain(alias, targetUrl) {
    const cleanAlias = String(alias || "").trim();
    const store = readStore();
    const entry = store.entries[cleanAlias];
    if (!entry) return { ok: false, allowed: false, reason: "alias_not_found" };
    let u;
    try { u = new URL(String(targetUrl || "")); } catch {
      return { ok: false, allowed: false, reason: "invalid_url" };
    }
    const host = u.hostname.toLowerCase();
    const isLocal = isLoopbackHostname(host);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && isLocal && entry.allowLocalhost)) {
      return { ok: true, allowed: false, hostname: host, reason: "https_required" };
    }
    if (isPrivateOrMetadataHostname(host) && !(isLocal && entry.allowLocalhost)) {
      return { ok: true, allowed: false, hostname: host, reason: "private_network_blocked" };
    }
    const allowed = isDomainAllowed(host, entry.allowedDomains);
    return {
      ok: true,
      allowed,
      hostname: host,
      allowedDomains: entry.allowedDomains,
      reason: allowed ? "domain_matched" : "domain_not_in_allowlist"
    };
  }

  function scrubSecretLeak(text, rawSecret, alias, redactText) {
    let out = String(text ?? "");
    if (rawSecret && rawSecret.length >= 4) {
      const variants = [
        rawSecret,
        encodeURIComponent(rawSecret),
        Buffer.from(rawSecret, "utf8").toString("base64")
      ];
      for (const v of variants) {
        if (v && v.length >= 4 && out.includes(v)) {
          out = out.split(v).join(`[VAULT_REDACTED:${alias}]`);
        }
      }
    }
    return typeof redactText === "function" ? redactText(out) : out;
  }

  async function proxyRequest({
    alias,
    url,
    method = "GET",
    headers = {},
    body = undefined,
    timeoutMs = 20000,
    maxResponseChars = 32000,
    redactText = null,
    fetchImpl = globalThis.fetch
  } = {}) {
    const cleanAlias = String(alias || "").trim();
    const store = readStore();
    const entry = store.entries[cleanAlias];
    if (!entry) throw new Error(`Vault alias "${cleanAlias}" not found.`);

    const check = verifyDomain(cleanAlias, url);
    if (!check.allowed) {
      throw new Error(`Vault domain guard blocked request to "${check.hostname || url}" (${check.reason}). Allowed: [${entry.allowedDomains.join(", ")}]`);
    }

    const secretVal = decryptSecret(entry.envelope);
    const targetUrl = new URL(String(url));
    const outHeaders = {};
    for (const [k, v] of Object.entries(headers || {})) {
      if (v !== undefined && v !== null) outHeaders[String(k)] = String(v);
    }

    if (entry.authScheme === "bearer") {
      outHeaders[entry.headerName || "Authorization"] = `Bearer ${secretVal}`;
    } else if (entry.authScheme === "basic") {
      const b64 = secretVal.includes(":") ? Buffer.from(secretVal, "utf8").toString("base64") : secretVal;
      outHeaders[entry.headerName || "Authorization"] = `Basic ${b64}`;
    } else if (entry.authScheme === "header") {
      outHeaders[entry.headerName || "X-API-Key"] = secretVal;
    } else if (entry.authScheme === "query") {
      targetUrl.searchParams.set(entry.queryParam, secretVal);
    }

    const upperMethod = String(method || "GET").trim().toUpperCase();
    const reqInit = {
      method: upperMethod,
      headers: outHeaders,
      redirect: "manual",
      signal: AbortSignal.timeout(Math.min(Math.max(Number(timeoutMs) || 20000, 1000), 60000))
    };
    if (body !== undefined && body !== null && !["GET", "HEAD"].includes(upperMethod)) {
      reqInit.body = typeof body === "string" ? body : JSON.stringify(body);
      const hasCt = Object.keys(outHeaders).some((h) => h.toLowerCase() === "content-type");
      if (!hasCt) {
        if (typeof body === "object") {
          outHeaders["Content-Type"] = "application/json";
        } else if (typeof body === "string" && /^[\[{]/.test(body.trim())) {
          try { JSON.parse(body); outHeaders["Content-Type"] = "application/json"; } catch {}
        }
      }
    }

    const t0 = Date.now();
    const res = await fetchImpl(targetUrl.toString(), reqInit);
    const durationMs = Date.now() - t0;
    const rawBody = await res.text();
    const safeBodyFull = scrubSecretLeak(rawBody, secretVal, cleanAlias, redactText);
    const truncated = safeBodyFull.length > maxResponseChars;
    const safeBody = truncated ? safeBodyFull.slice(0, maxResponseChars) : safeBodyFull;

    const ts = new Date().toISOString();
    const bodyHash = crypto.createHash("sha256").update(safeBodyFull, "utf8").digest("hex");
    const receiptPayload = `${cleanAlias}|${upperMethod}|${targetUrl.origin}${targetUrl.pathname}|${res.status}|${ts}|${bodyHash}`;
    const receiptHmac = computeReceiptHmac(receiptPayload);

    let parsedJson = undefined;
    const ct = String(res.headers.get("content-type") || "").toLowerCase();
    if (!truncated && (ct.includes("application/json") || safeBody.trim().startsWith("{") || safeBody.trim().startsWith("["))) {
      try { parsedJson = JSON.parse(safeBody); } catch {}
    }

    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      statusText: res.statusText,
      redirectBlocked: res.status >= 300 && res.status < 400,
      locationHeader: res.status >= 300 && res.status < 400
        ? scrubSecretLeak(res.headers.get("location") || "", secretVal, cleanAlias, redactText)
        : undefined,
      durationMs,
      truncated,
      data: parsedJson !== undefined ? parsedJson : safeBody,
      receipt: {
        alias: cleanAlias,
        method: upperMethod,
        target: `${targetUrl.origin}${targetUrl.pathname}`,
        timestamp: ts,
        responseSha256: bodyHash,
        hmacSha256: receiptHmac
      }
    };
  }

  return {
    vaultPath,
    listEntries,
    setSecret,
    deleteSecret,
    verifyDomain,
    proxyRequest
  };
}
