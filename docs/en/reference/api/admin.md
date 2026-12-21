---
description: HTTP API reference for multi-tenant accounts, users, groups, frozen files, runtime configuration, memory templates, server restart, and metric inventory.
---

# Admin API

Manage multi-tenant accounts, users, groups, frozen file rules, runtime configuration, account memory templates, server restart, and offline metric inventory.

- **Authentication**: Available in both `api_key` and `trusted` modes. In `api_key` mode, the caller's role is derived from the presented API key. In `trusted` mode, presenting `server.root_api_key` to `/api/v1/admin/*` authorizes as `ROOT`; omit identity headers or ensure they match the URL target.
- **Conventions**: Unless noted otherwise, endpoints return the standard JSON envelope in [HTTP API & SDK Conventions](overview.md). For CLI commands, see the [CLI Reference](../cli/ov.md).

## Endpoint Overview

| Domain | Path Prefix | Endpoints |
|---|---|---|
| [Accounts](#accounts) | `/api/v1/admin/accounts` | [`POST` Create](#create-account) · [`GET` List](#list-accounts) · [`GET` Get](#get-account) · [`DELETE` Delete](#delete-account) |
| [Users](#users) | `/api/v1/admin/accounts/{account_id}/users`, `/api/v1/user-settings/add-locations` | [`POST` Register](#register-user) · [`GET` List](#list-users) · [`GET` Get](#get-user) · [`DELETE` Remove](#remove-user) · [`PUT` Set Role](#set-user-role) · [`POST` Rotate Key](#rotate-user-api-key) · [`GET` Get Settings](#get-user-settings) · [`PATCH` Patch Settings](#patch-user-settings) · [`GET` Add Locations (Deprecated)](#get-own-add-locations-deprecated) · [`PATCH` Add Locations (Deprecated)](#patch-own-add-locations-deprecated) · [`DELETE` Add Locations (Deprecated)](#delete-own-add-locations-override-deprecated) |
| [Groups](#groups) | `/api/v1/admin/accounts/{account_id}/groups` | [`POST` Create](#create-group) · [`GET` List](#list-groups) · [`DELETE` Delete](#delete-group) · [`GET` List Members](#list-group-members) · [`PUT` Add Members](#add-group-members) · [`DELETE` Remove Members](#remove-group-members) |
| [Frozen Files](#frozen-files) | `/api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file` | [`GET` Status](#get-frozen-file-status) · [`PUT` Freeze / Unfreeze](#freeze-or-unfreeze-file) |
| [Runtime Configuration](#runtime-configuration) | `/api/v1/admin/configuration`, `/api/v1/admin/accounts/{account_id}/configuration` | [`GET` Cluster Config](#get-cluster-configuration) · [`PATCH` Cluster Config](#patch-cluster-configuration) · [`GET` Account Config](#get-account-configuration) · [`PATCH` Account Config](#patch-account-configuration) · [`POST` Test Model](#test-draft-model-connection) · [`GET` Agent Evolution (Deprecated)](#get-agent-evolution-status-deprecated) · [`PUT` Agent Evolution (Deprecated)](#set-agent-evolution-status-deprecated) · [`GET` Legacy Account Settings (Deprecated)](#get-legacy-account-settings-deprecated) · [`PATCH` Legacy Account Settings (Deprecated)](#patch-legacy-account-settings-deprecated) |
| [Memory Templates](#memory-templates) | `/api/v1/admin/accounts/{account_id}/memory-templates` | [`GET` List](#list-memory-templates) · [`GET` Get](#get-memory-template) · [`PUT` Update](#update-memory-template) · [`DELETE` Reset](#reset-memory-template) |
| [System Administration & Metric Inventory](#system-administration-metric-inventory) | `/api/v1/admin/restart`, `/api/v1/admin/metric-inventory`, `/api/v1/admin/migrate` | [`POST` Restart Server](#restart-server) · [`GET` Metric Inventory](#export-metric-inventory) · [`POST` Migrate (Reserved)](#reserved-migration-endpoint) |

## Roles & Permissions

| Role | Scope |
|---|---|
| `ROOT` | System administrator (`server.root_api_key`) with full access across all accounts |
| `ADMIN` | Account administrator; manages resources and non-`GLOBAL` users within its own account |
| `USER` | Regular user; manages own settings and own personal API key |
| `GLOBAL` | Account-scoped data-plane identity (typically for agents); creation-only, managed exclusively by `ROOT`, observable in listings by other roles |

| Capability | ROOT | ADMIN (own account) | USER | GLOBAL |
|---|---|---|---|---|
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

### Create Account

`POST /api/v1/admin/accounts` · Auth: `ROOT`

Create a new account workspace and its first `admin` user. Initial `settings` are validated before storage is created so failures leave no partial state.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Body | string | Yes | - | Unique account ID (`<= 255` UTF-8 bytes on file-backed stores) |
| `admin_user_id` | Body | string | Yes | - | First `admin` user ID (`<= 255` chars) |
| `seed` | Body | string | No | `null` | Deterministic API key seed (`sha256(user_id + "\0" + seed)`); omit for random key; unused in `trusted` mode |
| `user_config` | Body | object | No | `null` | Initial settings for the first admin (`description`, `add_targets`, `memory_policy`, `privacy`, `team_compile_status`) |
| `settings` | Body | object | No | `null` | Initial account runtime configuration (`ROOT`-only); create-only `vectordb` and `embedding` model identity fields can only be set here |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-key>" \
  -d '{
    "account_id": "acme",
    "admin_user_id": "alice"
  }'
```

**Response**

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

**Response fields**: `account_id`, `admin_user_id`, and `user_key` (omitted in `trusted` mode). Returns `409 ALREADY_EXISTS` on duplicate `account_id`, `400 INVALID_ARGUMENT` on invalid IDs or settings.
**SDK**: Python `admin_create_account` · TypeScript `adminCreateAccount` · Go `AdminCreateAccount`, `AdminCreateAccountWithOptions` (create-time `settings` is HTTP-only)

### List Accounts

`GET /api/v1/admin/accounts` · Auth: `ROOT`

List registered accounts in creation order with optional wildcard/substring filtering and pagination.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `name` | Query | string | No | `null` | Wildcard filter (`*` and `?`) on `account_id` |
| `query` | Query | string | No | `null` | Case-insensitive substring match on `account_id` |
| `limit` | Query | integer | No | `null` | Page size (`>= 1`); omit to return all matches |
| `page` | Query | integer | No | `1` | 1-based page number (requires `limit`) |

**Request**

```bash
curl -X GET "http://localhost:1933/api/v1/admin/accounts?name=*acme*&limit=50&page=1" \
  -H "X-API-Key: <root-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": [
    {
      "account_id": "default",
      "created_at": "2026-02-12T10:00:00Z",
      "user_count": 1,
      "status": "active"
    },
    {
      "account_id": "acme",
      "created_at": "2026-02-13T08:00:00Z",
      "user_count": 2,
      "status": "active"
    }
  ]
}
```

**Response fields**: Array of account summaries (`account_id`, `created_at`, `user_count`, `status`: `"active"` or `"deleting"`, plus `task_id` while deleting). Never returns credentials.
**SDK**: Python `admin_list_accounts` · TypeScript `adminListAccounts` · Go `AdminListAccounts`, `AdminListAccountsWithOptions`

### Get Account

`GET /api/v1/admin/accounts/{account_id}` · Auth: `ROOT`

O(1) credential-free existence and metadata lookup for a single account.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID to inspect |

**Request**

```bash
curl -X GET http://localhost:1933/api/v1/admin/accounts/acme \
  -H "X-API-Key: <root-key>"
```

**Response**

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

**Response fields**: `account_id`, `created_at`, `user_count`, `status` (`"active"` | `"deleting"`), plus `task_id` only when `status` is `"deleting"`. Never returns `api_key`, `user_key`, `key_prefix`, or `seed`. Returns `404 NOT_FOUND` if absent.
**SDK**: Python `admin_get_account` · TypeScript `adminGetAccount` · Go `AdminGetAccount`

### Delete Account

`DELETE /api/v1/admin/accounts/{account_id}` · Auth: `ROOT`

Irreversibly revoke an account (fencing all its keys and requests immediately) and enqueue a durable cleanup task for its users, vectors, grants, and storage. Returns HTTP `202 Accepted`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID to delete |

**Request**

```bash
curl -X DELETE http://localhost:1933/api/v1/admin/accounts/acme \
  -H "X-API-Key: <root-key>"
```

**Response** (`202 Accepted`)

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "status": "deleting",
    "task_id": "550e8400-e29b-41d4-a716-446655440000"
  }
}
```

**Response fields**: `account_id`, `status` (`"deleting"`), and `task_id`. Poll `GET /api/v1/tasks/{task_id}` as `ROOT` until `completed` or `failed`. Repeated calls during cleanup return the same task; calling after `failed` creates a retry task. The account cannot be recreated until `completed`; remote vector indexes may briefly lag after completion.
**SDK**: Python `admin_delete_account` · TypeScript `adminDeleteAccount` · Go `AdminDeleteAccount`

## Users

### Register User

`POST /api/v1/admin/accounts/{account_id}/users` · Auth: `ROOT`, `ADMIN`

Register a new user in an account, initialize its personal directory, and optionally persist initial user settings.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Target account ID (`ADMIN` limited to own account) |
| `user_id` | Body | string | Yes | - | Unique user ID within the account (`<= 255` chars) |
| `role` | Body | string | No | `"user"` | `"user"` or `"admin"` (`ROOT`/`ADMIN`); `"global"` is `ROOT`-only; `"root"` is rejected |
| `seed` | Body | string | No | `null` | Deterministic API key seed (`sha256(user_id + "\0" + seed)`); unused in `trusted` mode |
| `user_config` | Body | object | No | `null` | Initial settings (`description`, `add_targets`, `memory_policy`, `privacy`, `team_compile_status`) |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts/acme/users \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{
    "user_id": "bob",
    "role": "user"
  }'
```

**Response**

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

**Response fields**: `account_id`, `user_id`, and `user_key` (omitted in `trusted` mode). Returns `403 PERMISSION_DENIED` if non-`ROOT` targets another account or `"global"`, `409 ALREADY_EXISTS` on duplicate `user_id`.
**SDK**: Python `admin_register_user` · TypeScript `adminRegisterUser` · Go `AdminRegisterUser`, `AdminRegisterUserWithOptions`

### List Users

`GET /api/v1/admin/accounts/{account_id}/users` · Auth: `ROOT`, `ADMIN`, `USER`

List active users in an account in creation order. Users undergoing deletion are omitted immediately.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID (`ADMIN`/`USER` limited to own account) |
| `name` | Query | string | No | `null` | Wildcard filter (`*` and `?`) on `user_id` |
| `role` | Query | string | No | `null` | Exact role filter (`user`, `admin`, `global`) |
| `query` | Query | string | No | `null` | Trimmed, case-insensitive substring match on `user_id` |
| `limit` | Query | integer | No | `null` | Page size (`>= 1`); omit to return all matches |
| `page` | Query | integer | No | `1` | 1-based page number (requires `limit`) |
| `include_credentials` | Query | boolean | No | `true` | `true`: role-scoped key/prefix exposure; `false`: return `api_key_available` without keys or prefixes |
| `include_summary` | Query | boolean | No | `false` | `true`: wrap result in `{users, total, account_total, manager_count, key_count}` |

**Request**

```bash
curl -X GET "http://localhost:1933/api/v1/admin/accounts/acme/users?role=admin&limit=50&page=1" \
  -H "X-API-Key: <root-or-admin-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": [
    {
      "user_id": "alice",
      "role": "admin",
      "api_key": "acme:alice:7f3a9c1e..."
    }
  ]
}
```

**Response fields**: Default returns a user array (`user_id`, `role`, and role-scoped credentials). With `include_credentials=true`, `ROOT` receives plaintext `api_key`; `ADMIN` receives own plaintext `api_key`, masked `key_prefix` (last 4 secret chars) for others, and only `api_key_available` for `GLOBAL`; `USER` (personal API key auth only) receives own key only; `trusted` mode omits credentials. With `include_credentials=false`, returns `{user_id, role, api_key_available}` (`USER` sees availability only on its own row). With `include_summary=true`, returns `{users, total, account_total, manager_count, key_count}` (`key_count` omitted for `USER`).
**SDK**: Python `admin_list_users` · TypeScript `adminListUsers` · Go `AdminListUsers`, `AdminListUsersWithOptions`

### Get User

`GET /api/v1/admin/accounts/{account_id}/users/{user_id}` · Auth: `ROOT`, `ADMIN`

O(1) credential-free membership lookup for a single user.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID (`ADMIN` limited to own account) |
| `user_id` | Path | string | Yes | - | User ID to inspect |

**Request**

```bash
curl -X GET http://localhost:1933/api/v1/admin/accounts/acme/users/alice \
  -H "X-API-Key: <root-or-admin-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "user_id": "alice",
    "role": "admin"
  }
}
```

**Response fields**: `user_id` and `role` only (never returns `api_key` or `key_prefix`). Returns `404 NOT_FOUND` if absent, `403 PERMISSION_DENIED` on cross-account `ADMIN` access.
**SDK**: Python `admin_get_user` · TypeScript `adminGetUser` · Go `AdminGetUser`

### Remove User

`DELETE /api/v1/admin/accounts/{account_id}/users/{user_id}` · Auth: `ROOT`, `ADMIN`

Immediately revoke a user's API key, hide the user from `List Users`, and enqueue durable asynchronous cleanup of owned data, frozen rules, group memberships, and compile records. Returns HTTP `202 Accepted`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID (`ADMIN` limited to own account) |
| `user_id` | Path | string | Yes | - | User ID to remove (only `ROOT` may remove `GLOBAL`) |

**Request**

```bash
curl -X DELETE http://localhost:1933/api/v1/admin/accounts/acme/users/bob \
  -H "X-API-Key: <root-or-admin-key>"
```

**Response** (`202 Accepted`)

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "user_id": "bob",
    "status": "deleting",
    "task_id": "660f9511-f3ac-52e5-b827-557766551111"
  }
}
```

**Response fields**: `account_id`, `user_id`, `status` (`"deleting"`), and `task_id`. Poll `GET /api/v1/tasks/{task_id}` until `completed` or `failed`. Cannot delete an account's last `admin` user.
**SDK**: Python `admin_remove_user` · TypeScript `adminRemoveUser` · Go `AdminRemoveUser`

### Set User Role

`PUT /api/v1/admin/accounts/{account_id}/users/{user_id}/role` · Auth: `ROOT`, `ADMIN`

Promote or demote a user between `"user"` and `"admin"`. `GLOBAL` identities cannot participate in role changes; delete and recreate instead.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID (`ADMIN` limited to own account) |
| `user_id` | Path | string | Yes | - | Target user ID |
| `role` | Body | string | Yes | - | `"user"` or `"admin"` (case-insensitive; stored and returned lowercase) |

**Request**

```bash
curl -X PUT http://localhost:1933/api/v1/admin/accounts/acme/users/bob/role \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"role": "admin"}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "user_id": "bob",
    "role": "admin"
  }
}
```

**Response fields**: `account_id`, `user_id`, and lowercase `role`. Returns `400 INVALID_ARGUMENT` for invalid roles or `GLOBAL` targets, `403 PERMISSION_DENIED` if non-`ROOT` targets a `GLOBAL` user or another account.
**SDK**: Python `admin_set_role` · TypeScript `adminSetRole` · Go `AdminSetRole`

### Rotate User API Key

`POST /api/v1/admin/accounts/{account_id}/users/{user_id}/key` · Auth: `ROOT`, `ADMIN`, `USER` (self)

Generate and store a new API key for a user, immediately invalidating the previous key (unless reusing the same `seed`).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID (`ADMIN`/`USER` limited to own account) |
| `user_id` | Path | string | Yes | - | Target user ID (`USER` limited to self; `GLOBAL` is `ROOT`-only) |
| `seed` | Body | string | No | `null` | Optional deterministic seed (`sha256(user_id + "\0" + seed)`); omit for random key |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts/acme/users/bob/key \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "user_key": "e82d4e0f..."
  }
}
```

**Response fields**: `user_key` newly issued API key. `USER` self-rotation requires personal API key auth (OAuth/OIDC/LDAP/trusted are rejected with `403 PERMISSION_DENIED`). In `trusted` mode, returns `412 FAILED_PRECONDITION` for `ROOT`/`ADMIN` and `403 PERMISSION_DENIED` for `USER`.
**SDK**: Python `admin_regenerate_key` · TypeScript `adminRegenerateKey` · Go `AdminRegenerateKey`, `AdminRegenerateKeyWithOptions`

### Read member descriptions in bulk

`POST /api/v1/admin/accounts/{account_id}/user-descriptions` · `ROOT` only

Send 1 to 100 user IDs in a body such as `{"user_ids":["alice","bob"]}`. A sample `result` is `{"account_id":"team","descriptions":{"alice":"Engineering"}}`. Only readable, nonempty descriptions of current members in this account are returned. GLOBAL and deleted members are excluded. The response contains no credentials or other settings.

### Get User Settings

`GET /api/v1/admin/accounts/{account_id}/users/{user_id}/settings` · Auth: `ROOT`, `ADMIN`, `USER` (self)

Read a user's effective `add_targets`, expanded `memory_policy`, effective `privacy`, and `team_compile_status`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID (`ADMIN`/`USER` limited to own account) |
| `user_id` | Path | string | Yes | - | Target user ID (`USER` self only; `GLOBAL` is `ROOT`-only) |

**Request**

```bash
curl -X GET http://localhost:1933/api/v1/admin/accounts/acme/users/bob/settings \
  -H "X-API-Key: <root-or-admin-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "user_id": "bob",
    "team_compile_status": "closed",
    "add_targets": {
      "resource_uri": "viking://user/bob/resources/project-a",
      "skill_uri": "viking://user/bob/skills"
    },
    "memory_policy": {
      "self": {"enabled": true},
      "peer": {"enabled": true},
      "working_memory": {"enabled": false},
      "memory_types": ["cases", "entities", "events", "experiences", "preferences", "profile", "trajectories"]
    },
    "privacy": {
      "mode": "auto",
      "restore": true,
      "custom_rules": [],
      "never_mask": []
    }
  }
}
```

**Response fields**: Effective `add_targets` (with `viking://~` resolved; `null` when unset in both user and server defaults), expanded `memory_policy`, effective `privacy`, and `team_compile_status`. The response also includes `description` when set.
**SDK**: HTTP API only.

### Patch User Settings

`PATCH /api/v1/admin/accounts/{account_id}/users/{user_id}/settings` · Auth: `ROOT`, `ADMIN`, `USER` (self)

Apply a three-state sparse update to a user's settings without restarting. Omitted fields remain unchanged; `null` clears that override and resumes inheriting defaults.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID |
| `user_id` | Path | string | Yes | - | Target user ID (`USER` self only; `GLOBAL` is `ROOT`-only) |
| `add_targets` | Body | object \| null | No | - | `resource_uri` (`viking://resources`, `viking://~/resources`, or `viking://~/peers/{peer_id}/resources` and descendants); `skill_uri` (`viking://~/skills` or `viking://agent/skills`); `null` clears override |
| `memory_policy` | Body | object \| null | No | - | Controls `memory_types` (`experiences` expands to `cases`, `trajectories`, `experiences`); `null` clears override; `{}` is an explicit policy |
| `privacy` | Body | object \| null | No | - | `mode` (`off`\|`registered`\|`auto`\|`auto_strict`, default `off`), `restore` (bool, default `true`), `custom_rules` (unique `id` + `prefix`/`min_length` or Rust `regex`), `never_mask` (exact strings); arrays replace wholesale; `null` clears override |
| `description` | Body | string or null | No | - | Only ROOT and the account ADMIN can edit it. At most 256 characters. An empty string or null clears the description. Omit to preserve it. |
| `team_compile_status` | Body | string | No | `"closed"` | `"open"`, `"closed"`, or `"suspend"` |

**Request**

```bash
curl -X PATCH http://localhost:1933/api/v1/admin/accounts/acme/users/bob/settings \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{
    "add_targets": {"resource_uri": "viking://~/resources/project-a"},
    "privacy": {"mode": "auto"}
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "user_id": "bob",
    "team_compile_status": "closed",
    "add_targets": {
      "resource_uri": "viking://user/bob/resources/project-a",
      "skill_uri": null
    },
    "memory_policy": {
      "self": {"enabled": true},
      "peer": {"enabled": true},
      "working_memory": {"enabled": false},
      "memory_types": ["cases", "entities", "events", "experiences", "preferences", "profile", "trajectories"]
    },
    "ttl": null,
    "privacy": {
      "mode": "auto",
      "restore": true,
      "custom_rules": [],
      "never_mask": []
    }
  }
}
```

**Response fields**: Updated effective user settings (same shape as `Get User Settings`). Unknown keys return `400 INVALID_ARGUMENT`.
**SDK**: HTTP API only.

### Get Own Add Locations (Deprecated)

`GET /api/v1/user-settings/add-locations` · Auth: Authenticated user

Deprecated compatibility endpoint returning the caller's `add_targets` override and effective URIs. Migrate to `GET /api/v1/admin/accounts/{account_id}/users/{user_id}/settings`.

**Parameters**: None.

**Request**

```bash
curl -X GET http://localhost:1933/api/v1/user-settings/add-locations \
  -H "X-API-Key: <user-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "override": {"resource_uri": "viking://~/resources/project-a", "skill_uri": null},
    "effective": {"resource_uri": "viking://user/bob/resources/project-a", "skill_uri": null}
  }
}
```

**Response fields**: `override` explicit user values; `effective` resolved URIs.
**SDK**: HTTP API only.

### Patch Own Add Locations (Deprecated)

`PATCH /api/v1/user-settings/add-locations` · Auth: Authenticated user

Deprecated compatibility endpoint updating the caller's `add_targets`. Migrate to `PATCH /api/v1/admin/accounts/{account_id}/users/{user_id}/settings`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `resource_uri` | Body | string \| null | No | - | Default target URI for resource imports |
| `skill_uri` | Body | string \| null | No | - | Default target URI for skill imports |

**Request**

```bash
curl -X PATCH http://localhost:1933/api/v1/user-settings/add-locations \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <user-key>" \
  -d '{"resource_uri": "viking://~/resources/project-a"}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "override": {"resource_uri": "viking://~/resources/project-a", "skill_uri": null},
    "effective": {"resource_uri": "viking://user/bob/resources/project-a", "skill_uri": null}
  }
}
```

**Response fields**: Updated `override` and `effective` objects.
**SDK**: HTTP API only.

### Delete Own Add Locations Override (Deprecated)

`DELETE /api/v1/user-settings/add-locations` · Auth: Authenticated user

Deprecated compatibility endpoint clearing all `add_targets` overrides for the caller. Migrate to `PATCH /api/v1/admin/accounts/{account_id}/users/{user_id}/settings` with `{"add_targets": null}`.

**Parameters**: None.

**Request**

```bash
curl -X DELETE http://localhost:1933/api/v1/user-settings/add-locations \
  -H "X-API-Key: <user-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "override": {"resource_uri": null, "skill_uri": null},
    "effective": {"resource_uri": null, "skill_uri": null}
  }
}
```

**Response fields**: Cleared `override` and newly resolved `effective` URIs.
**SDK**: HTTP API only.

## Groups

Groups belong to a single account, cannot be nested, and allow one ACL principal (`group:{group_id}`) to authorize multiple same-account users. `group_id` follows `user_id` identifier rules. Membership changes apply on the next request without rewriting ACLs; deleting a user clears its memberships. Only `ROOT` may add or remove a `GLOBAL` member or delete a group containing a `GLOBAL` member.

### Create Group

`POST /api/v1/admin/accounts/{account_id}/groups` · Auth: `ROOT`, `ADMIN`

Create an empty group in an account.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID (`ADMIN` limited to own account) |
| `group_id` | Body | string | Yes | - | Account-unique group identifier |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/admin/accounts/acme/groups \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"group_id": "engineering"}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "group_id": "engineering",
    "member_count": 0
  }
}
```

**Response fields**: `group_id` and `member_count` (`0`). Returns `409 ALREADY_EXISTS` if `group_id` already exists.
**SDK**: Python `admin_create_group` · Go `AdminCreateGroup`

### List Groups

`GET /api/v1/admin/accounts/{account_id}/groups` · Auth: `ROOT`, `ADMIN`

List all groups in an account with their member counts.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID (`ADMIN` limited to own account) |

**Request**

```bash
curl -X GET http://localhost:1933/api/v1/admin/accounts/acme/groups \
  -H "X-API-Key: <root-or-admin-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": [
    {
      "group_id": "engineering",
      "member_count": 2
    }
  ]
}
```

**Response fields**: Array of `{group_id, member_count}` objects.
**SDK**: Python `admin_list_groups` · Go `AdminListGroups`

### Delete Group

`DELETE /api/v1/admin/accounts/{account_id}/groups/{group_id}` · Auth: `ROOT`, `ADMIN`

Delete a group (empty or non-empty) and all its memberships while preserving member users and their credentials.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID (`ADMIN` limited to own account) |
| `group_id` | Path | string | Yes | - | Group ID to delete (only `ROOT` may delete a group containing a `GLOBAL` member) |

**Request**

```bash
curl -X DELETE http://localhost:1933/api/v1/admin/accounts/acme/groups/engineering \
  -H "X-API-Key: <root-or-admin-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "deleted": true
  }
}
```

**Response fields**: `deleted` (`true`). Does not rewrite existing resource ACLs. Returns `404 NOT_FOUND` if the group does not exist.
**SDK**: Python `admin_delete_group` · Go `AdminDeleteGroup`

### List Group Members

`GET /api/v1/admin/accounts/{account_id}/groups/{group_id}/members` · Auth: `ROOT`, `ADMIN`

List all user IDs belonging to a group.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID (`ADMIN` limited to own account) |
| `group_id` | Path | string | Yes | - | Group ID |

**Request**

```bash
curl -X GET http://localhost:1933/api/v1/admin/accounts/acme/groups/engineering/members \
  -H "X-API-Key: <root-or-admin-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "group_id": "engineering",
    "members": ["alice", "bob"]
  }
}
```

**Response fields**: `group_id` and `members` (array of user IDs). Returns `404 NOT_FOUND` if the group does not exist.
**SDK**: Python `admin_list_group_members` · Go `AdminListGroupMembers`

### Add Group Members

`PUT /api/v1/admin/accounts/{account_id}/groups/{group_id}/members` · Auth: `ROOT`, `ADMIN`

Atomically add 1–1,000 existing same-account users to a group. Existing memberships are skipped without error.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID (`ADMIN` limited to own account) |
| `group_id` | Path | string | Yes | - | Group ID |
| `user_ids` | Body | array | Yes | - | 1–1,000 non-empty user IDs registered in `account_id` (`GLOBAL` members require `ROOT`) |

**Request**

```bash
curl -X PUT http://localhost:1933/api/v1/admin/accounts/acme/groups/engineering/members \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"user_ids": ["alice", "bob"]}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "added": true
  }
}
```

**Response fields**: `added` (`true`). Returns `404 NOT_FOUND` if the group or any user does not exist.
**SDK**: Python `admin_add_group_member` (single user) · Go `AdminAddGroupMember` (single user)

### Remove Group Members

`DELETE /api/v1/admin/accounts/{account_id}/groups/{group_id}/members` · Auth: `ROOT`, `ADMIN`

Atomically remove 1–1,000 user IDs from a group.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID (`ADMIN` limited to own account) |
| `group_id` | Path | string | Yes | - | Group ID |
| `user_ids` | Body | array | Yes | - | 1–1,000 non-empty user IDs to remove (`GLOBAL` members require `ROOT`) |

**Request**

```bash
curl -X DELETE http://localhost:1933/api/v1/admin/accounts/acme/groups/engineering/members \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"user_ids": ["bob"]}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "removed": true
  }
}
```

**Response fields**: `removed` (`true` if at least one membership was removed, `false` otherwise).
**SDK**: Python `admin_remove_group_member` (single user) · Go `AdminRemoveGroupMember` (single user)

## Frozen Files

Maintain up to **10** persistent write-protection paths per `USER` identity (including agents running as `USER`). Operations inspect authorization metadata only and never read or expose file contents. Protection blocks writes, appends, deletes, moves, replacements, ancestor delete/move, intersecting copies, background writes, and version restores (independent of `stat.isLocked`; cannot be bypassed by `bypass_acl` or leases; blocked mutations return `403 PERMISSION_DENIED` with `details.reason = "admin_file_frozen"`; reads remain unaffected). `path` is relative to the user root, case-sensitive, strict literal (no globs, URIs, encoded escapes, `..`, or storage-internal filenames; `<= 255` bytes per segment).

### Get Frozen File Status

`GET /api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file?path={path}` · Auth: `ROOT`, `ADMIN`

Check whether `path` is listed in the target user's frozen file list. The target file need not exist.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID (`ADMIN` limited to own account) |
| `user_id` | Path | string | Yes | - | Target user ID (`GLOBAL` rejected for non-`ROOT`) |
| `path` | Query | string | Yes | - | Strict literal path relative to the user root |

**Request**

```bash
curl -X GET "http://localhost:1933/api/v1/admin/accounts/acme/users/agent-a/frozen-file?path=skills/example/SKILL.md" \
  -H "X-API-Key: <root-or-admin-key>"
```

**Response**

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

**Response fields**: `account_id`, `user_id`, `path`, and `frozen` (boolean membership only; does not report file existence or content).
**SDK**: HTTP API only.

### Freeze or Unfreeze File

`PUT /api/v1/admin/accounts/{account_id}/users/{user_id}/frozen-file` · Auth: `ROOT`, `ADMIN`

Idempotently add or remove a path in a user's frozen file list. Freezing requires a `USER` target (max 10 paths); unfreezing remains allowed after role changes, and user deletion clears all frozen rules.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID (`ADMIN` limited to own account) |
| `user_id` | Path | string | Yes | - | Target user ID (`GLOBAL` rejected for non-`ROOT`) |
| `path` | Body | string | Yes | - | Strict literal path relative to the user root |
| `frozen` | Body | boolean | Yes | - | `true` to freeze, `false` to unfreeze (strict boolean) |

**Request**

```bash
curl -X PUT http://localhost:1933/api/v1/admin/accounts/acme/users/agent-a/frozen-file \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{
    "path": "skills/example/SKILL.md",
    "frozen": true
  }'
```

**Response**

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

**Response fields**: `account_id`, `user_id`, `path`, and updated `frozen` state. Returns `400 INVALID_ARGUMENT` on invalid path syntax or quota overflow (`> 10` paths).
**SDK**: HTTP API only.

## Runtime Configuration

Runtime configuration PATCH calls use three-state semantics on `{"settings": {...}}`: absent keys stay unchanged, `null` clears that layer's override, concrete values update, objects merge recursively, arrays replace wholesale, and `{}` remains an explicit empty object. Unknown paths or out-of-surface fields return `400 INVALID_ARGUMENT`. Cluster runtime currently exposes `agent_evolution` (and `ttl`); other Cluster sections are startup-only.

**Account `settings` surface**:

| Section | Access | Lifecycle | Fields & fallback rules |
|---|---|---|---|
| `acl` | `ROOT`, `ADMIN` | Dynamic | `enabled` (bool, default `false`, no Cluster fallback) |
| `output_language_override` | `ROOT`, `ADMIN` | Dynamic | String (`null` uses Cluster, `""` auto-detects) |
| `memory` | `ROOT`, `ADMIN` | Dynamic | `extraction_enabled` (bool, default `true` in section; absent/`null` uses Cluster) |
| `agent_evolution` | `ROOT`, `ADMIN` | Dynamic | `enabled` (bool, default `false`; absent section falls back to Cluster) |
| `github` | `ROOT`, `ADMIN` | Dynamic | `token` (string, default `""`, no Cluster fallback) |
| `feishu` | `ROOT`, `ADMIN` | Dynamic | `app_id`, `app_secret`, `max_rows_per_sheet`, `max_records_per_table`, `download_images`, `request_timeout` (`domain` is Cluster-only; absent section uses Cluster) |
| `parser_api` | `ROOT` only | Dynamic | Nonblank `api_key` (absent section uses Cluster key) |
| `vlm`, `query_planner` | `ROOT` only | Dynamic | Required `model` + non-empty `credentials[]` (`provider`: `volcengine`\|`openai`\|`azure`\|`kimi`\|`glm`\|`litellm`\|`openai-codex`; optional `id`, `model`, `api_key`, `api_base`, `api_version`, `forward_api_key`, `extra_headers`, `extra_request_body` without `stream`, `reasoning_effort`, `keepalive_expiry`, `max_tokens`), optional `timeout`. Precedence: Account `query_planner` -> Account `vlm` -> Cluster `query_planner` -> Cluster `vlm` |
| `embedding` | `ROOT` only | Mixed | **Create-only** (`POST /api/v1/admin/accounts`): mode presence (`dense`/`sparse`/`hybrid`, `hybrid` exclusive), `text_source` (`content_only`/`summary_first`), `max_input_tokens` (`>= 100`), mode `model`, `dimension`, `input`, `query_param`, `document_param`, `version`. **Dynamic**: `max_concurrent`, `max_retries`, `circuit_breaker.*`, mode `credentials[]` (ordered failover; each credential satisfies its provider auth independently), `failback_timeout_seconds`, `failback_request_count` |
| `vectordb` | `ROOT` only | **Create-only** | Remote backends only (`http`, `volcengine`, `vikingdb`): `backend`, `name`, `url` (`http`), `project` (default `default`), `index_name`, `distance_metric` (`cosine`/`l2`/`ip`), `dimension` (must match effective embedding), `sparse_weight`, plus `volcengine.*` or `vikingdb.*` (`host`, `headers`) |

### Get Cluster Configuration

`GET /api/v1/admin/configuration` · Auth: `ROOT`

Read explicit Cluster runtime `settings`, or pass `source=file` to inspect the startup `ov.conf` file, revision, overrides, and restart state (`Cache-Control: no-store`).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `source` | Query | string | No | `"runtime"` | `"runtime"` (persisted cluster runtime overrides) or `"file"` (startup `ov.conf`) |
| `account_id` | Query | string | No | `null` | Optional account ID (used with `source=file` to populate `overrides.account`) |

**Request**

```bash
curl -X GET "http://localhost:1933/api/v1/admin/configuration?source=runtime" \
  -H "X-API-Key: <root-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "settings": {
      "agent_evolution": {
        "enabled": true
      }
    }
  }
}
```

**Response fields**: In `source=runtime` mode, returns `settings` (explicit Cluster runtime overrides only). In `source=file` mode, returns `content`, `models`, `form_readonly` (`true` if env var references like `$` or `%VAR%` are present), `revision`, `file_path`, `writable`, `restart_required`, `overrides` (`{cluster, account}`), and `restart` (`{supported, instance_id, restarting, rolled_back}`). Returns `412 FAILED_PRECONDITION` if `ov.conf` cannot be read.
**SDK**: HTTP API only.

### Patch Cluster Configuration

`PATCH /api/v1/admin/configuration` · Auth: `ROOT`

Apply a three-state PATCH to Cluster runtime `settings` (`source=runtime`), or preview (`dry_run=true`) / save (`dry_run=false`) the startup `ov.conf` file (`source=file`).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `source` | Query | string | No | `"runtime"` | `"runtime"` or `"file"` |
| `dry_run` | Query | boolean | No | `false` | Validate and preview draft without writing (requires `source=file` and `content`) |
| `settings` | Body | object | No | `{}` | Runtime PATCH payload (`source=runtime`), or optional model form edits during `source=file&dry_run=true` |
| `content` | Body | string | No | `null` | Full `ov.conf` text (required when `source=file`; rejected when `source=runtime`) |
| `revision` | Body | string | No | `null` | Previous file `revision` from `GET ...?source=file` (required for `source=file` saves) |

**Request**

```bash
curl -X PATCH http://localhost:1933/api/v1/admin/configuration \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-key>" \
  -d '{"settings": {"agent_evolution": {"enabled": true}}}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "settings": {
      "agent_evolution": {
        "enabled": true
      }
    }
  }
}
```

**Response fields**: `source=runtime` returns updated `settings`. `source=file` save returns `{"revision": "...", "restart_required": true}` (`dry_run=true` returns `{"content", "models", "form_readonly"}`) with `Cache-Control: no-store`. Returns `400 INVALID_ARGUMENT` on stale revision or invalid config, `412 FAILED_PRECONDITION` if restart is already in progress or `ov.conf` is unwritable.
**SDK**: HTTP API only.

### Get Account Configuration

`GET /api/v1/admin/accounts/{account_id}/configuration` · Auth: `ROOT`, `ADMIN`

Read an account's explicit runtime `settings` plus its effective `agent_evolution.enabled` switch. Optionally pass `path` to resolve the effective TTL policy for a user path.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID (`ADMIN` limited to own account) |
| `path` | Query | string | No | `null` | Optional TTL root URI (`viking://user/{user_id}/...`) to evaluate effective TTL |

**Request**

```bash
curl -X GET http://localhost:1933/api/v1/admin/accounts/acme/configuration \
  -H "X-API-Key: <root-or-admin-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "settings": {
      "acl": {"enabled": true},
      "agent_evolution": {"enabled": false}
    }
  }
}
```

**Response fields**: `account_id` and `settings` (`ADMIN` responses omit `ROOT`-only sections: `vlm`, `query_planner`, `embedding`, `vectordb`, `parser_api`). When `path` is supplied, also includes `user_ttl`, `path`, and `effective_policy` (days or `"disabled"`). Returns `404 NOT_FOUND` if the account does not exist.
**SDK**: HTTP API only.

### Patch Account Configuration

`PATCH /api/v1/admin/accounts/{account_id}/configuration` · Auth: `ROOT`, `ADMIN`

Apply a three-state PATCH to an account's dynamic runtime `settings`. Validates the effective `embedding`/`vectordb` pair before persisting; no automatic historical vector migration occurs, and runtime errors never fall back to another account or Cluster VectorDB.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID (`ADMIN` limited to own account) |
| `settings` | Body | object | Yes | - | Three-state patch over the account `settings` surface above |

**Request**

```bash
curl -X PATCH http://localhost:1933/api/v1/admin/accounts/acme/configuration \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{
    "settings": {
      "acl": {"enabled": true},
      "agent_evolution": {"enabled": true}
    }
  }'
```

**Response**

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

**Response fields**: `account_id` and updated `settings` (`ADMIN` omits `ROOT`-only sections). Returns `403 PERMISSION_DENIED` if `ADMIN` touches `ROOT`-only sections (including `null`), `400 INVALID_ARGUMENT` if create-only `vectordb` or `embedding` identity fields are modified.
**SDK**: HTTP API only.

### Test Draft Model Connection

`POST /api/v1/admin/configuration/test-model` · Auth: `ROOT`

Probe a draft `vlm` or `embedding` provider configuration without saving or publishing it. Always returns `Cache-Control: no-store`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `kind` | Body | string | Yes | - | `"vlm"` or `"embedding"` |
| `config` | Body | object | Yes | - | Draft provider credential/endpoint fields to probe |
| `fallback` | Body | object | No | `{}` | Existing effective config supplying omitted non-secret fields |
| `thinking` | Body | boolean | No | `null` | Optional VLM thinking-mode override for the probe |
| `mode` | Body | string | No | `"dense"` | Embedding mode: `"dense"`, `"sparse"`, or `"hybrid"` |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/admin/configuration/test-model \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-key>" \
  -d '{
    "kind": "vlm",
    "config": {"provider": "openai", "api_key": "draft-key"},
    "fallback": {"model": "gpt-4.1"}
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "ok": true,
    "ms": 120
  }
}
```

**Response fields**: `ok` (boolean), `ms` (probe latency in milliseconds on success), or redacted error `code` when `ok` is `false`.
**SDK**: HTTP API only.

### Get Agent Evolution Status (Deprecated)

`GET /api/v1/admin/agent-evolution` · Auth: `ROOT`, `ADMIN`

Deprecated compatibility endpoint returning the effective Agent Evolution switch (`ROOT` targets the default account; `ADMIN` targets its own account). Migrate to `GET /api/v1/admin/accounts/{account_id}/configuration`.

**Parameters**: None.

**Request**

```bash
curl -X GET http://localhost:1933/api/v1/admin/agent-evolution \
  -H "X-API-Key: <root-or-admin-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "enabled": false,
    "account_id": "default"
  }
}
```

**Response fields**: `enabled` (boolean) and resolved `account_id`.
**SDK**: HTTP API only.

### Set Agent Evolution Status (Deprecated)

`PUT /api/v1/admin/agent-evolution` · Auth: `ROOT`, `ADMIN`

Deprecated compatibility endpoint updating the Agent Evolution switch. Migrate to `PATCH /api/v1/admin/accounts/{account_id}/configuration`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `enabled` | Body | boolean | Yes | - | Enable or disable Agent Evolution |

**Request**

```bash
curl -X PUT http://localhost:1933/api/v1/admin/agent-evolution \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"enabled": true}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "enabled": true,
    "account_id": "default"
  }
}
```

**Response fields**: Updated `enabled` and `account_id`.
**SDK**: HTTP API only.

### Get Legacy Account Settings (Deprecated)

`GET /api/v1/admin/accounts/{account_id}/settings` · Auth: `ROOT`, `ADMIN`

Deprecated compatibility endpoint returning legacy `agent_evolution` and `acl` effective views and explicit overrides. Migrate to `GET /api/v1/admin/accounts/{account_id}/configuration`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID (`ADMIN` limited to own account) |

**Request**

```bash
curl -X GET http://localhost:1933/api/v1/admin/accounts/acme/settings \
  -H "X-API-Key: <root-or-admin-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "settings": {
      "agent_evolution": {"enabled": true},
      "acl": {"enabled": false}
    },
    "overrides": {
      "agent_evolution": {"enabled": true}
    }
  }
}
```

**Response fields**: `account_id`, effective `settings` (`agent_evolution`, `acl`), and explicit `overrides`.
**SDK**: HTTP API only.

### Patch Legacy Account Settings (Deprecated)

`PATCH /api/v1/admin/accounts/{account_id}/settings` · Auth: `ROOT`, `ADMIN`

Deprecated compatibility endpoint patching legacy `agent_evolution` and `acl` switches (missing/`null` sections are no-ops; empty `acl: {}` means `enabled: false`). Migrate to `PATCH /api/v1/admin/accounts/{account_id}/configuration`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID (`ADMIN` limited to own account) |
| `agent_evolution` | Body | object | No | `null` | `{"enabled": bool}` |
| `acl` | Body | object | No | `null` | `{"enabled": bool}` (defaults to `false` if `{}`) |

**Request**

```bash
curl -X PATCH http://localhost:1933/api/v1/admin/accounts/acme/settings \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"acl": {"enabled": true}}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "settings": {
      "agent_evolution": {"enabled": false},
      "acl": {"enabled": true}
    },
    "overrides": {
      "acl": {"enabled": true}
    }
  }
}
```

**Response fields**: Updated `account_id`, effective `settings`, and explicit `overrides`.
**SDK**: HTTP API only.

## Memory Templates

Customize extraction descriptions and `events` Markdown rendering per account (`ROOT` or own-account `ADMIN`). All other memory types and schema attributes remain locked to deployment defaults.

| `memory_type` | Editable paths |
|---|---|
| `profile` | `description`, `fields.content.description` |
| `events` | `description`, `fields.event_name.description`, `fields.summary.description`, `content_template` |
| `preferences` | `description`, `fields.topic.description`, `fields.content.description` |
| `entities` | `description`, `fields.category.description`, `fields.name.description`, `fields.content.description` |

**Limits & Jinja sandbox**: Serialized YAML `<= 1 MiB`; each `description` `<= 50,000` Unicode code points; `content_template` `<= 64 KiB` UTF-8, `<= 2,048` AST nodes, `<= 1 MiB` rendered output. Descriptions expose only `language`; customized `events.content_template` exposes `event_name`, `goal`, `summary`, `ranges`, `no_conversation_source`, and read-only `extract_context` helpers (`get_event_content`, `get_resource_event_content`, `get_first_message_time_from_ranges`, `get_first_message_time_with_weekday_from_ranges`, `get_year`, `get_month`, `get_day`) in restricted Jinja (`if/elif/else`, `set`, non-nested `for` `<= 32` items, `.upper()/.lower()/.strip()`, `| upper/lower/trim/default`, tests `defined/undefined/none/string`). An exact byte-match to the deployment default `content_template` uses the deployment renderer.

### List Memory Templates

`GET /api/v1/admin/accounts/{account_id}/memory-templates` · Auth: `ROOT`, `ADMIN`

List all four editable memory templates for an account with deployment `defaults` and active `effective` schemas.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID (`ADMIN` limited to own account) |

**Request**

```bash
curl -X GET http://localhost:1933/api/v1/admin/accounts/acme/memory-templates \
  -H "X-API-Key: <root-or-admin-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "templates": [
      {
        "memory_type": "profile",
        "status": "system_default",
        "updated_at": null,
        "defaults": {
          "memory_type": "profile",
          "description": "User profile memory.",
          "fields": [{"name": "content", "type": "string", "description": "Durable user profile."}]
        },
        "effective": {
          "memory_type": "profile",
          "description": "User profile memory.",
          "fields": [{"name": "content", "type": "string", "description": "Durable user profile."}]
        }
      }
    ]
  }
}
```

**Response fields**: `account_id` and `templates[]`, each with `memory_type`, `status` (`"system_default"` | `"custom"`), `updated_at` (UTC ISO timestamp or `null`), `defaults`, and `effective`.
**SDK**: HTTP API only.

### Get Memory Template

`GET /api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` · Auth: `ROOT`, `ADMIN`

Read deployment `defaults` and active `effective` configuration for one editable memory template.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID (`ADMIN` limited to own account) |
| `memory_type` | Path | string | Yes | - | One of `profile`, `events`, `preferences`, `entities` |

**Request**

```bash
curl -X GET http://localhost:1933/api/v1/admin/accounts/acme/memory-templates/profile \
  -H "X-API-Key: <root-or-admin-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "memory_type": "profile",
    "status": "system_default",
    "updated_at": null,
    "defaults": {
      "memory_type": "profile",
      "description": "User profile memory.",
      "fields": [{"name": "content", "type": "string", "description": "Durable user profile."}]
    },
    "effective": {
      "memory_type": "profile",
      "description": "User profile memory.",
      "fields": [{"name": "content", "type": "string", "description": "Durable user profile."}]
    }
  }
}
```

**Response fields**: `account_id`, `memory_type`, `status`, `updated_at`, `defaults`, and `effective`. Returns `400 INVALID_ARGUMENT` for non-editable `memory_type`.
**SDK**: HTTP API only.

### Update Memory Template

`PUT /api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` · Auth: `ROOT`, `ADMIN`

Publish an account override for one memory template. Omitted fields are filled from **deployment defaults** (not the previous override); to preserve existing edits, `GET` `effective`, modify it, and `PUT` the object. Applies to subsequent extractions without rewriting existing memories.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID (`ADMIN` limited to own account) |
| `memory_type` | Path | string | Yes | - | One of `profile`, `events`, `preferences`, `entities` |
| `description` | Body | string | No | default | Non-empty type description (`<= 50,000` Unicode code points) |
| `fields` | Body | array | No | default | Existing field entries matched by `name` with updated allowed `description` |
| `content_template` | Body | string | No | default | Markdown Jinja body (`events` only; `<= 64 KiB` UTF-8) |

**Request**

```bash
curl -X PUT http://localhost:1933/api/v1/admin/accounts/acme/memory-templates/profile \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-or-admin-key>" \
  -d '{"description": "Remember business facts in concise English."}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "memory_type": "profile",
    "status": "custom",
    "updated_at": "2026-10-20T03:00:00+00:00",
    "defaults": {
      "memory_type": "profile",
      "description": "User profile memory.",
      "fields": [{"name": "content", "type": "string", "description": "Durable user profile."}]
    },
    "effective": {
      "memory_type": "profile",
      "description": "Remember business facts in concise English.",
      "fields": [{"name": "content", "type": "string", "description": "Durable user profile."}]
    }
  }
}
```

**Response fields**: Published template state (`status: "custom"` and UTC `updated_at`; submitting values identical to deployment defaults removes the override and returns `status: "system_default"`, `updated_at: null`). Locked edits, unknown keys, or invalid Jinja return `400 INVALID_ARGUMENT` with `error.details` (`field`, `reason`, `line`).
**SDK**: HTTP API only.

### Reset Memory Template

`DELETE /api/v1/admin/accounts/{account_id}/memory-templates/{memory_type}` · Auth: `ROOT`, `ADMIN`

Idempotently remove an account's override for one memory template and restore deployment defaults without rewriting existing memories.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Path | string | Yes | - | Account ID (`ADMIN` limited to own account) |
| `memory_type` | Path | string | Yes | - | One of `profile`, `events`, `preferences`, `entities` |

**Request**

```bash
curl -X DELETE http://localhost:1933/api/v1/admin/accounts/acme/memory-templates/profile \
  -H "X-API-Key: <root-or-admin-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "account_id": "acme",
    "memory_type": "profile",
    "status": "system_default",
    "updated_at": null,
    "defaults": {
      "memory_type": "profile",
      "description": "User profile memory.",
      "fields": [{"name": "content", "type": "string", "description": "Durable user profile."}]
    },
    "effective": {
      "memory_type": "profile",
      "description": "User profile memory.",
      "fields": [{"name": "content", "type": "string", "description": "Durable user profile."}]
    }
  }
}
```

**Response fields**: Restored template state (`status: "system_default"`, `updated_at: null`, `effective` equal to `defaults`).
**SDK**: HTTP API only.

## System Administration & Metric Inventory

### Restart Server

`POST /api/v1/admin/restart` · Auth: `ROOT`

Request a graceful restart of a single-worker `openviking-server` CLI process after validating the saved `ov.conf` revision. Returns HTTP `202 Accepted` with `Cache-Control: no-store`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `revision` | Body | string | Yes | - | Non-empty `revision` returned by `GET` or `PATCH /api/v1/admin/configuration?source=file` |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/admin/restart \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <root-key>" \
  -d '{"revision": "<saved-file-revision>"}'
```

**Response** (`202 Accepted`)

```json
{
  "status": "ok",
  "result": {
    "supported": true,
    "instance_id": "srv-01",
    "restarting": true,
    "rolled_back": false
  }
}
```

**Response fields**: `supported`, `instance_id`, `restarting`, and `rolled_back`. Poll `GET /api/v1/admin/configuration?source=file` until `instance_id` changes and `restarting` is `false`. If startup fails, the CLI restores the previous working config once (`rolled_back: true`). Returns `412 FAILED_PRECONDITION` outside single-worker CLI mode or if `ov.conf` is unreadable, `400 INVALID_ARGUMENT` on stale revision or invalid config. See [Server Configuration](../config/server.md).
**SDK**: HTTP API only.

### Export Metric Inventory

`GET /api/v1/admin/metric-inventory` · Auth: `ROOT`

Stream metadata inventory (`application/x-ndjson`) for offline reporting, covering account scopes, user IDs/roles, and file/skill/vector metadata without contents, vector values, or credentials.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `account_id` | Query | string | No | `null` | Exact account ID to scan; omit to scan all accounts |
| `page_size` | Query | integer | No | `500` | Internal scan batch size (`1`–`1000`; does not cap total rows) |

**Request**

```bash
curl --no-buffer "http://localhost:1933/api/v1/admin/metric-inventory?account_id=acme&page_size=500" \
  -H "X-API-Key: <root-key>"
```

**Response** (`application/x-ndjson` — final marker line shown)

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

**Response fields**: Streams one JSON object per line (no `status`/`result` envelope) with `event_name` in `inventory_scope`, `inventory_user`, `inventory_file`, `inventory_skill`, `inventory_vector_record`, followed by `inventory_batch_end` (`status`: `"complete"` | `"failed"`, `row_count`, `scan_started_at`, `scan_finished_at`, `consistency`: `"scan_window"` omitted on failure). Represents a scan window rather than an atomic snapshot; require a final `status: "complete"` marker before replacing a local inventory.
**SDK**: HTTP API only.

### Reserved Migration Endpoint

`POST /api/v1/admin/migrate` · Auth: `ROOT`

Reserved placeholder for future migration operations. Always rejects requests without creating tasks or modifying data.

**Parameters**: None.

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/admin/migrate \
  -H "X-API-Key: <root-key>"
```

**Response** (`400 Bad Request`)

```json
{
  "status": "error",
  "error": {
    "code": "INVALID_ARGUMENT",
    "message": "Data migration is not currently supported."
  }
}
```

**Response fields**: Standard error payload (`400 INVALID_ARGUMENT` for `ROOT`, `401` unauthenticated, `403` non-`ROOT`).
**SDK**: HTTP API only.

## Related Documentation

- [HTTP API & SDK Conventions](overview.md)
- [ACL API](acl.md)
- [Privacy Configs API](privacy.md)
- [Server Configuration](../config/server.md)
- [CLI Command Reference](../cli/ov.md)
- [Authentication & Multi-Tenancy](../../operate/security/authentication.md)
