# Admin (Multi-tenant)

Manage accounts (workspaces), users, roles, API keys, frozen files, groups, runtime configuration, memory templates, user settings, and offline reporting in multi-tenant deployments. All JSON endpoints (except streaming `metric-inventory`) use the [standard response envelope](01-overview.md#response-format).

**Deployment modes**: Available in both `api_key` and `trusted` deployments. In `api_key` mode, the effective role derives from the presented API key. In `trusted` mode, ordinary data requests still derive role/identity from `X-OpenViking-Account` + `X-OpenViking-User`, while `/api/v1/admin/*` requests presenting the configured `server.root_api_key` are authorized as `ROOT` (identity headers may be omitted, or must match the URL's account/user).

## Roles, Permissions & CLI `--sudo`

| Role | Scope |
|------|-------|
| `ROOT` | System administrator with full access (originates exclusively from `server.root_api_key`) |
| `ADMIN` | Workspace administrator managing non-GLOBAL users, groups, settings, and templates within its own account |
| `USER` | Regular account user |
| `GLOBAL` | Account-scoped data-plane identity (typically agents); creation-only, managed exclusively by `ROOT`, observable by other account roles |

| Operation | ROOT | ADMIN | USER | GLOBAL |
|-----------|------|-------|------|--------|
| Create / list / delete workspace | Y | N | N | N |
| List users | Y | Y (own account) | Y (own account) | N |
| Register / remove users, change role (`USER` <-> `ADMIN`) | Y | Y (own account, non-GLOBAL) | N | N |
| Create / destroy / rotate / change groups of `GLOBAL` | Y | N | N | N |
| Observe `GLOBAL` existence | Y | Y (own account) | Y (own account) | Y (self) |
| Change an existing role to or from `GLOBAL` | N | N | N | N |
| Manage groups, membership, frozen files, memory templates | Y | Y (own account, non-GLOBAL) | N | N |
| Read / update User settings | Y | Y (own account, non-GLOBAL) | Y (self) | N |
| Regenerate user key (`api_key` mode only) | Y | Y (own account, non-GLOBAL) | Y (own personal key) | N |

**CLI `--sudo`**: Configure `root_api_key` in `~/.openviking/ovcli.conf` (`{"url":"http://localhost:1933","api_key":"<user-key>","root_api_key":"<root-key>"}`) and pass `--sudo` on `ov --sudo admin`, `ov --sudo system`, `ov --sudo reindex`, or `ov --sudo task status|list`. `--sudo` fails on regular data commands or when `root_api_key` is unset.

## Endpoint Overview

| Domain | Method | Path | Auth | Purpose |
|--------|--------|------|------|---------|
| **Accounts** | `POST` | `/api/v1/admin/accounts` | `ROOT` | Create workspace, first admin, and optional initial settings |
| | `GET` | `/api/v1/admin/accounts` | `ROOT` | List workspaces with wildcard/substring filter and pagination |
| | `GET` | `/api/v1/admin/accounts/{account_id}` | `ROOT` | O(1) credential-free account existence & metadata probe |
| | `DELETE` | `/api/v1/admin/accounts/{account_id}` | `ROOT` | Asynchronously delete workspace and all data (`202`) |
| **Users & Keys** | `POST` | `/api/v1/admin/accounts/{account_id}/users` | `ROOT / ADMIN` | Register user (`global` is `ROOT`-only) |
| | `GET` | `/api/v1/admin/accounts/{account_id}/users` | `ROOT / ADMIN / USER` | List active users with role-based credential visibility |
| | `GET` | `/api/v1/admin/accounts/{account_id}/users/{user_id}` | `ROOT / ADMIN` | O(1) credential-free user membership probe |
| | `DELETE` | `/api/v1/admin/accounts/{account_id}/users/{user_id}` | `ROOT / ADMIN` | Revoke key and asynchronously delete user data (`202`) |
| | `PUT` | `/api/v1/admin/accounts/{account_id}/users/{user_id}/role` | `ROOT / ADMIN` | Change role between `user` and `admin` |
| | `POST` | `/api/v1/admin/accounts/{account_id}/users/{user_id}/key` | `ROOT / ADMIN / USER` | Regenerate user API key (`api_key` mode only) |
| | `GET` | `/api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file?path={path}` | `ROOT / ADMIN` | Query whether a user path is frozen (metadata-only) |
| | `PUT` | `/api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file` | `ROOT / ADMIN` | Freeze or unfreeze a `USER` file path |
| **Groups** | `POST` | `/api/v1/admin/accounts/{account_id}/groups` | `ROOT / ADMIN` | Create an empty account-scoped group |
| | `GET` | `/api/v1/admin/accounts/{account_id}/groups` | `ROOT / ADMIN` | List groups in an account |
| | `DELETE` | `/api/v1/admin/accounts/{account_id}/groups/{group_id}` | `ROOT / ADMIN` | Delete a group and all memberships (empty or non-empty) |
| | `GET` | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | `ROOT / ADMIN` | List group member user IDs |
| | `PUT` | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | `ROOT / ADMIN` | Atomically add 1–1000 existing users to a group |
| | `DELETE` | `/api/v1/admin/accounts/{account_id}/groups/{group_id}/members` | `ROOT / ADMIN` | Atomically remove 1–1000 users from a group |
| **Configuration** | `GET` | `/api/v1/admin/configuration` | `ROOT` | Read Cluster runtime overrides or `ov.conf` file |
| | `PATCH` | `/api/v1/admin/configuration` | `ROOT` | Update Cluster runtime overrides, preview, or save `ov.conf` |
| | `GET` | `/api/v1/admin/accounts/{account_id}/configuration` | `ROOT / ADMIN` | Read explicit Account settings (+ effective `agent_evolution`) |
| | `PATCH` | `/api/v1/admin/accounts/{account_id}/configuration` | `ROOT / ADMIN` | Three-state PATCH for dynamic Account settings |
| | `POST` | `/api/v1/admin/configuration/test-model` | `ROOT` | Probe draft VLM/Embedding connection without saving |
| | `POST` | `/api/v1/admin/restart` | `ROOT` | Gracefully restart single-worker CLI server (`202`) |
| **Memory Templates** | `GET` | `/api/v1/admin/accounts/{account_id}/memory-templates` | `ROOT / ADMIN` | List the four editable memory templates & defaults |
| | `GET` | `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | `ROOT / ADMIN` | Read one memory template |
| | `PUT` | `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | `ROOT / ADMIN` | Complete from defaults and publish one template |
| | `DELETE` | `/api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` | `ROOT / ADMIN` | Remove template override and restore deployment defaults |
| **User Settings** | `GET` | `/api/v1/admin/accounts/{account_id}/users/{user_id}/settings` | `ROOT / ADMIN / USER` | Read effective `add_targets`, `memory_policy`, `privacy`, explicit `ttl` |
| | `PATCH` | `/api/v1/admin/accounts/{account_id}/users/{user_id}/settings` | `ROOT / ADMIN / USER` | Sparse PATCH for user settings |
| **Reporting & Ops** | `GET` | `/api/v1/admin/metric-inventory` | `ROOT` | Stream `application/x-ndjson` metadata inventory |
| | `POST` | `/api/v1/admin/migrate` | `ROOT` | Reserved migration route (returns `400 INVALID_ARGUMENT`) |
| **Deprecated** | `GET` / `PUT` | `/api/v1/admin/agent-evolution` | `ROOT / ADMIN` | Legacy Agent Evolution toggle (use Account Configuration) |
| | `GET` / `PATCH` | `/api/v1/admin/accounts/{account_id}/settings` | `ROOT / ADMIN` | Legacy ACL + Agent Evolution settings (use Account Configuration) |
| | `GET` / `PATCH` / `DELETE` | `/api/v1/user-settings/add-locations` | `USER / ADMIN / ROOT` | Legacy current-user add locations (use User Settings) |

## Accounts

### Create Account
`POST /api/v1/admin/accounts` · Auth: `ROOT` — Creates a workspace, registers its first admin user, initializes directories, and optionally applies initial `user_config` and `settings`. Validates effective VLM/Embedding/VectorDB configuration before creating storage (no model calls or remote provisioning; failures roll back cleanly). Account-level namespace isolation settings are no longer supported (use user-scoped namespaces and `peer_id`).

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Body | `string` | Yes | - | Workspace ID (`<= 255` UTF-8 bytes for new file-backed accounts; trusted auto-registration also rejects oversized new IDs while existing ones remain readable) |
| `admin_user_id` | Body | `string` | Yes | - | First admin user ID (`<= 255` chars across account-store providers) |
| `seed` | Body | `string` | No | `null` | Deterministic API key seed (`sha256(user_id + "\0" + seed)`); omit for random key; unused in `trusted` mode |
| `user_config` | Body | `object` | No | `null` | Initial first-admin config: `add_targets.resource_uri` (`viking://resources[/...]`, `viking://~/resources[/...]`, `viking://~/peers/{peer_id}/resources[/...]`), `add_targets.skill_uri` (`viking://~/skills` or `viking://agent/skills`), `memory_policy`, `ttl`, `privacy` |
| `settings` | Body | `object` | No | `null` | Initial Account runtime config (ROOT-only, HTTP-only): `feishu`, `github`, `acl`, `agent_evolution`, `output_language_override`, `memory`, `parser_api`, `vlm`, `query_planner`, `embedding`, `vectordb`. Create-only `vectordb` and Embedding fields must be set here (see [Account Configuration Schema](#account-configuration-schema)) |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts -H "Content-Type: application/json" -H "X-API-Key: <root-key>" \
  -d '{"account_id":"acme","admin_user_id":"alice","user_config":{"add_targets":{"resource_uri":"viking://~/resources","skill_uri":"viking://~/skills"}}}'
```
**Response**
```json
{"status": "ok", "result": {"account_id": "acme", "admin_user_id": "alice", "user_key": "7f3a9c1e..."}}
```
**Response fields**: `account_id`, `admin_user_id`, `user_key` (omitted in `trusted` mode). Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `409 ALREADY_EXISTS`.
**SDK**: Python `client.admin_create_account(account_id, admin_user_id, user_config=None, seed=None)` · TypeScript `client.adminCreateAccount(accountId, adminUserId, { userConfig, seed })` · Go `client.AdminCreateAccount(ctx, accountID, adminUserID)` / `client.AdminCreateAccountWithOptions(ctx, accountID, adminUserID, &AdminCreateAccountOptions{UserConfig, Seed})` (`settings` is HTTP-only)

### List Accounts
`GET /api/v1/admin/accounts` · Auth: `ROOT` — Lists registered workspaces in creation order with optional wildcard/substring filtering and pagination.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `name` | Query | `string` | No | `null` | Wildcard (`*`, `?`) filter on `account_id` |
| `query` | Query | `string` | No | `null` | Case-insensitive substring match on `account_id` |
| `limit` | Query | `integer` | No | `null` | Page size (`>= 1`); omit to return all matches |
| `page` | Query | `integer` | No | `1` | 1-based page number (applies only when `limit` is set) |

**Request**
```bash
curl -H "X-API-Key: <root-key>" "http://localhost:1933/api/v1/admin/accounts?name=*acme*&limit=50&page=1"
```
**Response**
```json
{"status": "ok", "result": [{"account_id": "default", "created_at": "2026-02-12T10:00:00Z", "user_count": 1, "status": "active"}, {"account_id": "acme", "created_at": "2026-02-13T08:00:00Z", "user_count": 2, "status": "active"}]}
```
**Response fields**: Array of `{account_id, created_at, user_count, status}` (`status`: `"active"` or `"deleting"`, with `task_id` when deleting).
**SDK**: Python `client.admin_list_accounts(name=None, limit=None, page=1, query=None)` · TypeScript `client.adminListAccounts({ name, limit, page })` · Go `client.AdminListAccounts(ctx)` / `client.AdminListAccountsWithOptions(ctx, &AdminListAccountsOptions{Name, Limit, Page})`

### Get Account
`GET /api/v1/admin/accounts/{account_id}` · Auth: `ROOT` — O(1) credential-free existence probe reading the in-memory registry directly when `server.api_key_watch_enabled` is on (otherwise persisted registry). Never exposes `api_key`, `user_key`, `key_prefix`, or `seed`.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID |

**Request**
```bash
curl -H "X-API-Key: <root-key>" "http://localhost:1933/api/v1/admin/accounts/team-a"
```
**Response**
```json
{"status": "ok", "result": {"account_id": "team-a", "created_at": "2026-10-20T03:00:00Z", "user_count": 2, "status": "active"}}
```
**Response fields**: `account_id`, `created_at`, `user_count`, `status` (plus `task_id` when `"deleting"`). Errors: `404 NOT_FOUND`.
**SDK**: Python `client.admin_get_account(account_id)` · TypeScript `client.adminGetAccount(accountId)` · Go `client.AdminGetAccount(ctx, accountID)`

### Delete Account
`DELETE /api/v1/admin/accounts/{account_id}` · Auth: `ROOT` — Irreversibly fences the account (immediately rejecting its keys/requests) and enqueues a durable system-owned `account_delete` cleanup task, returning HTTP `202`. A single-consumer queue stops watches/tasks, deletes vectors (enumerated per account in `<= 100`-record batches with no 100k ceiling; succeeds on delete-API success even if remote index sync lags), OAuth grants, usage/audit records, and the account AGFS directory (including account-owned task records), then removes the registry entry. Repeated calls return the same task; calling again after `failed` creates a retry task; unfinished work recovers on restart; old tasks skip recreated same-ID accounts. Poll `GET /api/v1/tasks/{task_id}` as `ROOT` (`pending` / `running` / `completed` / `failed`).

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID to delete |

**Request**
```bash
curl -X DELETE -H "X-API-Key: <root-key>" "http://localhost:1933/api/v1/admin/accounts/acme"
```
**Response** (`202 Accepted`)
```json
{"status": "ok", "result": {"account_id": "acme", "status": "deleting", "task_id": "550e8400-e29b-41d4-a716-446655440000"}}
```
**Response fields**: `account_id`, `status` (`"deleting"`), `task_id`. Errors: `404 NOT_FOUND`, `412 FAILED_PRECONDITION`.
**SDK**: Python `client.admin_delete_account(account_id)` · TypeScript `client.adminDeleteAccount(accountId)` · Go `client.AdminDeleteAccount(ctx, accountID)`

## Users, Roles, Keys & Frozen Files

### Register User
`POST /api/v1/admin/accounts/{account_id}/users` · Auth: `ROOT / own-account ADMIN` — Registers a user in an account, initializes its personal directory, and writes optional `user_config`. Only `ROOT` can create `"global"` (creation-only; cannot convert existing roles to/from `"global"`); `"root"` cannot be minted.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID |
| `user_id` | Body | `string` | Yes | - | User ID (`<= 255` chars across providers) |
| `role` | Body | `string` | No | `"user"` | `"user"` or `"admin"` (`ROOT`/`ADMIN`), or `"global"` (`ROOT` only) |
| `seed` | Body | `string` | No | `null` | Optional deterministic API key seed (`sha256(user_id + "\0" + seed)`); unused in `trusted` mode |
| `user_config` | Body | `object` | No | `null` | Initial user config (`add_targets`, `memory_policy`, `ttl`, `privacy`; same URI rules as Create Account) |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts/acme/users -H "Content-Type: application/json" -H "X-API-Key: <root-or-admin-key>" \
  -d '{"user_id":"bob","role":"user"}'
```
**Response**
```json
{"status": "ok", "result": {"account_id": "acme", "user_id": "bob", "user_key": "d91f5b2a..."}}
```
**Response fields**: `account_id`, `user_id`, `user_key` (omitted in `trusted` mode). Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `409 ALREADY_EXISTS`.
**SDK**: Python `client.admin_register_user(account_id, user_id, role="user", user_config=None, seed=None)` · TypeScript `client.adminRegisterUser(accountId, userId, role, { userConfig, seed })` · Go `client.AdminRegisterUser(ctx, accountID, userID, role)` / `client.AdminRegisterUserWithOptions(ctx, accountID, userID, role, &AdminRegisterUserOptions{UserConfig, Seed})`

### List Users
`GET /api/v1/admin/accounts/{account_id}/users` · Auth: `ROOT / own-account ADMIN or USER` — Lists active users in creation order (deleting users omitted). Server-side credential visibility (HTTP and MCP): `ROOT` receives plaintext `api_key`; `ADMIN` receives own plaintext `api_key`, masked `key_prefix` for other non-GLOBAL users (first 2 segments + `*` + last 4 secret chars; `<= 4`-char or malformed keys hidden), and only `api_key_available` for `GLOBAL`; `USER` authenticated with a personal API key (never OAuth/etc.) receives only its own key (strict match on account, user ID, and 3-segment key segments). Hash-only keys cannot recover plaintext; `trusted` mode omits `api_key`/`key_prefix`. CLI `ov admin list-users` masks plaintext client-side unless `--reveal-api-keys` is passed.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID |
| `name` | Query | `string` | No | `null` | Wildcard (`*`, `?`) filter on `user_id` |
| `role` | Query | `string` | No | `null` | Filter by role |
| `query` | Query | `string` | No | `null` | HTTP-only trimmed case-insensitive substring match on `user_id` (combines with `name`/`role`) |
| `include_summary` | Query | `boolean` | No | `false` | HTTP-only; return `{users, total, account_total, manager_count, key_count}` (`USER` omits `key_count`; account stats ignore filters and exclude deleting users) |
| `include_credentials` | Query | `boolean` | No | `true` | HTTP-only; `false` omits keys/prefixes and returns `api_key_available` (`USER` sees availability only for own row; hash-only keys return `false`) |
| `limit` | Query | `integer` | No | `null` | Page size (`>= 1`); omit to return all matches |
| `page` | Query | `integer` | No | `1` | 1-based page number (applies only when `limit` is set) |

**Request**
```bash
curl -H "X-API-Key: <root-or-admin-key>" "http://localhost:1933/api/v1/admin/accounts/acme/users?query=ali&limit=20&page=1&include_summary=true"
```
**Response** (`include_summary=false` default returns the array directly)
```json
{"status": "ok", "result": {"users": [{"user_id": "alice", "role": "admin"}], "total": 1, "account_total": 2, "manager_count": 1, "key_count": 2}}
```
**Response fields**: User array (default) or summary object (`users`, `total`, `account_total`, `manager_count`, `key_count`), with role-scoped `api_key` / `key_prefix` / `api_key_available`. Errors: `403 PERMISSION_DENIED`.
**SDK**: Python `client.admin_list_users(account_id, limit=None, name=None, role=None, page=1, query=None)` · TypeScript `client.adminListUsers(accountId, { limit, name, role, page })` · Go `client.AdminListUsers(ctx, accountID)` / `client.AdminListUsersWithOptions(ctx, accountID, &AdminListUsersOptions{Limit, Name, Role, Page})`

### Get User
`GET /api/v1/admin/accounts/{account_id}/users/{user_id}` · Auth: `ROOT / own-account ADMIN` — O(1) credential-free point read returning only `{user_id, role}` (never `api_key` or `key_prefix`). Suitable for pre-create probes; concurrent uniqueness is still guaranteed by `ALREADY_EXISTS`.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID |
| `user_id` | Path | `string` | Yes | - | User ID |

**Request**
```bash
curl -H "X-API-Key: <root-key>" "http://localhost:1933/api/v1/admin/accounts/team-a/users/alice"
```
**Response**
```json
{"status": "ok", "result": {"user_id": "alice", "role": "admin"}}
```
**Response fields**: `user_id`, `role`. Errors: `403 PERMISSION_DENIED` (cross-account ADMIN), `404 NOT_FOUND`.
**SDK**: Python `client.admin_get_user(account_id, user_id)` · TypeScript `client.adminGetUser(accountId, userId)` · Go `client.AdminGetUser(ctx, accountID, userID)`

### Remove User
`DELETE /api/v1/admin/accounts/{account_id}/users/{user_id}` · Auth: `ROOT / own-account ADMIN` (`GLOBAL` is `ROOT`-only) — Immediately fences and revokes the user's API key (omitted from `list_users`), removes group memberships and frozen rules, and queues async cleanup of owned data, vectors (succeeds on delete-API success; remote counts/queries may briefly lag), and Compile configs/run history across all `compile_store` providers. Cannot delete the last admin of an account. Returns HTTP `202`.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID |
| `user_id` | Path | `string` | Yes | - | User ID to remove |

**Request**
```bash
curl -X DELETE -H "X-API-Key: <root-or-admin-key>" "http://localhost:1933/api/v1/admin/accounts/acme/users/bob"
```
**Response** (`202 Accepted`)
```json
{"status": "ok", "result": {"account_id": "acme", "user_id": "bob", "status": "deleting", "task_id": "661f9511-f30c-52e5-b827-557766551111"}}
```
**Response fields**: `account_id`, `user_id`, `status` (`"deleting"`), `task_id`. Errors: `400 INVALID_ARGUMENT` (last admin), `403 PERMISSION_DENIED`, `404 NOT_FOUND`.
**SDK**: Python `client.admin_remove_user(account_id, user_id)` · TypeScript `client.adminRemoveUser(accountId, userId)` · Go `client.AdminRemoveUser(ctx, accountID, userID)`

### Set User Role
`PUT /api/v1/admin/accounts/{account_id}/users/{user_id}/role` · Auth: `ROOT / own-account ADMIN` — Promotes or demotes a user between `"user"` and `"admin"` (case-insensitive input; stored/returned lowercase). Cannot mint `"root"` or convert to/from `"global"` (delete and recreate instead).

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID |
| `user_id` | Path | `string` | Yes | - | Target user ID |
| `role` | Body | `string` | Yes | - | `"admin"` or `"user"` (case-insensitive) |

**Request**
```bash
curl -X PUT http://localhost:1933/api/v1/admin/accounts/acme/users/bob/role -H "Content-Type: application/json" -H "X-API-Key: <root-or-admin-key>" \
  -d '{"role":"admin"}'
```
**Response**
```json
{"status": "ok", "result": {"account_id": "acme", "user_id": "bob", "role": "admin"}}
```
**Response fields**: `account_id`, `user_id`, `role`. Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.
**SDK**: Python `client.admin_set_role(account_id, user_id, role)` · TypeScript `client.adminSetRole(accountId, userId, role)` · Go `client.AdminSetRole(ctx, accountID, userID, role)`

### Regenerate User Key
`POST /api/v1/admin/accounts/{account_id}/users/{user_id}/key` · Auth: `ROOT / own-account ADMIN / own personal-key USER` (`GLOBAL` is `ROOT`-only) — Generates and stores a user API key. Random generation or a new `seed` invalidates the old key immediately (reusing account + user + seed reproduces the same key). In `trusted` mode, `ROOT`/`ADMIN` receive `412 FAILED_PRECONDITION` and `USER` receives `403`. OAuth, trusted, OIDC, and LDAP identities cannot use `USER` self-service rotation. When rotating the active personal key via CLI (`ov admin regenerate-key`), CLI auto-updates `OPENVIKING_CLI_CONFIG_FILE` (or `~/.openviking/ovcli.conf`) unless `--sudo` or another user is targeted, preserving stdout `user_key` if saving fails.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID |
| `user_id` | Path | `string` | Yes | - | User ID |
| `seed` | Body | `string` | No | `null` | Optional deterministic seed (`sha256(user_id + "\0" + seed)`); omit for random key |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts/acme/users/bob/key -H "Content-Type: application/json" -H "X-API-Key: <root-or-admin-key>" -d '{}'
```
**Response**
```json
{"status": "ok", "result": {"user_key": "e82d4e0f..."}}
```
**Response fields**: `user_key`. Errors: `403 PERMISSION_DENIED`, `404 NOT_FOUND`, `412 FAILED_PRECONDITION` (`trusted` mode).
**SDK**: Python `client.admin_regenerate_key(account_id, user_id, seed=None)` · TypeScript `client.adminRegenerateKey(accountId, userId, seed)` · Go `client.AdminRegenerateKey(ctx, accountID, userID)` / `client.AdminRegenerateKeyWithOptions(ctx, accountID, userID, &AdminRegenerateKeyOptions{Seed})`

### Get Frozen File Status
`GET /api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file?path={path}` · Auth: `ROOT / own-account ADMIN` — Queries authorization metadata to report whether `path` is in the target user's frozen list without reading the file, checking existence, or granting data access. Independent of temporary `stat.isLocked` leases.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID |
| `user_id` | Path | `string` | Yes | - | Target user ID |
| `path` | Query | `string` | Yes | - | Case-sensitive literal path relative to user root (no globs, URIs, encoded escapes, `..`, or internal filenames; `<= 255` bytes/segment) |

**Request**
```bash
curl -H "X-API-Key: <root-or-admin-key>" "http://localhost:1933/api/v1/admin/accounts/acme/users/agent-a/frozen-file?path=skills/example/SKILL.md"
```
**Response**
```json
{"status": "ok", "result": {"account_id": "acme", "user_id": "agent-a", "path": "skills/example/SKILL.md", "frozen": true}}
```
**Response fields**: `account_id`, `user_id`, `path`, `frozen`. Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.
**SDK**: HTTP / CLI only (`ov admin frozen-file-status <account> <user> <path-or-matching-user-uri>`)

### Freeze or Unfreeze File
`PUT /api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file` · Auth: `ROOT / own-account ADMIN` — Maintains a per-user persistent frozen file list (max 10 paths/user; freezing requires a `USER` target; unfreezing works even after role changes; idempotent; cleared on user deletion). Blocks writes, appends, deletes, moves, replacements, background writes, version restores, ancestor deletes/moves, and intersecting target copies across all callers (`403 PERMISSION_DENIED`, `details.reason=admin_file_frozen`). Not bypassed by business leases, `bypass_acl`, or disabling PathLock; authorized user deletion still removes all user data. Reads retain existing permissions.

**Storage & caching**: `UserDataPolicyService` caches `(account_id, user_id)` frozen snapshots (including empty lists) with a 600s TTL and a 10,000-snapshot FIFO budget shared with GLOBAL policies; local freeze/unfreeze/delete invalidates locally, while other instances expire at TTL; backend read/metadata errors fail closed and stop writes. FileStore persists `frozen_files` in `users.json`; MySQL/PostgreSQL deployments must apply `openviking/server/account_stores/sql/changes/0002_user_frozen_files.sql` before startup (new MySQL: `sql/init.sql` + ordered `sql/changes/`; new PostgreSQL: `sql/postgres/init.sql` + `0002_user_frozen_files.sql`).

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID |
| `user_id` | Path | `string` | Yes | - | Target user ID (`USER` required when `frozen=true`) |
| `path` | Body | `string` | Yes | - | Strict case-sensitive literal path relative to user root (file need not exist) |
| `frozen` | Body | `boolean` | Yes | - | `true` to freeze, `false` to unfreeze |

**Request**
```bash
curl -X PUT http://localhost:1933/api/v1/admin/accounts/acme/users/agent-a/frozen-file -H "Content-Type: application/json" -H "X-API-Key: <root-or-admin-key>" \
  -d '{"path":"skills/example/SKILL.md","frozen":true}'
```
**Response**
```json
{"status": "ok", "result": {"account_id": "acme", "user_id": "agent-a", "path": "skills/example/SKILL.md", "frozen": true}}
```
**Response fields**: `account_id`, `user_id`, `path`, `frozen`. Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.
**SDK**: HTTP / CLI only (`ov admin freeze-file` / `ov admin unfreeze-file`, accepting relative paths or matching `viking://user/<user_id>/...` URIs)

## Groups

Account-scoped groups let one ACL principal (`group:<group_id>`) grant access to multiple existing same-account users. `group_id` follows `user_id` rules (no separate display name; no nested groups). The server populates `RequestContext.group_ids` per request, so membership changes take effect on the next request without rewriting resource ACLs or context records. Deleting a user removes its memberships; deleting a group works empty or non-empty while preserving users and credentials. Operations touching a `GLOBAL` member require `ROOT`.

### Create Group
`POST /api/v1/admin/accounts/{account_id}/groups` · Auth: `ROOT / own-account ADMIN` — Creates an empty group in the account.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID |
| `group_id` | Body | `string` | Yes | - | Account-unique stable group ID (`user_id` identifier rules) |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts/acme/groups -H "Content-Type: application/json" -H "X-API-Key: <root-or-admin-key>" -d '{"group_id":"engineering"}'
```
**Response**
```json
{"status": "ok", "result": {"account_id": "acme", "group_id": "engineering"}}
```
**Response fields**: Group metadata (`account_id`, `group_id`). Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `409 ALREADY_EXISTS`.
**SDK**: Python `client.admin_create_group(account_id, group_id)` · Go `client.AdminCreateGroup(ctx, accountID, groupID)` (TypeScript: HTTP only)

### List Groups
`GET /api/v1/admin/accounts/{account_id}/groups` · Auth: `ROOT / own-account ADMIN` — Lists all groups in an account.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID |

**Request**
```bash
curl -H "X-API-Key: <root-or-admin-key>" "http://localhost:1933/api/v1/admin/accounts/acme/groups"
```
**Response**
```json
{"status": "ok", "result": [{"group_id": "engineering"}]}
```
**Response fields**: Array of group entries in the account.
**SDK**: Python `client.admin_list_groups(account_id)` · Go `client.AdminListGroups(ctx, accountID)` (TypeScript: HTTP only)

### Delete Group
`DELETE /api/v1/admin/accounts/{account_id}/groups/{group_id}` · Auth: `ROOT / own-account ADMIN` (`ROOT`-only if group contains a `GLOBAL` member) — Deletes a group (empty or non-empty) and removes all its memberships without modifying users, credentials, or resource ACLs.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID |
| `group_id` | Path | `string` | Yes | - | Group ID |

**Request**
```bash
curl -X DELETE -H "X-API-Key: <root-or-admin-key>" "http://localhost:1933/api/v1/admin/accounts/acme/groups/engineering"
```
**Response**
```json
{"status": "ok", "result": {"deleted": true}}
```
**Response fields**: `deleted`. Errors: `403 PERMISSION_DENIED`, `404 NOT_FOUND`.
**SDK**: Python `client.admin_delete_group(account_id, group_id)` · Go `client.AdminDeleteGroup(ctx, accountID, groupID)` (TypeScript: HTTP only)

### List Group Members
`GET /api/v1/admin/accounts/{account_id}/groups/{group_id}/members` · Auth: `ROOT / own-account ADMIN` — Lists member `user_id` values in a group.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID |
| `group_id` | Path | `string` | Yes | - | Group ID |

**Request**
```bash
curl -H "X-API-Key: <root-or-admin-key>" "http://localhost:1933/api/v1/admin/accounts/acme/groups/engineering/members"
```
**Response**
```json
{"status": "ok", "result": {"group_id": "engineering", "members": ["alice", "bob"]}}
```
**Response fields**: `group_id`, `members[]`. Errors: `403 PERMISSION_DENIED`, `404 NOT_FOUND`.
**SDK**: Python `client.admin_list_group_members(account_id, group_id)` · Go `client.AdminListGroupMembers(ctx, accountID, groupID)` (TypeScript: HTTP only)

### Add Group Members
`PUT /api/v1/admin/accounts/{account_id}/groups/{group_id}/members` · Auth: `ROOT / own-account ADMIN` (`GLOBAL` member is `ROOT`-only) — Atomically adds 1–1000 existing same-account users to a group; existing members are skipped and the response returns `added: true`.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID |
| `group_id` | Path | `string` | Yes | - | Group ID |
| `user_ids` | Body | `string[]` | Yes | - | 1–1000 existing user IDs in `account_id` |

**Request**
```bash
curl -X PUT http://localhost:1933/api/v1/admin/accounts/acme/groups/engineering/members -H "Content-Type: application/json" -H "X-API-Key: <root-or-admin-key>" \
  -d '{"user_ids":["alice","bob"]}'
```
**Response**
```json
{"status": "ok", "result": {"added": true}}
```
**Response fields**: `added` (`true`). Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.
**SDK**: Python `client.admin_add_group_member(account_id, group_id, user_id)` · Go `client.AdminAddGroupMember(ctx, accountID, groupID, userID)` (TypeScript: HTTP only; single-user helper)

### Remove Group Members
`DELETE /api/v1/admin/accounts/{account_id}/groups/{group_id}/members` · Auth: `ROOT / own-account ADMIN` (`GLOBAL` member is `ROOT`-only) — Atomically removes 1–1000 user IDs from a group; returns `removed: true` if at least one membership was removed, else `false`.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID |
| `group_id` | Path | `string` | Yes | - | Group ID |
| `user_ids` | Body | `string[]` | Yes | - | 1–1000 user IDs to remove |

**Request**
```bash
curl -X DELETE http://localhost:1933/api/v1/admin/accounts/acme/groups/engineering/members -H "Content-Type: application/json" -H "X-API-Key: <root-or-admin-key>" \
  -d '{"user_ids":["alice","bob"]}'
```
**Response**
```json
{"status": "ok", "result": {"removed": true}}
```
**Response fields**: `removed` (`boolean`). Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.
**SDK**: Python `client.admin_remove_group_member(account_id, group_id, user_id)` · Go `client.AdminRemoveGroupMember(ctx, accountID, groupID, userID)` (TypeScript: HTTP only; single-user helper)

## Runtime Configuration

Account and Cluster runtime overrides are stored independently and updated with three-state PATCH semantics: omitted keys stay unchanged, `null` removes that layer's override, and concrete values update it. Objects merge recursively; arrays replace wholesale; `{}` stays an explicit empty object and does not clear existing values. GET returns persisted scope values only (reads never persist defaults). After persistence, in-process consumers are awaited (consumer failures log without rolling back; see [Server Configuration](../configuration/01-server.md)).

### Get Cluster Configuration
`GET /api/v1/admin/configuration` · Auth: `ROOT` — Reads explicit Cluster runtime overrides (`source=runtime`), or reads `ov.conf` with `revision`, `overrides`, `restart` status, and `form_readonly` (`source=file`, `Cache-Control: no-store`). When the file contains `$`, Windows `%VAR%`, or escaped `$/%`, `form_readonly: true` is returned and model form data is omitted.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `source` | Query | `string` | No | `"runtime"` | `"runtime"` (persisted Cluster overrides) or `"file"` (`ov.conf` text + metadata) |
| `account_id` | Query | `string` | No | `null` | Optional account ID for `source=file` to populate `overrides.account` |

**Request**
```bash
curl -H "X-API-Key: <root-key>" "http://localhost:1933/api/v1/admin/configuration?source=runtime"
```
**Response**
```json
{"status": "ok", "result": {"settings": {"agent_evolution": {"enabled": true}}}}
```
**Response fields**: `settings` (`source=runtime`); or `content`, `revision`, `form_readonly`, `overrides` (`cluster`/`account` model override lists), and `restart` (`supported`, `instance_id`, `restarting`, `rolled_back`) (`source=file`). Errors: `412 FAILED_PRECONDITION` (unreadable config file).
**SDK**: HTTP only

### Update Cluster Configuration
`PATCH /api/v1/admin/configuration` · Auth: `ROOT` — Applies a three-state PATCH to Cluster runtime fields (`agent_evolution`, `ttl`; startup-only fields like Cluster `embedding`, `vlm`, `query_planner`, `memory`, `feishu`, storage, parser, and retrieval are rejected), or previews/saves `ov.conf` when `source=file`. File saves require full `content`, previous `revision`, and empty `settings`; `source=file&dry_run=true` previews `content` with optional VLM/Embedding form `settings` (rejected when `form_readonly: true`). Validation applies startup env expansion and CLI startup arguments without re-serializing the file.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `source` | Query | `string` | No | `"runtime"` | `"runtime"` or `"file"` |
| `dry_run` | Query | `boolean` | No | `false` | Preview only; requires `source=file` and `content` |
| `settings` | Body | `object` | No | `{}` | Runtime settings (`source=runtime`) or optional VLM/Embedding form patch (`source=file&dry_run=true`) |
| `content` | Body | `string` | No | `null` | Complete `ov.conf` text (required when `source=file`) |
| `revision` | Body | `string` | No | `null` | Previous file revision (required when saving with `source=file&dry_run=false`) |

**Request**
```bash
curl -X PATCH http://localhost:1933/api/v1/admin/configuration -H "Content-Type: application/json" -H "X-API-Key: <root-key>" \
  -d '{"settings":{"agent_evolution":{"enabled":true}}}'
```
**Response**
```json
{"status": "ok", "result": {"settings": {"agent_evolution": {"enabled": true}}}}
```
**Response fields**: Updated `settings` (`source=runtime`) or preview/save file metadata including new `revision` (`source=file`). Errors: `400 INVALID_ARGUMENT`, `412 FAILED_PRECONDITION` (restart in progress or file unwritable).
**SDK**: HTTP only

### Get Account Configuration
`GET /api/v1/admin/accounts/{account_id}/configuration` · Auth: `ROOT / own-account ADMIN` — Returns persisted Account `settings` plus effective `settings.agent_evolution.enabled` (Account -> Cluster -> startup). Other fields do not expand Cluster defaults. `ADMIN` responses omit `ROOT`-only sections (`vlm`, `query_planner`, `embedding`, `vectordb`, `parser_api`).

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID |
| `path` | Query | `string` | No | `null` | Optional TTL root URI; when set, also returns `user_ttl`, `path`, and `effective_policy` |

**Request**
```bash
curl -H "X-API-Key: <root-key>" "http://localhost:1933/api/v1/admin/accounts/acme/configuration"
```
**Response**
```json
{"status": "ok", "result": {"account_id": "acme", "settings": {"embedding": {"max_retries": 5}, "agent_evolution": {"enabled": false}}}}
```
**Response fields**: `account_id`, `settings` (plus `user_ttl`, `path`, `effective_policy` when `path` is passed). Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.
**SDK**: HTTP only

### Update Account Configuration
`PATCH /api/v1/admin/accounts/{account_id}/configuration` · Auth: `ROOT / own-account ADMIN` — Three-state PATCH over dynamic Account `settings`. `ADMIN` touching any `ROOT`-only section (`vlm`, `query_planner`, `embedding`, `vectordb`, `parser_api`, including `null`) returns `403 PERMISSION_DENIED`. Touching create-only `vectordb` or Embedding creation fields returns `400 INVALID_ARGUMENT` with no partial update. See [Account Configuration Schema](#account-configuration-schema).

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID |
| `settings` | Body | `object` | Yes | - | Three-state Account runtime patch (`{}` merges without clearing) |

**Request**
```bash
curl -X PATCH http://localhost:1933/api/v1/admin/accounts/acme/configuration -H "Content-Type: application/json" -H "X-API-Key: <root-key>" \
  -d '{"settings":{"embedding":{"max_retries":5,"dense":{"credentials":[{"id":"primary","provider":"openai","model":"embed-deployment-v2","api_key":"<new-api-key>","api_base":"https://embedding.example/v1"}]}}}}'
```
**Response**
```json
{"status": "ok", "result": {"account_id": "acme", "settings": {"embedding": {"max_retries": 5, "dense": {"model": "text-embedding-3-large", "dimension": 3072, "credentials": [{"id": "primary", "provider": "openai", "model": "embed-deployment-v2", "api_key": "<new-api-key>", "api_base": "https://embedding.example/v1"}]}}, "agent_evolution": {"enabled": false}}}}
```
**Response fields**: `account_id`, updated `settings` (with resolved `agent_evolution.enabled`). Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.
**SDK**: HTTP / CLI (`ov --sudo admin set-account-settings <account> --acl-enabled true`)

### Test Draft Model Connection
`POST /api/v1/admin/configuration/test-model` · Auth: `ROOT` — Private Studio probe (hidden from OpenAPI, `Cache-Control: no-store`) testing a draft VLM or Embedding connection without saving or publishing; redacts provider errors.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `kind` | Body | `string` | Yes | - | `"vlm"` or `"embedding"` |
| `config` | Body | `object` | Yes | - | Draft provider credential or endpoint fields |
| `fallback` | Body | `object` | No | `{}` | Existing effective config for omitted non-secret fields |
| `thinking` | Body | `boolean` | No | `null` | VLM thinking-mode override for the probe |
| `mode` | Body | `string` | No | `"dense"` | Embedding mode: `"dense"`, `"sparse"`, or `"hybrid"` |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/admin/configuration/test-model -H "Content-Type: application/json" -H "X-API-Key: <root-key>" \
  -d '{"kind":"vlm","config":{"provider":"openai","api_key":"draft-key"},"fallback":{"model":"gpt-4.1"}}'
```
**Response**
```json
{"status": "ok", "result": {"ok": true, "ms": 120}}
```
**Response fields**: `ok` (`boolean`), `ms` (probe latency). Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`.
**SDK**: HTTP only

### Restart Server
`POST /api/v1/admin/restart` · Auth: `ROOT` — Gracefully restarts a single-worker `openviking-server` CLI process (`Cache-Control: no-store`, HTTP `202`); multi-worker and embedded ASGI modes return `412 FAILED_PRECONDITION` (remote restart cannot switch to multi-worker). Does not save config: first save via `PATCH /api/v1/admin/configuration?source=file`, then pass the returned `revision`. Rejects file saves once requested; drains active requests, stops managed Bot, and re-execs with the original interpreter, args, env, and cwd. Poll `GET /api/v1/admin/configuration?source=file` until `instance_id` changes and `restarting` is `false` (update client connection if address/port/root key changed).

**Automatic startup rollback**: Before restarting, CLI writes the currently running file bytes to a private `0600` recovery backup (distinct from `.studio.bak`). If the new process fails during config load, Bot startup, app init, or port bind, it atomically restores the prior running config once (`result.restart.rolled_back: true`) unless the file was modified externally; the backup is deleted after startup + bind succeed (no rollback on later runtime errors, stalls, or forced kills).

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `revision` | Body | `string` | Yes | - | Non-empty current `ov.conf` revision from `GET /api/v1/admin/configuration?source=file` |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/admin/restart -H "Content-Type: application/json" -H "X-API-Key: <root-key>" -d '{"revision":"<saved-file-revision>"}'
```
**Response** (`202 Accepted`)
```json
{"status": "ok", "result": {"supported": true, "instance_id": "current-instance-id", "restarting": true}}
```
**Response fields**: `supported`, `instance_id`, `restarting`. Errors: `400 INVALID_ARGUMENT` (stale revision/invalid file), `412 FAILED_PRECONDITION` (unsupported launch mode or unreadable file).
**SDK**: HTTP only

### Account Configuration Schema

**Dynamic `ADMIN` & `ROOT` sections**:

| Path | Type & Constraints | Behavior |
|------|--------------------|----------|
| `acl.enabled` | `boolean`, default `false` | Enables ACL writes/enforcement on shared resources (existing ACL-less content is not migrated; disabling stops enforcement). No Cluster fallback |
| `output_language_override` | `string \| null` | Generation language; absent/`null` uses Cluster, `""` enables auto-detect |
| `memory.extraction_enabled` | `boolean`, default `true` in section | SessionCommit long-term extraction switch; absent/`null` `memory` uses Cluster, `{}` uses `true` |
| `agent_evolution.enabled` | `boolean`, default `false` | Agent Evolution toggle; absent section falls back to full Cluster `agent_evolution` (legacy compat) |
| `github.token` | `string`, default `""` | GitHub token (`""` = none). No Cluster fallback |
| `feishu.app_id`, `app_secret`, `max_rows_per_sheet` (`int > 0`), `max_records_per_table` (`int > 0`), `download_images` (`bool`), `request_timeout` (`num > 0`) | Optional fields | Absent `feishu` section uses full Cluster Feishu; once present, fields use Account or Feishu defaults while `feishu.domain` stays Cluster-owned |
| `ttl` | Object | Account-level TTL rules |

**`ROOT`-only `parser_api`** (dynamic): Requires nonblank `api_key` (`{"settings":{"parser_api":{"api_key":"<key>"}}}`). Used by the owning Account's uploads, submission, polling, and recovery (operational settings remain in Cluster; absent uses legacy Cluster key; in-flight calls keep acquired key; remote errors never fall back; encrypted by AGFS when enabled, not `ov.conf`).

**`ROOT`-only `vlm` & `query_planner`** (dynamic; shared schema): Account without `vlm` uses Cluster VLM (removing Account `vlm` requires a valid Cluster VLM); once present, identity/endpoint/credentials come exclusively from Account while general runtime behavior composes with Cluster (`timeout` overrides Cluster when set). Query Planner precedence: Account `query_planner` -> Account `vlm` -> Cluster `query_planner` -> Cluster `vlm`.

| Path | Type & Constraints | Meaning |
|------|--------------------|---------|
| `*.model` | Non-empty `string`, required | Default model name |
| `*.credentials` | Non-empty array, required (wholesale replace) | Ordered provider/failover bindings |
| `*.timeout` | `number > 0`, optional | Request timeout in seconds; reset to use Cluster timeout |
| `*.credentials[].provider` | `string`, required | `volcengine`, `openai`, `azure`, `kimi`, `glm`, `litellm`, or `openai-codex` |
| `*.credentials[].id`, `model`, `api_key`, `api_base`, `api_version`, `forward_api_key`, `reasoning_effort`, `keepalive_expiry` (`>= 0`), `max_tokens` (`int > 0`) | Optional | Credential ID, deployment override, auth (`api_key` usually required except `litellm`; `openai-codex` may use local Codex OAuth), endpoint/version, LiteLLM forwarding, reasoning, idle keepalive, token cap |
| `*.credentials[].extra_headers`, `extra_request_body` | `map<string, string>` / `map<string, any>`, optional | Credential-local extra headers / OpenAI-compatible body extensions (do not merge with Cluster/other credentials; top-level `stream` forbidden in `extra_request_body`) |

**`ROOT`-only `embedding`**: Unset fields resolve to Cluster defaults. `hybrid` cannot combine with `dense` or `sparse`. `embedding: {}` declares no override (as PATCH, merges without clearing). Disallowed on Account API: `batch_size`, `encoding_format`, `extra_body`, `model_path`, `cache_dir`, fusion/video settings, `allow_metadata_override`, provider fields outside `credentials`. Every create/PATCH validates the effective Embedding/VectorDB pair; updates apply to subsequent calls without migrating historical vectors.

| Path | Lifecycle | Type & Constraints | Meaning |
|------|-----------|--------------------|---------|
| `embedding.dense` / `sparse` / `hybrid` | Create-only existence | Object / `null` | Output modes; cannot add, remove, or switch after creation |
| `embedding.text_source`, `max_input_tokens` (`>= 100`) | Create-only | `"content_only"` \| `"summary_first"`, `int` | Vector text source & per-call token cap |
| `embedding.*.model`, `dimension` (`> 0`), `input` (`text`/`multimodal`), `query_param`, `document_param`, `version` | Create-only | `model` & `dimension` required when declaring mode | Model identity, vector dimension (must match effective VectorDB), input mode, asymmetric params, version |
| `embedding.max_concurrent` (`>= 1`), `max_retries` (`>= 0`), `circuit_breaker.{failure_threshold (>= 1), reset_timeout (> 0), max_reset_timeout (> 0)}` | Dynamic | `int` / `number` | Document embedding concurrency (queries bypass), transient retries, circuit breaker |
| `embedding.*.credentials` | Dynamic | Non-empty array (wholesale replace) | Ordered failover bindings: `provider` (required: `openai`, `azure`, `volcengine`, `vikingdb`, `jina`, `ollama`, `gemini`, `voyage`, `dashscope`, `minimax`, `cohere`, `litellm`, `local`), optional `id`, `model` (defaults to outer), `api_key`, `api_base`, `api_version`, `ak`, `sk`, `region`, `host`, `extra_headers` |
| `embedding.*.failback_timeout_seconds` (`> 0`), `failback_request_count` (`>= 1`) | Dynamic | `number` / `int` | Primary credential failback wait & backup request threshold |

*Embedding credential auth (each item independently complete; no Cluster/sibling borrowing)*: `openai` requires `api_key` or `api_base`; `azure` requires `api_key` + `api_base` (+ `api_version` if needed); `volcengine`/`jina`/`gemini`/`voyage`/`dashscope`/`minimax`/`cohere` require `api_key`; `vikingdb` requires `ak` + `sk` + `region`; `ollama`/`litellm`/`local` have no mandatory auth field (outer or credential `model` still required).

**`ROOT`-only `vectordb`** (entirely create-only via `POST /api/v1/admin/accounts` `settings.vectordb`; replaces Cluster connection/auth wholesale; remote backends only — `local`, `cuvs`, `path`, cuVS tuning, and `custom_params` unsupported; external provisioning required; runtime errors never fall back to Cluster or another Account; queries/indexing/reindexing/OVPack route by target Account including for `ROOT`):

| Path | Type & Constraints | Meaning |
|------|--------------------|---------|
| `vectordb.backend` | Required: `"http"`, `"volcengine"`, `"vikingdb"` | Remote backend type |
| `vectordb.name`, `index_name`, `dimension` (`int > 0`) | Required | Collection name, index name, vector dimension (must match effective Embedding) |
| `vectordb.url`, `project` (default `"default"`), `distance_metric` (`cosine`/`l2`/`ip`, default `"cosine"`), `sparse_weight` (`>= 0`, default `0`) | `url` required for `http` | HTTP endpoint, project (`project_name` internal), distance metric, sparse/hybrid weight |
| `vectordb.volcengine.{ak, sk, api_key, session_token, region, host}` | Optional per mode | AK/SK mode requires `ak`+`sk`+`region` (optional `session_token`); API-key mode requires `api_key` + (`region` or `host`) |
| `vectordb.vikingdb.{host, headers}` | `host` required for `vikingdb` | Private VikingDB endpoint and optional `map<string, string>` request headers |

## Account Memory Templates

`ROOT` (any account) and own-account `ADMIN` (role-based, not username `default`) can customize four memory schemas; `experiences`, `cases`, `trajectories`, and other types are not exposed, and types cannot be created, deleted, or renamed. All unlisted fields (`memory_type`, `enabled`, `operation_mode`, `stage`, `peer_enabled`, `directory`, `filename_template`, field names/types/`merge_op`/`init_value`, `embedding_template`, `overview_template`, unlisted field descriptions) remain locked to deployment defaults.

| `memory_type` | Editable allowlist (case-sensitive JSON keys; `fields.<name>.description` selects by `name`) |
|---------------|---------------------------------------------------------------------------------------------|
| `profile` | `description`; `fields.content.description` |
| `events` | `description`; `fields.event_name.description`, `fields.summary.description`; `content_template` |
| `preferences` | `description`; `fields.topic.description`, `fields.content.description` |
| `entities` | `description`; `fields.category.description`, `fields.name.description`, `fields.content.description` |

**Restricted Jinja contract**:
- **Descriptions** (type-level and `fields[].description`, both default and custom): non-empty strings, `<= 50,000` Unicode code points per field, `<= 2048` AST nodes, `<= 1 MiB` rendered output, `<= 1 MiB` total YAML file. Exposes only `language` (e.g. <code v-pre>Use {{ language.upper() }}.</code>; missing language yields empty/undefined — use `language or 'English'`; values are not recursively evaluated).
- **Custom Events `content_template`**: Exact string match (including whitespace) against the current deployment default uses the deployment renderer without restricted limits (re-checked at extraction load if defaults change). Any modified body must satisfy `<= 64 KiB` UTF-8 source, `<= 2048` AST nodes, `<= 1 MiB` rendered body, using variables `event_name`, `goal`, `summary`, `ranges`, `no_conversation_source` (true for profile-migrated events with empty `ranges`), and positional read-only `extract_context` helpers: `get_resource_event_content(ranges, summary)`, `get_first_message_time_from_ranges(ranges)`, `get_first_message_time_with_weekday_from_ranges(ranges)`, `get_event_content(ranges, summary[, ratio_threshold])` (literal `0..1`, omitted `0.2`, built-in `0`), `get_year(ranges)`, `get_month(ranges)`, `get_day(ranges)`. Helper first arg must evaluate to exact original `ranges` or `""` (else rendering fails with `content_template: invalid_ranges` and stops that file write).
- **Allowed syntax** (shared by descriptions & restricted `content_template`): `if/elif/else`, comparisons/booleans, local `set` (cannot shadow built-ins), non-nested `for` over explicit literal list/tuple (`<= 32` items; `loop.index/index0/first/last/length`), plain-string methods `.upper()`, `.lower()`, `.strip()` (no args; type-checked; no stored method refs), filters `| upper`, `| lower`, `| trim`, `| default` (0 or 1 literal string arg; replaces undefined only), tests `defined`, `undefined`, `none`, `string`. Disallowed: imports, inheritance, macros, arbitrary calls/attributes, subscripts, arithmetic/concatenation, `| length`/`| d(...)`/`| attr(...)`, reserved `MEMORY_FIELDS` comments.

::: details Publication, storage, and concurrent extraction
Overrides persist per account/type as complete YAML (with `_updated_at`, no `memory_templates.json`, no visible `.backup`) at `viking://system/memory/memory_templates/custom/{type}.yaml` through AGFS (honoring encryption; legacy fallback reads `/local/{account_id}/_system/memory_templates/{type}.yaml` only when new path is absent; damaged primary errors explicitly). Reads are lock-free; PUT/DELETE acquire cross-process locks (zero-wait + async backoff up to 10s), write a staging file and switch atomically (LocalFS rename / S3 copy-then-delete), and clean legacy files in safe order (unverifiable move errors require GET to confirm; `.tmp` files are ignored by readers). Session extraction snapshots Account templates at **extraction start** (not Commit acceptance); streaming merges compare per-type schema values and raise a fail-fast conflict if differing schemas target the same file (re-extract rather than replay patches). Publishing/resetting never invokes an LLM or proactively rewrites existing memories.
:::

### List Memory Templates
`GET /api/v1/admin/accounts/{account_id}/memory-templates` · Auth: `ROOT / own-account ADMIN` — Lists the four editable templates with `status` (`system_default` | `custom`), `updated_at`, `defaults`, and `effective`.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID |

**Request**
```bash
curl -H "X-API-Key: <root-or-admin-key>" "http://localhost:1933/api/v1/admin/accounts/acme/memory-templates"
```
**Response**
```json
{"status": "ok", "result": {"account_id": "acme", "templates": [{"memory_type": "profile", "status": "system_default", "updated_at": null, "defaults": {}, "effective": {}}]}}
```
**Response fields**: `account_id`, `templates[]` (`memory_type`, `status`, `updated_at`, `defaults`, `effective` using YAML field names like `fields[].type`). Errors: `403 PERMISSION_DENIED`, `404 NOT_FOUND`.
**SDK**: HTTP only

### Get Memory Template
`GET /api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` · Auth: `ROOT / own-account ADMIN` — Reads one editable memory template (`profile`, `events`, `preferences`, or `entities`). Copy `effective`, modify permitted fields, and PUT back to preserve existing customizations.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID |
| `memory_type` | Path | `string` | Yes | - | `profile`, `events`, `preferences`, or `entities` |

**Request**
```bash
curl -H "X-API-Key: <root-or-admin-key>" "http://localhost:1933/api/v1/admin/accounts/acme/memory-templates/profile"
```
**Response**
```json
{"status": "ok", "result": {"account_id": "acme", "memory_type": "profile", "status": "system_default", "updated_at": null, "defaults": {}, "effective": {}}}
```
**Response fields**: `account_id`, `memory_type`, `status`, `updated_at`, `defaults`, `effective`. Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.
**SDK**: HTTP only

### Publish Memory Template
`PUT /api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` · Auth: `ROOT / own-account ADMIN` — Completes omitted values from **deployment defaults** (not prior override), validates allowlist/Jinja rules, and publishes a complete YAML template. If the completed config exactly matches deployment defaults, PUT idempotently removes the override (`status=system_default`, `updated_at=null`). Validation failures leave the active file unchanged and return `400 INVALID_ARGUMENT` with `error.details.{field, reason, line}`.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID |
| `memory_type` | Path | `string` | Yes | - | `profile`, `events`, `preferences`, or `entities` |
| *(body)* | Body | `object` | Yes | - | Partial or full template JSON (`description`, `fields[]`, and `content_template` for `events`) |

**Request**
```bash
curl -X PUT http://localhost:1933/api/v1/admin/accounts/acme/memory-templates/events -H "Content-Type: application/json" -H "X-API-Key: <root-or-admin-key>" \
  -d '{"content_template":"# {{ event_name.strip() }}\n\n## Summary\n{{ summary.strip() or '\''Pending'\'' }}"}'
```
**Response**
```json
{"status": "ok", "result": {"account_id": "acme", "memory_type": "events", "status": "custom", "updated_at": "2026-10-21T08:00:00Z", "defaults": {}, "effective": {}}}
```
**Response fields**: `account_id`, `memory_type`, `status`, `updated_at`, `defaults`, `effective`. Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.
**SDK**: HTTP only

### Reset Memory Template
`DELETE /api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` · Auth: `ROOT / own-account ADMIN` — Idempotently removes the Account override for `memory_type` and restores deployment defaults (does not rewrite existing memories).

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID |
| `memory_type` | Path | `string` | Yes | - | `profile`, `events`, `preferences`, or `entities` |

**Request**
```bash
curl -X DELETE -H "X-API-Key: <root-or-admin-key>" "http://localhost:1933/api/v1/admin/accounts/acme/memory-templates/events"
```
**Response**
```json
{"status": "ok", "result": {"account_id": "acme", "memory_type": "events", "status": "system_default", "updated_at": null, "defaults": {}, "effective": {}}}
```
**Response fields**: `account_id`, `memory_type`, `status` (`"system_default"`), `updated_at` (`null`), `defaults`, `effective`. Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.
**SDK**: HTTP only

## User Settings

Manage per-user `add_targets`, `memory_policy`, `ttl`, and `privacy`. `ROOT` can manage any user; `ADMIN` can manage non-GLOBAL users in its own account; `USER` can manage only its own settings (`account_id` and `user_id` must match authenticated identity). Updates back up prior settings to `settings/user_config.backup.json`.

**Effective `privacy` fields**:

| Field | Default | Description |
|-------|---------|-------------|
| `privacy.mode` | `"off"` | `"off"`, `"registered"`, `"auto"`, or `"auto_strict"` (see [Privacy Configs](../concepts/13-privacy.md#usage)) |
| `privacy.restore` | `true` | Restore placeholders on `raw=true` reads of Skills and Sessions |
| `privacy.custom_rules` | `[]` | Array of rules with unique `id` plus either `prefix` + `min_length` (chars after prefix) or Rust `regex` |
| `privacy.never_mask` | `[]` | Exact string values excluded from automatic discovery and matching |

### Get User Settings
`GET /api/v1/admin/accounts/{account_id}/users/{user_id}/settings` · Auth: `ROOT / own-account ADMIN (non-GLOBAL) / own USER` — Returns effective `add_targets` (inheriting `server.user_config_defaults.add_targets` with `viking://~` expanded, else `null`), expanded `memory_policy` (`experiences` expands to `cases`, `trajectories`, `experiences`; inherits `server.user_config_defaults.memory_policy` then kernel default; independent of account Agent Evolution switch), effective `privacy`, `team_compile_status`, and explicit `ttl` (no default fill).

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID |
| `user_id` | Path | `string` | Yes | - | User ID |

**Request**
```bash
curl -H "X-API-Key: <root-or-admin-or-self-key>" "http://localhost:1933/api/v1/admin/accounts/acme/users/alice/settings"
```
**Response**
```json
{"status": "ok", "result": {"account_id": "acme", "user_id": "alice", "add_targets": {"resource_uri": "viking://user/alice/resources/project-a", "skill_uri": "viking://user/alice/skills"}, "memory_policy": {"memory_types": ["profile", "preferences", "events", "entities"]}, "ttl": null, "privacy": {"mode": "off", "restore": true, "custom_rules": [], "never_mask": []}}}
```
**Response fields**: `account_id`, `user_id`, `team_compile_status`, `add_targets`, `memory_policy`, `ttl`, `privacy`. Errors: `403 PERMISSION_DENIED`, `404 NOT_FOUND`.
**SDK**: HTTP only

### Update User Settings
`PATCH /api/v1/admin/accounts/{account_id}/users/{user_id}/settings` · Auth: `ROOT / own-account ADMIN (non-GLOBAL) / own USER` — Sparse update: omitted fields stay unchanged; field `null` restores inheritance; section `null` (`{"memory_policy":null}`, `{"add_targets":null}`, `{"privacy":null}`) clears all User overrides for that section; `{}` is an explicit override (does not clear); arrays replace wholesale (`[]` clears). Explicit `add_resource.to`/`parent` and `add_skill.target_uri` still take precedence over `add_targets`. User memories route to Self/Peer by message `peer_id`; Agent memory types remain Self-only.

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID |
| `user_id` | Path | `string` | Yes | - | User ID |
| `add_targets` | Body | `object \| null` | No | Unchanged | `resource_uri`, `skill_uri` (sparse; `null` clears override) |
| `memory_policy` | Body | `object \| null` | No | Unchanged | Includes shared `memory_types` filter (`null` clears override) |
| `ttl` | Body | `object \| null` | No | Unchanged | Explicit user-level TTL settings |
| `privacy` | Body | `object \| null` | No | Unchanged | `mode`, `restore`, `custom_rules`, `never_mask` (`null` clears override) |

**Request**
```bash
curl -X PATCH http://localhost:1933/api/v1/admin/accounts/acme/users/alice/settings -H "Content-Type: application/json" -H "X-API-Key: <root-or-admin-or-self-key>" \
  -d '{"add_targets":{"resource_uri":"viking://~/resources/project-a","skill_uri":"viking://~/skills"},"memory_policy":{"memory_types":["profile","preferences","events","entities","experiences"]},"privacy":{"mode":"auto"}}'
```
**Response**
```json
{"status": "ok", "result": {"account_id": "acme", "user_id": "alice", "add_targets": {"resource_uri": "viking://user/alice/resources/project-a", "skill_uri": "viking://user/alice/skills"}, "memory_policy": {"memory_types": ["profile", "preferences", "events", "entities", "cases", "trajectories", "experiences"]}, "ttl": null, "privacy": {"mode": "auto", "restore": true, "custom_rules": [], "never_mask": []}}}
```
**Response fields**: Same effective shape as Get User Settings. Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.
**SDK**: HTTP only

## Offline Reporting & Maintenance

### Stream Metric Inventory
`GET /api/v1/admin/metric-inventory` · Auth: `ROOT` — Streams metadata-only offline reporting inventory as `application/x-ndjson` (one JSON object per line, NOT the `status`/`result` envelope). Exports account scopes, users/roles, files, skills, and vector-record metadata (excludes file contents, vector values, and credentials). Each line has `event_name`: `inventory_scope`, `inventory_user`, `inventory_file`, `inventory_skill`, `inventory_vector_record`, or final `inventory_batch_end`. Scan failures (including unknown `account_id`) emit `status: "failed"` without `consistency`. Consumers must require a final `status: "complete"` marker before replacing an existing inventory (represents a scan window, not an atomic snapshot).

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Query | `string` | No | Omitted (all accounts) | Exact account ID to scan |
| `page_size` | Query | `integer` | No | `500` | Internal scan batch size (`1`–`1000`); does not limit total exported rows |

**Request**
```bash
curl --no-buffer -H "X-API-Key: <root-key>" "http://localhost:1933/api/v1/admin/metric-inventory?account_id=acme&page_size=500"
```
**Response** (final NDJSON line)
```json
{"event_name": "inventory_batch_end", "status": "complete", "row_count": 0, "scan_started_at": 1794268800000, "scan_finished_at": 1794268800010, "consistency": "scan_window"}
```
**Response fields**: `event_name`, `status` (`"complete"` | `"failed"`), `row_count` (rows emitted before marker), `scan_started_at`, `scan_finished_at`, `consistency` (`"scan_window"` on success only).
**SDK**: HTTP only

### Reserved Migration Endpoint
`POST /api/v1/admin/migrate` · Auth: `ROOT` — Reserved for future migration workflows. Always returns `400 INVALID_ARGUMENT` (`Data migration is not currently supported.`) even with legacy `{"action":"migrate"}` or `{"action":"cleanup"}` payloads, without creating tasks or modifying data. Unauthenticated requests return `401`; `ADMIN`/`USER` return `403`. Old `ov admin migrate` CLI and SDK methods were removed.

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/admin/migrate -H "X-API-Key: <root-key>"
```
**Response** (`400 Bad Request`)
```json
{"status": "error", "error": {"code": "INVALID_ARGUMENT", "message": "Data migration is not currently supported."}}
```
**Response fields**: Standard error envelope.
**SDK**: Removed (HTTP reserved)

## Deprecated Compatibility Endpoints

Scheduled for removal in the next release; new callers should use [Runtime Configuration](#runtime-configuration) and [User Settings](#user-settings). No SDK wrappers are exposed.

### Legacy Agent Evolution Switch
`GET /api/v1/admin/agent-evolution` · `PUT /api/v1/admin/agent-evolution` · Auth: `ROOT` (default account) / `ADMIN` (own account) — Reads or persists (`{"enabled": true|false}`) the effective Agent Evolution switch (Account override -> Cluster override -> `server.agent_evolution.enabled`).

**Parameters** (`PUT`)
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `enabled` | Body | `boolean` | Yes | - | Enable or disable Agent Evolution |

**Request**
```bash
curl -X PUT http://localhost:1933/api/v1/admin/agent-evolution -H "Content-Type: application/json" -H "X-API-Key: <root-or-admin-key>" -d '{"enabled":true}'
```
**Response**
```json
{"status": "ok", "result": {"enabled": true, "account_id": "default"}}
```
**Response fields**: `enabled`, `account_id`.
**SDK**: Removed (use `GET/PATCH /api/v1/admin/accounts/{account_id}/configuration`)

### Legacy Account Settings
`GET /api/v1/admin/accounts/{account_id}/settings` · `PATCH /api/v1/admin/accounts/{account_id}/settings` · Auth: `ROOT / own-account ADMIN` — Legacy adapter for `agent_evolution` and `acl` (`acl.enabled` defaults to `false`; empty `acl: {}` sets `enabled=false`; omitted/`null` sections are no-ops; backs up prior file to `/local/{account_id}/_system/setting.backup.json`).

**Parameters**
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `account_id` | Path | `string` | Yes | - | Workspace ID |
| `agent_evolution` | Body (`PATCH`) | `object \| null` | No | No-op | `{"enabled": boolean}` |
| `acl` | Body (`PATCH`) | `object \| null` | No | No-op | `{"enabled": boolean}` (`{}` = `false`) |

**Request**
```bash
curl -X PATCH http://localhost:1933/api/v1/admin/accounts/acme/settings -H "Content-Type: application/json" -H "X-API-Key: <root-or-admin-key>" \
  -d '{"agent_evolution":{"enabled":true},"acl":{"enabled":true}}'
```
**Response**
```json
{"status": "ok", "result": {"account_id": "acme", "settings": {"agent_evolution": {"enabled": true}, "acl": {"enabled": true}}, "overrides": {"agent_evolution": {"enabled": true}, "acl": {"enabled": true}}}}
```
**Response fields**: `account_id`, effective `settings`, explicit `overrides`.
**SDK**: None (use `GET/PATCH /api/v1/admin/accounts/{account_id}/configuration`)

<a id="user-add-location-settings"></a>

### Legacy User Add Locations
`GET /api/v1/user-settings/add-locations` · `PATCH /api/v1/user-settings/add-locations` · `DELETE /api/v1/user-settings/add-locations` · Auth: `USER / ADMIN / ROOT` (current user) — Reads, updates (`resource_uri`, `skill_uri`), or clears the authenticated user's `add_targets` override.

**Parameters** (`PATCH`)
| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `resource_uri` | Body | `string \| null` | No | Unchanged | Default target URI for `add_resource` |
| `skill_uri` | Body | `string \| null` | No | Unchanged | Default target URI for `add_skill` |

**Request**
```bash
curl -X PATCH http://localhost:1933/api/v1/user-settings/add-locations -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"resource_uri":"viking://~/resources/project-a","skill_uri":"viking://~/skills"}'
```
**Response**
```json
{"status": "ok", "result": {"override": {"resource_uri": "viking://~/resources/project-a", "skill_uri": "viking://~/skills"}, "effective": {"resource_uri": "viking://user/alice/resources/project-a", "skill_uri": "viking://user/alice/skills"}}}
```
**Response fields**: `override`, `effective`.
**SDK**: None (use `GET/PATCH /api/v1/admin/accounts/{account_id}/users/{user_id}/settings`)

## Related Documentation

- [Multi-Tenant](../concepts/11-multi-tenant.md) - Tenant model, roles, and sharing boundaries
- [Server Configuration](../configuration/01-server.md) - Runtime configuration source and reload behavior
- [API Overview](01-overview.md) - Authentication and response format
- [Sessions](05-sessions.md) - Session management
- [System](07-system.md) - System and monitoring API
