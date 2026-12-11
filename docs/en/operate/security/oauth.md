---
description: Enable native OAuth 2.1 with PKCE and Dynamic Client Registration for MCP and OAuth clients such as Claude.ai, Claude Desktop, ChatGPT, and Cursor.
---

# OAuth 2.1 for MCP Clients

OpenViking provides native OAuth 2.1 authorization built on `mcp.server.auth` with RFC 8414/9728 metadata discovery, Dynamic Client Registration (RFC 7591), and PKCE (S256). Users approve access inside OpenViking Studio and clients receive opaque access and refresh tokens, while API Key authentication remains available in parallel.

## Prerequisites and Production Setup

1. Configure **API Key mode** and create a registered User or Admin key (see [Authentication and Tenants](authentication.md)). OAuth consent requires a per-user key; enabling OAuth does not create accounts or users.
2. Set up **public HTTPS** (mandatory for non-localhost issuers under OAuth 2.1 and the MCP SDK; see [Encryption and Public Access](encryption-and-proxy.md)).
3. Enable OAuth in `~/.openviking/ov.conf`:
   ```json
   {
     "oauth": {
       "enabled": true
     }
   }
   ```
4. Set `OPENVIKING_PUBLIC_BASE_URL=https://ov.your-domain.com` in your Compose `.env` (or server environment) and apply changes with `docker compose up -d` (plain `docker compose restart` does not reload `.env` changes).
5. Connect your client to `https://ov.your-domain.com/mcp`, sign in to Studio with your User/Admin API key if prompted, and click **Authorize** on `/studio/oauth/consent`.

> Note: When running composable server roles, OAuth requires all roles in the same process so Account/User deletion cleans up OAuth state completely.

## Authorization Flow

OpenViking's consent UI runs inside Web Studio on the same origin:

```text
1.  MCP client  POST /mcp                              -> 401 + WWW-Authenticate
2.  MCP client  GET  /.well-known/oauth-protected-resource   (RFC 9728)
3.  MCP client  GET  /.well-known/oauth-authorization-server (RFC 8414)
4.  MCP client  POST /register                         (Dynamic Client Registration, RFC 7591)
5.  MCP client  GET  /authorize?...                    (browser redirect)
6.  Server      ->   /studio/oauth/consent?pending=<id>
                     (fetches /api/v1/auth/oauth/pending/<id> for client_name/redirect_host/scopes)
7.  User        clicks Authorize in Studio (or selects another API key via IdentityPicker)
8.  Studio      POST /api/v1/auth/oauth-verify         (Authorization: Bearer <api-key>)
                Server binds caller's (account_id, user_id, role) to the pending request.
9.  Studio      polls /oauth/authorize/page/status     -> redirects to client redirect_uri with code
10. MCP client  POST /token (PKCE S256)                -> access_token (ovat_...) + refresh_token (ovrt_...)
11. MCP client  POST /mcp (Authorization: Bearer ovat_...) -> MCP tool calls
```

**Cross-device fallback:** If the authorizing device has no Studio session (such as a headless CLI client), click **Use another device** on the consent page to open `/oauth/authorize/page`, which displays a 6-character uppercase `display_code`. Enter it at `/studio/oauth/verify` (or via the Studio sidebar footer **OAuth verify**) on a signed-in device.

## Local Testing (HTTP on `127.0.0.1`)

The MCP SDK accepts `http://127.0.0.1` and `http://localhost` without HTTPS for local verification with tools like [MCP Inspector](https://github.com/modelcontextprotocol/inspector) (online clients like Claude.ai still require public HTTPS):

1. Keep API Key mode enabled (do not use `dev` mode as the consent identity) and add `{"oauth": {"enabled": true}}` to `ov.conf`.
2. Start `openviking-server` (or `docker compose up -d`).
3. Open `http://127.0.0.1:1933/studio`, save your User/Admin API key in **Connection & Identity**, and connect MCP Inspector to `http://127.0.0.1:1933/mcp`.

## Connecting Clients

- **Claude.ai (Web) & Claude Desktop:** Settings → Connectors → **Add connector** → enter `https://my.ov/mcp` → sign in to Studio if needed → verify `client_name`/`redirect_host` → **Authorize**.
- **Claude Code:** Supports the same OAuth flow, or direct API key registration:
  ```bash
  claude mcp add --transport http openviking https://my.ov/mcp \
    --header "Authorization: Bearer <api-key>"
  ```
- **ChatGPT (Plus / Enterprise / Codex):** Create a custom App in developer mode with `https://my.ov/mcp` following [OpenAI's MCP App instructions](https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt). See [Coding Agents](../../guides/agents/coding-agents.md) for Codex setup.
- **Cursor:** Add `https://my.ov/mcp` in Cursor MCP settings; Cursor follows `401` + `WWW-Authenticate: Bearer resource_metadata=...` automatically.

## End-to-End Verification with `curl`

Requires `curl`, `jq`, `openssl`, and Python 3. Set `OV_OAUTH_ORIGIN` and a registered User/Admin `API_KEY`:

```bash
OV_OAUTH_ORIGIN=https://my.ov
CID=$(curl -fsS "$OV_OAUTH_ORIGIN/register" \
  -H "Content-Type: application/json" \
  -d '{"redirect_uris":["http://127.0.0.1:9999/cb"],"client_name":"test","token_endpoint_auth_method":"none"}' \
  | jq -er '.client_id')

VERIFIER=$(python3 -c 'import secrets; print(secrets.token_urlsafe(48))')
CHALLENGE=$(printf "%s" "$VERIFIER" | openssl dgst -sha256 -binary | openssl base64 -A | tr '+/' '-_' | tr -d '=')
STATE=$(python3 -c 'import secrets; print(secrets.token_urlsafe(16))')
printf '%s\n' "$OV_OAUTH_ORIGIN/authorize?response_type=code&client_id=$CID&redirect_uri=http://127.0.0.1:9999/cb&code_challenge=$CHALLENGE&code_challenge_method=S256&state=$STATE"

# Open the printed URL in a browser, approve in Studio (or POST the pending ID below):
curl -fsS "$OV_OAUTH_ORIGIN/api/v1/auth/oauth-verify" \
  -H "Authorization: Bearer $API_KEY" -H "Content-Type: application/json" \
  -d '{"pending_id":"<pending-id>","decision":"approve"}'

# Verify state matches $STATE in the callback URL, copy the code, and exchange for tokens:
AUTH_CODE='<code-from-callback-url>'
ACCESS_TOKEN=$(curl -fsS "$OV_OAUTH_ORIGIN/token" \
  --data-urlencode "grant_type=authorization_code" \
  --data-urlencode "code=$AUTH_CODE" \
  --data-urlencode "client_id=$CID" \
  --data-urlencode "code_verifier=$VERIFIER" \
  --data-urlencode "redirect_uri=http://127.0.0.1:9999/cb" | jq -er '.access_token')

curl -fsS "$OV_OAUTH_ORIGIN/mcp" \
  -H "Authorization: Bearer $ACCESS_TOKEN" -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","method":"initialize","id":1,"params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"manual-test","version":"1"}}}'

curl -fsS "$OV_OAUTH_ORIGIN/mcp" \
  -H "Authorization: Bearer $ACCESS_TOKEN" -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'

curl -fsS "$OV_OAUTH_ORIGIN/mcp" \
  -H "Authorization: Bearer $ACCESS_TOKEN" -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","method":"tools/list","id":2}'
```

## Configuration and Token Model

`ov.conf` excerpt:

```jsonc
{
  "oauth": {
    "enabled": false,                     // off by default
    "issuer": null,                       // optional, e.g. "https://my.ov" (OPENVIKING_PUBLIC_BASE_URL wins)
    "access_token_ttl_seconds": 3600,     // 1 hour
    "refresh_token_ttl_seconds": 2592000, // 30 days
    "auth_code_ttl_seconds": 300,         // 5 minutes
    "db_filename": "oauth.db"             // relative to storage.workspace
  }
}
```

| Token | Format | Prefix | Default TTL | Storage |
| --- | --- | --- | --- | --- |
| Access token | `secrets.token_urlsafe(40)` | `ovat_` | 1 hour | SQLite (SHA-256 indexed) |
| Refresh token | `secrets.token_urlsafe(40)` | `ovrt_` | 30 days | SQLite (SHA-256 indexed) |
| Authorization code | `secrets.token_urlsafe(40)` | `ovac_` | 5 minutes | SQLite (SHA-256 indexed) |
| Display code | 6 chars (excludes `O`, `0`, `I`, `1`) | — | 10 minutes | SQLite (`oauth_pending_authorizations`) |

Security invariants:

- All tokens are **opaque** (no JWT signing key required) and validated against SQLite on every request.
- Every token binds to the authorizing user's `(account_id, user_id, role)` and records `sha256(stored_key_value)` (plaintext key or Argon2id hash). Rotating (`regenerate_key`) or deleting (`remove_user`) the user immediately invalidates all of their OAuth access and refresh tokens on the next request (`401`).
- Later role promotions do not upgrade an issued token; role downgrades can reject it. OAuth tokens cannot approve new OAuth clients.
- `ROOT` keys and `trusted`-mode identities cannot authorize OAuth requests (`400` from `/api/v1/auth/oauth-verify`).

## Troubleshooting

| Symptom | Cause & Fix |
| --- | --- |
| Claude.ai says "We couldn't connect" without opening a popup | Verify `curl -i https://my.ov/.well-known/oauth-protected-resource` returns JSON with `authorization_servers`; if 404, check `oauth.enabled = true` and reverse proxy forwarding for `/.well-known/` |
| `Issuer URL must be HTTPS` | Set `OPENVIKING_PUBLIC_BASE_URL=https://my.ov` or `oauth.issuer` to an `https://` origin (or use `http://127.0.0.1:1933` locally only) |
| Cross-device `Invalid code` | Codes are 6 uppercase characters excluding `O`/`0`/`I`/`1` and expire after 10 minutes |
| Refresh fails after prior rotation | Refresh tokens are single-use; reusing an old refresh token revokes the entire token chain (RFC 9700 §4.14)—re-authorize from the client |
| Missing `WWW-Authenticate` on `/mcp` 401 | Confirm `oauth.enabled = true` and check `curl -i https://my.ov/mcp -d '{}' -H 'Content-Type: application/json' \| grep -i www-authenticate` |

## Related Documentation

- [Encryption and Public Access](encryption-and-proxy.md) — HTTPS, Caddy, nginx, `OPENVIKING_PUBLIC_BASE_URL`
- [MCP Integration](../../guides/agents/mcp.md)
- [MCP Authorization Spec](https://modelcontextprotocol.io/specification/2025-03-26/basic/authorization) · [RFC 8414](https://datatracker.ietf.org/doc/html/rfc8414) · [RFC 9728](https://datatracker.ietf.org/doc/html/rfc9728) · [RFC 7591](https://datatracker.ietf.org/doc/html/rfc7591) · [RFC 7636](https://datatracker.ietf.org/doc/html/rfc7636)
