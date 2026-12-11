---
description: HTTP API and SDK reference for reading L0/L1/L2 content, downloading raw bytes, writing and batch-writing files with CAS, and managing directory indexes and tags.
---

# Content API

Read L0/L1/L2 content, download binary files, write or batch-write files with optimistic concurrency control (CAS), ensure directory indexes, and manage retrieval tags. See [HTTP API & SDK Conventions](overview.md) for authentication, client setup, standard response envelopes, and error codes.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/v1/content/abstract?uri={uri}` | Read directory L0 abstract or file stored L2 abstract |
| GET | `/api/v1/content/overview?uri={uri}` | Read directory L1 overview |
| GET | `/api/v1/content/read?uri={uri}` | Read text file content (L0/L1/L2) with optional line slicing and `timestamp_version` |
| GET | `/api/v1/content/download?uri={uri}` | Download raw file bytes (`application/octet-stream`) |
| POST | `/api/v1/content/write` | Write a text file with optional CAS and index refresh |
| POST | `/api/v1/content/batch-write` | Write multiple files under one root with CAS and consolidated index refresh |
| POST | `/api/v1/content/ensure_directory_index` | Seed L0 if absent and ensure existing directory summary levels are indexed |
| POST | `/api/v1/content/set_tags` | Set retrieval tags on one file or directory |
| POST | `/api/v1/content/batch_set_tags` | Set retrieval tags on 1–50 URIs |

## Abstract & Overview

`GET /api/v1/content/abstract?uri={uri}` · `GET /api/v1/content/overview?uri={uri}`

- **`abstract`** (`uri`: required file or directory Viking URI): Directories return `.abstract.md` (L0, excluding the OKF header; default 256-character cap, not tokens). Files return the stored `abstract` from their L2 vector record without reading the body or generating on demand. File URIs never fall back to the parent directory—an unset abstract returns `""`, a missing or unindexed file returns `NOT_FOUND`, and the stored abstract may lag recent edits.
- **`overview`** (`uri`: required directory Viking URI): Returns `.overview.md` (L1, excluding the OKF header).

**HTTP API**

```bash
curl "http://localhost:1933/api/v1/content/abstract?uri=viking://resources/docs/" -H "X-API-Key: your-key"
curl "http://localhost:1933/api/v1/content/overview?uri=viking://resources/docs/" -H "X-API-Key: your-key"
```

**Python SDK**

```python
abstract = client.abstract(uri="viking://resources/docs/")
overview = client.overview(uri="viking://resources/docs/")
```

**TypeScript SDK**

```typescript
const abstract = await client.abstract("viking://resources/docs/");
const overview = await client.overview("viking://resources/docs/");
```

**Go SDK**

```go
abstract, err := client.Abstract(ctx, "viking://resources/docs/")
overview, err := client.Overview(ctx, "viking://resources/docs/")
```

**Response**

Both endpoints return the summary string in `result`:

```json
{"status": "ok", "result": "Documentation for the project API, covering authentication and endpoints."}
```

## Read & Download

`GET /api/v1/content/read?uri={uri}` · `GET /api/v1/content/download?uri={uri}`

| Query Param | Type | Required | Default | Applies To / Description |
|---|---|---|---|---|
| `uri` | string | Yes (`read`); Yes unless signed MCP `?token=` (`download`) | — | File Viking URI; `read` also accepts a 32-char hex vector record `id` (from `stat()`) |
| `offset` | integer | No | `0` | `read` only: starting line number (0-indexed) |
| `limit` | integer | No | `-1` | `read` only: max lines to read (`-1` reads to end) |
| `with_meta` | boolean | No | `false` | `read` only: perform a fresh stat before reading and populate `meta.timestamp_version` (Python: `with_meta`, TS: `withMeta`, Go: `ReadMeta()`) |
| `raw` | boolean | No | `false` | `read` only: skip sanitization, `MEMORY_FIELDS` cleanup, and Live Context tool execution; restores Skill/Session placeholders when `privacy.restore=true` (Python: `client.read_raw(uri)`) |

**Contract Notes**:
- **Directory & Binary Guards (`read`)**: Passing a directory returns `400 INVALID_ARGUMENT` with `details: {"resource": "<uri>", "expected": "file", "actual": "directory"}`. Known binary extensions (images, audio, video, PDF, Office docs, archives, executables)—even with `raw=true`—return `400 INVALID_ARGUMENT` with `details: {"resource": "<uri>", "expected": "text", "actual": "binary"}`; use `GET /api/v1/content/download?uri={uri}` instead. Text formats such as `.svg` and `.ts` remain readable.
- **`with_meta` & `timestamp_version`**: The HTTP envelope always includes `meta` (`null` by default). With `with_meta=true`, `meta.timestamp_version` derives from stored `modTime` in Unix milliseconds (preserved across line slicing and privacy projection; `null` for live MCP output or unavailable versions). S3 keeps second precision and reads do not lock writers—versions are not unique revisions and metadata/body are not an atomic snapshot (combine with `expected_sha256` in `batch_write` for byte identity). Python/TS return `{content, meta}` (`meta["timestamp_version"]` / `meta.timestampVersion`); Go uses `ReadMeta()`.
- **Scopes, Live Context, IDs & Privacy**: Public URIs accept `resources`, `user`, and `agent` scopes (sessions use `viking://user/{user_id}/sessions/...` or `viking://~/sessions/...`; legacy `viking://session/...`, `temp`, `queue` return `INVALID_URI`). A full Live Context read (`raw=false`, `offset=0`, `limit=-1`) appends `## Live Result`; paginated reads skip tool execution. 32-hex `id` lookup resolves via the async vector index (`NOT_FOUND` if unindexed or deleted). See [Security & Privacy](../../concepts/security-and-privacy.md) for `privacy.mode` / `auto_strict` / `privacy.restore`.
- **Download Response**: `GET /api/v1/content/download?uri={uri}` returns HTTP `200` with raw bytes (`Content-Type: application/octet-stream`, `Content-Disposition: attachment; filename*=UTF-8''<filename>`) instead of the standard JSON envelope.

**HTTP API**

```bash
curl "http://localhost:1933/api/v1/content/read?uri=viking://resources/docs/api.md&with_meta=true" -H "X-API-Key: your-key"
curl --get "http://localhost:1933/api/v1/content/download" -H "X-API-Key: your-key" \
  --data-urlencode "uri=viking://resources/images/logo.png" -o logo.png
```

**Python SDK**

```python
doc = client.read(uri="viking://resources/docs/api.md", with_meta=True)
raw_bytes = client.download_bytes("viking://resources/images/logo.png")
```

**TypeScript SDK**

```typescript
const doc = await client.read("viking://resources/docs/api.md", 0, -1, { withMeta: true });
const rawBytes = await client.downloadBytes("viking://resources/images/logo.png");
```

**Go SDK**

```go
content, err := client.Read(ctx, "viking://resources/docs/api.md", 0, -1)
rawBytes, err := client.DownloadBytes(ctx, "viking://resources/images/logo.png")
```

**Response**

```json
{"status": "ok", "result": "# API Documentation\n\nFull content of the file.", "meta": {"timestamp_version": 1796601600123}}
```

## Write File

`POST /api/v1/content/write`

Writes a text file and refreshes related semantic and vector indexes.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `uri` | string | Yes | — | Target file URI |
| `content` | string | Yes | — | UTF-8 text content |
| `mode` | string | No | `"replace"` | `"replace"` overwrites/creates; `"append"` appends/creates; `"create"` aliases `"replace"` |
| `expected_timestamp_version` | integer | No | `null` | Optimistic CAS guard (`>= 0`; `0` valid); verified via fresh backend stat under write lock |
| `wait` | boolean | No | `false` | Wait for file summary/vector refresh (eligible parent refresh still runs asynchronously) |
| `defer_processing` | boolean | No | `false` | Overrides `wait`; saves file (and optional snapshot) without indexing (`"deferred"`; call `reindex()` later) |
| `processing_mode` | string | No | `"semantic_and_vectors"` | `"semantic_and_vectors"` or `"vectors_only"` (removed `regenerate_semantics`/`revectorize` rejected) |
| `use_snapshot` | boolean | No | `false` | Save written file as a snapshot under the content lock |
| `tags` / `tag_mode` | string[] / string | No | `null` / `"replace"` | `k=v` retrieval tags written on first upsert; `"replace"`, `"append"`, or `"clear"` (`clear` ignores `tags`) |
| `acl` / `resolve_conflicts` | object / bool | No | `null` / `false` | Direct ACL on target; `resolve_conflicts=true` marks manual conflict resolution |
| `timeout` / `telemetry` | float / bool | No | `null` / `false` | `timeout` deprecated & ignored; `telemetry` returns operation telemetry |

**Contract Notes**:
- **CAS (`expected_timestamp_version`)**: Mismatch or missing file returns `409 CONFLICT` with `details: {"conflict_type": "timestamp_version_mismatch", "expected_timestamp_version": ..., "actual_timestamp_version": ...}` (`null` if missing/unavailable) before writing content, snapshots, or tasks. Strings, booleans, floats, and negatives are rejected; directory targets fail with `400 INVALID_ARGUMENT` before CAS. CacheFS preserves ms precision in `v2` (during rolling upgrades from `v1` writers, bypass query cache until all writers upgrade).
- **Targets & Extensions**: Parent directories auto-create. New files require a text extension (`.md`, `.txt`, `.json`, `.yaml`, `.yml`, `.toml`, `.py`, `.js`, `.ts`). Installed Skills (including `resources/` and `memories/`) must use the [Skills API](skills.md). Existing `.abstract.md`/`.overview.md` bodies can be edited (body-only preserves OKF metadata; full OKF must match stored metadata; rebuilds directory L0/L1 vectors only), never created via public API.
- **Tasks & Deferral**: Only `wait=false` with `defer_processing=false` creates a persistent task and returns `task_id` (poll `GET /api/v1/tasks/{task_id}`). `defer_processing=true` rejects effective `tags`/`acl` updates and `resolve_conflicts=true`. File-only namespaces (`viking://system/`) report `"skipped"` and do not support `reindex()`. If indexing fails after content commit, saved content remains readable.

**HTTP API**

```bash
curl -X POST "http://localhost:1933/api/v1/content/write" \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources/docs/api.md","content":"# Updated API\n","mode":"replace","expected_timestamp_version":1796601600123,"tags":["team=search"]}'
```

**Python SDK**

```python
res = client.write(uri="viking://resources/docs/api.md", content="# Updated API\n", mode="replace", options={"tags": ["team=search"], "tag_mode": "replace"})
```

**TypeScript SDK**

```typescript
const res = await client.write("viking://resources/docs/api.md", "# Updated API\n", { tags: ["team=search"], tagMode: "replace" });
```

**Go SDK**

```go
res, err := client.Write(ctx, "viking://resources/docs/api.md", "# Updated API\n", &openviking.WriteOptions{Mode: "replace", Tags: []string{"team=search"}, TagMode: "replace"})
```

**Response**

Async default (`wait=false`) includes `task_id`; synchronous (`wait=true`) omits `task_id`:

```json
{
  "status": "ok",
  "result": {"uri": "viking://resources/docs/api.md", "root_uri": "viking://resources/docs", "context_type": "resource", "mode": "replace", "written_bytes": 14, "content_updated": true, "semantic_status": "complete", "vector_status": "complete"}
}
```

## Batch Write

`POST /api/v1/content/batch-write`

Writes multiple files under one existing Resource or Memory directory (`root_uri`) under exact target locks, then refreshes affected semantic and vector indexes once.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `root_uri` | string | Yes | — | Existing Resource or Memory directory containing all targets |
| `operations` | array | Yes | — | Operations to validate and apply (unique canonical file URIs, same context type) |
| `wait` | boolean | No | `true` | Wait for `content_batch_write` task completion (`false` returns `task_id`) |
| `use_snapshot` | boolean | No | `false` | Save successful writes in one snapshot before releasing locks |
| `processing_mode` | string | No | `"semantic_and_vectors"` | Single mode for the whole batch (`"semantic_and_vectors"` or `"vectors_only"`) |
| `defer_processing` | boolean | No | `false` | Complete task directly after content commit without queuing indexing (rejects effective `tags`/`acl` and `resolve_conflicts=true`) |
| `skip_conflicts` | boolean | No | `false` | Skip targets failing CAS/existence/directory guards and return them in `conflicts` while compatible ops proceed |
| `timeout` / `telemetry` | float / bool | No | `null` / `false` | `timeout` deprecated & ignored; `telemetry` returns operation telemetry |

**Operation Object (`operations[]`)**: `uri` (req), exactly one of `content` (UTF-8) or `content_base64` (Resource only), `mode` (`replace`/`append`/`create`/`upsert`, default `replace`), `expected_sha256` (lowercase 64-hex), `expected_timestamp_version` (nonnegative int; combinable with `expected_sha256`), `if_absent` (bool; incompatible with `expected_sha256`, `expected_timestamp_version`, `append`), `resolve_conflicts` (bool; existing Resource Markdown with `replace`/`create`, updates `has_conflict`/`conflict_num`), `tags`, `tag_mode`, `acl` (requires `manage`).

**Contract Notes**:
- Resource targets allow any safe extension; Memory targets require text extensions and UTF-8 `content`. No application-level quotas on count or size.
- All target locks are acquired and every CAS/existence guard is checked before any write occurs; directory targets return `INVALID_ARGUMENT` (or enter `conflicts` when `skip_conflicts=true`). Disjoint files write concurrently; parent refreshes submit once per direct parent asynchronously.
- File-only namespaces report `"skipped"` regardless of `defer_processing`. If content commits but async refresh enqueue fails, re-run with `replace`/`create`/`upsert`—never blindly replay `append`.

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/content/batch-write \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"root_uri":"viking://resources/wiki","operations":[{"uri":"viking://resources/wiki/new.md","content":"# New page\n","mode":"upsert"}],"wait":true}'
```

**Python SDK**

```python
res = client.batch_write(root_uri="viking://resources/wiki", operations=[{"uri": "viking://resources/wiki/new.md", "content": "# New page\n", "mode": "upsert"}], wait=True)
```

**TypeScript SDK**

```typescript
const res = await client.batchWrite("viking://resources/wiki", [{ uri: "viking://resources/wiki/new.md", content: "# New page\n", mode: "upsert" }]);
```

**Go SDK**

```go
body := "# New page\n"
res, err := client.BatchWrite(ctx, "viking://resources/wiki", []openviking.BatchWriteOperation{{URI: "viking://resources/wiki/new.md", Content: &body, Mode: "upsert"}}, nil)
```

**Response**

```json
{
  "status": "ok",
  "result": {"root_uri": "viking://resources/wiki", "created": ["viking://resources/wiki/new.md"], "updated": [], "unchanged": [], "semantic_status": "complete", "vector_status": "complete"}
}
```

## Directory Index & Tags

`POST /api/v1/content/ensure_directory_index` · `POST /api/v1/content/set_tags` · `POST /api/v1/content/batch_set_tags`

| Endpoint | Required Body Fields | Optional Body Fields & Behavior |
|---|---|---|
| `POST /api/v1/content/ensure_directory_index` | `uri` (existing directory), `fallback_abstract` (non-empty) | `wait` (default `true`; `false` queues and returns `task_id`), `telemetry`. Seeds L0 only when both `.abstract.md` and `.overview.md` are absent; indexes missing levels without LLM; single directory only; requires write access. |
| `POST /api/v1/content/set_tags` | `uri` | `tags` (`k=v`; `append` also supports ordered finite-decimal `k+=number`/`k-=number`, missing key = `0`, non-atomic read-modify-write), `mode` (`"replace"`/`"append"`/`"clear"`), `recursive` (default `false`), `telemetry`. Compatibility alias: `POST /api/v1/fs/attrs/set_tags`. |
| `POST /api/v1/content/batch_set_tags` | `uris` (1–50 URIs) | Same `tags`, `mode`, `recursive`, `telemetry`. Returns `{items, failed}`; targets without a semantic record succeed with `tags_updated=false`, while actual errors appear in `failed`. |

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/content/ensure_directory_index -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources/project/","fallback_abstract":"Compiled docs","wait":true}'
curl -X POST http://localhost:1933/api/v1/content/set_tags -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources/project/","tags":["team=search","env=prod"],"mode":"replace","recursive":true}'
curl -X POST http://localhost:1933/api/v1/content/batch_set_tags -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"uris":["viking://resources/project/a.md","viking://resources/project/b.md"],"tags":["used_count+=1"],"mode":"append"}'
```

**Python SDK**

```python
client.ensure_directory_index(uri="viking://resources/project/", fallback_abstract="Compiled docs", wait=True)
client.set_tags(uri="viking://resources/project/", tags=["team=search", "env=prod"], mode="replace", recursive=True)
client.batch_set_tags(["viking://resources/project/a.md", "viking://resources/project/b.md"], ["used_count+=1"], mode="append")
```

**TypeScript SDK**

```typescript
await client.ensureDirectoryIndex("viking://resources/project/", "Compiled docs", { wait: true });
await client.setTags("viking://resources/project/", ["team=search", "env=prod"], { mode: "replace", recursive: true });
await client.batchSetTags(["viking://resources/project/a.md", "viking://resources/project/b.md"], ["used_count+=1"], { mode: "append" });
```

**Go SDK**

```go
_, _ = client.EnsureDirectoryIndex(ctx, "viking://resources/project/", "Compiled docs", nil)
_, _ = client.SetTags(ctx, "viking://resources/project/", []string{"team=search", "env=prod"}, &openviking.SetTagsOptions{Mode: "replace", Recursive: true})
_, _ = client.BatchSetTags(ctx, []string{"viking://resources/project/a.md", "viking://resources/project/b.md"}, []string{"used_count+=1"}, &openviking.SetTagsOptions{Mode: "append"})
```

**Response**

`ensure_directory_index` returns `{"uri", "created_abstract", "indexed_levels", "vector_status"}`; `set_tags` returns:

```json
{
  "status": "ok",
  "result": {"uri": "viking://resources/project/", "updated_uris": ["viking://resources/project/guide.md"], "tags": ["team=search", "env=prod"], "mode": "replace", "success_count": 1, "skipped_count": 0, "failed_count": 0, "tags_updated": true}
}
```

## Related Documentation

- [Resources & Watches API](resources.md) · [HTTP API & SDK Conventions](overview.md) · [Filesystem API](filesystem.md)
- [Retrieval API](retrieval.md) · [System & Tasks API](system-and-ops.md) · [Security & Privacy](../../concepts/security-and-privacy.md)
