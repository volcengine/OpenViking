# Resource Management

Import external knowledge into OpenViking, stage local temporary uploads, and copy, move, or delete shared resources under `viking://resources/`. See [SDK, HTTP and CLI conventions](01-overview.md) for auth headers, response envelopes, error codes, and async task polling; [data organization guide](../guides/23-data-organize.md) for directory layout; [Watches](15-watches.md) for watch management; and [OVPack](14-ovpack.md) for package import/export.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/v1/resources` | Import a resource from a remote URL or `temp_file_id` |
| POST | `/api/v1/resources/temp_upload` | Stage a local file upload and return `temp_file_id` |
| POST | `/api/v1/resources/cp` | Copy a shared resource under `viking://resources/` |
| POST | `/api/v1/resources/mv` | Move or rename a shared resource under `viking://resources/` |
| DELETE | `/api/v1/resources?uri={uri}` | Delete a shared resource under `viking://resources/` |

## Resource Types

| Category | Sources / Extensions | Notes |
|---|---|---|
| Documents | `.pdf` (local / MinerU), `.md`/`.markdown`/`.mdown`/`.mkd`, `.html`/`.htm`, `.doc`/`.docx`/`.docm`/`.odt`/`.rtf`, `.txt`/`.text`, `.epub` | Converts documents (text, headings, tables, embedded images via `anydoc` for Office/EPUB) to structured Markdown |
| Spreadsheets & Slides | `.xlsx`/`.xls`/`.xlsm`/`.xlsb`/`.ods`/`.csv`, `.pptx`/`.ppt`/`.pptm`/`.pps`/`.ppsx`/`.ppsm`/`.pot`/`.odp` | Extracts worksheets as Markdown tables and slides/images as Markdown via `anydoc` |
| Code & Git | `*.py`/`*.js`/Go/Rust/Java/…, `git://…`, `https://github.com/{org}/{repo}` (+ GitLab/Bitbucket and `/raw/{branch}/{path}`), local dir / `.zip` | Honors root and nested `.gitignore`; auto-filters `.git`, `node_modules`, etc. |
| Media | Images (`.jpg`/`.png`/`.gif`…), Video (`.mp4`/`.avi`/`.mov`…), Audio (`.mp3`/`.wav`/`.m4a`…) | Validates and stores original files; optional VLM understanding runs during semantic processing and is disabled by default (`vlm.media.enabled=false`, not built-in Whisper/keyframe extraction; see [Server Configuration](../configuration/01-server.md)) |
| Feishu / Lark | `doc`/`docx`, `wiki`, `sheets`, `bitable`, `mindnote`/`mindnotes`, `slides`, Drive files & directories | Wiki imports entry doc only unless `args.feishu_recursive=true`; defaults to server `FEISHU_APP_ID`/`FEISHU_APP_SECRET`; Mindnote requires `mindnote:node:read` |
| Web Pages (Crawler) | `https://host/path` | Entry page only by default; `args.depth > 0` crawls same-host links BFS up to `args.max_pages` (extracted via `trafilatura`). Skips download links by default (`skip_download_links=true`) to avoid sidecar files like `llms.txt`; `include_paths`/`exclude_paths` match by **path prefix** |
| Whole Website | `sitemap.xml`, `sitemap-index.xml`, `rss.xml`, `atom.xml`, `/feed`, or bare URL + `args.site=true` | Bounded, non-recursive ingestion into `viking://resources/<host>` governed by `parsers.webfeed` (`max_pages`, `max_concurrency`, `politeness_delay`, `same_host_only`, `respect_robots=true`, `max_depth`). Supports `watch_interval` to sync added/removed pages |

Sitemap/feed URLs and `args.site=true` route to whole-website ingestion; Git hosting URLs route to Code. Adding a single homepage without `args.site` never auto-crawls (may return a one-line hint).

## Pipeline & Watch Rules

- **Processing stages**: `Source -> Parse -> TreeBuilder -> Persistence (AGFS, lifecycle lock) -> Semantic Processing (L0/L1 + Vector via SemanticQueue)`.
- **Routing & waiting**: Eligible requests route to a Connector outside the standard pipeline (requires exact `to`, no `wait=true`; `tos://` never falls back to built-in accessors; Git falls back unless Connector-only credentials are supplied). Otherwise, formats enabled in [`parser_api`](../configuration/01-server.md) replace only the Parse stage with external Understanding (Feishu docs already normalized to Markdown bypass it). For standard requests, `wait=true` waits only for this import; HTTP timeout does not cancel the job. Legacy `timeout` is deprecated and ignored.
- **Async (`wait=false`) behavior**: Git imports return after preflight and URI reservation with `task_id` (`queued`, `fetching`, `parsing`, `finalizing`, `processing_queue`). External Understanding imports may also return before parsing completes (direct Feishu imports may omit `root_uri` until parsed). Other built-in imports finish parse/finalize before returning `task_id` for semantic/embedding queues.
- **Watch ownership & scheduling**: Setting `watch_interval > 0` on a re-readable source (URL, Git, Feishu, sitemap/feed—never `temp_file_id` or local SDK uploads) registers a recurring Watch polled every 60s by `WatchScheduler`. Within an account, at most one native Watch may own a resolved target (even while paused; conflict returns `409`). Connector Watches do not participate in exclusivity, may share targets, and create an independent task on each import (held until initial import records its result). Re-importing never updates or resumes an existing Watch; manage schedules via [Watches API](15-watches.md). A native import with explicit `to` and `watch_interval <= 0` pauses the single accessible Watch on that target (`409` if multiple); Connector one-off imports leave Watches untouched. Watch token/app state is kept in `viking://resources/.watch_tasks.json` (hidden from API/CLI/MCP; encrypted at rest only when VikingFS file encryption is enabled).

## Resource Ingestion

<a id="add-resource"></a>

### Add Resource

`POST /api/v1/resources` · Auth: `USER / ADMIN`

Imports a remote URL (`path`) or staged temporary upload (`temp_file_id`), builds the resource tree in AGFS, runs post-ingest semantic/vector processing, and optionally creates a recurring Watch. Raw HTTP never accepts host filesystem paths; upload local files first via [Upload Temporary File](#temp-upload).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `path` | Body | string | Conditional | — | Remote URL (`http`/`https`/`git`/`tos://`). Mutually exclusive with `temp_file_id` |
| `temp_file_id` | Body | string | Conditional | — | ID from `temp_upload`. Static snapshot; cannot combine with `watch_interval > 0` |
| `to` | Body | string | No | — | Final target URI (creates if missing; refreshes if existing, removing stale directory files). Mutually exclusive with `parent` |
| `parent` | Body | string | No | — | Parent directory URI under which the imported resource is placed. Mutually exclusive with `to` |
| `as_item` | Body | boolean | No | `false` | Import into a new directory as an [Item](06-retrieval.md#item-search-preview) or reuse an existing Item root (commercial VikingDB, directory target only) |
| `item_attrs` | Body | object | No | omitted | String map attached to the Item root; requires `as_item=true` |
| `create_parent` | Body | boolean | No | `false` | Automatically create missing parent directories |
| `add_type` | Body | string | No | `null` | Explicit Connector type; requires `path` and exact `to`; forbidden with `parent` or `temp_file_id` |
| `source_name` | Body | string | No | `null` | Display name; defaults to the uploaded file's original filename |
| `reason` | Body | string | No | `""` | Non-empty reason triggers normal session memory extraction using reason/URI/source name/dir abstract (not full body) and stores resource URI refs in existing memory types (`entities`/`events`/`preferences`); refs remain if the resource is deleted |
| `instruction` | Body | string | No | `""` | Semantic extraction hint (experimental) |
| `wait` | Body | boolean | No | `false` | Wait for semantic processing and vectorization to complete before returning |
| `timeout` | Body | number | No | `null` | Deprecated: accepted for compatibility and ignored; configure HTTP timeouts on the client |
| `strict` | Body | boolean | No | `false` | `false` permits partial commits only on a brand-new empty native target; existing-target updates always reject read/parse failures |
| `ignore_dirs` | Body | string | No | `null` | Comma-separated directory names to ignore |
| `include` | Body | string | No | `null` | Glob pattern for files to include |
| `exclude` | Body | string | No | `null` | Glob pattern for files to exclude |
| `directly_upload_media` | Body | boolean | No | `true` | Whether to directly upload media files |
| `preserve_structure` | Body | boolean | No | `null` | Whether to preserve source directory structure |
| `args` | Body | object | No | `{}` | Source/parser options (see below). Core fields (`path`, `to`, `watch_interval`, `include`, and `exclude` for native imports) are forbidden inside `args` |
| `watch_interval` | Body | number | No | `0` | Scheduled refresh interval in minutes (`> 0` binds to explicit `to` or returned `root_uri`; fails if neither is stable) |
| `is_active` | Body | boolean | No | `true` | Initial Watch state; `false` requires `watch_interval > 0` and `to` or `parent` (`parent` supported for native Feishu/Git; Connector requires exact `to`). Initial import still runs once |
| `processing_mode` | Body | string | No | `"semantic_and_vectors"` | `"semantic_and_vectors"` builds `.abstract.md`/`.overview.md` + vectors; `"vectors_only"` skips VLM summarization, preserves existing summaries/vectors on refresh, vectorizes non-hidden files, and removes deleted file detail vectors |
| `tags` | Body | string[] | No | `null` | Explicit `key=value` retrieval tags written with generated vector records (splits on first `=`, allows `=` in values, preserves input case, trimmed & deduplicated by exact key). Empty list with `replace` is a no-op; response omits `tags_result` |
| `tag_mode` | Body | string | No | `"replace"` | `"replace"` overwrites, `"append"` merges by key, `"clear"` removes existing tags without requiring `tags` (ignores supplied values) |
| `acl` | Body | object | No | `null` | Direct ACL for the final import root (requires `MANAGE`); omission preserves existing permissions. See [ACL API](12-acl.md) |
| `telemetry` | Body | boolean/object | No | `false` | Include operation telemetry in the response |

**Source-specific `args`**

| Source | Supported `args` keys |
|---|---|
| Parsing | `parse_mode`: `"default"` or `"no_split"` (converts each doc to one Markdown body without splitting; single-file without `to` stores directly under parent if only one visible file is produced; dir files configured for Understanding fall back to native parser; relative links match no-split layout) |
| HTTPS Git | `branch`, `commit`, `auth_config: {"username": "oauth2", "token": "..."}` (TLS only, rejects plaintext HTTP & authenticated redirects; request-local if `watch_interval <= 0`, saved in private watch state if `> 0`; rotate PAT by recreating Watch; prefer over legacy URL-embedded creds; keep diagnostic request-body dumps off in prod) |
| Private TOS | Exactly one of `tos_signature` (`X-Tos-Signature`) or `tos_access` (`X-Tos-Access`) for current HEAD/GET snapshot only (not persisted). TOS Connector also accepts `args.exclude` with `args.tos_prefix` |
| Web Crawl / Site | `depth`, `max_pages`, `include_paths`, `exclude_paths`, `allow_external_links`, `skip_download_links`, `site` (`true`/`false`) |
| Feishu / Lark | `feishu_access_token` (one-time user token), `feishu_refresh_token` (with `watch_interval > 0`, refreshed by matching server `FEISHU_APP_ID`/`FEISHU_APP_SECRET` or `ov.conf`), `feishu_app_id` (requires host-injected Client Assertion Provider via `set_feishu_client_assertion_provider_factory`; never borrows Account secret), `lark_file: {"tenant_access_token": "..."}` (one-time single doc; mutually exclusive with user token), `feishu_recursive` (Wiki children), `feishu_max_download_bytes` (default 1 GiB/import). Slides export to PPTX (120s timeout); Mindnote images need `docs:document.media:download` (keeps text & original refs if unavailable); custom domains require `feishu.oauth_base_url` |

**Contract rules**:
- **Target URIs & permissions**: Accepts `viking://resources/...`, home alias `viking://~/resources/...`, `viking://user/{user_id}/resources/...`, and `viking://user/{user_id}/peers/{peer_id}/resources/...` (`user_id`/`peer_id` must be safe single segments without `/`, `.`, `..`, `:`, `+`; uid-less `viking://user/resources/...` is rejected). Omitting both `to` and `parent` falls back to user `add_targets.resource_uri`, then `server.user_config_defaults.add_targets.resource_uri`. Write access is verified before enqueue; unreadable collisions auto-suffix `_1`, `_2`. For direct plain-text edits, use [content/write](12-content.md#write).
- **Non-strict first native imports (`strict=false`)**: Only a newly reserved target under lock with no business/summary content and empty account-scoped vector inventory (checked fail-closed even when `build_index=false`) may commit partial results (`status="partial"`, `import_complete=false`, `meta.failed_files`; nested ZIP failures report `bundle.zip/path/to/file`). Zero successes, root/auth failures, retries after partial import, or any existing-target update failure reject the round without altering old content/tags/indexes/ACLs. A Watch's first partial result does not advance its source checkpoint; subsequent rounds are updates.
- **CLI polling**: `ov add-resource --wait` submits once and polls without an overall deadline (retries timeouts/network/429/502/503/504 up to 10 consecutive failures; Ctrl+C exits `130` without cancelling the task).

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{
    "path": "https://example.com/guide.md",
    "to": "viking://resources/guide.md",
    "reason": "User guide documentation",
    "tags": ["team=search", "env=prod"],
    "tag_mode": "replace",
    "args": {"parse_mode": "no_split"}
  }'
```

**Response**

Async submission response (`wait=false`, default):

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

Completed background task result from `GET /api/v1/tasks/{task_id}` (`task_type="add_resource"`, `resource_id=root_uri`):

```json
{
  "status": "ok",
  "result": {
    "task_id": "7f02e980-8df9-4f27-a570-4d8428cbed8a",
    "task_type": "add_resource",
    "status": "completed",
    "resource_id": "viking://resources/guide",
    "result": {
      "status": "success",
      "root_uri": "viking://resources/guide",
      "queue_status": {
        "Embedding": {"processed": 11, "requeue_count": 0, "error_count": 0, "errors": []}
      },
      "context_count": 11
    }
  }
}
```

**Response fields**: `status` (`"success"` native, `"accepted"` Connector, `"partial"` incomplete first native import—neither `"success"` nor `"accepted"` with `wait=false` means finished), `root_uri`, `task_id` (present when `wait=false`; poll [Tasks API](17-tasks.md)), `temp_uri`, `source_path`, `meta`, `errors`, `warnings`, `queue_status` (per-queue `processed`, `requeue_count`, `error_count`, `errors`), `memory_linking` (`status="accepted"` queues memory commit; poll `commit_task_id`), `context_count` (contexts indexed by this task after embedding write; omitted if server restarts before persisting). Common errors: `400 INVALID_ARGUMENT`/`INVALID_URI`, `403 PERMISSION_DENIED`, `409 CONFLICT`, `503 UNAVAILABLE`, `504 DEADLINE_EXCEEDED`.

**SDK**: Python `client.add_resource(path, to=None, parent=None, wait=False, options={"reason": ..., "processing_mode": ..., "watch_interval": ..., "tags": ..., "tag_mode": ..., "args": ...})` · TypeScript `client.addResource(source, { to, parent, wait, reason, processingMode, watchInterval, tags, tagMode, args })` · Go `client.AddResource(ctx, path, &openviking.AddResourceOptions{To, Parent, Wait, Reason, ProcessingMode, WatchInterval, Tags, TagMode, Args})` (all three SDKs automatically upload local files and directories).

---

<a id="watch-management"></a><a id="add_skill"></a><a id="temp-upload"></a>

### Upload Temporary File

`POST /api/v1/resources/temp_upload` · Auth: `USER / ADMIN` (or single-use signed MCP upload token)

Uploads a local file (`multipart/form-data`) into server-managed temporary storage and returns a `temp_file_id` for [Add Resource](#add-resource), [Skills](04-skills.md), or [OVPack](14-ovpack.md). When authenticated via a signed MCP upload token, the server completes the bound resource or skill ingestion in-request.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `file` | Body | UploadFile | Yes | — | File content (`multipart/form-data`; pack local directories as `.zip` for raw HTTP) |
| `upload_mode` | Body | string | No | `"local"` | `"local"` (single-node) or `"shared"` (distributed storage returning `shared_<upload_id>`, reusable within the same account for `server.temp_upload.ttl_seconds`, default 12h; stored internally under `viking://upload/<created_at_ms>-<uuid>/` with `content` + `meta` and lazy expiry cleanup on new uploads) |
| `telemetry` | Body | boolean | No | `false` | Include operation telemetry in the response |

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
  },
  "telemetry": {
    "operation_id": "550e8400-e29b-41d4-a716-446655440000"
  }
}
```

**Response fields**: `temp_file_id` (`upload_<id>.<ext>` in `local` mode; `shared_<upload_id>` in `shared` mode), optional `telemetry`. Common errors: `400 INVALID_ARGUMENT`, `401 UNAUTHENTICATED`, `413` (signed upload exceeds size limit).

**SDK**: Invoked automatically for local paths by Python (`upload.mode = "shared"` in `ovcli.conf`), TypeScript (`client.addResource(source, ...)`), Go (`openviking.Config{UploadMode: "shared"}`), and `ov` CLI (`OPENVIKING_UPLOAD_MODE=shared`).

## Shared Resource Operations

These endpoints restrict the corresponding [File System](03-filesystem.md) operations to children of `viking://resources/`. The shared root itself, other namespaces, and `.` / `..` path segments are rejected; authentication and filesystem ACLs apply.

### Copy Shared Resource

`POST /api/v1/resources/cp` · Auth: `USER / ADMIN`

Copies a shared file or directory within `viking://resources/` together with its vector records. Overwrite, merge, and rollback follow [File System copy](03-filesystem.md).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `from_uri` | Body | string | Yes | — | Source child URI under `viking://resources/` |
| `to_uri` | Body | string | Yes | — | Destination child URI under `viking://resources/` |
| `recursive` | Body | boolean | No | `false` | Must be `true` when copying a directory |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/resources/cp \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{"from_uri": "viking://resources/guide.md", "to_uri": "viking://resources/guide-copy.md", "recursive": false}'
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

**Response fields**: `from`, `to`, `recursive`. Common errors: `400 INVALID_ARGUMENT`/`INVALID_URI`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`, `409 CONFLICT`.

**SDK**: HTTP only (use [File System](03-filesystem.md) for general filesystem copy).

---

### Move or Rename Shared Resource

`POST /api/v1/resources/mv` · Auth: `USER / ADMIN`

Moves or renames a shared resource within `viking://resources/` with the same namespace validation as copy.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `from_uri` | Body | string | Yes | — | Source child URI under `viking://resources/` |
| `to_uri` | Body | string | Yes | — | Destination child URI under `viking://resources/` |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/resources/mv \
  -H "Authorization: Bearer your-key" \
  -H "Content-Type: application/json" \
  -d '{"from_uri": "viking://resources/guide-copy.md", "to_uri": "viking://resources/guide-renamed.md"}'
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

**Response fields**: `from`, `to`. Common errors: `400 INVALID_ARGUMENT`/`INVALID_URI`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`, `409 CONFLICT`.

**SDK**: HTTP only (use [File System](03-filesystem.md) for general filesystem move).

---

### Delete Shared Resource

`DELETE /api/v1/resources?uri={uri}` · Auth: `USER / ADMIN` (requires `MANAGE` ACL)

Deletes a child of `viking://resources/`, removes associated vector records, refreshes parent semantic metadata, and synchronizes affected watches. Existing memories retain their content and `resource_refs`, including memories extracted from `reason`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Query | string | Yes | — | Child URI under `viking://resources/` (the shared root is disallowed) |
| `recursive` | Query | boolean | No | `false` | Delete a directory recursively |
| `wait` | Query | boolean | No | `true` | Wait for the deletion task to complete |

**Request**

```bash
curl -X DELETE "http://localhost:1933/api/v1/resources" \
  -H "Authorization: Bearer your-key" \
  --get \
  --data-urlencode "uri=viking://resources/guide-renamed.md" \
  --data-urlencode "recursive=false" \
  --data-urlencode "wait=true"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/guide-renamed.md"
  }
}
```

**Response fields**: `uri`, optional `task_id` (returned when `wait=false`; poll via [Background Tasks](17-tasks.md)). Common errors: `400 INVALID_ARGUMENT`/`INVALID_URI`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`, `409 CONFLICT`.

**SDK**: HTTP only (use [File System](03-filesystem.md) for general filesystem deletion).

## Related Documentation

- [File System](03-filesystem.md) · [Content](12-content.md) · [Watches](15-watches.md) · [Skills](04-skills.md) · [Retrieval](06-retrieval.md)
- [OVPack Guide](../guides/09-ovpack.md) · [OpenViking Assets](../guides/18-openviking-assets.md)
