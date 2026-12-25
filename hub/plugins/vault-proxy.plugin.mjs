import { defineHubPlugin, z } from "../core/plugin-loader.mjs";
import { createSecretVault } from "../lib/secret-vault.mjs";

const vaultCache = new Map();
function getVaultForCtx(ctx) {
  const dataDir = ctx?.DATA_DIR || ctx?.domains?.env?.DATA_DIR;
  if (!dataDir) throw new Error("DATA_DIR unavailable in plugin context");
  if (!vaultCache.has(dataDir)) {
    vaultCache.set(dataDir, createSecretVault({ dataDir }));
  }
  return vaultCache.get(dataDir);
}

export default defineHubPlugin({
  id: "vault-proxy",
  name: "Zero-Knowledge Credential Vault & Domain-Guarded API Proxy",
  version: "6.2.0",
  description: "AES-256-GCM encrypted API credential vault and domain-allowlisted HTTP/REST/GraphQL proxy so AI agents can call authenticated APIs without ever seeing raw tokens.",
  tools: [
    {
      name: "vault_query",
      group: "mcp_hub",
      readOnly: true,
      exposeInCqrs: true,
      description: "Zero-knowledge credential vault query (read-only, never reveals raw secrets): list stored API credential aliases/allowedDomains or verify_domain against an alias.",
      schema: {
        action: z.enum(["list", "verify_domain"]).default("list"),
        alias: z.string().optional().describe("Credential alias for verify_domain"),
        url: z.string().optional().describe("Target URL to check against alias allowedDomains")
      },
      handler: async (args, { ctx }) => {
        const vault = getVaultForCtx(ctx);
        if (args.action === "verify_domain") {
          return vault.verifyDomain(args.alias, args.url);
        }
        const entries = vault.listEntries();
        return {
          ok: true,
          count: entries.length,
          entries
        };
      }
    },
    {
      name: "vault_proxy",
      group: "mcp_hub",
      readOnly: false,
      mutating: true,
      requiresPower: true,
      exposeInCqrs: true,
      description: "Zero-knowledge encrypted vault mutation & authenticated API proxy: request (injects stored credential only to allowlisted HTTPS domains with HMAC receipt), set_secret, import_env (bind host env var without exposing token in chat), or delete_secret.",
      schema: {
        action: z.enum(["request", "set_secret", "import_env", "delete_secret"]).default("request"),
        alias: z.string().describe("Vault credential alias (e.g. 'github_api', 'cloudflare')"),
        url: z.string().optional().describe("Target HTTPS API URL for action='request'"),
        method: z.enum(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]).optional(),
        headers: z.record(z.string(), z.string()).optional(),
        body: z.string().optional().describe("Request body (plain text or JSON string)"),
        timeoutMs: z.number().int().min(1000).max(60000).optional(),
        secret: z.string().optional().describe("Secret value for set_secret (prefer import_env to avoid passing raw tokens in chat)"),
        fromEnv: z.string().optional().describe("Host environment variable name to import into encrypted vault for import_env"),
        authScheme: z.enum(["bearer", "basic", "header", "query"]).optional(),
        headerName: z.string().optional().describe("Header name (default Authorization or X-API-Key)"),
        queryParam: z.string().optional().describe("Query param name when authScheme='query'"),
        allowedDomains: z.array(z.string()).optional().describe("Explicit hostname allowlist, e.g. ['api.github.com']"),
        allowLocalhost: z.boolean().optional(),
        description: z.string().optional()
      },
      handler: async (args, { ctx }) => {
        const vault = getVaultForCtx(ctx);
        if (args.action === "set_secret" || args.action === "import_env") {
          return vault.setSecret({
            alias: args.alias,
            secret: args.action === "import_env" ? undefined : args.secret,
            fromEnv: args.fromEnv,
            authScheme: args.authScheme,
            headerName: args.headerName,
            queryParam: args.queryParam,
            allowedDomains: args.allowedDomains,
            allowLocalhost: args.allowLocalhost,
            description: args.description
          });
        }
        if (args.action === "delete_secret") {
          return vault.deleteSecret(args.alias);
        }
        return await vault.proxyRequest({
          alias: args.alias,
          url: args.url,
          method: args.method || "GET",
          headers: args.headers || {},
          body: args.body,
          timeoutMs: args.timeoutMs || 20000,
          redactText: ctx?.redactText
        });
      }
    }
  ]
});
