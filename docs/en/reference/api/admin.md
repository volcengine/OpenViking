---
description: HTTP API reference for multi-tenant accounts, users, groups, frozen files, runtime configuration, memory templates, and metric inventory.
---

# Admin API

Manage accounts, users, groups, frozen file lists, runtime configuration, account memory templates, server restart, and offline metric inventory.

- **Authentication**: Available in both `api_key` and `trusted` modes. In `api_key` mode, the caller's role is derived from the API key. In `trusted` mode, presenting `server.root_api_key` to `/api/v1/admin/*` authorizes as `ROOT`; omit identity headers or ensure they match the URL target.
- **Conventions**: Unless noted otherwise, endpoints return the standard JSON envelope documented in [HTTP API & SDK Conventions](overview.md). For CLI usage (`ov --sudo admin ...`), see the [CLI Reference](../cli/ov.md).

## Roles & Permissions

| Role | Scope |
|------|-------|
| `ROOT` | System administrator (`server.root_api_key`) with full access across all accounts |
| `ADMIN` | Account administrator; manages resources and non-`GLOBAL` users within its own account |
| `USER` | Regular user; manages own settings and own personal API key |
| `GLOBAL` | Account-scoped data-plane identity (typically for agents); creation-only, managed exclusively by `ROOT`, observable in listings by other roles |

| Capability | ROOT | ADMIN (own account) | USER | GLOBAL |
|------------|------|---------------------|------|--------|
| Create, list, get, delete accounts | Yes | No | No | No |
| Register/remove users, manage groups & frozen files | Yes | Yes (non-GLOBAL) | No | No |
| List users / observe GLOBAL existence | Yes | Yes | Yes (own account) | Self only |
| Change role (`user` <-> `admin`) | Yes | Yes (non-GLOBAL) | No | No |
| Create/delete/rotate/group-edit GLOBAL identity | Yes | No | No | No |
| Read/patch user settings | Yes | Yes (non-GLOBAL) | Self only | No |
| Rotate user API key (`api_key` mode only) | Yes | Yes (non-GLOBAL) | Self (personal key) | No |
| Cluster config, model probe, restart, metric inventory | Yes | No | No | No |
| Account config & memory templates | Yes | Yes (non-infra sections) | No | No |

## Accounts

| Method | Path | Role | Summary |
|--------|------|------|---------|
| `POST` | `/api/v1/admin/accounts` | `ROOT` | Create an account and its first admin user |
| `GET` | `/api/v1/admin/accounts` | `ROOT` | List accounts in creation order (`name`, `query`, `limit`, `page`) |
| `GET` | `/api/v1/admin/accounts/{account_id}` | `ROOT` | Credential-free O(1) existence and metadata lookup (`404` if absent) |
| `DELETE` | `/api/v1/admin/accounts/{account_id}` | `ROOT` | Revoke account immediately and enqueue durable cleanup (`202 Accepted`) |

**Create body (`POST /api/v1/admin/accounts`)**:
- `account_id` (string, required): Unique account ID (at most 255 UTF-8 bytes on file-backed stores).
- `admin_user_id` (string, required): First `admin` user ID (at most 255 characters).
- `seed` (string, optional): Deterministic API key seed (`sha256(user_id + "\0" + seed)`). Omit for random keys; unused in `trusted` mode, where `user_key` is omitted from the response.
- `user_config` (object, optional): Initial settings for the first admin (`add_targets`, `memory_policy`, `privacy`, `ttl`).
- `settings` (object, optional): Initial account runtime configuration (`ROOT`-only). Create-only `vectordb` and `embedding` identity fields can only be set here; validated before creating storage so failures leave no partial state.

**List query parameters (`GET /api/v1/admin/accounts`)**: `name` (`*`/`?` wildcard), `query` (case-insensitive substring), `limit` (`>= 1`), `page` (`>= 1`, requires `limit`).

**Deletion contract (`DELETE /api/v1/admin/accounts/{account_id}`)**:
- Irreversible. Immediately fences the account (rejecting its keys and requests) and returns `202` with `{"account_id", "status": "deleting", "task_id"}`.
- Poll `GET /api/v1/tasks/{task_id}` as `ROOT` (`pending` -> `running` -> `completed` | `failed`). Repeated delete calls during cleanup return the same task; calling after `failed` creates a retry task. Accounts cannot be recreated until `completed`; remote vector indexes may briefly lag after completion.

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-key>" \
  -d '{"account_id": "acme", "admin_user_id": "alice"}'

curl -X GET "http://localhost:1933/api/v1/admin/accounts?name=*acme*&limit=50&page=1" \
  -H "X-API-Key: <root-key>"

curl -X GET http://localhost:1933/api/v1/admin/accounts/acme \
  -H "X-API-Key: <root-key>"

curl -X DELETE http://localhost:1933/api/v1/admin/accounts/acme \
  -H "X-API-Key: <root-key>"
```

Create response (`user_key` omitted in `trusted` mode):

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "admin_user_id": "alice",
    "user_key": "7f3a9c1e..."
  }
}
```

Single-account lookup response (`task_id` included only when `status` is `"deleting"`; never returns credentials):

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "created_at": "2026-10-20T03:00:00Z",
    "user_count": 2,
    "status": "active"
  }
}
```

**SDK methods** (create-time `settings` is HTTP-only):
- Python: `admin_create_account`, `admin_list_accounts`, `admin_delete_account`
- TypeScript: `adminCreateAccount`, `adminListAccounts`, `adminGetAccount`, `adminDeleteAccount`
- Go: `AdminCreateAccount`, `AdminCreateAccountWithOptions`, `AdminListAccounts`, `AdminDeleteAccount`

## Users & User Settings

| Method | Path | Role | Summary |
|--------|------|------|---------|
| `POST` | `/api/v1/admin/accounts/{account_id}/users` | `ROOT`, `ADMIN` | Register a user (`user_id`, `role`, optional `seed`, `user_config`) |
| `GET` | `/api/v1/admin/accounts/{account_id}/users` | `ROOT`, `ADMIN`, `USER` | List active users (`name`, `role`, `query`, `limit`, `page`, `include_credentials`, `include_summary`) |
| `GET` | `/api/v1/admin/accounts/{account_id}/users/{user_id}` | `ROOT`, `ADMIN` | Credential-free O(1) lookup returning `{"user_id", "role"}` (`404` if absent) |
| `DELETE` | `/api/v1/admin/accounts/{account_id}/users/{user_id}` | `ROOT`, `ADMIN` | Revoke key immediately and enqueue durable cleanup (`202 Accepted`) |
| `PUT` | `/api/v1/admin/accounts/{account_id}/users/{user_id}/role` | `ROOT`, `ADMIN` | Change role between `"user"` and `"admin"` (`{"role": "..."}`) |
| `POST` | `/api/v1/admin/accounts/{account_id}/users/{user_id}/key` | `ROOT`, `ADMIN`, `USER` (self) | Rotate API key (optional `{"seed": "..."}`) |
| `GET` | `/api/v1/admin/accounts/{account_id}/users/{user_id}/settings` | `ROOT`, `ADMIN`, `USER` (self) | Read effective `add_targets`, `memory_policy`, `privacy`, and explicit `ttl` |
| `PATCH` | `/api/v1/admin/accounts/{account_id}/users/{user_id}/settings` | `ROOT`, `ADMIN`, `USER` (self) | Three-state sparse update of user settings |
| `GET` | `/api/v1/user-settings/add-locations` | Authenticated user | **Deprecated**: read own `add_targets` |
| `PATCH` | `/api/v1/user-settings/add-locations` | Authenticated user | **Deprecated**: update own `add_targets` |
| `DELETE` | `/api/v1/user-settings/add-locations` | Authenticated user | **Deprecated**: clear own `add_targets` override |

**User lifecycle rules**:
- `role` on registration defaults to `"user"`; `"admin"` is allowed for `ROOT`/`ADMIN`; `"global"` is `ROOT`-only; `"root"` cannot be minted. `GLOBAL` roles cannot be promoted or demoted—delete and recreate instead.
- `PUT .../role` accepts case-insensitive `"user"` or `"admin"` and stores/returns lowercase.
- `DELETE .../users/{user_id}` cannot delete an account's last `admin`. Deleting users are omitted from `GET .../users` immediately.
- `POST .../key` immediately invalidates the previous key (unless reusing the same `seed`). `USER` self-rotation requires personal API key auth (not OAuth/OIDC/LDAP/trusted). In `trusted` mode, returns `412 FAILED_PRECONDITION` for `ROOT`/`ADMIN` and `403 PERMISSION_DENIED` for `USER`.

**Credential visibility & summary (`GET .../users`)**:
- `include_credentials` (bool, default `true`): `ROOT` receives plaintext `api_key`; `ADMIN` receives own plaintext `api_key`, masked `key_prefix` (last 4 secret chars) for others, and only `api_key_available` for `GLOBAL`; `USER` (personal key auth only) receives own key only. Set `include_credentials=false` to return `{user_id, role, api_key_available}` (no keys/prefixes; `USER` sees availability only on its own row). `trusted` mode omits credentials.
- `include_summary=true` wraps the result in `{"users", "total", "account_total", "manager_count", "key_count"}` (`key_count` omitted for `USER`).

**User settings schema (`GET`/`PATCH .../users/{user_id}/settings`)**:
- `add_targets`: Sparse update (`null` restores `server.user_config_defaults.add_targets`; `add_targets: null` clears all overrides). `resource_uri` must be under `viking://resources`, `viking://~/resources`, or `viking://~/peers/{peer_id}/resources`; `skill_uri` must be `viking://~/skills` or `viking://agent/skills`.
- `memory_policy`: Controls `memory_types` (`experiences` expands to `cases`, `trajectories`, `experiences`). Send `{"memory_policy": null}` to clear override and inherit defaults; `{}` is an explicit policy.
- `ttl`: Returns explicit user TTL overrides only.
- `privacy`: `mode` (`off` | `registered` | `auto` | `auto_strict`, default `off`), `restore` (bool, default `true`), `custom_rules` (unique `id` + `prefix`/`min_length` or Rust `regex`, default `[]`), `never_mask` (exact strings, default `[]`). Arrays replace wholesale; `{"privacy": null}` clears overrides.

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts/acme/users \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"user_id": "bob", "role": "user"}'

curl -X PATCH http://localhost:1933/api/v1/admin/accounts/acme/users/bob/settings \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"add_targets": {"resource_uri": "viking://~/resources/project-a"}, "privacy": {"mode": "auto"}}'
```

Register response:

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "user_id": "bob",
    "user_key": "d91f5b2a..."
  }
}
```

**SDK methods**:
- Python: `admin_register_user`, `admin_list_users`, `admin_remove_user`, `admin_set_role`, `admin_regenerate_key`
- TypeScript: `adminRegisterUser`, `adminListUsers`, `adminGetUser`, `adminRemoveUser`, `adminSetRole`, `adminRegenerateKey`
- Go: `AdminRegisterUser`, `AdminRegisterUserWithOptions`, `AdminListUsers`, `AdminRemoveUser`, `AdminSetRole`, `AdminRegenerateKey`, `AdminRegenerateKeyWithOptions`

## Groups

Groups belong to a single account, cannot be nested, and allow one ACL principal (`group:{group_id}`) to authorize multiple same-account users. `group_id` follows `user_id` identifier rules.

| Method | Path | Role | Summary |
|--------|------|------|---------|
| `POST` | `/api/v1/admin/accounts/{account_id}/groups` | `ROOT`, `ADMIN` | Create an empty group (`{"group_id": "..."}`) |
| `GET` | `/api/v1/admin/accounts/{account_id}/groups` | `ROOT`, `ADMIN` | List groups in the account |
| `DELETE` | `/api/v1/admin/accounts/{account_id}/groups/{group_id}` | `ROOT`, `ADMIN` | Delete a group and its memberships (empty or non-empty; preserves users) |
| `GET` | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | `ROOT`, `ADMIN` | List member user IDs (`{"group_id", "members"}`) |
| `PUT` | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | `ROOT`, `ADMIN` | Atomically add `{"user_ids": [...]}` (1–1000 existing users; returns `{"added": true}`) |
| `DELETE` | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | `ROOT`, `ADMIN` | Atomically remove `{"user_ids": [...]}` (1–1000 IDs; returns `{"removed": bool}`) |

- Membership updates take effect on the next request without rewriting ACLs. Deleting a user removes all its memberships.
- Only `ROOT` may add or remove a `GLOBAL` member, or delete a group containing a `GLOBAL` member.

**HTTP API**

```bash
curl -X PUT http://localhost:1933/api/v1/admin/accounts/acme/groups/engineering/members \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"user_ids": ["alice", "bob"]}'
```

```json
{
  "status": "ok",
  "result": {
    "added": true
  }
}
```

**SDK methods**: Python `admin_create_group`, `admin_list_groups`, `admin_list_group_members`, `admin_add_group_member`, `admin_remove_group_member`, `admin_delete_group`; Go uses matching PascalCase names.

## Frozen Files

Maintain persistent write-protection paths for an ordinary `USER` identity (including agents running as `USER`). Operations inspect authorization metadata only and never read or expose the target file.

| Method | Path | Role | Summary |
|--------|------|------|---------|
| `GET` | `/api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file?path={path}` | `ROOT`, `ADMIN` | Check whether `path` is in the user's frozen list (`path` required) |
| `PUT` | `/api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file` | `ROOT`, `ADMIN` | Freeze or unfreeze `{"path": "...", "frozen": true\|false}` |

- **Limits & path rules**: Up to **10** frozen paths per `USER`. Freezing requires a `USER` target (`GLOBAL` is rejected for non-`ROOT`); unfreezing stays allowed after role changes, and user deletion clears frozen rules. `path` is relative to the user root, case-sensitive, strict literal (no globs, URIs, encoded escapes, `..`, or storage-internal filenames; at most 255 bytes per segment).
- **Behavior & errors**: Idempotent; the target file need not exist. Blocks writes, appends, deletes, moves, replacements, ancestor delete/move, intersecting copies, background writes, and version restores (independent of `stat.isLocked` and cannot be bypassed by `bypass_acl` or leases). Blocked mutations return `403 PERMISSION_DENIED` with `details.reason = "admin_file_frozen"`. Reads are unaffected.

**HTTP API**

```bash
curl -X PUT http://localhost:1933/api/v1/admin/accounts/acme/users/agent-a/frozen-file \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"path": "skills/example/SKILL.md", "frozen": true}'
```

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "user_id": "agent-a",
    "path": "skills/example/SKILL.md",
    "frozen": true
  }
}
```

## Runtime Configuration & Server Restart

| Method | Path | Role | Summary |
|--------|------|------|---------|
| `GET` | `/api/v1/admin/configuration` | `ROOT` | Read Cluster runtime `settings`, or startup `ov.conf` with `source=file` (optional `account_id`) |
| `PATCH` | `/api/v1/admin/configuration` | `ROOT` | Three-state patch (`source=runtime`), or preview/save `ov.conf` (`source=file`, optional `dry_run=true`) |
| `GET` | `/api/v1/admin/accounts/{account_id}/configuration` | `ROOT`, `ADMIN` | Read explicit Account `settings` + effective `agent_evolution.enabled` (optional query `path` for TTL lookup) |
| `PATCH` | `/api/v1/admin/accounts/{account_id}/configuration` | `ROOT`, `ADMIN` | Three-state patch of Account runtime `settings` |
| `POST` | `/api/v1/admin/configuration/test-model` | `ROOT` | Probe draft `vlm` or `embedding` connection without saving (`Cache-Control: no-store`) |
| `POST` | `/api/v1/admin/restart` | `ROOT` | Request graceful restart of single-worker `openviking-server` (`202 Accepted`) |
| `GET` | `/api/v1/admin/agent-evolution` | `ROOT`, `ADMIN` | **Deprecated**: read effective Agent Evolution switch (`ROOT` targets default account) |
| `PUT` | `/api/v1/admin/agent-evolution` | `ROOT`, `ADMIN` | **Deprecated**: set `{"enabled": bool}` |
| `GET` | `/api/v1/admin/accounts/{account_id}/settings` | `ROOT`, `ADMIN` | **Deprecated**: read legacy `agent_evolution` + `acl` switches |
| `PATCH` | `/api/v1/admin/accounts/{account_id}/settings` | `ROOT`, `ADMIN` | **Deprecated**: patch legacy `agent_evolution` / `acl` (`null`/omitted = no-op; empty `acl: {}` = disabled) |

**Three-state PATCH semantics**: In `{"settings": {...}}`, absent keys stay unchanged, `null` removes that layer's override, concrete values update, objects merge recursively, arrays replace wholesale, and `{}` remains an explicit empty object. Unknown paths or out-of-surface fields return `400 INVALID_ARGUMENT`. Cluster runtime currently exposes `agent_evolution` (and `ttl`); other Cluster sections are startup-only.

**Account `settings` surface**:

| Section | Access | Lifecycle | Fields & fallback rules |
|---------|--------|-----------|-------------------------|
| `acl` | `ROOT`, `ADMIN` | Dynamic | `enabled` (bool, default `false`, no Cluster fallback) |
| `output_language_override` | `ROOT`, `ADMIN` | Dynamic | String (`null` uses Cluster, `""` auto-detects) |
| `memory` | `ROOT`, `ADMIN` | Dynamic | `extraction_enabled` (bool, default `true` in section; absent/`null` uses Cluster) |
| `agent_evolution` | `ROOT`, `ADMIN` | Dynamic | `enabled` (bool, default `false`; absent section falls back to Cluster) |
| `github` | `ROOT`, `ADMIN` | Dynamic | `token` (string, default `""`, no Cluster fallback) |
| `feishu` | `ROOT`, `ADMIN` | Dynamic | `app_id`, `app_secret`, `max_rows_per_sheet`, `max_records_per_table`, `download_images`, `request_timeout` (`domain` is Cluster-only; absent section uses Cluster) |
| `parser_api` | `ROOT` only | Dynamic | Nonblank `api_key` (absent section uses Cluster key) |
| `vlm`, `query_planner` | `ROOT` only | Dynamic | Required `model` + non-empty `credentials[]` (`provider`: `volcengine\|openai\|azure\|kimi\|glm\|litellm\|openai-codex`, optional `id`, `model`, `api_key`, `api_base`, `api_version`, `forward_api_key`, `extra_headers`, `extra_request_body` without `stream`, `reasoning_effort`, `keepalive_expiry`, `max_tokens`), optional `timeout`. Precedence: Account `query_planner` -> Account `vlm` -> Cluster `query_planner` -> Cluster `vlm` |
| `embedding` | `ROOT` only | Mixed | **Create-only** (`POST /api/v1/admin/accounts`): mode presence (`dense`/`sparse`/`hybrid`, `hybrid` exclusive), `text_source` (`content_only`/`summary_first`), `max_input_tokens` (`>= 100`), mode `model`, `dimension`, `input`, `query_param`, `document_param`, `version`. **Dynamic**: `max_concurrent`, `max_retries`, `circuit_breaker.*`, mode `credentials[]` (ordered failover; each credential satisfies its provider auth independently), `failback_timeout_seconds`, `failback_request_count` |
| `vectordb` | `ROOT` only | **Create-only** | Remote backends only (`http`, `volcengine`, `vikingdb`): `backend`, `name`, `url` (`http`), `project` (default `default`), `index_name`, `distance_metric` (`cosine`/`l2`/`ip`), `dimension` (must match effective embedding), `sparse_weight`, plus `volcengine.*` or `vikingdb.*` (`host`, `headers`) |

- `ADMIN` `GET` omits `ROOT`-only sections; `ADMIN` `PATCH` touching them (including `null`) returns `403 PERMISSION_DENIED`.
- Every `embedding`/`vectordb` write validates the effective pair before persisting; no automatic historical vector migration occurs, and runtime errors never fall back to another account or Cluster VectorDB.
- **File mode (`source=file`)**: `GET /api/v1/admin/configuration?source=file` returns `content`, `revision`, `overrides`, `restart` (`supported`, `instance_id`, `restarting`, `rolled_back`), and `form_readonly: true` if env vars (`$` or `%VAR%`) appear. Save with `PATCH /api/v1/admin/configuration?source=file` passing full `content` and previous `revision` (or `dry_run=true` with optional `settings` to preview).
- **Model probe (`POST /api/v1/admin/configuration/test-model`)**: Body `{kind: "vlm"|"embedding", config, fallback?, thinking?, mode?: "dense"|"sparse"|"hybrid"}`; returns `{"ok": bool, "ms": int}` with redacted provider errors.
- **Restart (`POST /api/v1/admin/restart`)**: Body `{"revision": "<saved-revision>"}`. Supported only on single-worker `openviking-server` CLI (`412 FAILED_PRECONDITION` otherwise; `400 INVALID_ARGUMENT` on stale revision or invalid config). Returns `202` with `restart` state; poll `GET /api/v1/admin/configuration?source=file` until `instance_id` changes and `restarting` is `false`. Startup failures automatically roll back once (`rolled_back: true`). See [Server Configuration](../config/server.md).

**HTTP API**

```bash
curl -X PATCH http://localhost:1933/api/v1/admin/accounts/acme/configuration \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"settings": {"acl": {"enabled": true}, "agent_evolution": {"enabled": true}}}'
```

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "settings": {
      "acl": {"enabled": true},
      "agent_evolution": {"enabled": true}
    }
  }
}
```

## Account Memory Templates

Customize extraction descriptions and `events` rendering for one account (`ROOT` or own-account `ADMIN`; HTTP-only).

| Method | Path | Summary |
|--------|------|---------|
| `GET` | `/api/v1/admin/accounts/{account_id}/memory-templates` | List the 4 editable templates with `defaults` and `effective` |
| `GET` | `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | Read one template (`status`: `system_default` or `custom`, `updated_at`, `defaults`, `effective`) |
| `PUT` | `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | Complete omitted fields from deployment defaults and publish override |
| `DELETE` | `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | Remove override and restore deployment defaults (idempotent) |

**Editable allowlist** (all other types and schema attributes remain locked):

| `memory_type` | Editable paths |
|---------------|----------------|
| `profile` | `description`, `fields.content.description` |
| `events` | `description`, `fields.event_name.description`, `fields.summary.description`, `content_template` |
| `preferences` | `description`, `fields.topic.description`, `fields.content.description` |
| `entities` | `description`, `fields.category.description`, `fields.name.description`, `fields.content.description` |

- `PUT` fills omitted values from **deployment defaults** (not previous overrides). To preserve existing customizations, `GET` `effective`, edit it, then `PUT` the object. Submitting values identical to defaults removes the override (`status: "system_default"`, `updated_at: null`). Locked edits, unknown keys, or invalid Jinja return `400 INVALID_ARGUMENT` with `error.details` (`field`, `reason`, `line`). Changes apply to subsequent extractions and do not rewrite existing memories.
- **Limits & Jinja sandbox**: Serialized YAML `<= 1 MiB`, each `description` `<= 50,000` Unicode code points, `content_template` `<= 64 KiB` UTF-8, `<= 2048` AST nodes, `<= 1 MiB` rendered output. Descriptions expose only `language`; customized `events.content_template` exposes `event_name`, `goal`, `summary`, `ranges`, `no_conversation_source`, and read-only `extract_context` helpers (`get_event_content`, `get_resource_event_content`, `get_first_message_time_from_ranges`, `get_first_message_time_with_weekday_from_ranges`, `get_year`, `get_month`, `get_day`) inside restricted Jinja (`if/elif/else`, `set`, non-nested `for` up to 32 items, `.upper()/.lower()/.strip()`, `| upper/lower/trim/default`, tests `defined/undefined/none/string`). An exact byte-match to the deployment default `content_template` uses the deployment renderer.

**HTTP API**

```bash
curl -X PUT http://localhost:1933/api/v1/admin/accounts/acme/memory-templates/profile \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"description": "Remember business facts in concise English."}'
```

## Metric Inventory & Reserved Endpoints

| Method | Path | Role | Summary |
|--------|------|------|---------|
| `GET` | `/api/v1/admin/metric-inventory` | `ROOT` | Stream `application/x-ndjson` metadata inventory (`account_id`, `page_size` 1–1000, default `500`) |
| `POST` | `/api/v1/admin/migrate` | `ROOT` | Reserved migration endpoint; currently returns `400 INVALID_ARGUMENT` (`401` unauth, `403` non-ROOT) |

`GET /api/v1/admin/metric-inventory` exports account scopes, user IDs/roles, and file/skill/vector metadata without contents, vector values, or credentials. Unlike regular JSON endpoints, it streams NDJSON lines (`event_name`: `inventory_scope`, `inventory_user`, `inventory_file`, `inventory_skill`, `inventory_vector_record`) ending with `inventory_batch_end`. It represents a scan window (not an atomic snapshot): require a final `status: "complete"` marker before replacing an existing inventory (`status: "failed"` omits `consistency`).

**HTTP API**

```bash
curl --no-buffer "http://localhost:1933/api/v1/admin/metric-inventory?account_id=acme&page_size=500" \
  -H "X-API-Key: <root-key>"
```

Final NDJSON marker:

```json
{
  "event_name": "inventory_batch_end",
  "status": "complete",
  "row_count": 42,
  "scan_started_at": 1794268800000,
  "scan_finished_at": 1794268800010,
  "consistency": "scan_window"
}
```

## Related Documentation

- [HTTP API & SDK Conventions](overview.md)
- [ACL API](acl.md)
- [Privacy Configs API](privacy.md)
- [Server Configuration](../config/server.md)
- [CLI Command Reference](../cli/ov.md)
- [Authentication & Multi-Tenancy](../../operate/security/authentication.md)
