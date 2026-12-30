---
description: Configure OpenViking server authentication modes (API Key, OIDC, LDAP, Trusted, Dev) or register custom auth plugins.
---

# Authentication Setup

OpenViking Server authenticates callers and maps each request to `(account_id, user_id, role)`. For Account, User, Role, and Peer workflows, see [Tenants, Users, and Peer Isolation](../../features/tenancy-and-peers.md).

## Authentication Modes

| Mode | `server.auth_mode` | Identity Source | Best For |
| --- | --- | --- | --- |
| **API Key** (recommended) | `api_key` | Root key + 3-segment User/Admin keys | Standard self-hosted multi-tenant setups |
| **OIDC** | `oidc` | Signed JWTs (Okta, Auth0, Keycloak, Azure AD) | Enterprise SSO |
| **LDAP** | `ldap` | Corporate LDAP / AD (HTTP Basic Auth) | Existing directory services |
| **Trusted** | `trusted` | `X-OpenViking-Account`/`User` + `root_api_key` | Behind a trusted identity-injecting proxy |
| **Dev** | `dev` | None (always `ROOT`, `default`/`default`) | Local loopback development only |

- Omitting `auth_mode` selects `api_key` when `root_api_key` is non-empty, else `dev` (`root_api_key: ""` is invalid; `dev` refuses non-loopback binds). Anonymous `GET /health` never requires credentials.

## API Key Mode (Recommended)

Generate a Root key (`python3 -c 'import secrets; print("ovrk_" + secrets.token_hex(32))'`), merge into `ov.conf`, and restart:

```json
{
  "server": {
    "host": "127.0.0.1",
    "auth_mode": "api_key",
    "root_api_key": "your-secret-root-key"
  }
}
```

Use Root to create an account + first `ADMIN`, then register regular users (see [Admin API](../../reference/api/admin.md)):

```bash
curl -sS -X POST "$OV_URL/api/v1/admin/accounts" \
  -H "X-API-Key: $ROOT_KEY" -H "Content-Type: application/json" \
  -d '{"account_id":"acme","admin_user_id":"team-admin"}'

ov admin register-user acme alice --role user
```

- User/Admin keys use strict 3-segment `base64url(account).base64url(user).base64url(secret)` via `X-API-Key` or `Authorization: Bearer` (see [Client Configuration](../../reference/config/client.md)).
- `api_key` mode rejects `X-OpenViking-Account`/`User` headers; `ROOT` cannot call tenant data APIs (`ov --sudo` is for `admin`/`system`/`reindex`); ACL group memberships resolve dynamically without reissuing keys.

## OIDC Authentication

Install `uv pip install "openviking[auth]"` and configure `auth_mode: "oidc"` (`issuer` must exactly match JWT `iss`, including trailing `/`; `jwks_uri` auto-discovers):

```json
{
  "server": {
    "auth_mode": "oidc",
    "oidc": {
      "issuer": "https://your-oidc-provider.com/",
      "client_id": "your-client-id",
      "audience": "openviking",
      "identity": {
        "account_id": { "mode": "organization", "source": "claim", "claim": "tenant_id", "prefix": "org-", "fallback": "default-org" },
        "user_id": { "source": "claim", "claim": "sub", "prefix": "user-" }
      }
    }
  }
}
```

- **Strict ID validation**: mapped IDs are validated verbatim (`a-zA-Z0-9_.@-`, never `.`/`..`, at most one `@`, `account_id` cannot start with `_`), failing with `401` otherwise. If `sub` contains `|` (e.g. Auth0), map a dedicated IdP claim; `source` also supports `composite`, `regex`, and multi-claim fallback (`claims`). Send `Authorization: Bearer <token>`.

### Cross-client tokens and group ACLs

For REST and MCP, configure a dedicated API audience and list the clients that may request tokens for it. For example, add these fields to `server.oidc` in the configuration above.

```json
{
  "audience": "openviking-api",
  "allowed_client_ids": ["example-cli", "example-mcp"],
  "groups_claim": "groups"
}
```

With [Dex cross-client trust](https://dexidp.io/docs/configuration/custom-scopes-claims-clients/#cross-client-trust-and-authorized-party), list those clients in the API client's `trustedPeers`. Request `openid groups audience:server:client_id:openviking-api` and send the resulting ID token as a bearer token over HTTPS.

- OpenViking verifies the signature, issuer and API audience. With the allowlist enabled, every token must have `sub`, `iat`, `exp` and an allowed `azp`. Only the API and that client may appear in `aud`. An unlisted client or extra audience returns `401`.
- By default, OpenViking rejects tokens containing `at_hash`. With the allowlist enabled it accepts such tokens without the paired access token. The client receiving both tokens can [validate the access token](https://openid.net/specs/openid-connect-core-1_0.html#CodeFlowTokenValidation).
- Enable [account ACLs](../../features/access-control.md) and grant access to `group:authors` to use a signed `"groups": ["authors"]` claim. Missing claims grant no groups. Invalid IDs or a non-array claim return `401`. Membership lasts for the token's lifetime. OIDC users always have the `USER` role.

## LDAP Authentication

Install `openviking[auth]`. Search Bind (`bind_dn`) is recommended; Direct Bind uses `user_dn_pattern`:

```json
{
  "server": {
    "auth_mode": "ldap",
    "ldap": {
      "host": "ldap.example.com",
      "port": 636,
      "use_ssl": true,
      "bind_dn": "cn=openviking,dc=example,dc=com",
      "bind_password": "${LDAP_BIND_PASSWORD}",
      "base_dn": "dc=example,dc=com",
      "user_search_filter": "(uid=%s)",
      "identity": {
        "account_id": { "mode": "team", "source": "dn_attribute", "attribute": "ou", "prefix": "team-", "fallback": "default" },
        "user_id": { "source": "attribute", "attribute": "uid", "normalize": "lowercase" },
        "role": { "source": "group_membership", "group_mapping": { "cn=openviking-admins,ou=groups,dc=example,dc=com": "admin" }, "default": "user" }
      }
    }
  }
}
```

Clients send HTTP Basic Auth or set `"auth_mode": "ldap"`, `ldap_username`, and `ldap_password` in a `0600` `ovcli.conf` (always use HTTPS in production).

## Trusted Mode

Delegates end-user authentication to a trusted proxy/gateway. **Always requires non-empty `root_api_key`** even on loopback:

```bash
curl http://127.0.0.1:1933/api/v1/fs/ls?uri=viking:// \
  -H "X-API-Key: $ROOT_KEY" \
  -H "X-OpenViking-Account: acme" \
  -H "X-OpenViking-User: alice"
```

- Never issues personal keys (key regeneration returns `412`); role reads `X-OpenViking-Role: user|admin` (`root` rejected) or falls back to registered role (default `USER`).
- Seen identities flush asynchronously to the account directory every 5 min (set `server.trusted_identity_flush_interval_seconds: 0` to disable).

## Custom Auth Plugins and Roles

Built-in modes use `AuthPlugin`. Subclass and decorate with `@register_auth_plugin` (`resolve_identity`, `validate_config`, `initialize`, `get_request_context_checks`), and register custom roles with explicit token whitelists via `Role.register("operator", allowed_token_roles={Role.ADMIN, Role.USER})`.

## Troubleshooting

| Symptom | Cause & Fix |
| --- | --- |
| Refuses to bind `0.0.0.0` | `dev` mode is loopback-only; configure `api_key`/`oidc`/`ldap`/`trusted` |
| Root key fails on data APIs | `ROOT` has no tenant binding in `api_key` mode; use a User/Admin key |
| OIDC `401 UNAUTHENTICATED` | Check exact `issuer` trailing `/`, JWKS reachability, expiry, and illegal chars like `\|` |
| LDAP bind/search failure | Test `636` LDAPS / `389` StartTLS, `bind_dn`, and filter with `ldapsearch` |
| CLI debug | Run `ov config validate` or `RUST_LOG=debug ov ls viking://` |

## Related Documentation

- [Tenants, Users, and Peer Isolation](../../features/tenancy-and-peers.md) · [Access Control and Knowledge Sharing](../../features/access-control.md)
- [OAuth 2.1 for MCP Clients](oauth.md) · [Encryption & Public Access](encryption-and-proxy.md) · [Admin API](../../reference/api/admin.md)
