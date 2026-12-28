---
description: HTTP API and SDK reference for importing resources, temporary uploads, shared resource operations, reindexing, and scheduled resource watches.
---

# Resources & Watches API

Import external knowledge into OpenViking, stage local uploads, copy/move/delete shared resources, rebuild indexes, and manage scheduled resource watches. See [HTTP API & SDK Conventions](overview.md) for authentication headers, client setup, standard response envelopes, error codes, and async task polling (`GET /api/v1/tasks/{task_id}`).

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/v1/resources` | Import a resource from a remote URL or `temp_file_id` |
| POST | `/api/v1/resources/temp_upload` | Stage a local file upload and return `temp_file_id` |
| POST | `/api/v1/resources/cp` | Copy a shared resource under `viking://resources/` |
| POST | `/api/v1/resources/mv` | Move or rename a shared resource under `viking://resources/` |
| DELETE | `/api/v1/resources?uri={uri}` | Delete a shared resource under `viking://resources/` |
| POST | `/api/v1/content/reindex` | Validate and rebuild semantic artifacts or vector indexes |
| GET | `/api/v1/watches` | List watches (optionally paginated) or look up one by `to_uri` |
| GET | `/api/v1/watches/{task_id}` | Get one watch task by ID |
| PATCH | `/api/v1/watches/{task_id}` | Partially update, pause, or resume a watch by ID |
| PATCH | `/api/v1/watches?to_uri={to_uri}` | Partially update, pause, or resume a watch by target URI |
| DELETE | `/api/v1/watches/{task_id}` | Delete a watch schedule by ID |
| DELETE | `/api/v1/watches?to_uri={to_uri}` | Delete a watch schedule by target URI |
| POST | `/api/v1/watches/{task_id}/trigger` | Schedule an immediate watch refresh by ID |
| POST | `/api/v1/watches/trigger?to_uri={to_uri}` | Schedule an immediate watch refresh by target URI |

## Resource Ingestion

### Import Resource

`POST /api/v1/resources` · Auth: `USER / ADMIN`

Imports a remote URL or staged temporary upload (`temp_file_id`), resolves its canonical target URI, writes parsed content, runs semantic/vector indexing, and optionally registers a recurring Watch. Raw HTTP calls never accept host filesystem paths—stage local files first via [Upload Temporary File](#upload-temporary-file).

Supported sources: Documents (`.pdf`, `.md`, `.html`, `.doc`/`.docx`/`.odt`/`.rtf`, `.txt`, `.epub`), Spreadsheets & Slides (`.xlsx`/`.xls`/`.csv`/`.ods`, `.pptx`/`.ppt`/`.odp`), Code & Git (`*.py`, `git://...`, `https://github.com/{org}/{repo}` + `/raw/...`, `.zip`, honoring `.gitignore`), Media (images/video/audio; optional VLM understanding off by default via `vlm.media.enabled=false`, see [Server Config](../config/server.md)), Feishu/Lark (`doc`/`docx`, `wiki`, `sheets`, `bitable`, `mindnote`/`mindnotes`, `slides`, Drive files/folders), Web Crawl (`https://host/path`), and Whole Website (`sitemap.xml`, `rss.xml`, `atom.xml`, `/feed`, or `args.site=true`, governed by `parsers.webfeed`).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `path` | Body | string | Conditional | — | Remote URL (`http`/`https`/`git`/`tos://`). Exactly one of `path` or `temp_file_id` is required |
| `temp_file_id` | Body | string | Conditional | — | Upload ID from `temp_upload`. Static snapshot; cannot combine with `watch_interval > 0` |
| `to` | Body | string | No | — | Final target URI. Creates if absent, overwrites/refreshes if present (cleaning stale directory files). Mutually exclusive with `parent` |
| `parent` | Body | string | No | — | Parent directory URI to place the imported resource under. Mutually exclusive with `to` |
| `create_parent` | Body | boolean | No | `false` | Automatically create missing parent directories |
| `add_type` | Body | string | No | `null` | Explicit Connector type; requires `path` and exact `to`; forbidden with `parent` or `temp_file_id` |
| `source_name` | Body | string | No | `null` | Display name; defaults to the uploaded file's original filename |
| `reason` | Body | string | No | `""` | Import context. For non-Connector imports, the parser uses `reason` when `instruction` is empty. |
| `instruction` | Body | string | No | `""` | Semantic extraction hint (experimental) |
| `processing_mode` | Body | string | No | `"semantic_and_vectors"` | `"semantic_and_vectors"` generates `.abstract.md`/`.overview.md` and vectors; `"vectors_only"` skips VLM summaries, keeps existing summaries, and updates file vectors only |
| `strict` | Body | boolean | No | `false` | `false` allows partial commits only on a brand-new empty native target (`status="partial"`, `import_complete=false`, `failed_files`); existing-target updates always reject incomplete rounds |
| `wait` | Body | boolean | No | `false` | Wait for this import's semantic/vector work to finish; unsupported for Connector imports |
| `timeout` | Body | float | No | `null` | Deprecated; accepted and ignored. Configure timeouts on the HTTP client |
| `ignore_dirs` | Body | string | No | `null` | Comma-separated directory names to ignore |
| `include` | Body | string | No | `null` | Glob pattern for files to include |
| `exclude` | Body | string | No | `null` | Glob pattern for files to exclude |
| `directly_upload_media` | Body | boolean | No | `true` | Upload media files directly |
| `preserve_structure` | Body | boolean | No | `null` | Preserve source directory structure |
| `as_item` | Body | boolean | No | `false` | Import into a directory as an [Item](retrieval.md) or reuse an existing Item root (commercial VikingDB only) |
| `item_attrs` | Body | object | No | — | String map attached to the Item root; requires `as_item=true` |
| `tags` | Body | string[] | No | `null` | Explicit `k=v` retrieval tags written with generated vector records |
| `tag_mode` | Body | string | No | `"replace"` | `"replace"`, `"append"`, or `"clear"` (`clear` ignores `tags`; empty `tags` + `replace` is a no-op) |
| `acl` | Body | object | No | `null` | Direct ACL on the final import root; requires `manage` permission. See [ACL API](acl.md) |
| `watch_interval` | Body | float | No | `0` | Refresh cadence in minutes. `> 0` creates a Watch (binds to `to` or resolved `root_uri`); `<= 0` pauses a single accessible native Watch on explicit `to` (`409` if ambiguous) and leaves Connector Watches untouched |
| `is_active` | Body | boolean | No | `true` | Initial Watch state. `false` requires `watch_interval > 0` and either `to` or `parent` (Connector requires exact `to`); runs the initial import once, then stays paused |
| `args` | Body | object | No | `{}` | Source-specific parser/accessor options (see table below); core request fields are forbidden inside `args` |
| `telemetry` | Body | boolean/object | No | `false` | Return operation telemetry |

With `as_item=true`, importing a single uploaded or HTTP-downloaded file into an Item directory also retains its unredacted original bytes. `source_name` does not rename the original. [Item search](retrieval.md) returns its registered URI in `item_extra_info.bucket_uri` without checking download permission. Downloading a shared original requires read access to its Item directory. To restrict the original, restrict that directory; chapter ACLs apply only to the parsed content. Ordinary imports do not create this copy. In `api_key` mode, a `ROOT` key cannot download Item originals, private or shared; use a tenant identity with read access.

You can set an ACL on first import. When replacing an existing Item's original, change its ACL in a separate request: restrict access before the upload, or grant new readers access after the upload succeeds. A Watch on an HTTP file updates the original on refresh even when the parsed text is unchanged. Recursively deleting an Item or its parent removes only the registered originals in that semantic subtree; other bucket files are preserved.

Moving or renaming an Item between resource directories (including moving its parent) preserves its `item_uuid` and original filename. The original moves with the directory, and `item_extra_info.bucket_uri` points to its new location. The caller must be able to read each original's Item directory. An Item with a retained original cannot move outside a resource directory. If the destination original path is occupied, the move returns `409` rather than overwriting the file.

If a move would overwrite the root record of a destination Item with a registered original (even when the source is an ordinary directory), or merge a source Item with an original into another Item root, it returns `409` before writing. To replace that Item, run `ov rm -r <destination Item URI> --wait` first, then retry the move. This removes the semantic directory named in the error and its registered originals; do not delete the bucket file manually.

**Source-specific `args`**

| Source | Supported Keys |
|---|---|
| General | `parse_mode`: `"default"`, `"no_split"` (one unsplit Markdown file per doc; single visible file without `to` skips wrapper dir; directory files use native parsers), or `"none"` (string value, not `null` — directly imports a completed Understanding result ZIP URL or `temp_file_id` without re-parsing, continuing standard semantic/vector/ACL/tags pipeline; incompatible with `site=true`, crawl options, `parser_backend`, and connectors; max 1 GiB extracted & 1,024 entries; forbids `.abstract.md`/`.overview.md`/`.relations.json`/`.artifact_manifest.json`/`.source.json`/control files, ignores & regenerates `.image_mappings.json`, rejects invalid names like `..zip`, infers format from filename or `args.resource_name`, default PDF) |
| Git (HTTPS) | `branch`, `commit`, `auth_config`: `{"username": "oauth2", "token": "..."}` (TLS only; stored in private watch state when `watch_interval > 0` and omitted from API responses; rejects plaintext HTTP and auth redirects) |
| Private TOS / Connector | Snapshot URL: exactly one of `tos_signature` (`X-Tos-Signature`) or `tos_access` (`X-Tos-Access`, never persisted). TOS Connector (`tos://` never falls back to built-in accessors): `tos_prefix` and `exclude` |
| Web Crawl | `depth` (`> 0` enables same-host BFS via trafilatura), `max_pages`, `include_paths` / `exclude_paths` (path-prefix match, e.g. `"/docs/"`), `allow_external_links`, `skip_download_links` (default `true`) |
| Whole Website | `site` (`true`/`false`), plus `webfeed` overrides such as `max_pages` |
| Feishu / Lark | `feishu_access_token` (user token), `feishu_refresh_token` (user-token watch; optionally paired with `feishu_app_id` + `feishu_app_secret`, else refreshed via matching server `FEISHU_APP_ID`/`FEISHU_APP_SECRET` or `ov.conf` `feishu.*`), `feishu_app_id` (request-scoped app import; requires host Client Assertion provider), `lark_file: {"tenant_access_token": "..."}` (one-time single doc; mutually exclusive with user token), `feishu_preflight` (boolean, default `false`; enables remote preflight without retries), `feishu_recursive` (Wiki children), `feishu_expand_mentions` (boolean, default `false`; requires the internal Feishu parser for single documents, folders, and recursive Wiki imports; Understanding rejects this option when enabled; resolves Docx user mentions to name and email, falling back to the original `@open_id` when fields/permissions are unavailable), `feishu_max_download_bytes` (default 1 GiB/import) |

**Contract rules**:
- **Target scopes**: Accepts `viking://resources/...`, home alias `viking://~/resources/...`, `viking://user/{user_id}/resources/...`, and `viking://user/{user_id}/peers/{peer_id}/resources/...` (`user_id`/`peer_id` must be safe single segments without `/`, `.`, `..`, `:`, `+`; uid-less `viking://user/resources/...` is rejected). Omitting both `to` and `parent` falls back to user/server `add_targets.resource_uri`. Write access is checked before enqueue; unreadable collisions auto-suffix `_1`, `_2`.
- **Feishu & credentials**: Mindnote requires `mindnote:node:read` (and `docs:document.media:download` for images; missing media scope preserves text and original image links); Slides export to PPTX (120s timeout); custom domains require `feishu.oauth_base_url`. Watch credentials are stored server-side in private watch state (encrypted at rest only when VikingFS file encryption is enabled). For direct plain-text edits, use [Content API](content.md).
- **Partial first imports**: Under `strict=false`, only a genuinely empty, newly reserved native target commits partial results; zero successful files, root/auth failures, or existing-target update failures reject the round. Nested ZIP failures report archive-qualified paths (`bundle.zip/path/to/file`).

- **Feishu flow control and retries**: Preflight is disabled by default; background tasks report remote permission and content errors. Background imports share a process-local FIFO concurrency AIMD window (ceiling configured via cluster `feishu.max_concurrent`, default `4`) and cooldown per Feishu domain and credential identity (App ID, explicit tenant token, or user token). Only GET throttling (HTTP 429, `99991400`, download `1061045`) and transient errors are retried (at most three backoff retries for non-throttling transient errors) within a 60-second admission/retry budget per API call, honoring `Retry-After` / `X-OGW-RateLimit-Reset` headers; non-GET writes are never replayed. `wait=true` waits for background retries. Understanding jobs may still be created during submission; Feishu calls inside that remote service are outside this window.

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{
    "path": "https://example.com/guide.md",
    "to": "viking://resources/guide.md",
    "reason": "User guide",
    "tags": ["team=search", "env=prod"],
    "args": {"parse_mode": "no_split"}
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "status": "success",
    "root_uri": "viking://resources/guide.md",
    "task_id": "7f02e980-8df9-4f27-a570-4d8428cbed8a"
  }
}
```

**Response fields**: `status` (`"success"` for native imports, `"accepted"` for Connector imports, `"partial"` with `import_complete: false` and `failed_files` on incomplete first native imports), `root_uri` (omitted from the submission response when the target is resolved in the background), `task_id`. For Feishu imports without a Watch, with preflight disabled, no `to`, and an unknown source name, the target is resolved after reading the source; this also applies to imports that do not use Understanding. Read the final `root_uri` from the completed task result. Neither `"success"` nor `"accepted"` with `wait=false` implies completion—poll `GET /api/v1/tasks/{task_id}` (see [System & Tasks API](system-and-ops.md)) until `completed`, handling `failed` and `cancelled` (Git imports expose stages `queued`, `fetching`, `parsing`, `finalizing`, `processing_queue`). Common errors: `400 INVALID_ARGUMENT`/`INVALID_URI`, `403 PERMISSION_DENIED`, `409 CONFLICT`.

**SDK**: Python `client.add_resource(path, to=..., parent=..., wait=..., options=...)` · TypeScript `client.addResource(source, options)` · Go `client.AddResource(ctx, path, opts)` (SDKs automatically upload local files and directories).

---

### Upload Temporary File

`POST /api/v1/resources/temp_upload` · Auth: `USER / ADMIN` (or single-use signed MCP upload token)

Uploads a local file (`multipart/form-data`) to temporary storage and returns a `temp_file_id` for `POST /api/v1/resources`, [Skills API](skills.md), or [OVPack API](ovpack.md). When authenticated via a signed MCP upload token without an API key, the server finishes the bound resource or skill ingestion in-request.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `file` | Body | UploadFile | Yes | — | Local file (`multipart/form-data`; pack local directories as `.zip` for raw HTTP) |
| `upload_mode` | Body | string | No | `"local"` | `"local"` (single-node) or `"shared"` (distributed storage returning `shared_<upload_id>`, reusable by the owning user within `server.temp_upload.ttl_seconds`, default 2d; stored under the user temp bucket and cleaned by day buckets) |
| `telemetry` | Body | boolean | No | `false` | Return operation telemetry |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/resources/temp_upload \
  -H "Authorization: Bearer your-key" \
  -F "file=@./documents/guide.md" \
  -F "upload_mode=shared"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "temp_file_id": "shared_7f3c1b8d4f2e4b1bb0f6e8b2d9a4c123"
  }
}
```

**Response fields**: `temp_file_id` (`upload_<id>.<ext>` in `local` mode, `shared_<YYYYMMDD>-<uuid>` in `shared` mode; pass to `POST /api/v1/resources`). Shared uploads live under `viking://buckets/temp/{user_id}/{YYYY}/{MM}/{DD}/up-{uuid}/`. In `api_key` mode this tenant endpoint requires a user/admin API key — a ROOT key returns `403` before parsing the upload body (`dev` mode still allows ROOT; ROOT full restore must upload via `POST /api/v1/admin/full-restore/upload`, see [OVPack API](ovpack.md)). Common errors: `400 INVALID_ARGUMENT`, `401 UNAUTHENTICATED`, `403 PERMISSION_DENIED`, `413` (exceeds size limit).

**SDK**: Called automatically for local paths by Python (`upload.mode = "shared"` in `ovcli.conf`), TypeScript, and Go (`Config{UploadMode: "shared"}`).

## Shared Resource Operations

These endpoints scope [Filesystem API](filesystem.md) copy, move, and delete strictly to children of `viking://resources/`. The shared root itself, other namespaces, and `.` / `..` segments are rejected; authentication and filesystem ACLs apply.

### Copy Shared Resource

`POST /api/v1/resources/cp` · Auth: `USER / ADMIN`

Copies a shared file or directory under `viking://resources/` together with its vector records.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `from_uri` | Body | string | Yes | — | Source shared resource URI under `viking://resources/` |
| `to_uri` | Body | string | Yes | — | Destination shared resource URI under `viking://resources/` |
| `recursive` | Body | boolean | No | `false` | Must be `true` when copying a directory |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/resources/cp \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{
    "from_uri": "viking://resources/guide.md",
    "to_uri": "viking://resources/guide-copy.md",
    "recursive": false
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "from": "viking://resources/guide.md",
    "to": "viking://resources/guide-copy.md",
    "recursive": false
  }
}
```

**Response fields**: `from`, `to` (canonical URIs), `recursive`. Common errors: `400 INVALID_ARGUMENT` (outside `viking://resources/` or directory without `recursive=true`), `403 PERMISSION_DENIED`, `404 NOT_FOUND`, `409 CONFLICT`.

**SDK**: HTTP only (for general filesystem copy, see [Filesystem API](filesystem.md)).

---

### Move Shared Resource

`POST /api/v1/resources/mv` · Auth: `USER / ADMIN`

Moves or renames a shared file or directory within `viking://resources/`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `from_uri` | Body | string | Yes | — | Source shared resource URI under `viking://resources/` |
| `to_uri` | Body | string | Yes | — | Destination shared resource URI under `viking://resources/` |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/resources/mv \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{
    "from_uri": "viking://resources/guide-copy.md",
    "to_uri": "viking://resources/guide-renamed.md"
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "from": "viking://resources/guide-copy.md",
    "to": "viking://resources/guide-renamed.md"
  }
}
```

**Response fields**: `from`, `to` (canonical URIs). Common errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`, `409 CONFLICT`.

**SDK**: HTTP only (for general filesystem move, see [Filesystem API](filesystem.md)).

---

### Delete Shared Resource

`DELETE /api/v1/resources?uri={uri}` · Auth: `USER / ADMIN` (requires `MANAGE` ACL)

Deletes a child under `viking://resources/`, removes associated vectors, refreshes parent summaries, and synchronizes affected watches. Existing memories and their `resource_refs` are preserved.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Query | string | Yes | — | Shared resource URI under `viking://resources/` (the shared root itself is rejected) |
| `recursive` | Query | boolean | No | `false` | Delete a directory recursively |
| `wait` | Query | boolean | No | `true` | Wait for the deletion task to complete; set `false` for async `task_id` |

**Request**

```bash
curl -X DELETE "http://localhost:1933/api/v1/resources?uri=viking://resources/guide-renamed.md&recursive=false&wait=true" \
  -H "Authorization: Bearer your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/guide-renamed.md",
    "estimated_deleted_count": 1,
    "semantic_status": "complete"
  }
}
```

**Response fields**: `uri` (deleted canonical URI), plus optional `estimated_deleted_count`, `semantic_root_uri`, `semantic_status`, `queue_status`, and `task_id` when `wait=false` (poll `GET /api/v1/tasks/{task_id}`). Common errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`, `409 CONFLICT`.

**SDK**: HTTP only (for general filesystem deletion, see [Filesystem API](filesystem.md)).

## Index Maintenance

### Reindex Content

`POST /api/v1/content/reindex` · Auth: `USER / ADMIN` (`api_key` mode: `viking://resources/...` requires `ADMIN`; `USER` may reindex only own `viking://user/<user_id>/...` or `viking://~/...`; `ROOT` cannot access tenant data APIs)

Validates and repairs semantic artifacts and/or vector records for existing `viking://` content without importing new files. Unknown request body fields are ignored.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Body | string | Yes | — | Target Viking URI (path variables resolved). Supported: `viking://`, `viking://user`, `viking://user/<user_id>`, `viking://resources/...`, `viking://user/<user_id>/memories/...`, `viking://user/<user_id>/skills/...` (sessions rejected/skipped) |
| `mode` | Body | string | No | `"vectors_only"` | `"vectors_only"` repairs missing/stale L0/L1/L2 vectors by fingerprint without rewriting summaries; `"semantic_and_vectors"` refreshes `.abstract.md`/`.overview.md` and vectors |
| `wait` | Body | boolean | No | `true` | Wait for completion; set `false` to run asynchronously (`task_type="admin_reindex"`) |
| `force` | Body | boolean | No | `false` | Bypass fingerprint equality and rebuild all in-scope resource/skill files and directory levels |
| `recursive` | Body | boolean | No | `true` | Process descendants (`false` rebuilds only a resource/skill directory's own L0/L1; namespace reindex requires `true`) |
| `tags` | Body | string[] | No | `null` | Retrieval tags written on rebuilt records; omitted or `[]` + `replace` preserves existing tags |
| `tag_mode` | Body | string | No | `"replace"` | `"replace"`, `"append"`, or `"clear"` (`clear` removes existing tags and ignores `tags`) |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/content/reindex \
  -H "Authorization: Bearer your-admin-key" \
  -H "Content-Type: application/json" \
  -d '{
    "uri": "viking://resources",
    "mode": "vectors_only",
    "wait": false,
    "force": true,
    "tags": ["team=search", "env=prod"],
    "tag_mode": "replace"
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources",
    "mode": "vectors_only",
    "object_type": "resource",
    "status": "accepted",
    "task_id": "tsk_01j9x"
  }
}
```

**Response fields**: With `wait=false`, returns `status: "accepted"` and `task_id` (`task_type="admin_reindex"`; poll `GET /api/v1/tasks/{task_id}` or list via `GET /api/v1/tasks?task_type=admin_reindex&resource_id=viking://resources`). With `wait=true`, returns `status: "completed"`, `uri`, `object_type`, `mode`, `scanned_records`, `rebuilt_records`, `deleted_records`, `unsupported_records` (non-text files lacking a summary or fallback vector), `failed_records`, `duration_ms`, and `warnings`. Orphan vectors are deleted only after complete reads on both sides (≤ 3 retries); memory reindex uses file L2 and cleans legacy `#chunk_NNNN` records; subtree tag updates are non-transactional. Common errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND` (missing direct target—reindex an existing parent scope to clean leftovers), `409 CONFLICT` (concurrent reindex for the same URI and owner).

**SDK**: Python `client.reindex(uri, mode=..., wait=..., recursive=..., force=..., options=...)` · TypeScript `client.reindex(uri, options)` · Go `client.Reindex(ctx, uri, opts)` (a non-nil `ReindexOptions` defaults `Wait` to Go's zero value `false`; pass `nil` for `wait=true`).

## Resource Watches

Manage recurring sync schedules created via `POST /api/v1/resources` (`watch_interval > 0`):
- **Ownership**: Only one native Watch may own a resolved target per account, even while paused (duplicates return `409 CONFLICT`). Connector Watches may share targets and do not block `mkdir`/`rm`/`mv`/`cp`; running native Watches retain occupancy protection until the active run settles.
- **Dual-key addressing**: Every single-watch endpoint accepts `{task_id}` (optional `?to_uri=` cross-check; mismatch returns `400`) or `?to_uri={to_uri}` (`409 CONFLICT` if multiple accessible Watches share that target). Missing or unauthorized tasks return `404`.
- **Lifecycle**: Re-importing never updates or resumes an existing Watch. Pausing (`is_active: false`) keeps `watch_interval` intact and still allows manual `trigger`. Deleting a Watch removes only its schedule, not imported content. Manage watches via REST `/api/v1/watches` or `ov task watch` (`add_resource` via MCP still creates a Watch when `watch_interval > 0`).

### List or Lookup Watches

`GET /api/v1/watches` · Auth: `USER / ADMIN`

Lists visible watch tasks (optionally cursor-paginated newest-first) or looks up a single watch by `to_uri`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `active_only` | Query | boolean | No | `false` | Return only watches with `is_active=true` (keep consistent across pages; filters `to_uri` lookup too) |
| `to_uri` | Query | string | No | — | Return the single matching watch object directly in `result` (`400` if combined with `limit`/`cursor`; `409` if multiple match) |
| `limit` | Query | integer | No | — | Page size `1–200`; enables keyset pagination (`created_at DESC, task_id DESC`) |
| `cursor` | Query | string | No | — | Opaque `next_cursor` from previous page (defaults page size to `100` if `limit` omitted; `400` if invalid) |

**Request**

```bash
curl "http://localhost:1933/api/v1/watches?active_only=true&limit=100" \
  -H "Authorization: Bearer your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "tasks": [
      {
        "task_id": "7f02e980-8df9-4f27-a570-4d8428cbed8a",
        "path": "https://example.com/guide.md",
        "source_type": "url",
        "to_uri": "viking://resources/guide.md",
        "parent_uri": "viking://resources",
        "reason": "keep documentation current",
        "instruction": "",
        "watch_interval": 30,
        "build_index": true,
        "summarize": false,
        "processing_mode": "semantic_and_vectors",
        "processor_kwargs": {},
        "created_at": "2026-07-24T10:00:00",
        "last_execution_time": null,
        "last_task_id": null,
        "last_status": null,
        "last_error": null,
        "next_execution_time": "2026-07-24T10:30:00",
        "is_active": true,
        "account_id": "default",
        "user_id": "default",
        "original_role": "user"
      }
    ],
    "total": 1,
    "has_more": false,
    "next_cursor": null
  }
}
```

**Response fields**: Unpaged list returns `{tasks, total}`; paginated list adds `has_more` and `next_cursor`; `?to_uri=` returns one task object directly. `source_type` reports explicit Connector `add_type` or native `feishu`/`git`/`url`/`local` (`null` if legacy). `last_status` is `completed`/`failed`/`cancelled`; `last_error` is credential-redacted (≤ 500 chars). Common errors: `400 INVALID_ARGUMENT`, `404 NOT_FOUND`, `409 CONFLICT`.

**SDK**: Python `client.list_watches(active_only=..., to_uri=...)` · TypeScript `client.listWatches(options)` · Go `client.ListWatches(ctx, opts)`

---

### Get Watch by ID

`GET /api/v1/watches/{task_id}` · Auth: `USER / ADMIN`

Returns a single watch task by ID, with optional `to_uri` cross-validation.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `task_id` | Path | string | Yes | — | Watch task ID |
| `to_uri` | Query | string | No | — | Optional cross-check; must equal the task's `to_uri` or returns `400 INVALID_ARGUMENT` |

**Request**

```bash
curl "http://localhost:1933/api/v1/watches/7f02e980-8df9-4f27-a570-4d8428cbed8a" \
  -H "Authorization: Bearer your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "task_id": "7f02e980-8df9-4f27-a570-4d8428cbed8a",
    "path": "https://example.com/guide.md",
    "source_type": "url",
    "to_uri": "viking://resources/guide.md",
    "watch_interval": 30,
    "is_active": true,
    "last_execution_time": "2026-07-24T10:30:05",
    "last_task_id": "tsk_01j9y",
    "last_status": "completed",
    "last_error": null,
    "next_execution_time": "2026-07-24T11:00:05"
  }
}
```

**Response fields**: Returns the watch task object directly in `result` (same fields as [List or Lookup Watches](#list-or-lookup-watches)). Common errors: `400 INVALID_ARGUMENT` (mismatched `to_uri`), `404 NOT_FOUND`.

**SDK**: Python `client.get_watch(task_id, to_uri=...)` · TypeScript `client.getWatch(taskId, toUri)` · Go `client.GetWatch(ctx, taskID, toURI)`

---

### Update Watch by ID

`PATCH /api/v1/watches/{task_id}` · Auth: `USER / ADMIN`

Partially updates a watch task identified by `task_id`. Omitted fields keep their current values; unknown fields are rejected with `400 INVALID_ARGUMENT`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `task_id` | Path | string | Yes | — | Watch task ID |
| `to_uri` | Query | string | No | — | Optional cross-check; must match the task's `to_uri` |
| `watch_interval` | Body | float | No | — | New cadence in minutes (`> 0`; use `is_active: false` to pause without losing cadence) |
| `is_active` | Body | boolean | No | — | Pause (`false`) or resume (`true`) without altering `watch_interval` |
| `reason` | Body | string | No | — | Updated stored reason |
| `instruction` | Body | string | No | — | Updated semantic processing instruction |
| `credential_state` | Body | object | No | — | Control-plane-only Connector auth notification (`account_id`, `resource_id`, `user_id`, `ov_user_id`, `ov_account_id`, `type`, `platform`, positive int `version`, boolean `authorized`); cannot combine with the fields above |

**Request**

```bash
curl -X PATCH "http://localhost:1933/api/v1/watches/7f02e980-8df9-4f27-a570-4d8428cbed8a" \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{"is_active": false}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "task_id": "7f02e980-8df9-4f27-a570-4d8428cbed8a",
    "to_uri": "viking://resources/guide.md",
    "watch_interval": 30,
    "is_active": false,
    "next_execution_time": "2026-07-24T11:00:05"
  }
}
```

**Response fields**: Returns the updated watch task object in `result`. Edits made while a run is already reserved apply to the next run. Common errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.update_watch(task_id=..., watch_interval=..., is_active=..., reason=..., instruction=...)` · TypeScript `client.updateWatch({ taskId }, changes)` · Go `client.UpdateWatch(ctx, UpdateWatchOptions{TaskID: ..., ...})`

---

### Update Watch by URI

`PATCH /api/v1/watches?to_uri={to_uri}` · Auth: `USER / ADMIN`

Partially updates the unique accessible watch task bound to `to_uri`. Rejects with `409 CONFLICT` when multiple accessible watches share that target (use [Update Watch by ID](#update-watch-by-id) instead).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `to_uri` | Query | string | Yes | — | Target Viking URI of the watch task |
| `watch_interval` | Body | float | No | — | New cadence in minutes (`> 0`) |
| `is_active` | Body | boolean | No | — | Pause (`false`) or resume (`true`) without altering `watch_interval` |
| `reason` | Body | string | No | — | Updated stored reason |
| `instruction` | Body | string | No | — | Updated semantic processing instruction |
| `credential_state` | Body | object | No | — | Control-plane-only Connector auth notification; cannot combine with the fields above |

**Request**

```bash
curl -X PATCH "http://localhost:1933/api/v1/watches?to_uri=viking://resources/guide.md" \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{"watch_interval": 60, "is_active": true}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "task_id": "7f02e980-8df9-4f27-a570-4d8428cbed8a",
    "to_uri": "viking://resources/guide.md",
    "watch_interval": 60,
    "is_active": true,
    "next_execution_time": "2026-07-24T11:30:05"
  }
}
```

**Response fields**: Returns the updated watch task object in `result`. Common errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`, `409 CONFLICT`.

**SDK**: Python `client.update_watch(to_uri=..., watch_interval=..., is_active=..., reason=..., instruction=...)` · TypeScript `client.updateWatch({ toUri }, changes)` · Go `client.UpdateWatch(ctx, UpdateWatchOptions{ToURI: ..., ...})`

---

### Delete Watch by ID

`DELETE /api/v1/watches/{task_id}` · Auth: `USER / ADMIN`

Deletes a watch schedule by ID without removing any imported content.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `task_id` | Path | string | Yes | — | Watch task ID |
| `to_uri` | Query | string | No | — | Optional cross-check; must match the task's `to_uri` |

**Request**

```bash
curl -X DELETE "http://localhost:1933/api/v1/watches/7f02e980-8df9-4f27-a570-4d8428cbed8a" \
  -H "Authorization: Bearer your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "task_id": "7f02e980-8df9-4f27-a570-4d8428cbed8a",
    "to_uri": "viking://resources/guide.md",
    "deleted": true
  }
}
```

**Response fields**: `task_id`, `to_uri`, `deleted` (`true`). Common errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.delete_watch(task_id=...)` · TypeScript `client.deleteWatch({ taskId })` · Go `client.DeleteWatch(ctx, WatchRef{TaskID: ...})`

---

### Delete Watch by URI

`DELETE /api/v1/watches?to_uri={to_uri}` · Auth: `USER / ADMIN`

Deletes the unique accessible watch schedule bound to `to_uri` without removing imported content. Returns `409 CONFLICT` if multiple accessible watches share that target.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `to_uri` | Query | string | Yes | — | Target Viking URI of the watch task |

**Request**

```bash
curl -X DELETE "http://localhost:1933/api/v1/watches?to_uri=viking://resources/guide.md" \
  -H "Authorization: Bearer your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "task_id": "7f02e980-8df9-4f27-a570-4d8428cbed8a",
    "to_uri": "viking://resources/guide.md",
    "deleted": true
  }
}
```

**Response fields**: `task_id`, `to_uri`, `deleted` (`true`). Common errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`, `409 CONFLICT`.

**SDK**: Python `client.delete_watch(to_uri=...)` · TypeScript `client.deleteWatch({ toUri })` · Go `client.DeleteWatch(ctx, WatchRef{ToURI: ...})`

---

### Trigger Watch by ID

`POST /api/v1/watches/{task_id}/trigger` · Auth: `USER / ADMIN`

Submits or reuses an immediate background refresh for the watch identified by `task_id`. Allowed even while the watch is paused.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `task_id` | Path | string | Yes | — | Watch task ID |
| `to_uri` | Query | string | No | — | Optional cross-check; must match the task's `to_uri` |

**Request**

```bash
curl -X POST "http://localhost:1933/api/v1/watches/7f02e980-8df9-4f27-a570-4d8428cbed8a/trigger" \
  -H "Authorization: Bearer your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "task_id": "7f02e980-8df9-4f27-a570-4d8428cbed8a",
    "to_uri": "viking://resources/guide.md",
    "scheduled": true
  }
}
```

**Response fields**: `task_id`, `to_uri`, `scheduled` (`true` confirms submission/reuse, not completion). Poll `GET /api/v1/watches/{task_id}` until `last_execution_time` updates, then inspect `last_status`, `last_task_id`, and `last_error`. Common errors: `400 INVALID_ARGUMENT`, `404 NOT_FOUND`.

**SDK**: Python `client.trigger_watch(task_id=...)` · TypeScript `client.triggerWatch({ taskId })` · Go `client.TriggerWatch(ctx, WatchRef{TaskID: ...})`

---

### Trigger Watch by URI

`POST /api/v1/watches/trigger?to_uri={to_uri}` · Auth: `USER / ADMIN`

Submits or reuses an immediate background refresh for the unique accessible watch bound to `to_uri`. Returns `409 CONFLICT` if multiple accessible watches share that target.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `to_uri` | Query | string | Yes | — | Target Viking URI of the watch task |

**Request**

```bash
curl -X POST "http://localhost:1933/api/v1/watches/trigger?to_uri=viking://resources/guide.md" \
  -H "Authorization: Bearer your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "task_id": "7f02e980-8df9-4f27-a570-4d8428cbed8a",
    "to_uri": "viking://resources/guide.md",
    "scheduled": true
  }
}
```

**Response fields**: `task_id`, `to_uri`, `scheduled` (`true` confirms submission/reuse, not completion). Poll `GET /api/v1/watches/{task_id}` until `last_execution_time` updates, then inspect `last_status`, `last_task_id`, and `last_error`. Common errors: `400 INVALID_ARGUMENT`, `404 NOT_FOUND`, `409 CONFLICT`.

**SDK**: Python `client.trigger_watch(to_uri=...)` · TypeScript `client.triggerWatch({ toUri })` · Go `client.TriggerWatch(ctx, WatchRef{ToURI: ...})`

## Related Documentation

- [Content API](content.md) · [HTTP API & SDK Conventions](overview.md) · [System & Tasks API](system-and-ops.md)
- [Filesystem API](filesystem.md) · [ACL API](acl.md) · [Resource Organization Guide](../../features/resources.md)
