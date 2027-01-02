---
description: HTTP and SDK API reference for browsing, inspecting, tagging, creating, copying, moving, and deleting viking:// entries, plus WebDAV access.
---

# Filesystem & WebDAV API

Unix-like operations over the `viking://` virtual filesystem and a minimal WebDAV adapter for `viking://resources`. For reading and writing file bodies, see [Resources & Content API](content.md).

- **Effective `access`**: `ls`, `tree`, and `stat` include `access` (`denied`, `container`, `read`, `write`, `manage`) in `original` and `agent` outputs (omitted when `simple=true`). In shared `viking://resources`, unreadable direct children appear as `{"name", "isDir", "uri", "access": "denied"}` placeholders; direct `stat`/`read` return `403`. `container` allows expanding a directory only to reach authorized descendants. Underlying `mode` is not the caller's permission.
- **Namespace rules**: `viking://system` is readable by all roles, read-only to account roles (including `ADMIN`), and managed by `ROOT` (admins publish custom memory templates under `viking://system/memory/memory_templates/custom/` or via [Admin API](admin.md)). Managed MCP tools directories (`viking://agent/tools`, personal `tools`) and generic skill paths reject direct FS mutations. On case-insensitive `localfs`, case-only path aliases may resolve to the same entry.
- **Conventions**: JSON responses follow [HTTP API & SDK Conventions](overview.md).

## Browse

### List Directory or Entry

`GET /api/v1/fs/ls?uri={uri}` · Auth: `USER / ADMIN / ROOT` (`read` on `uri`)

Lists direct children of a directory (excluding itself), or returns one entry when `uri` is a file (`has_more=false`, empty `abstract`/`overview`, no `count`).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Query | `string` | Yes | — | File or directory `viking://` URI |
| `simple` | Query | `boolean` | No | `false` | Return URI/relative-path strings only (omits `access` and metadata) |
| `recursive` | Query | `boolean` | No | `false` | Recurse subdirectories (adds `rel_path`) |
| `output` | Query | `string` | No | HTTP: `"agent"`; SDK: `"original"` | Output format: `agent` or `original` (`agent` includes `abstract` by default) |
| `abs_limit` | Query | `integer` | No | `256` | Max returned abstract length |
| `overview_limit` | Query | `integer` | No | `4000` | Max returned overview length (`>= 1`) |
| `show_all_hidden` | Query | `boolean` | No | `false` | Include dot-prefixed hidden files (storage internals stay hidden) |
| `node_limit` | Query | `integer` | No | `1000` | Max entries per page |
| `limit` | Query | `integer` | No | `null` | Alias for `node_limit` (`>= 1`; overrides `node_limit`) |
| `offset` | Query | `integer` | No | `0` | Visible entries to skip (`>= 0`) |
| `sort_by` | Query | `string` | No | `null` | Sort dir and file groups by `name` or `mtime` before pagination (dirs first) |
| `sort_order` | Query | `string` | No | `"asc"` | Sort direction: `asc` or `desc` |
| `extra_fields` | Query | `string[]` | No | `null` | Repeated values to attach `locked`, `id`, `count`, `abstract`, `overview`, `tags`, and/or `metadata` |
| `tags` | Query | `string[]` | No | `null` | Repeated `k=v` AND filter before pagination (also returns `tags`) |

**Request**

```bash
curl -G "http://localhost:1933/api/v1/fs/ls" \
  --data-urlencode "uri=viking://resources/" \
  --data-urlencode "output=original" \
  --data-urlencode "limit=100" \
  --data-urlencode "extra_fields=tags" \
  --data-urlencode "extra_fields=metadata" \
  -H "X-API-Key: your-key"
```

**Response** (`output=original`)

```json
{
  "status": "ok",
  "result": [
    {
      "name": "docs",
      "size": 4096,
      "mode": 16877,
      "modTime": "2024-01-01T00:00:00Z",
      "isDir": true,
      "uri": "viking://resources/docs/",
      "access": "read",
      "tags": ["team=search"],
      "metadata": {
        "__file_info": {"size": 128, "created_by": "u_alice", "updated_by": "u_alice"}
      }
    }
  ],
  "has_more": true
}
```

**Response fields**: `result[]` entries contain `name`, `size`, `mode`, `modTime`, `isDir`, `uri`, `access`, plus optional `rel_path` (`recursive=true`), `expires_at` (when TTL is set), and requested `extra_fields` (`isLocked`, `id`, `count`, `abstract`, `overview`, `tags`, `metadata`). Top-level `has_more` indicates truncation by `limit`/`node_limit`. Errors: `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.ls(uri, simple=..., recursive=..., output=..., offset=..., limit=..., extra_fields=...)` / `client.ls_page(uri, offset=..., limit=..., extra_fields=...)` · TypeScript `client.list(uri, options)` / `client.listPage(uri, options)` · Go `client.List(ctx, uri, opts)` / `client.ListPage(ctx, uri, opts)`

### List Directory Tree

`GET /api/v1/fs/tree?uri={uri}` · Auth: `USER / ADMIN / ROOT` (`read` on `uri`)

Returns directory descendants as a flat node array with `rel_path`, or a single entry for a file (empty array if `directories_only=true`).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Query | `string` | Yes | — | File or directory `viking://` URI |
| `directories_only` | Query | `boolean` | No | `false` | Return directory nodes only (applied before pagination) |
| `level_limit` | Query | `integer` | No | `3` | Max directory depth to traverse |
| `output` | Query | `string` | No | HTTP: `"agent"`; SDK: `"original"` | Output format: `agent` or `original` (`agent` includes `abstract` by default) |
| `abs_limit` | Query | `integer` | No | HTTP: `256`; SDK: `128` | Max returned abstract length |
| `overview_limit` | Query | `integer` | No | `4000` | Max returned overview length (`>= 1`) |
| `show_all_hidden` | Query | `boolean` | No | `false` | Include dot-prefixed hidden files (storage internals stay hidden) |
| `node_limit` | Query | `integer` | No | `1000` | Max entries per page |
| `limit` | Query | `integer` | No | `null` | Alias for `node_limit` (`>= 1`; overrides `node_limit`) |
| `offset` | Query | `integer` | No | `0` | Visible entries to skip (`>= 0`) |
| `extra_fields` | Query | `string[]` | No | `null` | Repeated values to attach `locked`, `id`, `count`, `abstract`, `overview`, `tags`, and/or `metadata` |
| `tags` | Query | `string[]` | No | `null` | Repeated `k=v` AND filter before pagination |

**Request**

```bash
curl -G "http://localhost:1933/api/v1/fs/tree" \
  --data-urlencode "uri=viking://resources/" \
  --data-urlencode "output=original" \
  --data-urlencode "level_limit=3" \
  --data-urlencode "directories_only=true" \
  -H "X-API-Key: your-key"
```

**Response** (`output=original`)

```json
{
  "status": "ok",
  "result": [
    {
      "name": "docs",
      "size": 4096,
      "mode": 16877,
      "modTime": "2024-01-01T00:00:00Z",
      "isDir": true,
      "rel_path": "docs/",
      "uri": "viking://resources/docs/",
      "access": "read"
    }
  ],
  "has_more": false
}
```

**Response fields**: Same entry fields as [List Directory or Entry](#list-directory-or-entry), plus `rel_path` relative to `uri` (filename for single-file targets) and top-level `has_more`. Errors: `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.tree(uri, output=..., level_limit=..., directories_only=...)` / `client.tree_page(uri, offset=..., limit=...)` · TypeScript `client.tree(uri, options)` / `client.treePage(uri, options)` · Go `client.Tree(ctx, uri, opts)` / `client.TreePage(ctx, uri, opts)`

## Inspect & Tag

### Stat Entry

`GET /api/v1/fs/stat?uri={uri}` · Auth: `USER / ADMIN / ROOT` (`read` on `uri`)

Returns metadata, advisory lock status, effective `access`, and either file vector `id` or directory indexed `count`; pass `counts=true` to replace directory `count` with per-level L0/L1/L2 counts. Accepts a `viking://` URI or a 32-char lowercase hex vector record `id`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Query | `string` | Yes | — | `viking://` URI or 32-char hex vector record `id` |
| `counts` | Query | `bool` | No | `false` | Directory only; when true, return `counts` (replaces `count`) with `l0`/`l1`/`l2` vector record counts |

**Request**

```bash
curl -G "http://localhost:1933/api/v1/fs/stat" \
  --data-urlencode "uri=viking://resources/docs/api.md" \
  -H "X-API-Key: your-key"
```

**Response** (file entry; directories omit `id` and add `count`; `counts=true` replaces `count` with `counts`)

```json
{
  "status": "ok",
  "result": {
    "name": "api.md",
    "size": 1024,
    "mode": 33188,
    "modTime": "2024-01-01T00:00:00Z",
    "isDir": false,
    "isLocked": false,
    "access": "write",
    "id": "a1b2c3d4e5f678901234567890abcdef",
    "uri": "viking://resources/docs/api.md"
  }
}
```

**Directory example** (`counts=true`):

```json
{
  "status": "ok",
  "result": {
    "name": "docs",
    "isDir": true,
    "counts": {
      "l0": 2,
      "l1": 2,
      "l2": 4
    },
    "uri": "viking://resources/docs"
  }
}
```

**Response fields**: `isLocked` reports advisory lock state (Exact lock on path or TreeLock on any ancestor; writes must still handle `ResourceBusyError`). `id` (files only) is the deterministic L2 vector primary key `md5(f"{account_id}:{uri}")`; lookup by `id` returns `404 NOT_FOUND` if unindexed or deleted. `count` (directories only, when `counts` is not true) is the caller-visible indexed `level=2` vector count under the subtree (async-indexed, not physical file count; breaking change from all levels). `counts` (directories only, with `counts=true`, replaces `count`) reports caller-visible per-level vector record counts under the same subtree: `l0` for L0 abstract records, `l1` for L1 overview records, and `l2` for L2 records (the previous `count`); `PathScope` includes the directory itself, so `l0`/`l1` include the target directory's own records; omitted for `FILE_ONLY` namespaces or hidden actor-peer views. Errors: `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.stat(uri, counts=True)` · TypeScript `client.stat(uri, { counts: true })` · Go `client.StatWithOptions(ctx, uri, &openviking.StatOptions{Counts: true})`

### Get Extended Attributes

`GET /api/v1/fs/attrs?uri={uri}` · Auth: `USER / ADMIN / ROOT` (`read` on `uri`)

Returns logical extended attributes for a file or directory, including explicit retrieval `tags` and, for memory files, parsed `memory` metadata without body content.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Query | `string` | Yes | — | File or directory `viking://` URI |

**Request**

```bash
curl -G "http://localhost:1933/api/v1/fs/attrs" \
  --data-urlencode "uri=viking://resources/docs/api.md" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/docs/api.md",
    "context_type": "resource",
    "attrs": {
      "tags": ["team=search", "env=prod"],
      "metadata": {
        "__file_info": {"size": 1024, "created_by": "u_alice", "updated_by": "u_alice"},
        "doc_id": "biz-1"
      }
    }
  }
}
```

**Response fields**: `uri` (canonical URI), `context_type` (`resource`, `memory`, `skill`, etc.), `attrs.tags` (explicit `k=v` retrieval tags), `attrs.metadata` (structured vector index metadata containing internal `__*` keys and external keys), and `attrs.memory` (memory files only: `MEMORY_FIELDS` metadata with content removed). Errors: `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.attrs(uri)` · TypeScript `client.attrs(uri)` · Go `client.Attrs(ctx, uri)`

### Set Retrieval Tags (Alias)

`POST /api/v1/fs/attrs/set_tags` · Auth: `USER / ADMIN / ROOT` (`write` on `uri`)

Compatibility alias for `POST /api/v1/content/set_tags` that updates explicit `k=v` retrieval tags on one file or directory. For batch tag updates (1–50 URIs), see [Resources & Content API](content.md).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Body | `string` | Yes | — | Target file or directory `viking://` URI |
| `tags` | Body | `string[]` | No | `null` | `k=v` tags (`append` also supports ordered finite-decimal `k+=number`/`k-=number`; ignored when `mode="clear"`) |
| `mode` | Body | `string` | No | `"replace"` | `replace`, `append`, or `clear` |
| `recursive` | Body | `boolean` | No | `false` | Apply tags recursively to descendants under a directory |
| `telemetry` | Body | `boolean \| object` | No | `false` | Include operation telemetry in the response |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/fs/attrs/set_tags \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources/docs","tags":["team=search"],"mode":"append","recursive":true}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/docs",
    "updated_uris": ["viking://resources/docs/api.md"],
    "root_uri": "viking://resources/docs",
    "context_type": "resource",
    "tags": ["team=search"],
    "mode": "append",
    "success_count": 1,
    "skipped_count": 0,
    "failed_count": 0,
    "tags_updated": true
  }
}
```

**Response fields**: `updated_uris` lists updated semantic records; `tags_updated` is `false` when no semantic record exists yet; `success_count`/`skipped_count`/`failed_count` summarize applied targets. Errors: `400 INVALID_ARGUMENT` (unsupported `mode`, unsupported namespace, or unknown field), `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.set_tags(uri, tags=..., mode=..., recursive=..., options=...)` · TypeScript `client.setTags(uri, tags, options)` · Go `client.SetTags(ctx, uri, tags, opts)`

### Update External Metadata

`PATCH /api/v1/fs/attrs/metadata` · Auth: `USER / ADMIN / ROOT` (`write` on `uri`; per-URI checks in batch mode)

Updates non-indexed external metadata for one URI or a batch of 1–50 URIs. Metadata is stored in the vector index `metadata` JSON field and is not embedded or filterable; use retrieval tags when filterable attributes are needed. Top-level `__*` keys are reserved for internal read-only metadata and are rejected. A single URI returns the item result directly; a batch returns `items` and per-URI `failed` entries without failing the whole request.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Body | `string \| string[]` | Yes | — | Target `viking://` URI, or a batch of 1–50 URIs |
| `metadata` | Body | `object` | No | `null` | External metadata (max 32KB serialized; not filterable; top-level `__*` keys are reserved). In `merge` mode, `null` values delete keys (RFC 7396 JSON Merge Patch) |
| `mode` | Body | `string` | No | `"merge"` | `merge`, `replace` (replace all external keys, preserving internal keys), or `clear` (remove all external metadata, preserving internal keys) |
| `recursive` | Body | `boolean` | No | `false` | Apply recursively to descendants under a directory |
| `telemetry` | Body | `boolean \| object` | No | `false` | Include operation telemetry in the response |

**Request**

```bash
curl -X PATCH http://localhost:1933/api/v1/fs/attrs/metadata \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources/docs/api.md","metadata":{"doc_id":"biz-1","extra":{"a":1}},"mode":"merge"}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/docs/api.md",
    "updated_uris": ["viking://resources/docs/api.md"],
    "root_uri": "viking://resources/docs/api.md",
    "context_type": "resource",
    "metadata": {"doc_id": "biz-1", "extra": {"a": 1}},
    "mode": "merge",
    "success_count": 1,
    "skipped_count": 0,
    "failed_count": 0,
    "metadata_updated": true
  }
}
```

**Response fields**: `updated_uris` lists updated semantic records; `metadata_updated` is `false` when no semantic record exists yet; `success_count`/`skipped_count`/`failed_count` summarize applied targets. Batch requests return `{"items": [...], "failed": [{"uri": "...", "error": {"code": "...", "message": "..."}}]}`. Errors: `400 INVALID_ARGUMENT` (reserved key, metadata over 32KB, unsupported `mode` or namespace, or invalid URI), `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

## Mutate

### Create Directory

`POST /api/v1/fs/mkdir` · Auth: `USER / ADMIN / ROOT` (`write` on parent dir)

Creates a directory, writes `.abstract.md` (defaulting L0 to the directory name when `description` is omitted), and queues L0 vectorization.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Body | `string` | Yes | — | Viking URI for the new directory |
| `description` | Body | `string` | No | `null` | Initial L0 description written to `.abstract.md` |
| `acl` | Body | `object` | No | `null` | Optional inline [ACL specification](acl.md) (`acl_mode`, `entries`) |
| `as_item` | Body | `boolean` | No | `false` | Declare directory as an [Item](retrieval.md#item-search-preview) (or retry declaration) on commercial VikingDB |
| `item_attrs` | Body | `object` | No | `null` | String map stored on the Item root; requires `as_item=true` (`item_uuid`/`item_uuids` are server-generated and rejected) |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/fs/mkdir \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources/new-project/","description":"API docs directory"}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/new-project/"
  }
}
```

**Response fields**: `uri` (canonical created directory URI). When `as_item=true`, response also includes server-generated `item_uuid` and `item_attrs`. Errors: `400 INVALID_ARGUMENT` (managed tools/skill URI or client-supplied `item_uuid`), `403 PERMISSION_DENIED`, `501 NOT_IMPLEMENTED` (`as_item=true` on local index).

**SDK**: Python `client.mkdir(uri, description=..., acl=..., as_item=..., item_attrs=...)` · TypeScript `client.mkdir(uri, description, acl)` · Go `client.Mkdir(ctx, uri, description, acl...)`

### Delete Entry

`DELETE /api/v1/fs?uri={uri}` · Auth: `USER / ADMIN / ROOT` (`write` on `uri`)

Idempotently removes a file or recursively removes a directory; missing valid URIs still succeed. Recursive removal deletes vector records by URI scope in one storage call; existing memories keep `resource_refs`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Query | `string` | Yes | — | File or directory `viking://` URI to remove |
| `recursive` | Query | `boolean` | No | `false` | Required (`true`) when removing a directory |
| `wait` | Query | `boolean` | No | `false` | Wait for background deletion cleanup to finish |
| `timeout` | Query | `number` | No | `null` | Deprecated: accepted for compatibility and ignored |

**Request**

```bash
curl -X DELETE "http://localhost:1933/api/v1/fs?uri=viking://resources/old-project/&recursive=true" \
  -H "X-API-Key: your-key"
```

**Response** (recursive directory delete; single-file delete omits `estimated_deleted_count`)

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/old-project/",
    "estimated_deleted_count": 42
  }
}
```

**Response fields**: `uri` (canonical URI), `estimated_deleted_count` (vector records submitted for deletion on recursive delete; unindexed files contribute `0`), and optional `semantic_root_uri`/`semantic_status`/`queue_status`/`task_id` when parent refresh or async work is scheduled. Errors: `400 INVALID_URI` / `INVALID_ARGUMENT` (malformed URI, internal `temp`/`queue`, managed tools/skill URI, or directory without `recursive=true`), `403 PERMISSION_DENIED`.

**SDK**: Python `client.rm(uri, recursive=..., wait=...)` · TypeScript `client.remove(uri, options)` · Go `client.Remove(ctx, uri, opts)`

### Copy Entry

`POST /api/v1/fs/cp` · Auth: `USER / ADMIN / ROOT` (`read` on `from_uri`, `write` on destination)

Copies a file or directory to exact destination `to_uri` (parent must exist; source name is not appended) and rewrites existing source vectors without re-parsing or re-embedding. Existing files are overwritten (preserving destination ACL); existing directories merge recursively preserving destination-only entries and existing destination summaries (new entries inherit destination parent ACL). Vector records for overwritten entries are updated in place for the destination URI, while destination-only vector records are preserved. Uses dual Exact locks for files and dual Tree locks for directories; not atomic—a vector-copy failure does not roll back or clean up the destination, so the target may retain copied/overwritten files and partial vector updates.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `from_uri` | Body | `string` | Yes | — | Source `viking://` URI |
| `to_uri` | Body | `string` | Yes | — | Exact destination `viking://` URI (must not overlap `from_uri`) |
| `recursive` | Body | `boolean` | No | `false` | Required (`true`) when `from_uri` is a directory |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/fs/cp \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"from_uri":"viking://resources/docs","to_uri":"viking://resources/docs-backup","recursive":true}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "operation_id": "61ec2a80bf5f46a28aa3497fbdcb56dd",
    "operation": "copy",
    "from": "viking://resources/docs",
    "to": "viking://resources/docs-backup",
    "recursive": true,
    "phase": "completed",
    "files_created": 3,
    "vectors": {
      "scanned": 5,
      "written": 5,
      "deleted": 0,
      "restored": 0,
      "batches": 1
    },
    "semantic_root_uri": "viking://resources",
    "semantic_status": "queued"
  }
}
```

**Response fields**: `vectors` reports rewritten vector counts; `semantic_status` is `"queued"` (destination parent L0/L1 refresh runs asynchronously, or the destination directory itself when merging into an existing directory) or `"failed"` (with `semantic_error`, without rolling back the copy). Errors: `400 INVALID_ARGUMENT` (missing `recursive=true` for dir, type conflict, overlapping paths, or managed tools/skill URI), `403 PERMISSION_DENIED`, `404 NOT_FOUND`, `409 CONFLICT` (busy path lock).

**SDK**: Python `—` · TypeScript `—` · Go `—`

### Move Entry

`POST /api/v1/fs/mv` · Auth: `USER / ADMIN / ROOT` (`write` on `from_uri` and destination)

Moves or renames a file or directory to exact destination `to_uri` (parent must exist; source name is not appended) by copying destination data, migrating vector records, and deleting the source. Existing files are overwritten and existing directories merge recursively; uses dual Exact locks (files) or dual Tree locks (directories) and is not atomic—failed rollback after a merge can remove the destination.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `from_uri` | Body | `string` | Yes | — | Source `viking://` URI |
| `to_uri` | Body | `string` | Yes | — | Exact destination `viking://` URI (must not overlap `from_uri`) |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/fs/mv \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"from_uri":"viking://resources/old-name/","to_uri":"viking://resources/new-name/"}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "from": "viking://resources/old-name/",
    "to": "viking://resources/new-name/"
  }
}
```

**Response fields**: `from` and `to` (canonical source and destination URIs). Errors: `400 INVALID_ARGUMENT` (type conflict, overlapping paths, or managed tools/skill URI), `403 PERMISSION_DENIED`, `404 NOT_FOUND`, `409 CONFLICT` (busy path lock).

**SDK**: Python `client.mv(from_uri, to_uri)` · TypeScript `client.move(fromUri, toUri)` · Go `client.Move(ctx, fromURI, toURI)`

## WebDAV (Resources)

Minimal WebDAV adapter exposing `viking://resources` only (memories, skills, and sessions are excluded). Uses standard auth headers on all methods except `OPTIONS`; paths cannot escape `/webdav/resources` (`..`, backslashes, and drive prefixes return `400`). Derived/internal files (`.abstract.md`, `.overview.md`, `.path.ovlock`, multi-write metadata) are hidden from `PROPFIND` and return `404`; user dot-files remain visible. `PUT` accepts UTF-8 text only, requires existing parent collections (`MKCOL` first), and triggers OpenViking semantic/vector updates. WebDAV is a protocol entry point with no SDK wrapper.

### Method Matrix

| Method | Paths | Success | Common Errors |
|---|---|---|---|
| `OPTIONS` | `/webdav/resources`, `/webdav/resources/{resource_path}` | `204` (`Allow`, `DAV: 1`, `MS-Author-Via: DAV`) | — |
| `PROPFIND` | `/webdav/resources`, `/webdav/resources/{resource_path}` | `207 Multi-Status` XML (`Depth: 0` \| `1`) | `400` unsafe path; `404` missing |
| `GET` / `HEAD` | `/webdav/resources`, `/webdav/resources/{resource_path}` | `200` file bytes / headers | `404` missing; `405` directory or root |
| `PUT` | `/webdav/resources`, `/webdav/resources/{resource_path}` | `201` created (`Location`); `204` overwritten | `405` root or dir; `409` parent missing; `415` non-UTF-8 |
| `MKCOL` | `/webdav/resources`, `/webdav/resources/{resource_path}` | `201` created | `405` root or exists; `409` parent missing |
| `MOVE` | `/webdav/resources`, `/webdav/resources/{resource_path}` | `201` new; `204` overwritten | `400` bad/missing `Destination`; `404` missing; `405` root; `409` parent missing; `412` `Overwrite: F` |
| `DELETE` | `/webdav/resources`, `/webdav/resources/{resource_path}` | `204` deleted (recursive for dirs) | `404` missing; `405` cannot delete root |

### Headers

| Header | Direction | Methods | Required | Description |
|---|---|---|---|---|
| `X-API-Key` | Request | All except `OPTIONS` | Per auth mode | Standard OpenViking authentication header |
| `Depth` | Request | `PROPFIND` | No | `0` returns target only; `1` (default) includes direct children |
| `Destination` | Request | `MOVE` | Yes | Target path or URL under `/webdav/resources` |
| `Overwrite` | Request | `MOVE` | No | `T` (default) overwrites existing target; `F` returns `412` |
| `Allow`, `DAV`, `MS-Author-Via` | Response | All | — | Capability headers (`DAV: 1`, `MS-Author-Via: DAV`) |
| `Location` / `Last-Modified` | Response | `PUT` (`201`) / `GET`, `HEAD` | — | Created resource path / RFC 7231 modification timestamp |

### WebDAV Examples

**Request**

```bash
curl -X PROPFIND http://localhost:1933/webdav/resources/docs \
  -H "X-API-Key: your-key" \
  -H "Depth: 1"

curl -X MKCOL http://localhost:1933/webdav/resources/archive \
  -H "X-API-Key: your-key"

curl -X PUT http://localhost:1933/webdav/resources/docs/readme.md \
  -H "X-API-Key: your-key" \
  -H "Content-Type: text/plain; charset=utf-8" \
  --data-binary @README.md

curl -X MOVE http://localhost:1933/webdav/resources/docs/readme.md \
  -H "X-API-Key: your-key" \
  -H "Destination: /webdav/resources/archive/readme.md"

curl -X DELETE http://localhost:1933/webdav/resources/archive \
  -H "X-API-Key: your-key"
```

**Response** (`PROPFIND` `207 Multi-Status`, `Content-Type: application/xml`)

```xml
<?xml version='1.0' encoding='utf-8'?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/webdav/resources/docs/</d:href>
    <d:propstat>
      <d:prop>
        <d:displayname>docs</d:displayname>
        <d:resourcetype><d:collection /></d:resourcetype>
        <d:getcontenttype>httpd/unix-directory</d:getcontenttype>
      </d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>
```

## Related Documentation

- [Resources & Content API](content.md)
- [Retrieval API](retrieval.md)
- [ACL API](acl.md)
- [HTTP API & SDK Conventions](overview.md)
- [CLI Reference](../cli/ov.md)
