---
description: HTTP API reference for querying, replacing, granting, revoking, and resetting shared-resource ACLs under viking://resources/.
---

# ACL API

Query and manage access control lists (ACLs) on shared resources under `viking://resources/...`.

- **Prerequisite**: Account-level `acl.enabled` defaults to `false`. While disabled, shared resources follow namespace rules and ACLs are ignored; enable it via `PATCH /api/v1/admin/accounts/{account_id}/configuration` in the [Admin API](admin.md). When enabled, the shared root `viking://resources` permanently grants `user:* = manage`.
- **Authorization & Scoping**: Every `/api/v1/acl` endpoint requires `manage` on the target URI (`403 PERMISSION_DENIED` otherwise); account `ADMIN` has implicit `manage`. Principals (`user:{id}`, `group:{id}`, `user:*`) are scoped to the resource's account and never share resources across accounts. In `api_key` mode, explicit users and groups must exist in that account (`400 INVALID_ARGUMENT` for unknown or foreign principals).
- **Conventions**: Responses follow the standard JSON envelope in [HTTP API & SDK Conventions](overview.md). Standalone mutations require an existing context record and propagate asynchronously to the index. For inheritance concepts, see [Multi-Tenant & Access Control](../../concepts/multi-tenant-and-access.md); for CLI commands, see the [CLI Reference](../cli/ov.md).

## ACL Operations

### Get ACL

`GET /api/v1/acl?uri={uri}` · Auth: `manage` on URI (`ADMIN` implicit)

Read direct, inherited, and effective ACL entries for a shared resource URI.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Query | string | Yes | - | Shared resource URI (`viking://resources/...`) |

**Request**

```bash
curl -X GET "http://localhost:1933/api/v1/acl?uri=viking://resources/project-a" \
  -H "X-API-Key: <api-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/project-a",
    "acl_mode": "restricted",
    "direct_entries": [
      {"principal": "user:bob", "level": "read"}
    ],
    "inherited_entries": [
      {"principal": "user:*", "level": "manage"}
    ],
    "effective_entries": [
      {"principal": "user:bob", "level": "read"}
    ]
  }
}
```

**Response fields**: `uri` normalized resource URI; `acl_mode` (`"inherit"` combines direct and inherited grants, `"restricted"` applies direct grants only); `direct_entries` grants set directly on this URI; `inherited_entries` and `effective_entries` server-computed read-only grant lists (`{principal, level}` where `level` is `"read"`, `"write"`, or `"manage"`). Returns `403 PERMISSION_DENIED` without `manage`, `404 NOT_FOUND` if absent.
**SDK**: Python `acl_get(uri)` · TypeScript `aclGet(uri)` · Go `ACL(ctx, uri)`

### Replace ACL

`PUT /api/v1/acl` · Auth: `manage` on URI (`ADMIN` implicit)

Replace direct ACL entries and/or switch `acl_mode` on a shared resource. At least one of `acl_mode` or `entries` must be provided.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Body | string | Yes | - | Shared resource URI (`viking://resources/...`) |
| `acl_mode` | Body | string | No | - | `"inherit"` or `"restricted"`; omit to preserve current mode |
| `entries` | Body | array | No | - | Replacement direct entries (`{principal, level}`); `[]` clears direct entries; omit to preserve current entries |

**Request**

```bash
curl -X PUT http://localhost:1933/api/v1/acl \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{
    "uri": "viking://resources/project-a",
    "acl_mode": "restricted",
    "entries": [{"principal": "user:bob", "level": "read"}]
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/project-a",
    "acl_mode": "restricted",
    "direct_entries": [
      {"principal": "user:bob", "level": "read"}
    ],
    "inherited_entries": [
      {"principal": "user:*", "level": "manage"}
    ],
    "effective_entries": [
      {"principal": "user:bob", "level": "read"}
    ]
  }
}
```

**Response fields**: Updated ACL report (`uri`, `acl_mode`, `direct_entries`, `inherited_entries`, `effective_entries`). Duplicate principals keep the highest level (`read` < `write` < `manage`). Use this endpoint to replace or clear obsolete entries left by deleted principals. Returns `400 INVALID_ARGUMENT` if neither `acl_mode` nor `entries` is supplied or if a principal is invalid/unknown.
**SDK**: Python `acl_set(uri, entries, acl_mode=...)` · TypeScript `aclSet(uri, acl)` · Go `SetACL(ctx, uri, entries, ...)` / `SetACLMode(ctx, uri, aclMode)`

### Grant Principal

`POST /api/v1/acl/grant` · Auth: `manage` on URI (`ADMIN` implicit)

Grant or update one principal's direct permission level on a shared resource without modifying other direct entries or `acl_mode`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Body | string | Yes | - | Shared resource URI (`viking://resources/...`) |
| `principal` | Body | string | Yes | - | `user:{id}`, `group:{id}`, or `user:*` (scoped to resource's account) |
| `level` | Body | string | Yes | - | Permission level: `"read"`, `"write"`, or `"manage"` |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/acl/grant \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{
    "uri": "viking://resources/project-a",
    "principal": "group:engineering",
    "level": "write"
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/project-a",
    "acl_mode": "restricted",
    "direct_entries": [
      {"principal": "user:bob", "level": "read"},
      {"principal": "group:engineering", "level": "write"}
    ],
    "inherited_entries": [
      {"principal": "user:*", "level": "manage"}
    ],
    "effective_entries": [
      {"principal": "user:bob", "level": "read"},
      {"principal": "group:engineering", "level": "write"}
    ]
  }
}
```

**Response fields**: Updated ACL report. Runs incrementally under the server lock. Returns `400 INVALID_ARGUMENT` for unknown or cross-account principals in `api_key` mode.
**SDK**: Python `acl_grant(uri, principal, level)` · TypeScript `aclGrant(uri, principal, level)` · Go `GrantACL(ctx, uri, principal, level)`

### Revoke Principal

`POST /api/v1/acl/revoke` · Auth: `manage` on URI (`ADMIN` implicit)

Remove one principal's direct grant from a shared resource. Under `inherit` mode, the principal may still retain inherited permissions from ancestor directories.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Body | string | Yes | - | Shared resource URI (`viking://resources/...`) |
| `principal` | Body | string | Yes | - | `user:{id}`, `group:{id}`, or `user:*` |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/acl/revoke \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{
    "uri": "viking://resources/project-a",
    "principal": "user:bob"
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/project-a",
    "acl_mode": "restricted",
    "direct_entries": [
      {"principal": "group:engineering", "level": "write"}
    ],
    "inherited_entries": [
      {"principal": "user:*", "level": "manage"}
    ],
    "effective_entries": [
      {"principal": "group:engineering", "level": "write"}
    ]
  }
}
```

**Response fields**: Updated ACL report with `principal` removed from `direct_entries`. Returns `400 INVALID_ARGUMENT` for unknown or cross-account principals in `api_key` mode.
**SDK**: Python `acl_revoke(uri, principal)` · TypeScript `aclRevoke(uri, principal)` · Go `RevokeACL(ctx, uri, principal)`

### Reset ACL

`DELETE /api/v1/acl?uri={uri}` · Auth: `manage` on URI (`ADMIN` implicit)

Clear all direct ACL entries on a shared resource and restore `acl_mode` to `"inherit"`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Query | string | Yes | - | Shared resource URI (`viking://resources/...`) |

**Request**

```bash
curl -X DELETE "http://localhost:1933/api/v1/acl?uri=viking://resources/project-a" \
  -H "X-API-Key: <api-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/project-a",
    "acl_mode": "inherit",
    "direct_entries": [],
    "inherited_entries": [
      {"principal": "user:*", "level": "manage"}
    ],
    "effective_entries": [
      {"principal": "user:*", "level": "manage"}
    ]
  }
}
```

**Response fields**: Reset ACL report (`acl_mode: "inherit"`, empty `direct_entries`, `effective_entries` matching `inherited_entries`). Also clears obsolete entries left by deleted principals.
**SDK**: Python `acl_delete(uri)` · TypeScript `aclDelete(uri)` · Go `DeleteACL(ctx, uri)`

## Inline ACL on Creation & Writes

`POST /api/v1/resources`, `POST /api/v1/fs/mkdir`, and `POST /api/v1/content/write` accept an optional top-level `acl` object (alongside `tags` and `tag_mode` where supported):

```json
{
  "acl": {
    "acl_mode": "restricted",
    "entries": [
      {"principal": "user:alice", "level": "manage"},
      {"principal": "user:bob", "level": "read"}
    ]
  }
}
```

- **Authorization**: Omitting `acl` gives new nodes empty direct grants (inheriting parent permissions) and leaves existing nodes' ACL unchanged. Supplying `acl` requires inherited `manage` for a new node or the existing node's own `manage`, checked before content mutation; `write` alone cannot modify ACL, and creators receive no extra grant.
- **Import scope**: Resource imports apply direct ACL only to the final import root (descendants inherit; auto-created intermediate parent directories receive no direct grants). Re-importing unchanged content still applies an explicit `acl` update. Supplying `acl` neither enables account `acl.enabled` nor implies `restricted`.
- **SDK parameters**: Python accepts `acl` on `mkdir`, and `options={"acl": ...}` on `add_resource` / `write`; TypeScript accepts `acl` as the third argument to `mkdir` and inside creation options; Go accepts `ACLSpec`.

## Case-Insensitive Filesystems

When `localfs` runs on a case-insensitive filesystem, ACL checks evaluate the requested URI while the underlying filesystem may resolve a case-variant alias (such as `viking://resources/BOB-PRIVATE/` or `.OVERVIEW.md`) to the same real object. Deploy `localfs` on a case-sensitive filesystem when enforcing ACLs.

## Related Documentation

- [HTTP API & SDK Conventions](overview.md)
- [Admin API](admin.md)
- [Resources & Watches API](resources.md)
- [Content API](content.md)
- [Filesystem API](filesystem.md)
- [CLI Command Reference](../cli/ov.md)
- [Multi-Tenant & Access Control](../../concepts/multi-tenant-and-access.md)
