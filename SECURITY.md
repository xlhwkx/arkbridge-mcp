# Security Policy — ArkBridge MCP

## Defense-in-Depth Security Boundaries

ArkBridge MCP enforces seven layered security controls on local agent execution:

1. **Two-Boundary Authentication & SQLite WAL OAuth 2.1**: Supports OAuth 2.1 + PKCE (`S256`), RFC 9728 Protected Resource Metadata, RFC 9207 `iss` mix-up defense, forged `X-Forwarded-Host` rejection, and timing-safe secret-path verification. Inbound tokens are stripped at Stage 2 of the Onion Middleware and never forwarded to downstream processes.
2. **Principal × Action × Resource Authorization**: Fine-grained `securityProfile` (`readonly` | `standard` | `power`), emergency `pauseWrites` circuit breaker, and `allowedRoots` confinement.
3. **Sensitive Path Guard**: Hard-blocks credential stores (`.ssh`, `.aws`, `.gnupg`, browser login DBs, `.vault-master.key`, `secret-vault.enc.json`, `hub-oauth2.sqlite`, and `config.json`) including symlink, junction, Windows `8.3` short-name, and NTFS ADS traversal checks.
4. **Zero-Knowledge Secret Vault (`vault_proxy`)**: Encrypts third-party API tokens at rest with AES-256-GCM, enforces strict HTTPS domain allowlists, blocks private/link-local/cloud-metadata SSRF targets, disables cross-origin redirect credential forwarding, and scrubs upstream token echoes.
5. **Outbound SecretShield**: Automatically redacts accidental secret patterns (OpenAI/Anthropic/GitHub/AWS keys, JWTs, PEM private keys, tunnel tokens) across tool outputs, terminal transcripts, and logs.
6. **Loopback-Only Admin Console**: Binds strictly to `127.0.0.1`, enforces per-response CSP nonces, `SameSite=Strict; HttpOnly` CSRF cookies, and rejects query-string CSRF tokens on SSE endpoints.
7. **NIST AU-3 SQLite WAL Audit Trail**: Logs every permitted and denied tool call with W3C `traceId`, principal, latency, and redaction counts.

## Supported Versions

| Version | Supported |
| ------- | --------- |
| `1.0.x` | Yes       |

## Reporting a Vulnerability

Please report suspected security vulnerabilities privately via **[GitHub Security Advisories](https://github.com/xlhwkx/arkbridge-mcp/security/advisories/new)** rather than opening a public issue. Include reproduction steps, affected tool or endpoint, and impact assessment. We target initial triage within 48 hours.
