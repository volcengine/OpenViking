# Authentication

OpenViking Server supports five built-in authentication modes with role-based access control, plus custom `AuthPlugin` extensions for arbitrary identity sources. API Key mode is recommended for most self-hosted deployments; use OIDC or LDAP for existing enterprise identity providers, and Trusted mode behind an identity-injecting gateway.

## Authentication Modes Overview

| Mode | `server.auth_mode` | Identity Source | Typical Use |
| --- | --- | --- | --- |
| **API Key** | `api_key` | Root key + three-segment User/Admin keys | Standard multi-tenant deployments |
| **OIDC** | `oidc` | Signed JWT tokens (Okta, Auth0, Keycloak, Azure AD) | Enterprise SSO integration |
| **LDAP** | `ldap` | Enterprise LDAP / Active Directory (Basic Auth) | Existing corporate user directory |
| **Trusted** | `trusted` | `X-OpenViking-Account` / `X-OpenViking-User` + `root_api_key` | Behind a trusted gateway or private network boundary |
| **Dev** | `dev` | None (always `ROOT`, `default` / `default`) | Local development on loopback only |

When `server.auth_mode` is omitted, a non-empty `root_api_key` auto-selects `api_key`; omitting `root_api_key` auto-selects `dev`. Setting `root_api_key` to `""` is invalid—either provide a non-empty value or remove the field.

Anonymous `GET /health` requires no credentials in any mode for liveness checks; supplying credentials or complete trusted identity headers triggers authentication.

## Roles and Permissions

| Role | Scope | Capabilities |
| --- | --- | --- |
| `ROOT` | Deployment | Admin API and selected system/monitoring operations; a root API key cannot access tenant data APIs in `api_key` mode |
| `ADMIN` | Own account | Regular data operations + manage users, roles (`USER`/`ADMIN`), and groups in own account |
| `USER` | Own account | Regular data operations (`ls`, `read`, `find`, `sessions`, etc.); may rotate only its own key via personal API key auth |
| `GLOBAL` | Own account (agent identity) | Account-scoped data-plane identity created, modified, rotated, and destroyed only by `ROOT`; cannot convert to or from other roles (must destroy and recreate). `ADMIN`/`USER` can observe it but cannot manage it |

Regular data operations remain subject to [Resource Access Control (ACL)](../concepts/15-acl.md). Account roles govern identity administration and implicit management of public resources, while ACLs govern `read`/`write`/`manage` on individual files and directories.

ACL groups and memberships are managed through the [Admin API](../api/08-admin.md#groups), and members must be registered users in the current account. Clients cannot assert groups via headers or token claims; after authentication, the server resolves `RequestContext.group_ids` from the group registry so membership changes take effect on the next request without re-issuing API keys or editing resource ACLs.

## API Key Mode (Recommended)

API Key mode uses a two-layer key system:

| Key Type | Source | Role | Purpose |
| --- | --- | --- | --- |
| Root Key | Server config (`root_api_key`) | `ROOT` | Account management + selected system/monitoring operations |
| User Key | Admin API | `ADMIN` or `USER` | Per-account data access; `ADMIN` also manages users in its account |

Configure `ov.conf` and start `openviking-server`:

```json
{
  "server": {
    "auth_mode": "api_key",
    "root_api_key": "your-secret-root-key"
  }
}
```

User keys use the strict three-segment format `base64url(account).base64url(user).base64url(secret)`. Bare or malformed keys are rejected with `401 Invalid API key`. By default keys use random secret material; Admin API callers may pass a `seed` to derive a predictable secret via `sha256(user_id + "\0" + seed)`, which the server still verifies against stored keys or hashes.

### Managing Accounts and Users

Use the root key to create an account with its first admin, then register regular users as `ROOT` or account `ADMIN`. See the [Admin API](../api/08-admin.md) for all endpoints (list/delete accounts, list/remove users, change roles, rotate keys, and manage groups).

```bash
# Create account with first admin (save result.user_key)
curl -X POST http://localhost:1933/api/v1/admin/accounts \
  -H "X-API-Key: your-secret-root-key" \
  -H "Content-Type: application/json" \
  -d '{"account_id": "acme", "admin_user_id": "alice"}'

# Register a regular user (as ROOT or account ADMIN)
curl -X POST http://localhost:1933/api/v1/admin/accounts/acme/users \
  -H "X-API-Key: your-secret-root-key" \
  -H "Content-Type: application/json" \
  -d '{"user_id": "bob", "role": "user"}'
```

### Client Usage and `--sudo`

Pass the user or admin key via either `X-API-Key: <user-key>` or `Authorization: Bearer <user-key>`:

```bash
curl http://localhost:1933/api/v1/fs/ls?uri=viking:// \
  -H "X-API-Key: <user-key>"
```

In Python, pass `api_key="<user-key>"` to `openviking_sdk.SyncHTTPClient(url=..., api_key=...)` (see [Client Configuration](../configuration/02-client.md)). For the CLI (`~/.openviking/ovcli.conf`), configure `api_key` for daily operations and optionally `root_api_key` for `--sudo`:

```json
{
  "url": "http://localhost:1933",
  "api_key": "<user-key>",
  "root_api_key": "<root-key>"
}
```

```bash
ov ls viking://                     # Uses api_key
ov --sudo admin list-accounts       # Uses root_api_key
ov --sudo reindex viking://
ov --sudo system status
```

`--sudo` only works with `admin`, `system`, and `reindex`; it errors on other commands or if `root_api_key` is missing in `ovcli.conf`.

**Tenant data access rules:**
- Tenant-scoped data APIs (`ls`, `find`, resources, sessions, etc.) require a tenant-bound `USER` or `ADMIN` key.
- The server derives `account` and `user` from the key; `X-OpenViking-Account` and `X-OpenViking-User` are rejected in `api_key` mode. An `ADMIN` key accesses data as its own user and cannot impersonate others.
- A `ROOT` key is not bound to a tenant user and cannot access tenant data APIs in `api_key` mode. Use [Trusted Mode](#trusted-mode) when an upstream gateway asserts caller identities.

## Trusted Mode

Trusted mode manages user identities and roles without personal credentials behind a trusted gateway or private network boundary:

```json
{
  "server": {
    "auth_mode": "trusted",
    "root_api_key": "your-secret-root-key",
    "host": "127.0.0.1"
  }
}
```

A missing, empty, or whitespace-only `server.root_api_key` prevents startup, including on localhost.

**Rules in Trusted Mode:**
- **No personal keys**: Creating accounts (including the first admin) or users generates no personal key, hash, or key index. Resetting a personal key returns HTTP 412 (`FAILED_PRECONDITION`). Existing personal keys are not deleted and are not used for trusted auth. Studio selects users without personal keys; Bot authenticates with the deployment root key and sends user identity separately.
- **Required credentials & headers**: Every authenticated request must present the matching `root_api_key` (including on localhost). Tenant-scoped requests require `X-OpenViking-Account` and `X-OpenViking-User`; prior user registration is not required.
- **Role resolution**: On data APIs, a trusted upstream presenting `root_api_key` may send `X-OpenViking-Role: user` or `admin` (`root` is rejected). Otherwise the server looks up the user in `APIKeyManager` and defaults to `USER` if unregistered.
- **Admin API (`/api/v1/admin/*`)**: Presenting the valid `root_api_key` grants `ROOT` directly—no need to switch modes or pre-register a gateway user. Optional `X-OpenViking-Account` and `X-OpenViking-User` headers are allowed only when both are provided and match the target URL; authorization still comes from `root_api_key`.
- **Async identity registration**: Data-plane identities are asynchronously registered in batches (every 5 minutes by default) so they appear in account/user APIs without generating keys or changing existing roles/groups. Set `server.trusted_identity_flush_interval_seconds` to `0` to disable; `/api/v1/admin/*` requests are never registered.
- **Network boundary**: Expose Trusted mode only behind a trusted network boundary or identity-injecting gateway.

**Client configuration (`ovcli.conf`) and request example:**

```json
{
  "url": "http://localhost:1933",
  "auth_mode": "trusted",
  "api_key": "your-secret-root-key",
  "account": "acme",
  "user": "alice"
}
```

```bash
curl http://localhost:1933/api/v1/fs/ls?uri=viking:// \
  -H "X-API-Key: your-secret-root-key" \
  -H "X-OpenViking-Account: acme" \
  -H "X-OpenViking-User: alice"
```

In Python, pass `api_key`, `account`, and `user` to `SyncHTTPClient(...)`.

## OIDC Authentication

OIDC authenticates callers with signed JWT tokens from external identity providers (Okta, Auth0, Keycloak, Azure AD, etc.). Install the optional auth dependencies in the server Python environment first:

```bash
uv pip install "openviking[auth]"
```

Configure `server.oidc` in `ov.conf`:

```json
{
  "server": {
    "auth_mode": "oidc",
    "oidc": {
      "issuer": "https://your-oidc-provider.com/",
      "client_id": "your-client-id",
      "audience": "openviking",
      "jwks_uri": "https://your-oidc-provider.com/.well-known/jwks.json",
      "identity": {
        "account_id": {
          "mode": "organization",
          "source": "claim",
          "claim": "tenant_id",
          "prefix": "org-",
          "fallback": "default-org"
        },
        "user_id": {
          "source": "claim",
          "claim": "sub",
          "prefix": "user-"
        },
        "role": {
          "source": "claim",
          "claim": "openviking_role",
          "mapping": {
            "admin": "admin",
            "developer": "user"
          },
          "default": "user"
        }
      }
    }
  }
}
```

When `identity` is omitted, defaults map `account_id` to `"default"`, `user_id` to `sub`, and `role` to `"user"`. Send tokens via `Authorization: Bearer <jwt>` (verify with a data request after startup—anonymous `/health` does not test token verification).

### OIDC Options and Identity Mapping

| Option | Description |
| --- | --- |
| `issuer` | Provider issuer URL (required); must exactly match the token's `iss`, including any trailing `/` |
| `client_id` / `client_secret` | OIDC client ID and secret (optional; supports `${ENV_VAR}`) |
| `audience` | Expected token audience (optional) |
| `jwks_uri` | JWKS URL (auto-discovered from `issuer` by default) |
| `token_location` | `header` (default) or `query` |
| `token_header_name` / `token_header_prefix` | Header name (default `Authorization`) and prefix (default `Bearer `) |

`account_id.mode` supports `organization` (shared account) or `team` (isolated by department/team claim). Advanced claim mapping supports composite parts, regex extraction, and multi-claim fallback:

```json
{
  "account_id": {
    "source": "composite",
    "parts": [
      {"source": "claim", "claim": "tenant_id"},
      {"literal": "-"},
      {"source": "claim", "claim": "department"}
    ]
  },
  "user_id": {
    "source": "claim",
    "claim": "email",
    "regex": "^([^@]+)@",
    "regex_group": 1
  },
  "fallback_example": {
    "source": "claim",
    "claims": ["department", "team", "organization"],
    "fallback": "default"
  }
}
```

Do not configure a shared `fallback` (such as `guest`) for `user_id`—reject authentication when all user claims are missing.

### Identity Validation and Special Characters

After applying mapping rules, OpenViking validates `account_id` and `user_id` **without rewriting them**:
- Must be non-empty, contain only `a-z`, `A-Z`, `0-9`, `_`, `.`, `@`, or `-`, and must not be `.` or `..`.
- At most one `@`; `account_id` must not start with `_`.
- Invalid results return HTTP 401 (`UNAUTHENTICATED`). For example, `sub=alice_prod` is valid, while `sub=alice|prod` is rejected rather than rewritten to `alice_prod`.

Providers whose `sub` contains unsupported characters (such as Auth0's `auth0|123`) must issue a dedicated, immutable, unique claim (e.g., `"openviking_user_id": "u_1001"`) in the signed token and map `server.oidc.identity.user_id` to `{"source": "claim", "claim": "openviking_user_id"}`. Changing `ov.conf` does not create the claim; missing claims fail authentication, and clients cannot alter signed claims or override identity via headers.

Ensure the mapped user claim cannot be edited by end users and stays unique per account—lowercasing, regex extraction, or shared fallbacks can collide distinct users.

> **Upgrading:** Automatic replacement of unsupported characters with `_` has been removed. Existing valid IDs retain their data paths. For users who previously relied on character replacement, verify ownership before mapping a dedicated claim to an existing local ID; changing a mapped ID changes the data namespace without migrating existing data.

## LDAP Authentication

LDAP authenticates callers via Basic Auth against Active Directory or OpenLDAP. Install `uv pip install "openviking[auth]"` first.

**Search Bind (recommended):**

```json
{
  "server": {
    "auth_mode": "ldap",
    "ldap": {
      "host": "ldap.example.com",
      "port": 636,
      "use_ssl": true,
      "use_starttls": false,
      "bind_dn": "cn=openviking,dc=example,dc=com",
      "bind_password": "${LDAP_BIND_PASSWORD}",
      "base_dn": "dc=example,dc=com",
      "user_search_filter": "(uid=%s)",
      "username_attribute": "uid",
      "email_attribute": "mail",
      "name_attribute": "cn",
      "identity": {
        "account_id": {
          "mode": "team",
          "source": "dn_attribute",
          "attribute": "ou",
          "prefix": "team-",
          "fallback": "default"
        },
        "user_id": {
          "source": "attribute",
          "attribute": "uid",
          "normalize": "lowercase"
        },
        "role": {
          "source": "group_membership",
          "group_mapping": {
            "cn=openviking-admins,ou=groups,dc=example,dc=com": "admin",
            "cn=openviking-users,ou=groups,dc=example,dc=com": "user"
          },
          "default": "user"
        }
      }
    }
  }
}
```

For **Direct Bind** (without a service `bind_dn`), set `user_dn_pattern` (e.g., `"uid=%s,ou=users,dc=example,dc=com"`) and optionally `use_starttls: true` on port `389`. `identity` also supports `source: "fixed"` (with `"value"`) and `source: "attribute"` with `"mapping"`. When `identity` is omitted, defaults map `account_id` to `"default"`, `user_id` to `uid`, and `role` to `"user"`.

| Option | Default | Description |
| --- | --- | --- |
| `host` / `port` | Required / `389` | LDAP server host and port (`636` for LDAPS) |
| `use_ssl` / `use_starttls` | `false` / `false` | Enable LDAPS or StartTLS |
| `bind_dn` / `bind_password` | Optional | Service bind credentials for Search Bind (`bind_password` supports `${ENV_VAR}`) |
| `base_dn` / `user_search_base` | Required / `base_dn` | Base DN and optional user search base |
| `user_search_filter` | `(uid=%s)` | Search filter matching the login username |
| `username_attribute` / `email_attribute` / `name_attribute` | `uid` / `mail` / `cn` | Directory attribute names |
| `user_dn_pattern` | Optional | DN pattern for Direct Bind |

### LDAP Client & CLI Usage

HTTP clients submit Basic Auth (`curl https://openviking.example.com/api/v1/fs/ls?uri=viking:// -u alice`). For the `ov` CLI, edit `~/.openviking/ovcli.conf`:

```json
{
  "url": "https://openviking.example.com",
  "auth_mode": "ldap",
  "ldap_username": "alice",
  "ldap_password": "your-ldap-password"
}
```

All four fields are required (without `ldap_password`, the CLI omits Basic Auth). Use `OPENVIKING_CLI_CONFIG_FILE` to point to an alternate config file; `ov` does not use `OPENVIKING_URL` or `OPENVIKING_ACCOUNT` as connection overrides (except `ov chat`, which derives the bot endpoint from `OPENVIKING_URL`). Switch back to API Key mode by changing or removing `auth_mode`.

**Security notes:** Restrict `ovcli.conf` permissions to the current user (it holds plaintext LDAP credentials—never commit it or log it), always use HTTPS in production, follow least privilege, and rotate passwords regularly.

### Troubleshooting OIDC & LDAP

| Symptom | Check |
| --- | --- |
| `oidc_issuer_configured` / JWKS fetch error | Verify `https://` URL, reachability of `{issuer}/.well-known/openid-configuration`, firewall rules, or set `jwks_uri` explicitly |
| OIDC token validation failed | Verify token format, exact `iss` match (including trailing `/`), expiration, and mapped ID character rules |
| LDAP connection / bind failed | Verify `host`, `port` (`636` LDAPS vs `389` LDAP/StartTLS), `bind_dn`/`bind_password`, and test with `ldapsearch` |
| LDAP user not found / CLI errors | Verify `base_dn` and `user_search_filter`; check `ovcli.conf` (`ov config validate`, `RUST_LOG=debug ov ls viking://`) and LDAP group-to-role mapping |

## Dev Mode

When `auth_mode` is `"dev"` (or auto-selected when `root_api_key` is unset), authentication is disabled: requests run as `ROOT`, defaulting `account` and `user` to `default` when headers are absent.

```json
{
  "server": {
    "auth_mode": "dev",
    "host": "127.0.0.1",
    "port": 1933
  }
}
```

`dev` mode is **only allowed on loopback addresses** (`127.0.0.1`, `localhost`, `::1`). The server refuses to start if `host` is a non-loopback address such as `0.0.0.0`. Configure `api_key`, `oidc`, `ldap`, or a protected `trusted` deployment before binding to a network interface.

## Custom Authentication Plugins

Each `auth_mode` maps to an `AuthPlugin` implementation. Built-in plugins (`dev`, `api_key`, `trusted`, `oidc`, `ldap`) auto-register; third-party plugins subclass `openviking.server.auth.plugin.AuthPlugin` and register before startup.

| `AuthPlugin` Method | Purpose |
| --- | --- |
| `resolve_identity(request, api_key, x_openviking_account, x_openviking_user)` | Resolve request credentials into a `ResolvedIdentity` |
| `validate_config(config)` | Validate `ServerConfig` at startup (`sys.exit(1)` on fatal error) |
| `initialize(app, service, config)` | Initialize runtime state (e.g., `APIKeyManager`) on `app.state` |
| `get_request_context_checks(path, identity)` | Optional post-auth path/identity checks |
| `can_skip_api_key_for_bot_proxy()` | Whether the bot proxy may skip API key validation (e.g., `dev`) |

```python
from openviking.server.auth.plugin import AuthPlugin
from openviking.server.auth.registry import register_auth_plugin
from openviking.server.identity import ResolvedIdentity, Role

@register_auth_plugin
class CustomAuthPlugin(AuthPlugin):
    auth_mode = "custom"

    async def resolve_identity(self, request, *, api_key=None, x_openviking_account=None, x_openviking_user=None):
        return ResolvedIdentity(role=Role.USER, account_id="...", user_id="...")

    def validate_config(self, config):
        pass

    async def initialize(self, app, service, config):
        pass
```

Then set `"auth_mode": "custom"` under `server` in `ov.conf`.

**Custom roles:** Register custom roles dynamically with an explicit token-downgrade allowlist (`Role.register("reviewer")` accepts only its own role; `Role.register("operator", allowed_token_roles={Role.ADMIN, Role.USER})` widens the set). Downgrade checks use the allowlist rather than numeric `rank` (kept only for call compatibility), so custom roles never inherit `ADMIN` permissions and routes must list them explicitly in `require_role()` / `require_auth_role()`.

## Related Documentation

- [Admin API](../api/08-admin.md) — full account, user, role, key, and group endpoints
- [Server Configuration](../configuration/01-server.md) — `ov.conf` reference
- [Client Configuration](../configuration/02-client.md) — `ovcli.conf` and SDK connection options
- [Multi-Tenant](../concepts/11-multi-tenant.md) — account, user, and sharing boundaries
- [Resource Access Control (ACL)](../concepts/15-acl.md) — per-resource permissions inside an account
- [Deployment](03-deployment.md) — server deployment
- [API Overview](../api/01-overview.md) — headers, response envelope, and SDK setup
