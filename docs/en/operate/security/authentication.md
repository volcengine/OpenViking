---
description: Configure OpenViking authentication modes (API Key, OIDC, LDAP, Trusted, Dev), manage Accounts, Users, Roles, and Peer scoping, or register custom auth plugins.
---

# Authentication and Tenants

OpenViking Server authenticates callers and maps each request to a tenant identity (`account_id`, `user_id`, and `role`). API Key mode is recommended for most self-hosted deployments; use OIDC or LDAP for existing enterprise identity providers, and Trusted mode behind an identity-injecting gateway.

## Authentication Modes

| Mode | `server.auth_mode` | Identity Source | Typical Use |
| --- | --- | --- | --- |
| **API Key** | `api_key` | Root key + three-segment User/Admin keys | Standard self-hosted multi-tenant deployments |
| **OIDC** | `oidc` | Signed JWT tokens (Okta, Auth0, Keycloak, Azure AD) | Enterprise SSO |
| **LDAP** | `ldap` | Enterprise LDAP / Active Directory (Basic Auth) | Existing corporate directory |
| **Trusted** | `trusted` | `X-OpenViking-Account` / `X-OpenViking-User` + `root_api_key` | Behind a trusted gateway or private network boundary |
| **Dev** | `dev` | None (always `ROOT`, `default`/`default`) | Local development on loopback only |

If `server.auth_mode` is omitted, a non-empty `root_api_key` selects `api_key`; omitting `root_api_key` selects `dev`. Setting `root_api_key` to `""` is invalid. `dev` mode refuses to start on any non-loopback bind address (only `127.0.0.1`, `localhost`, or `::1` is allowed).

Anonymous `GET /health` requires no credentials in any mode; supplying credentials or trusted identity headers triggers authentication.

## Roles and Tenant Boundaries

| Concept | Scope | Isolation & Capabilities |
| --- | --- | --- |
| **Account** | Team or tenant space | Hard logical isolation; identical URIs (such as `viking://resources/docs`) stay separate per account |
| **User** | Data owner inside an account | Personal tree at `viking://user/<user>/` (aliased as `viking://~/`) containing `memories/`, `resources/`, `skills/`, `peers/`, `sessions/` |
| **Peer** | Interaction counterpart under a user | Scoped subtree at `viking://user/<user>/peers/<peer_id>/`; does not create a separate User or credential |

| Role | Scope | Capabilities |
| --- | --- | --- |
| `ROOT` | Platform | Account administration and selected system ops; cannot access tenant data APIs in `api_key` mode |
| `ADMIN` | Own account | Own user space, manage users/groups in own account, implicit management of shared `viking://resources/` |
| `USER` | Own account | Own user space and ACL-authorized shared resources |
| `GLOBAL` | Own account | Account-scoped data-plane identity managed exclusively by `ROOT` (cannot convert to/from other roles) |

For the full multi-tenant model and ACL inheritance semantics, see [Multi-Tenant & Access Control](../../concepts/multi-tenant-and-access.md).

## API Key Mode (Recommended)

### 1. Enable API Key Mode

Generate a strong Root key and merge it into `ov.conf`:

```bash
python3 -c 'import secrets; print("ovrk_" + secrets.token_hex(32))'
```

```json
{
  "server": {
    "host": "127.0.0.1",
    "auth_mode": "api_key",
    "root_api_key": "your-secret-root-key"
  }
}
```

Restart `openviking-server`. User/Admin keys use the strict three-segment format `base64url(account).base64url(user).base64url(secret)` (malformed keys return `401 Invalid API key`). Admin API callers may optionally pass a `seed` to derive a deterministic secret via `sha256(user_id + "\0" + seed)`, which is still verified against stored key material or hashes.

### 2. Create Accounts and Users

Use the Root key to create accounts and their first `ADMIN`, then let the account admin register regular users (see [Admin & ACL API](../../reference/api/admin-and-acl.md) for all endpoints, group management, and key rotation):

```bash
export OV_URL="http://127.0.0.1:1933"
read -r -s ROOT_KEY

# Create account "acme" with admin "team-admin"
curl -sS -X POST "$OV_URL/api/v1/admin/accounts" \
  -H "X-API-Key: $ROOT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"account_id":"acme","admin_user_id":"team-admin"}'
# Save result.user_key as team-admin's Admin key

unset ROOT_KEY
```

After saving `acme-admin` via `ov config`, the team administrator registers ordinary users:

```bash
ov admin register-user acme alice --role user
ov admin register-user acme bob --role user
```

Deliver each `user_key` securely. In `api_key` mode, the server derives `account`, `user`, and `role` strictly from the key—`X-OpenViking-Account` and `X-OpenViking-User` headers are rejected, and an `ADMIN` accesses data as their own User identity. ACL group memberships are resolved server-side from the group registry (`RequestContext.group_ids`) on every request without reissuing keys.

### 3. Client Usage and `--sudo`

Send keys via `X-API-Key: <user-key>` or `Authorization: Bearer <user-key>`, or store them in `~/.openviking/ovcli.conf`:

```json
{
  "url": "http://127.0.0.1:1933",
  "api_key": "<user-key>",
  "root_api_key": "<root-key>"
}
```

```python
import openviking_sdk as ov

client = ov.SyncHTTPClient(url="http://127.0.0.1:1933", api_key="<user-key>")
```

Verify active identity and isolation:

```bash
ov config switch acme-alice
ov health -o json                         # Confirm account_id=acme, user_id=alice, role=user
ov ls viking://~/                         # Resolves to viking://user/alice/
ov --sudo admin list-accounts             # Uses root_api_key (only valid for admin, system, reindex)
```

Alice cannot read `viking://user/bob/...`, and users in another account (for example `beta`) cannot see `acme`'s `viking://resources/...` paths.

## Peer Scoping Under a User

A Peer organizes resources and memories for a stable counterpart (such as `review-agent`) inside a user's space (`viking://user/alice/peers/review-agent/`). Keep `peer_id` as a single path segment without `/`.

- **Request-level access scope (`actor_peer_id`):** restricts the request's Peer view to one Peer (other Peers under `viking://~/peers/` are denied; user-level memories and shared resources remain visible):
  ```bash
  ov --actor-peer-id review-agent ls viking://~/peers
  ov --actor-peer-id review-agent find "review format" --uri viking://~/peers/review-agent/resources
  ```
- **Message-level Peer memory (`peer_id`):** tag messages with `--peer-id` inside a session whose `memory_policy` enables Peer extraction:
  ```bash
  curl -sS -X POST "$OV_URL/api/v1/sessions" \
    -H "X-API-Key: $ALICE_KEY" \
    -H "Content-Type: application/json" \
    -d '{"session_id":"peer-review-a","auto_commit_policy":null,"memory_policy":{"self":{"enabled":false},"peer":{"enabled":true},"memory_types":["preferences"]}}'

  ov session add-message peer-review-a --role user --peer-id review-agent \
    --content "Prefer review recommendations in Issue, Impact, and Recommendation columns."
  ov session commit peer-review-a
  ```

For external participants, a trusted gateway or backend must enforce `actor_peer_id`—a client holding Alice's raw User key can omit or change it. Use distinct Users for hard isolation.

## OIDC Authentication

Install optional auth dependencies in the server environment first:

```bash
uv pip install "openviking[auth]"
```

Configure `server.auth_mode: "oidc"` in `ov.conf` (`issuer` must exactly match the JWT `iss` claim, including any trailing `/`; `jwks_uri` is auto-discovered from `issuer` by default):

```json
{
  "server": {
    "auth_mode": "oidc",
    "oidc": {
      "issuer": "https://your-oidc-provider.com/",
      "client_id": "your-client-id",
      "audience": "openviking",
      "jwks_uri": "https://your-oidc-provider.com/.well-known/jwks.json",
      "token_location": "header",
      "token_header_name": "Authorization",
      "token_header_prefix": "Bearer ",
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

### Identity Mapping and Strict ID Validation

- `account_id.mode` supports `"organization"` (shared account) or `"team"` (per-team isolation). Advanced sources support `"composite"` (`parts` combining claims and literals), `"regex"` + `"regex_group"` extraction, and multi-claim `"claims": ["username", "email", "sub"]` fallback. Never configure a shared fallback user for missing `user_id` claims.
- OpenViking validates mapped `account_id` and `user_id` **without rewriting characters**: IDs must be non-empty, contain only `a-zA-Z0-9_.@-`, must not be `.` or `..`, may contain at most one `@`, and `account_id` must not start with `_`. Invalid values return `401 UNAUTHENTICATED`.
- Providers whose `sub` contains disallowed characters (such as Auth0's `auth0|123`) must issue a dedicated immutable claim (for example `openviking_user_id: "u_1001"`) and map `user_id.claim` to it. Changing a mapped ID changes the user's storage namespace without migrating existing data.

Clients pass the JWT as `Authorization: Bearer <token>`.

## LDAP Authentication

Requires `openviking[auth]`. Search Bind (with a service `bind_dn`) is recommended; Direct Bind uses `user_dn_pattern` (for example `"uid=%s,ou=users,dc=example,dc=com"`):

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

Clients send HTTP Basic Auth (`curl -u alice https://...`). For the `ov` CLI, configure `~/.openviking/ovcli.conf` (restrict file permissions to `0600` and always use HTTPS in production):

```json
{
  "url": "https://openviking.example.com",
  "auth_mode": "ldap",
  "ldap_username": "alice",
  "ldap_password": "your-ldap-password"
}
```

## Trusted Mode

Trusted mode delegates end-user authentication to an upstream gateway or reverse proxy. Every deployment requires a non-empty `server.root_api_key` (even on `127.0.0.1`) to authenticate the trusted upstream.

```json
{
  "server": {
    "auth_mode": "trusted",
    "root_api_key": "your-secret-root-key",
    "host": "127.0.0.1"
  }
}
```

Trusted mode rules:

- Creating accounts or users generates **no** personal API keys; rotating a personal key returns HTTP `412 FAILED_PRECONDITION`.
- Tenant data requests must present `X-API-Key: <root_api_key>`, `X-OpenViking-Account`, and `X-OpenViking-User`.
- Role resolution checks optional `X-OpenViking-Role: user|admin` first (`root` is forbidden), then falls back to the user's registered role (or `USER` if unregistered).
- `/api/v1/admin/*` authorizes as `ROOT` via `root_api_key`; if `X-OpenViking-Account` / `X-OpenViking-User` are also sent, they must match the URL target.
- Observed data-plane identities are asynchronously registered in batches (every 5 minutes by default) without creating keys or modifying existing roles/groups. Set `server.trusted_identity_flush_interval_seconds: 0` to disable.

Client example (`ovcli.conf` / curl / Python SDK):

```json
{
  "url": "http://127.0.0.1:1933",
  "auth_mode": "trusted",
  "api_key": "your-secret-root-key",
  "account": "acme",
  "user": "alice"
}
```

```bash
curl http://127.0.0.1:1933/api/v1/fs/ls?uri=viking:// \
  -H "X-API-Key: your-secret-root-key" \
  -H "X-OpenViking-Account: acme" \
  -H "X-OpenViking-User: alice"
```

Only expose Trusted mode behind a verified internal network boundary or identity-injecting gateway.

## Custom Authentication Plugins and Roles

Built-in modes (`dev`, `api_key`, `trusted`, `oidc`, `ldap`) are implemented as `AuthPlugin` subclasses. Register custom identity sources before startup:

```python
from openviking.server.auth.plugin import AuthPlugin
from openviking.server.auth.registry import register_auth_plugin
from openviking.server.identity import ResolvedIdentity, Role

@register_auth_plugin
class CustomAuthPlugin(AuthPlugin):
    auth_mode = "custom"

    async def resolve_identity(self, request, *, api_key=None, x_openviking_account=None, x_openviking_user=None):
        return ResolvedIdentity(role=Role.USER, account_id="acme", user_id="alice")

    def validate_config(self, config):
        pass

    async def initialize(self, app, service, config):
        pass
```

Key hooks also include `get_request_context_checks(path, identity)` and `can_skip_api_key_for_bot_proxy()`. Custom roles can be registered dynamically with an explicit token allowlist (numeric ranks no longer grant implicit `ADMIN` permissions):

```python
Role.register("reviewer")
Role.register("operator", allowed_token_roles={Role.ADMIN, Role.USER})
```

## Troubleshooting

| Symptom | Cause & Resolution |
| --- | --- |
| Server refuses to start on `0.0.0.0` | `dev` mode cannot bind non-loopback; configure `api_key`, `oidc`, `ldap`, or `trusted` |
| Root key fails on `ls` / `find` / `sessions` | `ROOT` has no tenant binding in `api_key` mode; use a User or Admin key |
| OIDC `401 UNAUTHENTICATED` | Check exact `issuer` trailing slash, JWKS reachability, token expiry, and illegal characters in mapped IDs (such as `\|`) |
| LDAP connection / bind / empty user search | Verify port (`636` LDAPS vs `389` StartTLS), `bind_dn`/`bind_password`, `base_dn`, and `user_search_filter` with `ldapsearch` |
| CLI debug | Run `ov config validate` and `RUST_LOG=debug ov ls viking://` |

## Related Documentation

- [Access Control & Knowledge Sharing](access-control.md)
- [OAuth 2.1 for MCP Clients](oauth.md)
- [Encryption & Public Access](encryption-and-proxy.md)
- [Multi-Tenant & Access Control Concepts](../../concepts/multi-tenant-and-access.md)
- [Admin & ACL API Reference](../../reference/api/admin-and-acl.md)
