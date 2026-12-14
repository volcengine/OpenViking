# File System

OpenViking provides Unix-like operations over the `viking://` virtual filesystem. All JSON responses follow [SDK, HTTP and CLI conventions](01-overview.md).

<a id="webdav"></a><a id="webdav-phase-1"></a><a id="abstract"></a><a id="overview"></a><a id="read"></a><a id="write"></a><a id="grep"></a><a id="glob"></a><a id="export_ovpack"></a><a id="import_ovpack"></a><a id="backup_ovpack"></a><a id="restore_ovpack"></a>

For file content (`abstract`, `overview`, `read`, `write`) and batch tags, see [Content](12-content.md). For `grep` and `glob`, see [Retrieval](06-retrieval.md). For `.ovpack` export/import/backup/restore, see [OVPack](14-ovpack.md). For WebDAV access, see [WebDAV](20-webdav.md).

## Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/v1/fs/ls?uri={uri}` | `USER / ADMIN / ROOT` | List directory children or inspect a single file entry |
| `GET` | `/api/v1/fs/tree?uri={uri}` | `USER / ADMIN / ROOT` | List directory descendants as a flat node array |
| `GET` | `/api/v1/fs/stat?uri={uri}` | `USER / ADMIN / ROOT` | Get metadata, lock state, `access`, and vector `id` or `count` |
| `GET` | `/api/v1/fs/attrs?uri={uri}` | `USER / ADMIN / ROOT` | Get logical extended attributes (`tags`, memory metadata) |
| `POST` | `/api/v1/fs/attrs/set_tags` | `USER / ADMIN / ROOT` | Set explicit `k=v` retrieval tags (compatibility alias) |
| `POST` | `/api/v1/fs/mkdir` | `USER / ADMIN / ROOT` | Create a directory with optional L0 description, ACL, or Item declaration |
| `DELETE` | `/api/v1/fs?uri={uri}` | `USER / ADMIN / ROOT` | Idempotently delete a file or recursively remove a directory |
| `POST` | `/api/v1/fs/cp` | `USER / ADMIN / ROOT` | Copy a file or directory together with its vector records |
| `POST` | `/api/v1/fs/mv` | `USER / ADMIN / ROOT` | Move or rename a file or directory and migrate vector records |

**Shared filesystem rules:**
- **`viking://system` namespace**: Readable by all roles (builtin memory templates, directory L0/L1 templates in `viking://system/semantic/templates/builtin/`, official examples in `viking://system/compile/example-skills/`). Read-only to account roles including `ADMIN`; managed by `ROOT`. Account `ADMIN`s publish custom memory templates under `viking://system/memory/memory_templates/custom/` or via [Administration](08-admin.md).
- **Effective `access` field**: Returned by `ls`, recursive `ls`, `tree`, and `stat` in `original` and `agent` outputs (omitted with `simple=true`): `denied` (name-only placeholder `{"name", "isDir", "uri", "access": "denied"}` for unreadable direct children under shared `viking://resources`; `stat`/`read` return `403`, recursive listing does not descend, search omits them; private/peer namespaces stay hidden), `container` (expand-only directory to reach authorized descendants), `read`, `write`, `manage`. Shared resources merge direct/inherited ACL grants, groups, and implicit admin access (missing ACL fields do not mean `denied`; vector records never grant access; `mode` is not caller permission). Operations still enforce path and format restrictions.
- **Restricted paths & `localfs` case aliasing**: Direct mutations (`mkdir`, `rm`, `cp`, `mv`) reject managed MCP tools directories (`viking://agent/tools`, personal `tools`) and generic skill mutations (use [Skills](04-skills.md)). On case-insensitive `localfs`, case-only URI aliases (e.g. `BOB-PRIVATE` vs `bob-private`) may hit the same underlying entry across `ls`/`tree`/`stat`/`mkdir`/`rm`/`cp`/`mv`; on case-sensitive backends they are distinct paths.

## Browse

### List Directory or Entry {#ls}

`GET /api/v1/fs/ls?uri={uri}` · Auth: `USER / ADMIN / ROOT` (`read` on `uri`)

Lists direct children of a directory (excluding self), or returns one entry when `uri` points to a file (`rel_path` omitted non-recursively, set to filename when `recursive=true`; `has_more=false`; empty `abstract`/`overview`; no `count`; `offset>=1` or nonmatching `tags` returns `[]`). Directory reads try first and fall back to file metadata on Not-a-directory or empty results (preserving S3 HTTP `200` `[]` on nonexistent prefixes; ordinary `offset>0` empty pages skip probing, while GLOBAL/scoped views retain directory validation; explicitly requested hidden files return without `show_all_hidden=true`, storage internals stay hidden).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `uri` | Query | `string` | Yes | — | File or directory Viking URI |
| `simple` | Query | `boolean` | No | `false` | Return URI/relative-path strings only (omits `access` and metadata) |
| `recursive` | Query | `boolean` | No | `false` | List subdirectories recursively (adds `rel_path`) |
| `output` | Query | `string` | No | HTTP: `"agent"`; SDK: `"original"` | Output format: `"agent"` or `"original"` |
| `include_abstract` | Query | `boolean` | No | Unset | Include dir `.abstract.md` and file L2 abstracts; unset follows `output` (`agent`: `true`, `original`: `false`) |
| `abs_limit` | Query | `integer` | No | `256` | Maximum returned abstract length |
| `include_overview` | Query | `boolean` | No | Unset | Include directory L1 `.overview.md` (empty for files; unset omits) |
| `overview_limit` | Query | `integer` | No | `4000` | Maximum returned overview length (`>= 1`) |
| `show_all_hidden` | Query | `boolean` | No | `false` | Include dot-prefixed hidden entries like `-a` |
| `node_limit` | Query | `integer` | No | `1000` | Maximum entries per page |
| `limit` | Query | `integer` | No | `null` | Alias for `node_limit` (`>= 1`; overrides `node_limit`) |
| `offset` | Query | `integer` | No | `0` | Visible entries to skip before paging (`>= 0`) |
| `sort_by` | Query | `string` | No | `null` | Sort dir and file groups by `"name"` or `"mtime"` before pagination (dirs first) |
| `sort_order` | Query | `string` | No | `"asc"` | Sort direction: `"asc"` or `"desc"` |
| `extra_fields` | Query | `string[]` | No | `null` | Repeated values to include: `"locked"`, `"id"`, `"count"` |
| `tags` | Query | `string[]` | No | `null` | Repeated `k=v` AND filter before pagination (also includes `tags` in response) |
| `include_tags` | Query | `boolean` | No | `false` | Return `tags` on entries without filtering |

**Request**

```bash
curl -G "http://localhost:1933/api/v1/fs/ls" -H "X-API-Key: your-key" \
  --data-urlencode "uri=viking://resources/" --data-urlencode "output=original" \
  --data-urlencode "limit=100" --data-urlencode "include_tags=true"
```

**Response** (`output=original`, `include_tags=true`)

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
      "tags": ["team=search"]
    }
  ],
  "has_more": true
}
```

**Response fields**: `result[]` carries `name`, `size`, `mode`, `modTime`, `isDir`, `uri`, `access`, plus optional `meta`, `rel_path` (`recursive=true`), `tags`, `abstract`/`overview` (attached only to the selected page without consuming `node_limit`; file abstracts come from vector index L2 `abstract` and are empty when unindexed without on-the-fly generation), `expires_at`, and `extra_fields` (`isLocked`, `id`, `count`). Top-level `has_more` flags remaining visible nodes after `tags`, `offset`, and `limit`. File-target fallback applies to HTTP/SDK/CLI/MCP only (internal `VikingFS.ls/tree` retain directory contracts). Errors: `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.ls(uri, simple=False, recursive=False, output="original", offset=0, limit=None, sort_by=None, sort_order="asc", include_abstract=None, include_overview=None, extra_fields=None, tags=None, include_tags=False)` / `client.ls_page(uri, ...)` · TypeScript `client.list(uri, { simple, recursive, output, offset, limit, sortBy, sortOrder, includeAbstract, includeOverview, extraFields, tags, includeTags })` / `client.listPage(uri, options)` · Go `client.List(ctx, uri, &openviking.ListOptions{Recursive, Offset, Limit, SortBy, SortOrder, IncludeAbstract, IncludeOverview, ExtraFields, Tags, IncludeTags})` / `client.ListPage(ctx, uri, opts)` (use `ls_page` / `listPage` / `ListPage` to read `has_more`)

### List Directory Tree {#tree}

`GET /api/v1/fs/tree?uri={uri}` · Auth: `USER / ADMIN / ROOT` (`read` on `uri`)

Returns directory descendants as a flat node array with `rel_path`, or a single-node entry for a file (`rel_path` = filename; `directories_only=true` returns `[]`). Pagination, `tags`, abstract/overview loading, and error rules follow `ls`.

**Parameters**

Shares `ls` query parameters `output`, `include_abstract`, `include_overview`, `overview_limit`, `show_all_hidden`, `node_limit`, `limit`, `offset`, `extra_fields`, `tags`, and `include_tags` (excludes `simple`, `recursive`, `sort_by`, `sort_order`), plus:

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `uri` | Query | `string` | Yes | — | File or directory Viking URI |
| `directories_only` | Query | `boolean` | No | `false` | Return directory nodes only (applied before pagination) |
| `level_limit` | Query | `integer` | No | `3` | Maximum directory depth to traverse |
| `abs_limit` | Query | `integer` | No | HTTP: `256`; SDK: `128` | Maximum returned abstract length |

**Request**

```bash
curl -G "http://localhost:1933/api/v1/fs/tree" -H "X-API-Key: your-key" \
  --data-urlencode "uri=viking://resources/" --data-urlencode "output=original" \
  --data-urlencode "level_limit=3" --data-urlencode "include_tags=true"
```

**Response** (`output=original`, `include_tags=true`)

```json
{
  "status": "ok",
  "result": [
    {
      "name": "api.md",
      "size": 1024,
      "isDir": false,
      "rel_path": "docs/api.md",
      "uri": "viking://resources/docs/api.md",
      "access": "read",
      "tags": ["team=search", "env=prod"]
    }
  ],
  "has_more": true
}
```

**Response fields**: Same entry fields as [List Directory or Entry](#ls), plus `rel_path` relative to `uri` and top-level `has_more`. Errors: `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.tree(uri, directories_only=False, level_limit=3, offset=0, limit=None, include_abstract=None, include_overview=None, extra_fields=None, tags=None, include_tags=False)` / `client.tree_page(uri, ...)` · TypeScript `client.tree(uri, { directoriesOnly, levelLimit, nodeLimit, offset, limit, includeAbstract, includeOverview, extraFields, tags, includeTags })` / `client.treePage(uri, options)` · Go `client.Tree(ctx, uri, &openviking.TreeOptions{DirectoriesOnly, LevelLimit, NodeLimit, Offset, Limit, IncludeAbstract, IncludeOverview, ExtraFields, Tags, IncludeTags})` / `client.TreePage(ctx, uri, opts)`

## Inspect & Tag

### Stat Entry {#stat}

`GET /api/v1/fs/stat?uri={uri}` · Auth: `USER / ADMIN / ROOT` (`read` on `uri`)

Returns status metadata, advisory lock state, effective `access`, and either a file's L2 vector `id` or a directory's indexed item `count`. Accepts a `viking://` URI or a 32-character hex vector record `id`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `uri` | Query | `string` | Yes | — | Viking URI (e.g. `viking://resources/docs/api.md`) or 32-char hex vector record `id` |

**Request**

```bash
curl -G "http://localhost:1933/api/v1/fs/stat" -H "X-API-Key: your-key" \
  --data-urlencode "uri=viking://resources/docs/api.md"
```

**Response** (file entry; directories omit `id` and include `"count": 42`)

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

**Response fields**: `isLocked` reports whether the path holds an Exact lock or an ancestor holds a TreeLock (`false` when LockManager is unavailable; advisory only—writes must still handle `ResourceBusyError`). `id` (files only) is the deterministic L2 VikingDB key `md5(f"{account_id}:{uri}")`; lookup by `id` returns `404 NOT_FOUND` if unindexed or deleted. `count` (directories only; also via `extra_fields=count` on `ls`/`tree`/`glob`) counts caller-visible `level=2` vector records under the subtree (**breaking change**: previously counted all levels; async-indexed, not physical file count). Optional `expires_at` appears when TTL is set. Errors: `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.stat(uri)` · TypeScript `client.stat(uri)` · Go `client.Stat(ctx, uri)`

### Get Extended Attributes {#attrs}

`GET /api/v1/fs/attrs?uri={uri}` · Auth: `USER / ADMIN / ROOT` (`read` on `uri`)

Returns logical extended attributes for a file or directory, including explicit retrieval `tags` and, for memory files, `attrs.memory` parsed from `MEMORY_FIELDS` with body content removed.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `uri` | Query | `string` | Yes | — | File or directory Viking URI |

**Request**

```bash
curl -G "http://localhost:1933/api/v1/fs/attrs" -H "X-API-Key: your-key" \
  --data-urlencode "uri=viking://resources/docs/api.md"
```

**Response** (resource entry; memory entries also include `attrs.memory` with `memory_type`, `name`, `tags`, `resource_refs`)

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/docs/api.md",
    "context_type": "resource",
    "attrs": {"tags": ["team=search", "env=prod"]}
  }
}
```

**Response fields**: `uri` (canonical URI), `context_type` (`"resource"`, `"memory"`, `"skill"`, etc.), `attrs.tags` (explicit retrieval tags used by `set_tags` and search filters), and optional `attrs.memory` (`MEMORY_FIELDS` metadata without content). Errors: `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.attrs(uri)` · TypeScript `client.attrs(uri)` · Go `client.Attrs(ctx, uri)`

### Set Retrieval Tags (Alias) {#set-tags}

`POST /api/v1/fs/attrs/set_tags` · Auth: `USER / ADMIN / ROOT` (`write` on `uri`)

Compatibility alias for `POST /api/v1/content/set_tags` updating explicit `k=v` retrieval tags on one file or directory (directory targets update directory semantic records; `recursive=true` updates existing descendants). For batch updates (1–50 deduplicated URIs returning `items` and `failed` in input order without failing the whole request on partial errors), use `POST /api/v1/content/batch_set_tags` in [Content](12-content.md).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `uri` | Body | `string` | Yes | — | Target file or directory Viking URI |
| `tags` | Body | `string[]` | No | `null` | Explicit `k=v` tags (`mode="append"` also accepts `k+=N`/`k-=N`; ignored for `"clear"`) |
| `mode` | Body | `string` | No | `"replace"` | Update mode: `"replace"`, `"append"`, or `"clear"` |
| `recursive` | Body | `boolean` | No | `false` | Also update existing descendant files and directory semantic records |
| `telemetry` | Body | `boolean \| object` | No | `false` | Attach operation telemetry summary |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/fs/attrs/set_tags \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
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

**Response fields**: `updated_uris`, `tags`, `mode`, `success_count`/`skipped_count`/`failed_count`, and `tags_updated`. Errors: `400 INVALID_ARGUMENT` (unknown field, invalid mode/tag), `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.set_tags(uri, tags, mode="replace", recursive=False, options=None)` · TypeScript `client.setTags(uri, tags, { mode, recursive, telemetry })` · Go `client.SetTags(ctx, uri, tags, &openviking.SetTagsOptions{Mode, Recursive, Telemetry})`

## Mutate

### Create Directory {#mkdir}

`POST /api/v1/fs/mkdir` · Auth: `USER / ADMIN / ROOT` (`write` on parent directory)

Creates a directory, writes `.abstract.md` (using `description`, or defaulting L0 to the directory name when omitted), and queues L0 vectorization.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `uri` | Body | `string` | Yes | — | Viking URI for the new directory |
| `description` | Body | `string` | No | `null` | Initial L0 directory description written to `.abstract.md` |
| `acl` | Body | `object` | No | `null` | Optional inline [ACL specification](12-acl.md) |
| `as_item` | Body | `boolean` | No | `false` | Declare as an [Item](06-retrieval.md#item-search-preview) or retry an existing declaration on commercial VikingDB |
| `item_attrs` | Body | `object` | No | `null` | String map on the Item root; requires `as_item=true` (`item_uuid`/`item_uuids` are server-generated and rejected) |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/fs/mkdir \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources/new-project/","description":"API docs directory"}'
```

**Response**

```json
{
  "status": "ok",
  "result": {"uri": "viking://resources/new-project/"}
}
```

**Response fields**: `uri` (canonical directory URI), plus `item_uuid` and `item_attrs` when `as_item=true`. Errors: `400 INVALID_ARGUMENT` (managed tools/skill URI or client-supplied `item_uuid`), `403 PERMISSION_DENIED`, `501 UNIMPLEMENTED` (`as_item=true` on local index).

**SDK**: Python `client.mkdir(uri, description=None, *, acl=None, as_item=False, item_attrs=None)` (returns `None`) · TypeScript `client.mkdir(uri, description, acl)` · Go `client.Mkdir(ctx, uri, description, acl...)`

### Remove Entry {#rm}

`DELETE /api/v1/fs?uri={uri}` · Auth: `USER / ADMIN / ROOT` (`write` on `uri`)

Idempotently removes a file or recursively removes a directory (valid nonexistent URIs still succeed). Recursive removal cleans vector records by URI scope and sends one recursive delete to storage without traversing in Python; existing memories keep their content and `resource_refs` (no `memory_cleanup` field).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `uri` | Query | `string` | Yes | — | Viking URI to remove |
| `recursive` | Query | `boolean` | No | `false` | Required (`true`) to remove a directory |
| `wait` | Query | `boolean` | No | `false` | Confirm that the deletion task has completed |
| `timeout` | Query | `number` | No | `null` | Deprecated: accepted for compatibility and ignored; configure timeouts on the HTTP client |

**Request**

```bash
curl -X DELETE "http://localhost:1933/api/v1/fs?uri=viking://resources/old-project/&recursive=true" \
  -H "X-API-Key: your-key"
```

**Response** (recursive delete; single-file delete omits `estimated_deleted_count`)

```json
{
  "status": "ok",
  "result": {"uri": "viking://resources/old-project/", "estimated_deleted_count": 42}
}
```

**Response fields**: `uri`, `estimated_deleted_count` (vector records submitted for deletion on recursive delete; unindexed content contributes `0`, vector-index visibility is eventual), plus optional `semantic_root_uri`/`semantic_status`/`queue_status`/`task_id`. Errors: `400 INVALID_URI` / `INVALID_ARGUMENT` (malformed URI, internal `temp`/`queue`, managed tools/skill path, or directory without `recursive=true`), `403 PERMISSION_DENIED`.

**SDK**: Python `client.rm(uri, recursive=False, wait=False, timeout=None)` · TypeScript `client.remove(uri, { recursive, wait })` · Go `client.Remove(ctx, uri, &openviking.RemoveOptions{Recursive, Wait})`

### Copy Entry {#cp}

`POST /api/v1/fs/cp` · Auth: `USER / ADMIN / ROOT` (`read` on `from_uri`, `write` on destination)

Copies a file or directory to exact destination `to_uri` (destination parent must exist; source name is not appended) and rewrites source vector records for the destination without re-parsing, VLM calls, or re-embedding. Existing files are overwritten (preserving destination ACL); existing directories merge recursively preserving destination-only entries (new entries inherit destination parent ACL). Uses dual Exact locks for files and dual Tree locks for directories (not parent trees); not atomic—copy failures can leave partial destinations and vector-copy rollback after a merge can delete the entire destination including preexisting contents.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `from_uri` | Body | `string` | Yes | — | Source Viking URI |
| `to_uri` | Body | `string` | Yes | — | Exact destination Viking URI (distinct from and non-overlapping with `from_uri`) |
| `recursive` | Body | `boolean` | No | `false` | Required (`true`) when `from_uri` is a directory |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/fs/cp \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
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
    "files_created": 1,
    "vectors": {"scanned": 3, "written": 3, "deleted": 0, "restored": 0, "batches": 1},
    "semantic_root_uri": "viking://resources",
    "semantic_status": "queued"
  }
}
```

**Response fields**: `vectors` reports rewritten vector counts; `semantic_status: "queued"` means destination parent L0/L1 summaries rebuild asynchronously (`"failed"` with `semantic_error` does not roll back the committed copy). Errors: `400 INVALID_ARGUMENT` (directory without `recursive=true`, file/dir type conflict, overlapping paths, managed tools/skill URI), `403 PERMISSION_DENIED`, `404 NOT_FOUND`, `409 CONFLICT` (busy path lock).

**SDK**: HTTP and CLI (`ov cp [-r] <from_uri> <to_uri>`) only (no Python, TypeScript, or Go wrapper)

### Move Entry {#mv}

`POST /api/v1/fs/mv` · Auth: `USER / ADMIN / ROOT` (`write` on `from_uri` and destination)

Moves or renames a file or directory to exact destination `to_uri` (destination parent must exist; source name is not appended) by copying destination data, migrating vector records, and deleting the source. Existing files are overwritten and existing directories merge recursively preserving destination-only entries; rejects type conflicts and overlapping paths. Uses dual Exact locks (files) or dual Tree locks (directories); not atomic—copy failures leave partial destinations, vector/ACL rollback may remove an entire merged destination, and final source-deletion failures leave the destination plus remaining source data.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `from_uri` | Body | `string` | Yes | — | Source Viking URI |
| `to_uri` | Body | `string` | Yes | — | Exact destination Viking URI (distinct from and non-overlapping with `from_uri`) |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/fs/mv \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"from_uri":"viking://resources/old-name/","to_uri":"viking://resources/new-name/"}'
```

**Response**

```json
{
  "status": "ok",
  "result": {"from": "viking://resources/old-name/", "to": "viking://resources/new-name/"}
}
```

**Response fields**: `from` and `to` (canonical URIs). Errors: `400 INVALID_ARGUMENT` (type conflict, overlapping paths, managed tools/skill URI), `403 PERMISSION_DENIED`, `404 NOT_FOUND`, `409 CONFLICT` (busy path lock).

**SDK**: Python `client.mv(from_uri, to_uri)` · TypeScript `client.move(fromUri, toUri)` · Go `client.Move(ctx, fromURI, toURI)`

## Related Documentation

- [Content](12-content.md) — Reading and writing L0/L1/L2 file content and batch tags
- [Retrieval](06-retrieval.md) — Semantic search, `grep`, and `glob`
- [Resources](02-resources.md) — Resource import and shared resource operations
- [OVPack](14-ovpack.md) — Package export, import, backup, and restore
- [WebDAV](20-webdav.md) — WebDAV protocol access
- [Viking URI](../concepts/04-viking-uri.md) — URI specification
- [Context Layers](../concepts/03-context-layers.md) — L0/L1/L2
