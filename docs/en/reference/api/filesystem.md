---
description: HTTP and SDK API reference for browsing, inspecting, tagging, creating, copying, moving, and deleting viking:// entries, plus WebDAV access.
---

# Filesystem & WebDAV API

Unix-like operations over the `viking://` virtual filesystem and a minimal WebDAV adapter for `viking://resources`. For reading and writing file bodies, see [Resources & Content API](content.md).

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/v1/fs/ls?uri={uri}` | List directory children or return one file entry |
| `GET` | `/api/v1/fs/tree?uri={uri}` | List directory descendants as a flat array |
| `GET` | `/api/v1/fs/stat?uri={uri}` | Get metadata, lock status, `access`, and file `id` / dir `count` |
| `GET` | `/api/v1/fs/attrs?uri={uri}` | Get logical extended attributes (`tags`, `memory`) |
| `POST` | `/api/v1/fs/attrs/set_tags` | Update explicit `k=v` retrieval tags (compatibility alias) |
| `POST` | `/api/v1/fs/mkdir` | Create a directory (optional initial L0 or Item declaration) |
| `DELETE` | `/api/v1/fs?uri={uri}` | Delete a file or recursively delete a directory (idempotent) |
| `POST` | `/api/v1/fs/cp` | Copy a file or directory and rewrite existing vectors |
| `POST` | `/api/v1/fs/mv` | Move or rename a file or directory |

**Namespace, permissions & platform rules:**
- **Effective `access`**: `ls`, `tree`, and `stat` include `access` (`denied`, `container`, `read`, `write`, `manage`) in `original` and `agent` outputs (omitted when `simple=true`). In shared `viking://resources`, unreadable direct children appear as `{"name", "isDir", "uri", "access": "denied"}` placeholders; `stat`/`read` return `403`. `container` allows expanding a directory to reach authorized descendants only. Underlying `mode` is not the caller's permission.
- **`viking://system`**: Readable by all roles, read-only to account roles (including `ADMIN`), managed by `ROOT`. Admins publish custom memory templates under `viking://system/memory/memory_templates/custom/` or via [Admin & ACL API](admin.md).
- **Case-insensitive `localfs`**: Case-only path aliases may resolve to the same underlying entry across `ls`, `tree`, `stat`, `mkdir`, `rm`, `cp`, and `mv`.

## Browse (`ls` & `tree`)

- **`GET /api/v1/fs/ls?uri={uri}`** lists direct children of a directory (excluding itself), or returns one entry when `uri` is a file (`has_more=false`, empty `abstract`/`overview`, no `count`). Use `ls_page` / `listPage` / `ListPage` to inspect `has_more`.
- **`GET /api/v1/fs/tree?uri={uri}`** returns descendants as a flat array with `rel_path` (single entry for a file; empty when `directories_only=true`). Shares all `ls` params below except `simple`, `recursive`, `sort_by`, `sort_order` (and `abs_limit` defaults to `128` in SDKs), plus `directories_only` (bool, default `false`) and `level_limit` (int, default `3`).

| Query Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `uri` | string | Yes | — | File or directory `viking://` URI |
| `simple` / `recursive` | bool | No | `false` | `ls` only: URI strings only / recurse subdirectories (adds `rel_path`) |
| `output` | string | No | HTTP: `agent`; SDK: `original` | Output format (`agent` or `original`) |
| `include_abstract` / `abs_limit` | bool / int | No | Unset / `256` | Include dir `.abstract.md` & file L2 abstracts (unset: `agent`=`true`, `original`=`false`) |
| `include_overview` / `overview_limit` | bool / int | No | Unset / `4000` | Include directory L1 `.overview.md` (empty for files) |
| `show_all_hidden` | bool | No | `false` | Include dot-prefixed hidden files (storage internals remain hidden) |
| `node_limit` / `limit` / `offset` | int | No | `1000` / `null` / `0` | Page size (`limit` overrides `node_limit`) and visible skip count |
| `sort_by` / `sort_order` | string | No | `null` / `asc` | `ls` only: sort dir & file groups by `name` or `mtime` (`asc`/`desc`), dirs first |
| `directories_only` / `level_limit` | bool / int | No | `false` / `3` | `tree` only: filter to directories / max traversal depth |
| `extra_fields` | string[] | No | `null` | Attach `locked`, `id`, and/or `count` |
| `tags` / `include_tags` | string[] / bool | No | `null` / `false` | Repeated `k=v` AND filter before pagination / include `tags` without filtering |

**HTTP API**
```bash
curl -G "http://localhost:1933/api/v1/fs/ls" \
  --data-urlencode "uri=viking://resources/" --data-urlencode "output=original" --data-urlencode "limit=100" --data-urlencode "include_tags=true" -H "X-API-Key: your-key"

curl -G "http://localhost:1933/api/v1/fs/tree" \
  --data-urlencode "uri=viking://resources/" --data-urlencode "level_limit=3" --data-urlencode "directories_only=true" -H "X-API-Key: your-key"
```

**Python SDK (HTTP)**
```python
page = client.ls_page(uri="viking://resources/", limit=100, sort_by="mtime", sort_order="desc", include_abstract=True)
tree = client.tree_page(uri="viking://resources/", limit=100, directories_only=True, include_abstract=True)
```

**TypeScript SDK**
```typescript
const page = await client.listPage("viking://resources/docs/", { includeAbstract: true, includeOverview: true });
const tree = await client.treePage("viking://resources/docs/", { nodeLimit: 100, includeAbstract: true });
```

**Go SDK**
```go
page, err := client.ListPage(ctx, "viking://resources/", &openviking.ListOptions{IncludeAbstract: openviking.Bool(true)})
tree, err := client.TreePage(ctx, "viking://resources/", &openviking.TreeOptions{DirectoriesOnly: true})
```

**Response (`ls` with `output=original`; `tree` adds `rel_path`)**:
```json
{
  "status": "ok",
  "result": [{"name": "docs", "size": 4096, "mode": 16877, "modTime": "2024-01-01T00:00:00Z", "isDir": true, "uri": "viking://resources/docs/", "access": "read", "tags": ["team=search"]}],
  "has_more": true
}
```

## Inspect & Tag (`stat`, `attrs`, `set_tags`)

- **`GET /api/v1/fs/stat?uri={uri}`** accepts a `viking://` URI or 32-hex vector record `id`.
  - `isLocked`: advisory lock status (Exact lock or ancestor TreeLock; writes must still handle `ResourceBusyError`).
  - `id` (files only): deterministic L2 vector primary key `md5(f"{account_id}:{uri}")` (`stat(id)` returns `NOT_FOUND` if unindexed or deleted).
  - `count` (directories only): caller-visible indexed `level=2` vector records in subtree (breaking change from all levels; async-indexed, not physical file count).
- **`GET /api/v1/fs/attrs?uri={uri}`** returns `attrs.tags` (explicit retrieval tags) and, for memories, `attrs.memory` (`MEMORY_FIELDS` without body).
- **`POST /api/v1/fs/attrs/set_tags`** is a compatibility alias for `POST /api/v1/content/set_tags` (body: `uri`, `tags`, `mode`: `replace`|`append`|`remove`, `recursive`, `telemetry`). See [Resources & Content API](content.md) for batch tag updates (1–50 URIs).

**HTTP API**
```bash
curl -G "http://localhost:1933/api/v1/fs/stat" --data-urlencode "uri=viking://resources/docs/api.md" -H "X-API-Key: your-key"
curl -G "http://localhost:1933/api/v1/fs/attrs" --data-urlencode "uri=viking://resources/docs/api.md" -H "X-API-Key: your-key"
curl -X POST http://localhost:1933/api/v1/fs/attrs/set_tags \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources/docs","tags":["team=search"],"mode":"append","recursive":true}'
```

**Python SDK (HTTP)**
```python
info = client.stat(uri="viking://resources/docs/api.md")
attrs = client.attrs(uri="viking://resources/docs/api.md")
```

**TypeScript SDK**
```typescript
const info = await client.stat("viking://resources/docs/api.md");
const attrs = await client.attrs("viking://resources/docs/api.md");
```

**Go SDK**
```go
info, err := client.Stat(ctx, "viking://resources/docs/api.md")
attrs, err := client.Attrs(ctx, "viking://resources/docs/api.md")
```

**Response (`stat` file; directories omit `id` and add `count`)**:
```json
{
  "status": "ok",
  "result": {"name": "api.md", "size": 1024, "mode": 33188, "modTime": "2024-01-01T00:00:00Z", "isDir": false, "isLocked": false, "access": "write", "id": "a1b2c3d4e5f678901234567890abcdef", "uri": "viking://resources/docs/api.md"}
}
```

## Mutate (`mkdir`, `rm`, `cp`, `mv`)

### Create Directory (`mkdir`)

`POST /api/v1/fs/mkdir` creates a directory, writes `.abstract.md` (defaulting L0 to the directory name when `description` is omitted), and queues L0 vectorization. Body fields: `uri` (required), `description` (optional), `acl` (optional), `as_item` (bool, default `false` — declares directory as an [Item](retrieval.md#item-search-preview) on commercial VikingDB, returning `item_uuid` and `item_attrs`), `item_attrs` (optional string map; requires `as_item=true`).

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/fs/mkdir \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources/new-project/","description":"API docs directory"}'
```

**Python SDK (HTTP)**
```python
client.mkdir(uri="viking://resources/new-project/", description="API docs directory")
```

**TypeScript SDK**
```typescript
await client.mkdir("viking://resources/docs/guides/", "Project guides");
```

**Go SDK**
```go
err := client.Mkdir(ctx, "viking://resources/new-project/", "API docs directory")
```

Returns `{"status":"ok","result":{"uri":"viking://resources/new-project/"}}`.

### Remove (`rm`)

`DELETE /api/v1/fs?uri={uri}` removes a file or directory idempotently (missing valid URIs succeed; invalid or internal `temp`/`queue` URIs return `INVALID_URI`). Query params: `uri` (required), `recursive` (bool, default `false`, required for directories), `wait` (bool, default `false`), `timeout` (deprecated, ignored). Recursive removal deletes vectors by URI scope in one storage call and returns `estimated_deleted_count`; existing memories retain `resource_refs`.

**HTTP API**
```bash
curl -X DELETE "http://localhost:1933/api/v1/fs?uri=viking://resources/old-project/&recursive=true" -H "X-API-Key: your-key"
```

**Python SDK (HTTP)**
```python
client.rm(uri="viking://resources/old-project/", recursive=True)
```

**TypeScript SDK**
```typescript
await client.remove("viking://resources/docs/old.md");
```

**Go SDK**
```go
err := client.Remove(ctx, "viking://resources/old-project/", &openviking.RemoveOptions{Recursive: true})
```

Returns `{"status":"ok","result":{"uri":"viking://resources/old-project/","estimated_deleted_count":42}}` (`estimated_deleted_count` omitted for single files).

### Copy (`cp`) & Move (`mv`)

- **`POST /api/v1/fs/cp`** (`from_uri`, `to_uri`, `recursive` default `false`): copies data and rewrites existing vectors without re-parsing/re-embedding; queues async destination-parent summary refresh (`semantic_status`: `"queued"` or `"failed"`). Returns `operation_id`, `files_created`, `vectors`, `semantic_root_uri`, `semantic_status`.
- **`POST /api/v1/fs/mv`** (`from_uri`, `to_uri`): copies destination data, migrates vectors, and deletes the source. Returns `{"from", "to"}`.
- **Shared rules**: `to_uri` is the exact destination (parent must exist; source name is not appended). Existing files are overwritten; existing directories merge recursively preserving destination-only files. Type conflicts or overlapping paths return `400 INVALID_ARGUMENT`; busy path locks return `409 CONFLICT`. Files take dual Exact locks; directories take dual Tree locks. Neither is atomic—old destination contents are not backed up, and failure rollback after a merge can delete the destination.

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/fs/cp \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"from_uri":"viking://resources/docs","to_uri":"viking://resources/docs-backup","recursive":true}'

curl -X POST http://localhost:1933/api/v1/fs/mv \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"from_uri":"viking://resources/old-name/","to_uri":"viking://resources/new-name/"}'
```

**Python SDK (HTTP)**
```python
client.mv(from_uri="viking://resources/old-name/", to_uri="viking://resources/new-name/")
```

**TypeScript SDK**
```typescript
await client.move("viking://resources/docs/old.md", "viking://resources/docs/new.md");
```

**Go SDK**
```go
err := client.Move(ctx, "viking://resources/old-name/", "viking://resources/new-name/")
```

## WebDAV

Minimal WebDAV adapter exposing `viking://resources` only (excludes memories, skills, sessions). Uses standard auth headers on all methods except `OPTIONS`; paths cannot escape `/webdav/resources`. Internal files (`.abstract.md`, `.overview.md`, `.path.ovlock`, multi-write metadata) are hidden and inaccessible; user dot-files remain visible. `PUT` accepts UTF-8 text only, requires existing parent directories (`MKCOL` first), and triggers semantic/vector updates.

| Method | Path | Success | Common Failures |
|---|---|---|---|
| `OPTIONS` | `/webdav/resources`, `/webdav/resources/{resource_path}` | `200` (DAV capabilities) | — |
| `PROPFIND` | `/webdav/resources`, `/webdav/resources/{resource_path}` | `207 Multi-Status` XML (`Depth`: `0`\|`1`) | `404` missing |
| `GET` / `HEAD` | `/webdav/resources`, `/webdav/resources/{resource_path}` | `200` content / headers | `404` missing; `405` directory |
| `PUT` | `/webdav/resources`, `/webdav/resources/{resource_path}` | `201` created; `204` overwritten | `409` parent missing; `415` non-UTF-8 |
| `MKCOL` | `/webdav/resources`, `/webdav/resources/{resource_path}` | `201` created | `405` exists; `409` parent missing |
| `MOVE` | `/webdav/resources`, `/webdav/resources/{resource_path}` | `201` new; `204` overwrite (`Destination` req; `Overwrite`: `T`\|`F`) | `400` bad destination; `409` parent missing; `412` overwrite=`F` |
| `DELETE` | `/webdav/resources`, `/webdav/resources/{resource_path}` | `204` deleted (recursive for dirs) | `404` missing; `405` cannot delete root |

**HTTP API**
```bash
curl -X PROPFIND http://localhost:1933/webdav/resources/docs -H "X-API-Key: your-key" -H "Depth: 1"
curl -X MKCOL http://localhost:1933/webdav/resources/archive -H "X-API-Key: your-key"
curl -X PUT http://localhost:1933/webdav/resources/docs/readme.md -H "X-API-Key: your-key" -H "Content-Type: text/plain; charset=utf-8" --data-binary @README.md
curl -X MOVE http://localhost:1933/webdav/resources/docs/readme.md -H "X-API-Key: your-key" -H "Destination: /webdav/resources/archive/readme.md"
curl -X DELETE http://localhost:1933/webdav/resources/archive -H "X-API-Key: your-key"
```

## Related Documentation

- [Resources & Content API](content.md) · [Retrieval API](retrieval.md) · [HTTP API & SDK Conventions](overview.md) · [CLI Reference](../cli/ov.md)
