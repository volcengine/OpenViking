# Content

Read L0/L1/L2 content, download raw binary files, write or batch-write files with optimistic concurrency control (CAS), ensure directory indexes, manage explicit retrieval tags, and repair semantic or vector indexes. See [SDK, HTTP and CLI conventions](01-overview.md) for auth headers, response envelopes, error codes, and async task polling (`GET /api/v1/tasks/{task_id}`).

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/v1/content/abstract?uri={uri}` | Read directory L0 abstract or file stored L2 abstract |
| GET | `/api/v1/content/overview?uri={uri}` | Read directory L1 overview |
| GET | `/api/v1/content/read?uri={uri}` | Read text file content (L0/L1/L2) with slicing and `timestamp_version` |
| GET | `/api/v1/content/download?uri={uri}` | Download raw file bytes (`application/octet-stream`) |
| POST | `/api/v1/content/write` | Write a UTF-8 text file with optional CAS and index refresh |
| POST | `/api/v1/content/batch-write` | Write multiple files under one root with CAS and consolidated refresh |
| POST | `/api/v1/content/ensure_directory_index` | Seed fallback L0 when absent and ensure existing directory summaries are indexed |
| POST | `/api/v1/content/set_tags` | Set explicit retrieval tags on one file or directory |
| POST | `/api/v1/content/batch_set_tags` | Set explicit retrieval tags on 1–50 URIs |
| POST | `/api/v1/content/reindex` | Validate and rebuild semantic artifacts or vector indexes |

## Read & Download

### Read Abstract (L0)

`GET /api/v1/content/abstract?uri={uri}` · Auth: `USER / ADMIN`

Returns a directory's L0 summary from `.abstract.md` (excluding the OKF header; default 256-character cap, not tokens) or a file's stored `abstract` from its L2 vector record without reading the body or generating on demand. File URIs never fall back to the parent directory: an unset abstract returns `""`, a missing or unindexed file returns `404 NOT_FOUND`, and stored file abstracts may lag recent edits.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Query | string | Yes | — | File or directory Viking URI |

**Request**

```bash
curl "http://localhost:1933/api/v1/content/abstract?uri=viking://resources/docs/" -H "Authorization: Bearer your-key"
```

**Response**

```json
{"status": "ok", "result": "Documentation for the project API, covering authentication and endpoints."}
```

**Response fields**: `result` (abstract string; `""` when unset on an existing file record). Common errors: `400 INVALID_URI`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.abstract(uri)` · TypeScript `client.abstract(uri)` · Go `client.Abstract(ctx, uri)`

### Read Overview (L1)

`GET /api/v1/content/overview?uri={uri}` · Auth: `USER / ADMIN`

Returns a directory's L1 overview from `.overview.md`, excluding the OKF header.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Query | string | Yes | — | Directory Viking URI |

**Request**

```bash
curl "http://localhost:1933/api/v1/content/overview?uri=viking://resources/docs/" -H "Authorization: Bearer your-key"
```

**Response**

```json
{"status": "ok", "result": "## docs/\n\nContains API documentation and guides."}
```

**Response fields**: `result` (overview Markdown string). Common errors: `400 INVALID_URI`/`INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.overview(uri)` · TypeScript `client.overview(uri)` · Go `client.Overview(ctx, uri)`

### Read File Content (L2)

`GET /api/v1/content/read?uri={uri}` · Auth: `USER / ADMIN`

Reads the text of an L0, L1, or L2 file with optional line slicing, fresh `timestamp_version` metadata, or raw mode.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Query | string | Yes | — | File Viking URI (`resources`, `user`, `agent` scopes; sessions use `viking://user/{user_id}/sessions/{session_id}/...` or home alias `viking://~/sessions/...`) or 32-char hex vector record `id` from `stat()` |
| `offset` | Query | integer | No | `0` | Starting line number (0-indexed) |
| `limit` | Query | integer | No | `-1` | Number of lines to read (`-1` reads to end) |
| `with_meta` | Query | boolean | No | `false` | Perform a fresh stat before reading and populate `meta.timestamp_version` |
| `raw` | Query | boolean | No | `false` | Skip default sanitization, `MEMORY_FIELDS` cleanup, and Live Context tool execution; restores Skill/Session placeholders when `privacy.restore=true` |

**Contract rules**:
- **Directory & binary guards**: Directory URIs return `400 INVALID_ARGUMENT` with `details: {"resource": "<uri>", "expected": "file", "actual": "directory"}`. Known binary extensions (images, audio, video, PDFs, Office docs, archives, executables)—even with `raw=true`—return `400 INVALID_ARGUMENT` with `details: {"resource": "<uri>", "expected": "text", "actual": "binary"}`; use [Download Raw File](#download-raw-file) (`ov get`) instead. Text formats such as `.svg` and `.ts` remain readable.
- **`with_meta` & `timestamp_version`**: The HTTP envelope always includes `meta` (`null` by default). With `with_meta=true`, `meta.timestamp_version` derives from stored `modTime` in Unix milliseconds (preserved across slicing and privacy projections; `null` for live MCP output or unavailable versions). S3 retains second precision and reads do not lock writers: versions are not unique revisions and metadata/body are not an atomic snapshot (pair with `expected_sha256` in [Batch Write Files](#batch-write-files) when byte identity is required).
- **Scopes, IDs, Live Context & Privacy**: Legacy `viking://session/...`, `temp`, and `queue` scopes return `400 INVALID_URI`. A 32-hex `id` resolves through the async vector index (`404 NOT_FOUND` if unindexed or deleted). Full Live Context reads (`raw=false`, `offset=0`, `limit=-1`) append `## Live Result`; paginated reads skip tool execution. Normal reads preserve placeholders and replace registered secrets per `privacy.mode` (`auto_strict` outside Skills/Sessions); `raw=true` skips replacement and restores Skill/Session placeholders in-memory only when `privacy.restore=true` (see [Privacy Configs](../concepts/13-privacy.md)).

**Request**

```bash
curl "http://localhost:1933/api/v1/content/read?uri=viking://resources/docs/api.md&with_meta=true" -H "Authorization: Bearer your-key"
```

**Response**

```json
{"status": "ok", "result": "# API Documentation\n\nFull content of the file.", "meta": {"timestamp_version": 1796601600123}}
```

**Response fields**: `result` (UTF-8 text), `meta` (`null` by default; `{"timestamp_version": <int|null>}` when `with_meta=true`). Common errors: `400 INVALID_ARGUMENT`/`INVALID_URI`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.read(uri, offset=0, limit=-1, with_meta=False)` / `client.read_raw(uri, offset=0, limit=-1)` · TypeScript `client.read(uri, offset, limit, { withMeta })` · Go `client.Read(ctx, uri, offset, limit)` / `client.ReadMeta(ctx, uri, offset, limit)`

### Download Raw File

`GET /api/v1/content/download?uri={uri}` · Auth: `USER / ADMIN` (or single-use signed MCP download token)

Downloads raw file bytes for images, PDFs, archives, or other non-text files. When authenticated with a signed MCP download token, the server serves only the token-bound URI and ignores `uri`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Query | string | Conditional | — | File Viking URI (required unless authenticated with a signed MCP download token) |

**Request**

```bash
curl --get "http://localhost:1933/api/v1/content/download" -H "Authorization: Bearer your-key" --data-urlencode "uri=viking://resources/images/logo.png" --output logo.png
```

**Response**

Returns HTTP `200 OK` with raw file bytes instead of the JSON envelope:

```http
HTTP/1.1 200 OK
Content-Type: application/octet-stream
Content-Disposition: attachment; filename*=UTF-8''logo.png

<binary body>
```

**Response fields**: Raw binary body (`Content-Type: application/octet-stream`, UTF-8 `Content-Disposition`). Errors use the standard JSON error envelope (`400`, `401`, `403`, `404`).

**SDK**: Python `client.download_bytes(uri)` · TypeScript `client.downloadBytes(uri)` · Go `client.DownloadBytes(ctx, uri)`

## Write & Batch Write

<a id="write"></a>

### Write File

`POST /api/v1/content/write` · Auth: `USER / ADMIN`

Writes UTF-8 text to a file (creating missing parents automatically) and refreshes related semantic and vector indexes unless deferred.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Body | string | Yes | — | Target file URI (directories return `400 INVALID_ARGUMENT` before CAS) |
| `content` | Body | string | Yes | — | UTF-8 text content to write |
| `mode` | Body | string | No | `"replace"` | `"replace"` overwrites or creates; `"append"` appends or creates; `"create"` is a compatibility alias for `"replace"` |
| `wait` | Body | boolean | No | `false` | Wait for file summary and vector refresh (eligible parent refresh runs asynchronously) |
| `use_snapshot` | Body | boolean | No | `false` | Save the written file as a snapshot under the content lock |
| `defer_processing` | Body | boolean | No | `false` | For indexed namespaces, save content without scheduling semantic/vector work (takes precedence over `wait`; `FILE_ONLY` unchanged). Forbidden with effective tags/ACL or `resolve_conflicts=true` |
| `processing_mode` | Body | string | No | `"semantic_and_vectors"` | `"semantic_and_vectors"` or `"vectors_only"` (removed `regenerate_semantics`/`revectorize` flags are rejected) |
| `tags` | Body | string[] | No | `null` | Explicit `key=value` retrieval tags included on first vector upsert (splits on first `=`, preserves input case, trimmed & deduplicated by exact key). Omitted or `[]` + `replace` preserves existing tags |
| `tag_mode` | Body | string | No | `"replace"` | `"replace"` overwrites, `"append"` merges by key, `"clear"` removes all tags without requiring `tags` (ignores supplied values) |
| `acl` | Body | object | No | `null` | Direct ACL for the target file (requires `MANAGE`) |
| `resolve_conflicts` | Body | boolean | No | `false` | Mark edit as manual conflict resolution |
| `expected_timestamp_version` | Body | integer | No | `null` | Non-negative integer CAS version from a versioned read (`0` is valid; strings, booleans, floats, and negatives are rejected) |
| `telemetry` | Body | boolean/object | No | `false` | Return operation telemetry |
| `timeout` | Body | number | No | `null` | Deprecated: accepted for compatibility and ignored |

**Contract rules**:
- **CAS & CacheFS**: `expected_timestamp_version` is verified via a fresh backend stat under the write lock; mismatch or missing target returns `409 CONFLICT` with `details: {"conflict_type": "timestamp_version_mismatch", "expected_timestamp_version": ..., "actual_timestamp_version": ...}` before writing content, snapshots, or tasks. CacheFS query metadata stores ms precision in the `v2` namespace (bypass query caching during rolling upgrades until all writers use `v2`; non-expiring `v1` entries/indexes require separate cleanup).
- **Extensions, sidecars & skills**: Creating a missing file accepts only `.md`, `.txt`, `.json`, `.yaml`, `.yml`, `.toml`, `.py`, `.js`, `.ts`. Installed Skill files (including `resources/` and `memories/`) must be edited via the [Skills API](04-skills.md). Existing `.abstract.md`/`.overview.md` bodies can be updated (never created via public API); body-only writes preserve OKF metadata, full-OKF writes must match stored metadata (unknown fields silently dropped), and sidecar writes rebuild only existing L0/L1 vectors without regenerating semantics.
- **Tasks & failures**: A persistent task (`task_id`) is created only when `wait=false` and `defer_processing=false`. Direct modes (`wait=true` or `defer_processing=true`) omit `task_id`; `defer_processing=true` reports `deferred` (call [Reindex Content](#reindex-content) when ready). `FILE_ONLY` namespaces (e.g. `viking://system/`) report `skipped` and do not support reindex. If indexing fails after content commits, the error is returned while saved content remains readable.

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/content/write \
  -H "Authorization: Bearer your-key" -H "Content-Type: application/json" \
  -d '{"uri": "viking://resources/docs/api.md", "content": "# Updated API\n\nFresh content.", "mode": "replace", "tags": ["team=search", "env=prod"], "tag_mode": "replace"}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/docs/api.md", "root_uri": "viking://resources/docs", "context_type": "resource",
    "mode": "replace", "written_bytes": 29, "content_updated": true,
    "semantic_status": "complete", "vector_status": "complete", "queue_status": null
  }
}
```

**Response fields**: `uri`, `root_uri`, `context_type`, `mode`, `written_bytes`, `content_updated`, `semantic_status` (`complete` / `deferred` / `skipped`), `vector_status`, `queue_status`, optional `task_id` (when `wait=false` and `defer_processing=false`). Common errors: `400 INVALID_ARGUMENT`/`INVALID_URI`, `403 PERMISSION_DENIED`, `409 CONFLICT`.

**SDK**: Python `client.write(uri, content, mode="replace", wait=False, options={"processing_mode": ..., "tags": ..., "tag_mode": ..., "acl": ..., "use_snapshot": ..., "defer_processing": ..., "resolve_conflicts": ..., "expected_timestamp_version": ...})` · TypeScript `client.write(uri, content, { mode, wait, processingMode, tags, tagMode, acl, useSnapshot, deferProcessing, resolveConflicts, expectedTimestampVersion })` · Go `client.Write(ctx, uri, content, &openviking.WriteOptions{Mode, Wait, ProcessingMode, Tags, TagMode, ACL, UseSnapshot, DeferProcessing, ResolveConflicts, ExpectedTimestampVersion})`

### Batch Write Files

`POST /api/v1/content/batch-write` · Auth: `USER / ADMIN`

Writes multiple files under one existing Resource or Memory directory (`root_uri`) under exact per-file locks and refreshes affected semantic/vector indexes once after all writes complete (not exposed in CLI).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `root_uri` | Body | string | Yes | — | Existing Resource or Memory directory containing all targets |
| `operations` | Body | object[] | Yes | — | File write operations (unique canonical URIs, same context type; no app-level count or size quotas) |
| `wait` | Body | boolean | No | `true` | Wait for terminal `content_batch_write` task completion (`true` omits `task_id`; `false` returns `task_id`) |
| `use_snapshot` | Body | boolean | No | `false` | Save successful writes in one snapshot before releasing content locks |
| `processing_mode` | Body | string | No | `"semantic_and_vectors"` | Batch-wide mode: `"semantic_and_vectors"` or `"vectors_only"` (maintains changed-file vectors without parent semantics) |
| `defer_processing` | Body | boolean | No | `false` | For indexed namespaces, commit content without QueueFS messages and finish task immediately (rejects effective tags/ACL and `resolve_conflicts=true`; `FILE_ONLY` keeps `skipped` behavior) |
| `skip_conflicts` | Body | boolean | No | `false` | Skip targets failing revision/existence/directory guards and return details in `conflicts` while other writes proceed |
| `telemetry` | Body | boolean/object | No | `false` | Return operation telemetry |
| `timeout` | Body | number | No | `null` | Deprecated: accepted for compatibility and ignored |

**Per-operation fields (`operations[]`)**: `uri` (required), exactly one of `content` (UTF-8 text) or `content_base64` (raw bytes; unsupported for Memory), `mode` (`"replace"` default, `"append"`, `"create"`, `"upsert"` — `replace`/`create`/`upsert` overwrite or create), `expected_sha256` (64-char lowercase hex), `expected_timestamp_version` (non-negative int; combinable with `expected_sha256`), `if_absent` (boolean; incompatible with `expected_sha256`, `expected_timestamp_version`, and `append`), `resolve_conflicts` (boolean; Resource Markdown with `replace`/`create` & text only, updates `has_conflict`/`conflict_num`, forbidden with `defer_processing`), `tags` (case-preserving `key=value` string[]), `tag_mode` (`"replace"` | `"append"` | `"clear"`), `acl` (requires `MANAGE`).

**Contract rules**:
- Resource targets accept any safe file extension; Memory targets keep the text allowlist and reject binary content. Disjoint files write concurrently; overlapping targets and parent moves/deletes conflict.
- All guards are evaluated under held target locks before writing; directory targets fail with `INVALID_ARGUMENT` (or enter `conflicts` when `skip_conflicts=true`). Existing `.abstract.md`/`.overview.md` preserve/validate OKF metadata and rebuild only existing L0/L1 vectors.
- Without deferral, each batch creates a `content_batch_write` task via the `ContentWrite` QueueFS queue (SQLite durable; `backend=memory` is non-durable) and submits one parent-directory refresh per direct parent independently. Mid-batch I/O or enqueue failures do not roll back already-written files; retry with `replace`/`create`/`upsert` (never replay an already-succeeded `append`).

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/content/batch-write \
  -H "Authorization: Bearer your-key" -H "Content-Type: application/json" \
  -d '{"root_uri": "viking://resources/wiki", "operations": [{"uri": "viking://resources/wiki/new.md", "content": "# New page\n", "mode": "upsert"}], "wait": true}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "root_uri": "viking://resources/wiki", "created": ["viking://resources/wiki/new.md"], "updated": [], "unchanged": [],
    "semantic_status": "complete", "vector_status": "complete",
    "queue_status": {"Semantic": {"processed": 1, "error_count": 0, "errors": []}}
  }
}
```

**Response fields**: `root_uri`, `created`, `updated`, `unchanged`, optional `conflicts` (when `skip_conflicts=true`), `semantic_status`, `vector_status`, `queue_status`, optional `task_id` (when `wait=false`). Common errors: `400 INVALID_ARGUMENT`/`INVALID_URI`, `403 PERMISSION_DENIED`, `409 CONFLICT`.

**SDK**: Python `client.batch_write(root_uri, operations, wait=True, options={"processing_mode": ..., "use_snapshot": ..., "defer_processing": ..., "skip_conflicts": ...})` · TypeScript `client.batchWrite(rootUri, operations, { wait, processingMode, useSnapshot, deferProcessing, skipConflicts })` · Go `client.BatchWrite(ctx, rootURI, operations, &openviking.BatchWriteOptions{Wait, ProcessingMode, UseSnapshot, DeferProcessing, SkipConflicts})`

## Index & Tag Management

### Ensure Directory Index

`POST /api/v1/content/ensure_directory_index` · Auth: `USER / ADMIN` (requires directory write access)

Ensures semantic indexes exist for one existing directory without replacing stored L0/L1 summaries or tags and without calling an LLM. Seeds L0 with `fallback_abstract` **only** when both `.abstract.md` and `.overview.md` are absent; does not process descendants.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Body | string | Yes | — | Existing directory Viking URI (files, unsupported namespaces, and empty/malformed summaries fail) |
| `fallback_abstract` | Body | string | Yes | — | Non-empty L0 body used only when both `.abstract.md` and `.overview.md` are absent |
| `wait` | Body | boolean | No | `true` | `true` confirms all existing summary levels are readable; `false` queues missing indexes and returns `task_id` |
| `telemetry` | Body | boolean/object | No | `false` | Return operation telemetry |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/content/ensure_directory_index \
  -H "Authorization: Bearer your-key" -H "Content-Type: application/json" \
  -d '{"uri": "viking://resources/project/", "fallback_abstract": "Compile generated folder", "wait": true}'
```

**Response**

```json
{"status": "ok", "result": {"uri": "viking://resources/project", "created_abstract": true, "indexed_levels": [0], "vector_status": "complete"}}
```

**Response fields**: `uri`, `created_abstract`, `indexed_levels` (levels readable at response time), `vector_status`, optional `task_id` (`wait=false`). Common errors: `400 INVALID_ARGUMENT`/`INVALID_URI`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.ensure_directory_index(uri, fallback_abstract, wait=True)` · TypeScript `client.ensureDirectoryIndex(uri, fallbackAbstract, { wait })` · Go `client.EnsureDirectoryIndex(ctx, uri, fallbackAbstract, &openviking.EnsureDirectoryIndexOptions{Wait})`

### Set Retrieval Tags

`POST /api/v1/content/set_tags` · Auth: `USER / ADMIN`

Sets explicit `key=value` retrieval tags for one file or directory (used by [Retrieval](06-retrieval.md) filters). Compatibility alias `POST /api/v1/fs/attrs/set_tags` shares the identical contract and is called by the SDKs and CLI.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Body | string | Yes | — | Target file or directory Viking URI |
| `tags` | Body | string[] | No | `null` | `key=value` strings (split on first `=`, allow `=` in values, unrestricted length, input case preserved, trimmed & deduplicated by exact key). In `append` mode, also supports ordered finite-decimal `k+=number` / `k-=number` (missing key = `0`, may go negative; non-atomic read-modify-write). Ignored when `mode="clear"` |
| `mode` | Body | string | No | `"replace"` | `"replace"` overwrites (`[]` is a no-op), `"append"` applies ordered patches by key, `"clear"` removes all tags |
| `recursive` | Body | boolean | No | `false` | When targeting a directory, apply updates to descendant files |
| `telemetry` | Body | boolean/object | No | `false` | Return operation telemetry |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/content/set_tags \
  -H "Authorization: Bearer your-key" -H "Content-Type: application/json" \
  -d '{"uri": "viking://resources/project/", "tags": ["team=search", "env=prod"], "mode": "replace", "recursive": true}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/project/", "updated_uris": ["viking://resources/project/guide.md"],
    "root_uri": "viking://resources/project/", "context_type": "resource",
    "tags": ["team=search", "env=prod"], "mode": "replace",
    "success_count": 1, "skipped_count": 0, "failed_count": 0, "tags_updated": true
  }
}
```

**Response fields**: `uri`, `updated_uris` (semantic record URIs actually updated), `root_uri`, `context_type`, `tags`, `mode`, `success_count`, `skipped_count`, `failed_count`, `tags_updated`. Common errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.set_tags(uri, tags=None, mode="replace", recursive=False, options=None)` · TypeScript `client.setTags(uri, tags, { mode, recursive })` · Go `client.SetTags(ctx, uri, tags, &openviking.SetTagsOptions{Mode, Recursive})`

### Batch Set Retrieval Tags

`POST /api/v1/content/batch_set_tags` · Auth: `USER / ADMIN`

Updates explicit retrieval tags across 1–50 URIs in one request with per-item error isolation.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uris` | Body | string[] | Yes | — | 1–50 target file or directory Viking URIs |
| `tags` | Body | string[] | No | `null` | `key=value` entries (preserving case; `k+=number`/`k-=number` in `append` mode); ignored when `mode="clear"` |
| `mode` | Body | string | No | `"replace"` | `"replace"`, `"append"`, or `"clear"` |
| `recursive` | Body | boolean | No | `false` | Apply updates recursively under any directory URI in `uris` |
| `telemetry` | Body | boolean/object | No | `false` | Return operation telemetry |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/content/batch_set_tags \
  -H "Authorization: Bearer your-key" -H "Content-Type: application/json" \
  -d '{"uris": ["viking://resources/project/a.md", "viking://resources/project/b.md"], "tags": ["used_count+=1"], "mode": "append"}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "items": [{"uri": "viking://resources/project/a.md", "updated_uris": ["viking://resources/project/a.md"], "root_uri": "viking://resources/project", "context_type": "resource", "tags": ["used_count=1"], "mode": "append", "success_count": 1, "skipped_count": 0, "failed_count": 0, "tags_updated": true}],
    "failed": [{"uri": "viking://resources/project/b.md", "error": {"code": "NOT_FOUND", "message": "Resource not found: viking://resources/project/b.md"}}]
  }
}
```

**Response fields**: `items` (per-URI results; targets with no semantic record succeed with `tags_updated: false`), `failed` (only real failures as `{uri, error: {code, message}}`). Common errors: `400 INVALID_ARGUMENT` (`uris` outside 1–50 or invalid `mode`).

**SDK**: Python `client.batch_set_tags(uris, tags=None, mode="replace", recursive=False, options=None)` · TypeScript `client.batchSetTags(uris, tags, { mode, recursive })` · Go `client.BatchSetTags(ctx, uris, tags, &openviking.SetTagsOptions{Mode, Recursive})`

### Reindex Content

`POST /api/v1/content/reindex` · Auth: `ADMIN` (shared `viking://resources/...`) / `USER` (own `viking://user/<user_id>/...` or `viking://~/...` only); `ROOT` cannot access tenant data APIs

Validates and repairs semantic and/or vector artifacts for existing `viking://...` content (does not import new files; see [Resources](02-resources.md)). There is no `/api/v1/maintenance/reindex` route—always use `/api/v1/content/reindex`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Body | string | Yes | — | Existing Viking URI (resolves path variables; unknown body fields ignored for forward compatibility) |
| `mode` | Body | string | No | `"vectors_only"` | `"vectors_only"` compares content vs vector fingerprints and rebuilds stale/missing L0/L1/L2 without rewriting `.abstract.md`/`.overview.md`; `"semantic_and_vectors"` repairs semantic artifacts first, then updates vectors |
| `wait` | Body | boolean | No | `true` | `true` runs synchronously; `false` queues a persistent `admin_reindex` task (`resource_id=uri`) and returns `task_id` |
| `force` | Body | boolean | No | `false` | Skip fingerprint equality and rebuild every available resource/skill file and directory level (completeness checks still apply) |
| `recursive` | Body | boolean | No | `true` | Process descendants (`false` on a resource/skill directory updates only its own L0/L1; namespace reindex requires `true`) |
| `tags` | Body | string[] | No | `null` | Case-preserving `key=value` tags saved on every successfully rebuilt vector record (not transactional; skipped/failed records are untouched; `[]` + `replace` is a no-op) |
| `tag_mode` | Body | string | No | `"replace"` | `"replace"`, `"append"`, or `"clear"` (`clear` ignores supplied tags) |

**Supported scopes & contract rules**:
- **Scopes**: `viking://`, `viking://user`, `viking://user/<user_id>`, `viking://resources`, `viking://resources/...`, `viking://user/<user_id>/memories/...`, `viking://user/<user_id>/skills`, `viking://user/<user_id>/skills/<skill_name>`. Session namespaces (`viking://session/...`, `viking://user/<user_id>/sessions/...`) are rejected directly and skipped during broader user namespace scans (along with privacy, internal settings, and storage-control subtrees). Actor-peer views must pass an explicit visible content target.
- **Completeness & deletion**: Resource/skill reindex shares one persisted-content scan and one lightweight vector-record list per prefix (retries up to 3× on retryable errors or count changes); orphan deletion is allowed only after both sides are read completely. Directly requesting a missing target returns `404 NOT_FOUND`; reindex an existing parent or namespace to clean leftover vectors. Only one reindex may run per URI+owner (`409 CONFLICT`). Non-text resource files without a summary or existing vector fallback count as `unsupported_records`.
- **Memory rules**: Memory uses the original file's L2 (no virtual `#chunk_NNNN` records); reindex cleans orphan records and legacy chunks while preserving real files whose names resemble chunks. Directory L0/L1 requires valid non-empty `.abstract.md`/`.overview.md` (confirmed missing/empty deletes old records; I/O or format errors preserve them and increment `failed_records`). `semantic_and_vectors` on a memory directory cleans orphans then runs the persisted-tree semantic pipeline (does not replay chronological extraction); an exact memory file rebuilds only its own L2 and removes legacy chunks.

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/content/reindex \
  -H "Authorization: Bearer your-admin-key" -H "Content-Type: application/json" \
  -d '{"uri": "viking://resources", "mode": "vectors_only", "wait": false, "force": true, "tags": ["team=search", "env=prod"], "tag_mode": "replace"}'
```

**Response**

Async response (`wait=false`; poll `GET /api/v1/tasks/{task_id}` or list via `GET /api/v1/tasks?task_type=admin_reindex&resource_id=viking://resources`, persisted under `/local/{account_id}/_system/tasks/{user_id}/{task_id}.json`):

```json
{"status": "ok", "result": {"uri": "viking://resources", "mode": "vectors_only", "object_type": "resource", "status": "accepted", "task_id": "task_xxx"}}
```

**Response fields**: `status` (`completed` sync / `accepted` async), `uri`, `object_type` (`resource`, `skill`, `memory`, `user_namespace`, `skill_namespace`, `global_namespace`), `mode`, `scanned_records`, `rebuilt_records`, `deleted_records`, `unsupported_records`, `failed_records`, `duration_ms`, `warnings`, `task_id` (`wait=false` only). Common errors: `400 INVALID_ARGUMENT`/`INVALID_URI`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`, `409 CONFLICT`.

**SDK**: Python `client.reindex(uri, mode="vectors_only", wait=True, recursive=True, force=False, options={"tags": ..., "tag_mode": ...})` · TypeScript `client.reindex(uri, { mode, wait, recursive, force, tags, tagMode })` · Go `client.Reindex(ctx, uri, &openviking.ReindexOptions{Mode, Wait, Recursive, Force, Tags, TagMode})` (with non-`nil` `ReindexOptions`, omitted `Wait` defaults to Go's zero value `false`; pass `nil` for `wait=true`).

## Related Documentation

- [Resources](02-resources.md) · [File System](03-filesystem.md) · [Retrieval](06-retrieval.md) · [Background Tasks](17-tasks.md) · [Privacy Configs](../concepts/13-privacy.md)
