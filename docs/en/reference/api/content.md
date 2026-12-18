---
description: HTTP API and SDK reference for reading L0/L1/L2 content, downloading raw bytes, writing and batch-writing files with CAS, and managing directory indexes and tags.
---

# Content API

Read L0/L1/L2 content, download raw binary files, write or batch-write files with optimistic concurrency control (CAS), ensure directory semantic indexes, and manage explicit retrieval tags. See [HTTP API & SDK Conventions](overview.md) for authentication headers, client setup, standard response envelopes, error codes, and async task polling (`GET /api/v1/tasks/{task_id}`).

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/v1/content/abstract?uri={uri}` | Read directory L0 abstract or file stored L2 abstract |
| GET | `/api/v1/content/overview?uri={uri}` | Read directory L1 overview |
| GET | `/api/v1/content/read?uri={uri}` | Read text file content (L0/L1/L2) with slicing and `timestamp_version` |
| GET | `/api/v1/content/download?uri={uri}` | Download raw file bytes (`application/octet-stream`) |
| POST | `/api/v1/content/write` | Write a UTF-8 text file with optional CAS and index refresh |
| POST | `/api/v1/content/batch-write` | Write multiple files under one root with CAS and consolidated refresh |
| POST | `/api/v1/content/ensure_directory_index` | Seed fallback L0 if absent and ensure existing directory summaries are indexed |
| POST | `/api/v1/content/set_tags` | Set explicit retrieval tags on one file or directory |
| POST | `/api/v1/content/batch_set_tags` | Set explicit retrieval tags on 1–50 URIs |

## Read & Download

### Read Abstract (L0)

`GET /api/v1/content/abstract?uri={uri}` · Auth: `USER / ADMIN`

Returns a directory's L0 abstract from `.abstract.md` (excluding the OKF header; default 256-character cap, not tokens) or a file's stored `abstract` from its L2 vector record without reading the body or generating on demand. File URIs never fall back to the parent directory: an unset abstract returns `""`, a missing or unindexed file returns `404 NOT_FOUND`, and stored file abstracts may lag recent edits.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Query | string | Yes | — | File or directory Viking URI |

**Request**

```bash
curl "http://localhost:1933/api/v1/content/abstract?uri=viking://resources/docs/" \
  -H "Authorization: Bearer your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": "Documentation for the project API, covering authentication and endpoints."
}
```

**Response fields**: `result` (abstract string; `""` if a file record has no abstract set). Common errors: `400 INVALID_URI`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.abstract(uri)` · TypeScript `client.abstract(uri)` · Go `client.Abstract(ctx, uri)`

---

### Read Overview (L1)

`GET /api/v1/content/overview?uri={uri}` · Auth: `USER / ADMIN`

Returns a directory's L1 overview from `.overview.md` (excluding the OKF header).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Query | string | Yes | — | Directory Viking URI |

**Request**

```bash
curl "http://localhost:1933/api/v1/content/overview?uri=viking://resources/docs/" \
  -H "Authorization: Bearer your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": "## docs/\n\nContains API documentation, authentication guides, and endpoint contracts."
}
```

**Response fields**: `result` (overview Markdown string). Common errors: `400 INVALID_URI`/`INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.overview(uri)` · TypeScript `client.overview(uri)` · Go `client.Overview(ctx, uri)`

---

### Read File Content (L2)

`GET /api/v1/content/read?uri={uri}` · Auth: `USER / ADMIN`

Reads UTF-8 text content of a file (L0, L1, or L2), with optional line slicing, fresh `timestamp_version` metadata, or raw mode.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Query | string | Yes | — | File Viking URI (`resources`, `user`, `agent` scopes; sessions use `viking://user/{user_id}/sessions/...` or `viking://~/sessions/...`) or 32-char hex vector record `id` from `stat()` |
| `offset` | Query | integer | No | `0` | Starting line number (0-indexed) |
| `limit` | Query | integer | No | `-1` | Maximum lines to read (`-1` reads to end) |
| `with_meta` | Query | boolean | No | `false` | Perform a fresh stat before reading and populate `meta.timestamp_version` |
| `raw` | Query | boolean | No | `false` | Skip sanitization, `MEMORY_FIELDS` cleanup, and Live Context tool execution; restores Skill/Session placeholders when `privacy.restore=true` |

**Contract rules**:
- **Directory & binary guards**: Passing a directory returns `400 INVALID_ARGUMENT` with `details: {"resource": "<uri>", "expected": "file", "actual": "directory"}`. Known binary extensions (images, audio, video, PDF, Office docs, archives, executables)—even with `raw=true`—return `400 INVALID_ARGUMENT` with `details: {"resource": "<uri>", "expected": "text", "actual": "binary"}`; use [Download Raw File](#download-raw-file) instead. Text formats such as `.svg` and `.ts` remain readable.
- **`with_meta` & `timestamp_version`**: The HTTP envelope always includes `meta` (`null` by default). With `with_meta=true`, `meta.timestamp_version` derives from stored `modTime` in Unix milliseconds (retained across slicing and privacy projection; `null` for live MCP output or unavailable versions). S3 retains second precision and reads do not lock writers—versions are not unique revisions and metadata/body are not an atomic snapshot (pair with `expected_sha256` in [Batch Write Files](#batch-write-files) for byte identity).
- **Scopes, IDs, Live Context & Privacy**: Legacy `viking://session/...`, `temp`, and `queue` return `400 INVALID_URI`. A 32-hex `id` resolves via the async vector index (`404 NOT_FOUND` if unindexed or deleted). Full Live Context reads (`raw=false`, `offset=0`, `limit=-1`) append `## Live Result`; paginated reads skip tool execution. See [Security & Privacy](../../concepts/security-and-privacy.md) for `privacy.mode`, `auto_strict`, and `privacy.restore`.

**Request**

```bash
curl "http://localhost:1933/api/v1/content/read?uri=viking://resources/docs/api.md&with_meta=true" \
  -H "Authorization: Bearer your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": "# API Documentation\n\nFull content of the file.",
  "meta": {
    "timestamp_version": 1796601600123
  }
}
```

**Response fields**: `result` (UTF-8 text), `meta` (`null` by default; `{"timestamp_version": <int|null>}` when `with_meta=true`). Common errors: `400 INVALID_ARGUMENT`/`INVALID_URI`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.read(uri, offset=..., limit=..., with_meta=...)` / `client.read_raw(uri, offset=..., limit=...)` · TypeScript `client.read(uri, offset, limit, options)` · Go `client.Read(ctx, uri, offset, limit)` / `client.ReadMeta(ctx, uri, offset, limit)`

---

### Download Raw File

`GET /api/v1/content/download?uri={uri}` · Auth: `USER / ADMIN` (or single-use signed MCP download token)

Downloads raw file bytes for images, PDFs, archives, or any stored file. When authenticated via a signed MCP download token without an API key, the server serves only the token-bound URI and ignores `uri`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Query | string | Conditional | — | File Viking URI; required unless authenticated via a signed MCP download token |

**Request**

```bash
curl "http://localhost:1933/api/v1/content/download?uri=viking://resources/images/logo.png" \
  -H "Authorization: Bearer your-key" \
  --output logo.png
```

**Response**

Returns HTTP `200 OK` with raw binary bytes instead of the standard JSON envelope:

```http
HTTP/1.1 200 OK
Content-Type: application/octet-stream
Content-Disposition: attachment; filename*=UTF-8''logo.png

<binary body>
```

**Response fields**: Raw file body with `Content-Type: application/octet-stream` and UTF-8 `Content-Disposition`. Errors return the standard JSON error envelope (`400 INVALID_ARGUMENT`/`INVALID_URI`, `401 UNAUTHENTICATED`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`).

**SDK**: Python `client.download_bytes(uri)` · TypeScript `client.downloadBytes(uri)` · Go `client.DownloadBytes(ctx, uri)`

## Write & Batch Write

### Write File

`POST /api/v1/content/write` · Auth: `USER / ADMIN`

Writes a UTF-8 text file with optional optimistic CAS (`expected_timestamp_version`), snapshot capture, and semantic/vector index refresh.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Body | string | Yes | — | Target file Viking URI |
| `content` | Body | string | Yes | — | UTF-8 text content |
| `mode` | Body | string | No | `"replace"` | `"replace"` overwrites or creates; `"append"` appends or creates; `"create"` aliases `"replace"` |
| `expected_timestamp_version` | Body | integer | No | `null` | Optimistic CAS version (`>= 0`; `0` valid); verified via fresh backend stat under the write lock |
| `wait` | Body | boolean | No | `false` | Wait for file summary/vector refresh (eligible parent refresh still runs asynchronously) |
| `defer_processing` | Body | boolean | No | `false` | Overrides `wait`; commits file (and optional snapshot) without indexing (`"deferred"`; call `reindex()` later) |
| `processing_mode` | Body | string | No | `"semantic_and_vectors"` | `"semantic_and_vectors"` or `"vectors_only"` (removed `regenerate_semantics`/`revectorize` flags are rejected) |
| `use_snapshot` | Body | boolean | No | `false` | Save the written file as a snapshot under the content lock |
| `tags` | Body | string[] | No | `null` | Explicit `k=v` retrieval tags written on first vector upsert; omitted or `[]` + `replace` preserves existing tags |
| `tag_mode` | Body | string | No | `"replace"` | `"replace"`, `"append"`, or `"clear"` (`clear` removes existing tags and ignores `tags`) |
| `acl` | Body | object | No | `null` | Direct ACL on target file; requires `manage` permission. See [ACL API](acl.md) |
| `resolve_conflicts` | Body | boolean | No | `false` | Mark this edit as manual conflict resolution |
| `timeout` | Body | float | No | `null` | Deprecated; accepted and ignored. Configure timeouts on the HTTP client |
| `telemetry` | Body | boolean/object | No | `false` | Return operation telemetry |

**Contract rules**:
- **CAS (`expected_timestamp_version`)**: Mismatch or missing file returns `409 CONFLICT` with `details: {"conflict_type": "timestamp_version_mismatch", "expected_timestamp_version": ..., "actual_timestamp_version": ...}` (`null` when missing/unavailable) before writing content, snapshots, or tasks. Strings, booleans, floats, and negatives are rejected; directory targets fail with `400 INVALID_ARGUMENT` before CAS.
- **Targets & extensions**: Missing parent directories auto-create. New files require a text extension (`.md`, `.txt`, `.json`, `.yaml`, `.yml`, `.toml`, `.py`, `.js`, `.ts`). Installed Skills (including `resources/` and `memories/`) must use [Skills API](skills.md). Existing `.abstract.md`/`.overview.md` bodies can be edited (body-only preserves OKF metadata; full OKF must match stored metadata; rebuilds directory L0/L1 vectors only), never created via public API. A URI whose whitespace would be normalized to a different write target (for example `a b.md` becoming `a_b.md`) is rejected with `INVALID_ARGUMENT` before any content changes; rename the file or choose the intended target explicitly. This also applies to MCP `edit`.
- **Tasks & deferral**: Only `wait=false` with `defer_processing=false` creates a persistent task returning `task_id` (poll `GET /api/v1/tasks/{task_id}`). `defer_processing=true` rejects effective `tags`/`acl` updates and `resolve_conflicts=true`. File-only namespaces (`viking://system/`) report `"skipped"` and do not support `reindex()`. If indexing fails after content commit, saved content remains readable.

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/content/write \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{
    "uri": "viking://resources/docs/api.md",
    "content": "# Updated API\n\nFresh content.",
    "mode": "replace",
    "expected_timestamp_version": 1796601600123,
    "tags": ["team=search", "env=prod"],
    "tag_mode": "replace"
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/docs/api.md",
    "root_uri": "viking://resources/docs",
    "context_type": "resource",
    "mode": "replace",
    "written_bytes": 29,
    "content_updated": true,
    "semantic_status": "queued",
    "vector_status": "queued",
    "queue_status": null,
    "task_id": "tsk_01j9x"
  }
}
```

**Response fields**: `uri`, `root_uri`, `context_type`, `mode`, `written_bytes`, `content_updated`, `semantic_status` / `vector_status` (`"queued"` when async, `"complete"` when `wait=true`, `"deferred"` when `defer_processing=true`, `"skipped"` for file-only namespaces), `queue_status`, and `task_id` (present only when `wait=false` and `defer_processing=false`; poll `GET /api/v1/tasks/{task_id}` until `completed`). Common errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `409 CONFLICT` (CAS mismatch or lock).

**SDK**: Python `client.write(uri, content, mode=..., wait=..., options=...)` · TypeScript `client.write(uri, content, options)` · Go `client.Write(ctx, uri, content, opts)`

---

### Batch Write Files

`POST /api/v1/content/batch-write` · Auth: `USER / ADMIN`

Writes multiple files under one existing Resource or Memory directory (`root_uri`) under exact target locks, then runs one consolidated semantic/vector refresh.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `root_uri` | Body | string | Yes | — | Existing Resource or Memory directory containing all targets |
| `operations` | Body | array | Yes | — | File write items (unique canonical file URIs below `root_uri`, same context type; see below) |
| `wait` | Body | boolean | No | `true` | Wait for `content_batch_write` completion (`false` returns `task_id`) |
| `use_snapshot` | Body | boolean | No | `false` | Save successful writes in one snapshot before releasing locks |
| `processing_mode` | Body | string | No | `"semantic_and_vectors"` | Single mode for the whole batch (`"semantic_and_vectors"` or `"vectors_only"`) |
| `defer_processing` | Body | boolean | No | `false` | Complete task directly after content commit without queuing indexing (rejects effective `tags`/`acl` and `resolve_conflicts=true`) |
| `skip_conflicts` | Body | boolean | No | `false` | Skip targets failing CAS, existence, or directory guards and return them in `conflicts` while compatible ops proceed |
| `timeout` | Body | float | No | `null` | Deprecated; accepted and ignored. Configure timeouts on the HTTP client |
| `telemetry` | Body | boolean/object | No | `false` | Return operation telemetry |

**Operation item (`operations[]`)**

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `uri` | string | Yes | — | Target file URI below `root_uri` (Resource allows any safe extension; Memory requires text extensions) |
| `content` | string | Conditional | — | UTF-8 text; exactly one of `content` or `content_base64` is required |
| `content_base64` | string | Conditional | — | Base64-encoded bytes (Resource targets only) |
| `mode` | string | No | `"replace"` | `"replace"`, `"append"`, `"create"`, or `"upsert"` (`replace`/`create`/`upsert` overwrite or create) |
| `expected_sha256` | string | No | `null` | Lowercase 64-hex SHA-256 of existing bytes; combinable with `expected_timestamp_version` |
| `expected_timestamp_version` | integer | No | `null` | Nonnegative timestamp version verified under batch locks before any write |
| `if_absent` | boolean | No | `false` | Create only if absent; incompatible with `expected_sha256`, `expected_timestamp_version`, and `append` |
| `resolve_conflicts` | boolean | No | `false` | Manual conflict resolution on existing Resource Markdown with `replace`/`create` (updates `has_conflict`/`conflict_num`) |
| `tags` | string[] | No | `null` | Per-file `k=v` retrieval tags written with first vector upsert |
| `tag_mode` | string | No | `"replace"` | `"replace"`, `"append"`, or `"clear"` |
| `acl` | object | No | `null` | Direct ACL for this file; requires `manage` permission |

**Contract rules**: All target locks are acquired and every CAS/existence/directory guard is checked before any write occurs; directory targets return `400 INVALID_ARGUMENT` (or enter `conflicts` when `skip_conflicts=true`). Disjoint files write concurrently; parent refreshes submit once per direct parent asynchronously. File-only namespaces report `"skipped"` regardless of `defer_processing`. If content commits but async refresh enqueue fails, retry with `replace`/`create`/`upsert`—never blindly replay `append`.

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/content/batch-write \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{
    "root_uri": "viking://resources/wiki",
    "operations": [
      {
        "uri": "viking://resources/wiki/new.md",
        "content": "# New page\n",
        "mode": "upsert",
        "if_absent": true
      }
    ],
    "wait": false
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "root_uri": "viking://resources/wiki",
    "created": ["viking://resources/wiki/new.md"],
    "updated": [],
    "unchanged": [],
    "semantic_status": "queued",
    "vector_status": "queued",
    "queue_status": null,
    "task_id": "tsk_01j9z"
  }
}
```

**Response fields**: `root_uri`, `created`, `updated`, `unchanged`, optional `conflicts` (when `skip_conflicts=true`, preserving CAS details), `semantic_status`, `vector_status`, `queue_status`, and `task_id` (present when `wait=false`; poll `GET /api/v1/tasks/{task_id}`; omitted when `wait=true` with `"complete"` statuses). Common errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`, `409 CONFLICT`.

**SDK**: Python `client.batch_write(root_uri, operations, wait=..., options=...)` · TypeScript `client.batchWrite(rootUri, operations, options)` · Go `client.BatchWrite(ctx, rootURI, operations, opts)`

## Directory Index & Tags

### Ensure Directory Index

`POST /api/v1/content/ensure_directory_index` · Auth: `USER / ADMIN` (requires write access on directory)

Seeds L0 with `fallback_abstract` only when both `.abstract.md` and `.overview.md` are absent, then indexes all existing summary levels for that single directory without calling an LLM or modifying existing summaries or tags.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Body | string | Yes | — | URI of an existing Resource, Memory, or Skill directory (sessions and file-only namespaces rejected) |
| `fallback_abstract` | Body | string | Yes | — | Non-empty L0 text used only when both `.abstract.md` and `.overview.md` are absent |
| `wait` | Body | boolean | No | `true` | Wait until all existing summary levels are readable (`false` queues missing levels and returns `task_id`) |
| `telemetry` | Body | boolean/object | No | `false` | Return operation telemetry |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/content/ensure_directory_index \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{
    "uri": "viking://resources/project/",
    "fallback_abstract": "Compiled project documentation",
    "wait": true
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/project",
    "created_abstract": true,
    "indexed_levels": [0],
    "vector_status": "complete"
  }
}
```

**Response fields**: `uri`, `created_abstract` (whether fallback L0 was written), `indexed_levels` (summary levels readable at response time, e.g. `[0]` or `[0, 1]`), `vector_status`, plus `task_id` when `wait=false` and missing indexes were queued (poll `GET /api/v1/tasks/{task_id}`). Common errors: `400 INVALID_ARGUMENT` (non-directory, unsupported namespace, empty/malformed summary), `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.ensure_directory_index(uri, fallback_abstract, wait=...)` · TypeScript `client.ensureDirectoryIndex(uri, fallbackAbstract, options)` · Go `client.EnsureDirectoryIndex(ctx, uri, fallbackAbstract, opts)`

---

### Set Retrieval Tags

`POST /api/v1/content/set_tags` · Auth: `USER / ADMIN`

Updates explicit `k=v` retrieval tags on a file or directory (used by [Retrieval API](retrieval.md) filters). Compatibility alias: `POST /api/v1/fs/attrs/set_tags` exposes the identical contract and is used by the SDKs.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Body | string | Yes | — | Target file or directory Viking URI |
| `tags` | Body | string[] | No | `null` | `k=v` entries; in `append` mode, also supports ordered finite-decimal `k+=number` / `k-=number` (missing key = `0`, may go negative; non-atomic read-modify-write). Ignored when `mode="clear"` |
| `mode` | Body | string | No | `"replace"` | `"replace"` overwrites tags, `"append"` applies ordered patches by key, `"clear"` removes all tags |
| `recursive` | Body | boolean | No | `false` | When targeting a directory, apply tag updates recursively to descendant files |
| `telemetry` | Body | boolean/object | No | `false` | Return operation telemetry |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/content/set_tags \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{
    "uri": "viking://resources/project/",
    "tags": ["team=search", "env=prod"],
    "mode": "replace",
    "recursive": true
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/project/",
    "updated_uris": ["viking://resources/project/guide.md"],
    "root_uri": "viking://resources/project/",
    "context_type": "resource",
    "tags": ["team=search", "env=prod"],
    "mode": "replace",
    "success_count": 1,
    "skipped_count": 0,
    "failed_count": 0,
    "tags_updated": true
  }
}
```

**Response fields**: `uri`, `updated_uris` (semantic record URIs actually updated), `root_uri`, `context_type`, `tags`, `mode`, `success_count`, `skipped_count`, `failed_count`, `tags_updated`. Common errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.set_tags(uri, tags=..., mode=..., recursive=..., options=...)` · TypeScript `client.setTags(uri, tags, options)` · Go `client.SetTags(ctx, uri, tags, opts)`

---

### Batch Set Retrieval Tags

`POST /api/v1/content/batch_set_tags` · Auth: `USER / ADMIN`

Updates explicit retrieval tags across 1–50 unique URIs in a single request with per-item error isolation.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uris` | Body | string[] | Yes | — | 1–50 target file or directory Viking URIs (normalized and deduplicated in input order) |
| `tags` | Body | string[] | No | `null` | `k=v` entries (and `k+=number`/`k-=number` in `append` mode); ignored when `mode="clear"` |
| `mode` | Body | string | No | `"replace"` | `"replace"`, `"append"`, or `"clear"` |
| `recursive` | Body | boolean | No | `false` | Apply updates recursively under any directory URI in `uris` |
| `telemetry` | Body | boolean/object | No | `false` | Return operation telemetry |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/content/batch_set_tags \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{
    "uris": [
      "viking://resources/project/a.md",
      "viking://resources/project/b.md"
    ],
    "tags": ["used_count+=1"],
    "mode": "append"
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "items": [
      {
        "uri": "viking://resources/project/a.md",
        "updated_uris": ["viking://resources/project/a.md"],
        "root_uri": "viking://resources/project",
        "context_type": "resource",
        "tags": ["used_count=1"],
        "mode": "append",
        "success_count": 1,
        "skipped_count": 0,
        "failed_count": 0,
        "tags_updated": true
      }
    ],
    "failed": [
      {
        "uri": "viking://resources/project/b.md",
        "error": {
          "code": "NOT_FOUND",
          "message": "Resource not found: viking://resources/project/b.md"
        }
      }
    ]
  }
}
```

**Response fields**: `items` (per-URI tag results; targets lacking a semantic record succeed with `tags_updated: false`), `failed` (per-URI `{uri, error: {code, message}}` for actual failures). Common errors: `400 INVALID_ARGUMENT` (`uris` outside 1–50 or invalid `mode`).

**SDK**: Python `client.batch_set_tags(uris, tags=..., mode=..., recursive=..., options=...)` · TypeScript `client.batchSetTags(uris, tags, options)` · Go `client.BatchSetTags(ctx, uris, tags, opts)`

## Related Documentation

- [Resources & Watches API](resources.md) · [HTTP API & SDK Conventions](overview.md) · [Filesystem API](filesystem.md)
- [Retrieval API](retrieval.md) · [System & Tasks API](system-and-ops.md) · [Security & Privacy](../../concepts/security-and-privacy.md)
