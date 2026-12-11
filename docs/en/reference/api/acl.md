---
description: HTTP API reference for querying, granting, revoking, and resetting shared-resource ACLs under viking://resources/.
---

# ACL API

Query and manage access control lists (ACLs) on shared resources under `viking://resources/...`.

- **Prerequisite**: Account-level `acl.enabled` defaults to `false`. While disabled, shared resources use namespace rules and ACLs are ignored; enable it via `PATCH /api/v1/admin/accounts/{account_id}/configuration` in the [Admin API](admin.md). When enabled, the shared root `viking://resources` permanently grants `user:* = manage`.
- **Authorization**: Every `/api/v1/acl` operation requires `manage` on the target URI (`403 PERMISSION_DENIED` otherwise). Account `ADMIN` has implicit `manage`.
- **Conventions**: Responses use the standard JSON envelope in [HTTP API & SDK Conventions](overview.md). For CLI usage, see the [CLI Reference](../cli/ov.md); for inheritance concepts, see [Multi-Tenant & Access Control](../../concepts/multi-tenant-and-access.md).

## Endpoints

| Method | Path | Summary |
|--------|------|---------|
| `GET` | `/api/v1/acl?uri={uri}` | Read direct, inherited, and effective ACL entries (`uri` required) |
| `PUT` | `/api/v1/acl` | Replace direct entries and/or change `acl_mode` |
| `POST` | `/api/v1/acl/grant` | Grant or update one principal's direct permission level |
| `POST` | `/api/v1/acl/revoke` | Remove one principal's direct grant |
| `DELETE` | `/api/v1/acl?uri={uri}` | Clear direct entries and restore `inherit` mode (`uri` required) |

## Request & Permission Model

| Field | Endpoints | Type | Rules |
|-------|-----------|------|-------|
| `uri` | All | string (required) | Shared resource URI (`viking://resources/...`); query param on `GET`/`DELETE`, JSON body field on `PUT`/`POST` |
| `acl_mode` | `PUT /api/v1/acl` | `"inherit"` \| `"restricted"` | `inherit` combines direct and inherited grants; `restricted` applies direct grants only. Omit to keep current mode |
| `entries` | `PUT /api/v1/acl` | array of `{principal, level}` | Replaces all direct entries; omit to keep current entries; `[]` clears direct entries. Supply at least one of `acl_mode` or `entries` |
| `principal` | `POST /api/v1/acl/grant`, `POST /api/v1/acl/revoke` | string (required) | `user:{id}`, `group:{id}`, or `user:*` (scoped to the resource's account) |
| `level` | `POST /api/v1/acl/grant`, `entries[].level` | `"read"` \| `"write"` \| `"manage"` | Permission level; duplicate principals keep the highest level |

- **Principal scoping**: ACLs never share resources across accounts. In `api_key` mode, explicit `user:{id}` and `group:{id}` principals must already exist in that account; unknown or foreign principals return `400 INVALID_ARGUMENT`. Obsolete entries for deleted principals are removed by replacing or clearing direct entries.
- **Read-only fields & propagation**: `inherited_entries` and `effective_entries` are computed by the server and read-only. Standalone ACL endpoints require an existing context record and follow asynchronous index propagation.

## Examples

**HTTP API**

```bash
curl -X PUT http://localhost:1933/api/v1/acl \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{"uri": "viking://resources/project-a", "acl_mode": "restricted", "entries": [{"principal": "user:bob", "level": "read"}]}'

curl -X POST http://localhost:1933/api/v1/acl/grant \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{"uri": "viking://resources/project-a", "principal": "group:engineering", "level": "write"}'

curl -X POST http://localhost:1933/api/v1/acl/revoke \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{"uri": "viking://resources/project-a", "principal": "user:bob"}'

curl -X GET "http://localhost:1933/api/v1/acl?uri=viking://resources/project-a" \
  -H "X-API-Key: <api-key>"

curl -X DELETE "http://localhost:1933/api/v1/acl?uri=viking://resources/project-a" \
  -H "X-API-Key: <api-key>"
```

**Python SDK**

```python
report = client.acl_get("viking://resources/project-a")
client.acl_set("viking://resources/project-a", [{"principal": "user:bob", "level": "read"}], acl_mode="restricted")
client.acl_grant("viking://resources/project-a", "group:engineering", "write")
client.acl_revoke("viking://resources/project-a", "user:bob")
client.acl_delete("viking://resources/project-a")
```

**TypeScript SDK**

```typescript
await client.aclGet("viking://resources/project-a");
await client.aclSet("viking://resources/project-a", { acl_mode: "restricted", entries: [{ principal: "user:bob", level: "read" }] });
await client.aclGrant("viking://resources/project-a", "group:engineering", "write");
await client.aclRevoke("viking://resources/project-a", "user:bob");
await client.aclDelete("viking://resources/project-a");
```

**Go SDK**

```go
report, err := client.ACL(ctx, "viking://resources/project-a")
_, err = client.SetACL(ctx, "viking://resources/project-a", entries)
_, err = client.SetACLMode(ctx, "viking://resources/project-a", "restricted")
_, err = client.GrantACL(ctx, "viking://resources/project-a", "group:engineering", "write")
_, err = client.RevokeACL(ctx, "viking://resources/project-a", "user:bob")
_, err = client.DeleteACL(ctx, "viking://resources/project-a")
```

**Response** (`GET` and all mutation endpoints return the ACL report directly in `result`):

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/project-a",
    "acl_mode": "restricted",
    "direct_entries": [{"principal": "user:bob", "level": "read"}],
    "inherited_entries": [{"principal": "user:*", "level": "manage"}],
    "effective_entries": [{"principal": "user:bob", "level": "read"}]
  }
}
```

## Inline ACL on Creation & Writes

`POST /api/v1/resources`, `POST /api/v1/fs/mkdir`, and `POST /api/v1/content/write` accept an optional top-level `acl` object alongside `tags` and `tag_mode` where supported:

```json
{
  "acl": {
    "acl_mode": "restricted",
    "entries": [{"principal": "user:bob", "level": "read"}]
  }
}
```

- **Authorization**: Omitting `acl` gives new nodes empty direct grants (inheriting parent permissions) and leaves existing nodes' ACL unchanged. Supplying `acl` requires inherited `manage` for a new node or the existing node's own `manage`, checked before content mutation; `write` alone cannot modify ACL, and creators receive no extra grant.
- **Import scope**: Resource imports apply direct ACL only to the final import root (descendants inherit; auto-created intermediate parent directories receive no direct grants). Re-importing unchanged content still applies an explicit `acl` update. Supplying `acl` does not turn on `acl.enabled` or imply `restricted`.
- **SDK parameters**: Python accepts `acl` on `mkdir`, and `options={"acl": ...}` on `add_resource` / `write`; TypeScript accepts `acl` as the third argument to `mkdir` and inside creation options; Go accepts `ACLSpec`.

## Case-Insensitive Filesystems

When `localfs` runs on a case-insensitive filesystem, ACL checks evaluate the requested URI while the underlying filesystem may resolve a case-variant alias (such as `viking://resources/BOB-PRIVATE/` or `.OVERVIEW.md`) to the same real object. Deploy on a case-sensitive filesystem when enforcing ACLs with `localfs`.

## Related Documentation

- [HTTP API & SDK Conventions](overview.md)
- [Admin API](admin.md)
- [Resources & Watches API](resources.md)
- [Content API](content.md)
- [Filesystem API](filesystem.md)
- [CLI Command Reference](../cli/ov.md)
- [Multi-Tenant & Access Control](../../concepts/multi-tenant-and-access.md)
