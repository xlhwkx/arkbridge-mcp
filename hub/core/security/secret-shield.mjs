// ---- Secret Shield: output & audit sanitizer (100% original regex ruleset) ----

const PLACEHOLDER_RE = /^(?:REPLACE_WITH_|YOUR_|EXAMPLE|DUMMY|TEST_|CHANGEME|PLACEHOLDER|REDACTED|xxxxxx|000000)/i;

const UPPER_ENV_NAME_RE = /^[A-Z][A-Z0-9_]{2,}$/;
const PLAIN_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const TEMPLATE_VAR_RE = /^(?:\$[A-Za-z_][A-Za-z0-9_:]*|\$\{[^}]+\}|\/mcp-\$[A-Za-z_][A-Za-z0-9_]*|<[^>\s]{2,40}>|%[A-Za-z_][A-Za-z0-9_]*%)$/;

function looksLikeRealSecretLiteral(val) {
  if (!val || val.length < 12) return false;
  if (PLACEHOLDER_RE.test(val) || val.includes("[REDACTED:")) return false;
  if (UPPER_ENV_NAME_RE.test(val)) return false;
  if (TEMPLATE_VAR_RE.test(val)) return false;
  if (/[()[\]{}\s]/.test(val)) return false;
  // Require either a digit or high-entropy mixed/symbol content so normal English/camelCase words are never mangled
  if (PLAIN_IDENTIFIER_RE.test(val) && !/\d/.test(val) && val.length < 28) return false;
  return true;
}

const SECRET_RULES = [
  {
    type: "pem_private_key",
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{10,16384}?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => "[REDACTED:pem_private_key]"
  },
  {
    type: "anthropic_key",
    re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
    replace: () => "[REDACTED:anthropic_key]"
  },
  {
    type: "openai_key",
    re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{24,}\b/g,
    replace: () => "[REDACTED:openai_key]"
  },
  {
    type: "google_api_key",
    re: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replace: () => "[REDACTED:google_api_key]"
  },
  {
    type: "github_token",
    re: /\b(?:gh[pousr]_[A-Za-z0-9_]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/g,
    replace: () => "[REDACTED:github_token]"
  },
  {
    type: "npm_token",
    re: /\bnpm_[A-Za-z0-9]{20,}\b/g,
    replace: () => "[REDACTED:npm_token]"
  },
  {
    type: "hub_oauth_token",
    re: /\bgmh_(?:at|rt)_[A-Za-z0-9_-]{24,}\b/g,
    replace: () => "[REDACTED:hub_oauth_token]"
  },
  {
    type: "hub_secret_path",
    re: /\/mcp-(?:[a-z0-9_-]{1,24}-)?[0-9a-f]{24,}\b/gi,
    replace: () => "/mcp-[REDACTED:secret_path]"
  },
  {
    type: "aws_access_key",
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: () => "[REDACTED:aws_access_key]"
  },
  {
    type: "stripe_key",
    re: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{20,}\b/g,
    replace: () => "[REDACTED:stripe_key]"
  },
  {
    type: "slack_token",
    re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    replace: () => "[REDACTED:slack_token]"
  },
  {
    type: "jwt_token",
    re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replace: () => "[REDACTED:jwt_token]"
  },
  {
    type: "bearer_token",
    re: /(\bBearer\s+)([A-Za-z0-9._~+/-]{20,}=*)/gi,
    replace: (_m, prefix, val) => (PLACEHOLDER_RE.test(val) ? `${prefix}${val}` : `${prefix}[REDACTED:bearer_token]`)
  },
  {
    type: "url_password",
    re: /((?:https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/@]{1,64}:)([^@\s/]{4,128})(@)/gi,
    replace: (_m, p1, secret, p3) => (PLACEHOLDER_RE.test(secret) ? `${p1}${secret}${p3}` : `${p1}[REDACTED:url_password]${p3}`)
  },
  {
    type: "kv_quoted_secret",
    re: /((?:^|[\s"'`,{])(?:[A-Z0-9_]*(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|PRIVATE_KEY|CLIENT_SECRET|BEARER_TOKEN|TUNNEL_SECRET|TUNNEL_TOKEN|DB_PASS(?:WORD)?|REDIS_PASS(?:WORD)?|PASSWORD|PASSWD)|bearerToken|secretPath|tunnelSecret|geminiApiKey|visionGeminiApiKey|geminiCliApiKey)["']?\s*[:=]\s*)(["'])([^\s"'()[\]{}]{12,})(\2)/gim,
    replace: (_m, prefix, quote, val) => {
      if (!looksLikeRealSecretLiteral(val)) return `${prefix}${quote}${val}${quote}`;
      return `${prefix}${quote}[REDACTED:secret_value]${quote}`;
    }
  },
  {
    type: "sendgrid_api_key",
    re: /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/g,
    replace: () => "[REDACTED:sendgrid_key]"
  },
  {
    type: "env_line_secret",
    re: /^((?:[^\r\n:]{1,200}:\d+:[ \t]*|\d+:[ \t]*)?[ \t]*(?:export[ \t]+)?(?:[A-Z][A-Z0-9_]*)?(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|PRIVATE_KEY|CLIENT_SECRET|BEARER_TOKEN|TUNNEL_SECRET|TUNNEL_TOKEN|DB_PASS(?:WORD)?|REDIS_PASS(?:WORD)?|PASSWORD|PASSWD)[ \t]*=[ \t]*)([^\s"'#;,()[\]{}]{8,})([ \t]*(?:#.*)?)$/gim,
    replace: (_m, prefix, val, suffix) => {
      // Skip code expressions like os.environ.get / process.env.KEY / plain dotted identifiers (no digits), while still redacting dotted tokens/JWTs
      if (/^[a-zA-Z_$]+(?:\.[a-zA-Z_$]+)+$/.test(val) || !looksLikeRealSecretLiteral(val)) return `${prefix}${val}${suffix}`;
      return `${prefix}[REDACTED:secret_value]${suffix}`;
    }
  },
  {
    type: "yaml_unquoted_secret",
    re: /^((?:[^\r\n:]{1,200}:\d+:[ \t]*|\d+:[ \t]*)?[ \t]*(?:-[ \t]+)?(?:[a-z0-9_.-]*(?:api[_-]?key|secret[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|bearer[_-]?token|tunnel[_-]?secret|tunnel[_-]?token|db[_-]?pass(?:word)?|redis[_-]?pass(?:word)?|password|passwd)|secret|token)[ \t]*:[ \t]+)([^\s"'#;,()[\]{}]{8,})([ \t]*(?:#.*)?)$/gim,
    replace: (_m, prefix, val, suffix) => {
      if (val.includes(".") || val.includes("/") || val.startsWith("${") || !looksLikeRealSecretLiteral(val)) {
        return `${prefix}${val}${suffix}`;
      }
      return `${prefix}[REDACTED:secret_value]${suffix}`;
    }
  }
];

export function redactSecrets(input, { enabled = true } = {}) {
  const str = typeof input === "string" ? input : String(input ?? "");
  if (!enabled || !str) return { text: str, redactedCount: 0, types: [] };

  let out = str;
  let redactedCount = 0;
  const hitTypes = new Set();

  for (const rule of SECRET_RULES) {
    rule.re.lastIndex = 0;
    out = out.replace(rule.re, (...args) => {
      const fullMatch = args[0];
      const replaced = rule.replace(...args);
      if (replaced !== fullMatch) {
        redactedCount += 1;
        hitTypes.add(rule.type);
      }
      return replaced;
    });
  }

  return { text: out, redactedCount, types: [...hitTypes] };
}

export function redactDeep(value, { enabled = true, maxDepth = 8 } = {}, depth = 0) {
  if (!enabled || value === null || value === undefined) {
    return { value, redactedCount: 0, types: [] };
  }
  if (typeof value === "string") {
    const r = redactSecrets(value, { enabled });
    return { value: r.text, redactedCount: r.redactedCount, types: r.types };
  }
  if (depth > maxDepth) {
    // Never bypass secret redaction on deep nesting: redact serialized representation safely
    if (typeof value === "object") {
      try {
        const serialized = JSON.stringify(value);
        if (typeof serialized === "string") {
          const r = redactSecrets(serialized, { enabled });
          if (r.redactedCount > 0) {
            try {
              return { value: JSON.parse(r.text), redactedCount: r.redactedCount, types: r.types };
            } catch {
              return { value: r.text, redactedCount: r.redactedCount, types: r.types };
            }
          }
        }
      } catch {
        return { value: "[REDACTED:unserializable_deep_object]", redactedCount: 1, types: ["deep_object"] };
      }
    }
    return { value, redactedCount: 0, types: [] };
  }
  if (Array.isArray(value)) {
    let count = 0;
    const types = new Set();
    const arr = value.map((item) => {
      const r = redactDeep(item, { enabled, maxDepth }, depth + 1);
      count += r.redactedCount;
      for (const t of r.types) types.add(t);
      return r.value;
    });
    return { value: arr, redactedCount: count, types: [...types] };
  }
  if (typeof value === "object") {
    let count = 0;
    const types = new Set();
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      // Never corrupt base64 binary payloads (e.g. MCP image content blocks)
      if (k === "data" && typeof v === "string" && value.type === "image") {
        out[k] = v;
        continue;
      }
      const r = redactDeep(v, { enabled, maxDepth }, depth + 1);
      count += r.redactedCount;
      for (const t of r.types) types.add(t);
      out[k] = r.value;
    }
    return { value: out, redactedCount: count, types: [...types] };
  }
  return { value, redactedCount: 0, types: [] };
}

export function redactMcpToolResult(result, { enabled = true } = {}) {
  if (!enabled || !result || typeof result !== "object") {
    return { result, redactedCount: 0, types: [] };
  }
  let redactedCount = 0;
  const types = new Set();
  const next = { ...result };

  if (Array.isArray(result.content)) {
    next.content = result.content.map((item) => {
      if (!item || typeof item !== "object") return item;
      let updatedItem = item;
      if (item.type === "text" && typeof item.text === "string") {
        const r = redactSecrets(item.text, { enabled: true });
        redactedCount += r.redactedCount;
        for (const t of r.types) types.add(t);
        if (r.redactedCount > 0) updatedItem = { ...updatedItem, text: r.text };
      } else if (item.type === "resource" && item.resource && typeof item.resource === "object") {
        const nextRes = { ...item.resource };
        let resChanged = false;
        if (typeof nextRes.text === "string") {
          const r = redactSecrets(nextRes.text, { enabled: true });
          redactedCount += r.redactedCount;
          for (const t of r.types) types.add(t);
          if (r.redactedCount > 0) {
            nextRes.text = r.text;
            resChanged = true;
          }
        }
        if (resChanged) updatedItem = { ...updatedItem, resource: nextRes };
      }
      if (updatedItem._meta && typeof updatedItem._meta === "object") {
        const rm = redactDeep(updatedItem._meta, { enabled: true });
        redactedCount += rm.redactedCount;
        for (const t of rm.types) types.add(t);
        if (rm.redactedCount > 0) updatedItem = { ...updatedItem, _meta: rm.value };
      }
      return updatedItem;
    });
  }
  if (result.structuredContent && typeof result.structuredContent === "object") {
    const r = redactDeep(result.structuredContent, { enabled: true });
    redactedCount += r.redactedCount;
    for (const t of r.types) types.add(t);
    next.structuredContent = r.value;
  }
  if (result._meta && typeof result._meta === "object") {
    const rm = redactDeep(result._meta, { enabled: true });
    redactedCount += rm.redactedCount;
    for (const t of rm.types) types.add(t);
    next._meta = rm.value;
  }

  return { result: next, redactedCount, types: [...types] };
}
