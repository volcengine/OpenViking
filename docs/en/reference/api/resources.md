---
description: HTTP API and SDK reference for importing resources, temporary uploads, shared resource operations, reindexing, and scheduled resource watches.
---

# Resources & Watches API

Import external knowledge into OpenViking, stage local uploads, copy/move/delete shared resources, rebuild indexes, and manage scheduled resource watches. See [HTTP API & SDK Conventions](overview.md) for authentication, client setup, standard response envelopes, and error codes.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/v1/resources` | Import a resource from a remote URL or `temp_file_id` |
| POST | `/api/v1/resources/temp_upload` | Upload a local file to temporary storage (`temp_file_id`) |
| POST | `/api/v1/resources/cp` | Copy a shared resource under `viking://resources/` |
| POST | `/api/v1/resources/mv` | Move or rename a shared resource under `viking://resources/` |
| DELETE | `/api/v1/resources?uri={uri}` | Delete a shared resource under `viking://resources/` |
| POST | `/api/v1/content/reindex` | Validate and rebuild semantic or vector indexes |
| GET | `/api/v1/watches` | List watch tasks (paginated) or look up one by `to_uri` |
| GET | `/api/v1/watches/{task_id}` | Get one watch task by ID |
| PATCH | `/api/v1/watches/{task_id}` | Update, pause, or resume a watch by ID |
| PATCH | `/api/v1/watches?to_uri={to_uri}` | Update, pause, or resume a watch by target URI |
| DELETE | `/api/v1/watches/{task_id}` | Delete a watch by ID |
| DELETE | `/api/v1/watches?to_uri={to_uri}` | Delete a watch by target URI |
| POST | `/api/v1/watches/{task_id}/trigger` | Schedule an immediate watch refresh by ID |
| POST | `/api/v1/watches/trigger?to_uri={to_uri}` | Schedule an immediate watch refresh by target URI |

**Async Task Convention**: `POST /api/v1/resources` and async `POST /api/v1/content/reindex` return a `task_id`. Poll `GET /api/v1/tasks/{task_id}` (see [System & Tasks API](system-and-ops.md)) until `status` reaches `completed`, handling `failed` and `cancelled`, before reading summaries or searching imported content.

## Import Resource

`POST /api/v1/resources`

Ingests a remote URL or uploaded temporary file, resolves its target URI, writes parsed content to VikingFS, runs semantic/vector indexing, and optionally registers a recurring Watch. Raw HTTP calls do not accept host filesystem paths; upload local files first via [Temporary Upload](#temporary-upload) (SDKs upload local files and directories automatically).

### Supported Sources

| Category | Examples | Notes |
|---|---|---|
| Documents | `.pdf`, `.md`, `.html`, `.doc`/`.docx`/`.odt`/`.rtf`, `.txt`, `.epub` | Parsed to Markdown (MinerU/local for PDF; anydoc for Office/EPUB) |
| Spreadsheets & Slides | `.xlsx`/`.xls`/`.csv`/`.ods`, `.pptx`/`.ppt`/`.odp` | Converted to Markdown tables/slides with embedded images |
| Code & Git | `*.py`, `*.js`, `git://...`, `https://github.com/{org}/{repo}` (+ `/raw/...`), `.zip` | Respects nested `.gitignore`; auto-filters `.git`, `node_modules` |
| Media | Images (`*.jpg`, `*.png`), Video (`*.mp4`, `*.mov`), Audio (`*.mp3`, `*.wav`) | Stores original file; optional VLM understanding off by default (`vlm.media.enabled=false`, see [Server Config](../config/server.md)) |
| Feishu / Lark | `doc`/`docx`, `wiki`, `sheets`, `bitable`, `mindnote`/`mindnotes`, `slides`, Drive files/folders | Entry doc only for Wiki unless `args.feishu_recursive=true`; Mindnote needs `mindnote:node:read`; Slides export to PPTX (120s timeout) |
| Web Crawl | `https://host/path` | Entry page only by default; set `args.depth > 0` for same-host BFS extraction via trafilatura |
| Whole Website | `sitemap.xml`, `rss.xml`, `atom.xml`, `/feed`, or `https://host` + `args.site=true` | Bounded non-recursive ingestion under `viking://resources/<host>`, governed by `parsers.webfeed` |

### Request Body

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `path` | string | One of `path` / `temp_file_id` | — | Remote URL (`http`/`https`/`git`/`tos://`). Mutually exclusive with `temp_file_id` |
| `temp_file_id` | string | One of `path` / `temp_file_id` | — | Upload ID from `temp_upload`. Static snapshot; cannot combine with `watch_interval > 0` |
| `to` | string | No | — | Final target URI. Creates if absent, refreshes/overwrites if present (removing stale files in a directory). Mutually exclusive with `parent` |
| `parent` | string | No | — | Parent directory URI to place the new resource under. Mutually exclusive with `to` |
| `create_parent` | boolean | No | `false` | Automatically create missing parent directories |
| `add_type` | string | No | `null` | Explicit Connector type; requires `path` and exact `to`; forbidden with `parent` or `temp_file_id` |
| `source_name` | string | No | `null` | Display name; defaults to original filename for uploaded files |
| `reason` | string | No | `""` | Why the resource was added; when non-empty, triggers memory extraction with resource URI references (retained if resource is later deleted) |
| `instruction` | string | No | `""` | Semantic extraction hint (experimental) |
| `processing_mode` | string | No | `"semantic_and_vectors"` | `"semantic_and_vectors"` generates `.abstract.md`/`.overview.md` and vectors; `"vectors_only"` skips VLM summarization, preserves existing summaries, and updates file vectors only |
| `strict` | boolean | No | `false` | When `false`, allows partial commits on a brand-new native target (`status="partial"`, `import_complete=false`, `failed_files`); existing-target updates always reject incomplete rounds |
| `wait` | boolean | No | `false` | Wait for this import's semantic/vector work to finish; unsupported for Connector imports |
| `timeout` | float | No | `null` | Deprecated; accepted and ignored. Configure timeouts on the HTTP client |
| `ignore_dirs` | string | No | `null` | Comma-separated directory names to ignore |
| `include` / `exclude` | string | No | `null` | Glob patterns for files to include or exclude |
| `directly_upload_media` | boolean | No | `true` | Upload media files directly |
| `preserve_structure` | boolean | No | `null` | Preserve source directory structure |
| `as_item` | boolean | No | `false` | Import into a directory as an [Item](retrieval.md) or reuse an existing Item root (commercial VikingDB only) |
| `item_attrs` | object | No | omitted | String map attached to the Item root; requires `as_item=true` |
| `tags` | string[] | No | `null` | Explicit `k=v` retrieval tags written with generated vector records |
| `tag_mode` | string | No | `"replace"` | `"replace"`, `"append"`, or `"clear"` (`clear` ignores supplied `tags`; empty `tags` + `replace` is a no-op) |
| `acl` | object | No | `null` | Direct ACL on the final import root; requires `manage` permission. See [Admin & ACL API](acl.md) |
| `watch_interval` | float | No | `0` | Refresh interval in minutes. `> 0` creates a Watch (binds to `to` or resolved `root_uri`); `<= 0` pauses a single accessible native Watch on explicit `to` (`409` if ambiguous) and leaves Connector Watches untouched |
| `is_active` | boolean | No | `true` | Initial Watch state. `false` requires `watch_interval > 0` and either `to` or `parent` (Connector requires exact `to`); runs initial import once, then stays paused |
| `args` | object | No | `{}` | Source-specific parser/accessor options (see below); core request fields are forbidden inside `args` |
| `telemetry` | bool / object | No | `false` | Return operation telemetry |

### Source-Specific `args`

| Source | Supported `args` Keys |
|---|---|
| General | `parse_mode`: `"default"` or `"no_split"` (converts each document to one unsplit Markdown file; single visible file without `to` skips wrapper directory; directory files skip external Understanding and use native parsers) |
| Git (HTTPS) | `branch`, `commit`, `auth_config`: `{"username": "oauth2", "token": "..."}` (TLS only; stored in private watch state when `watch_interval > 0`, omitted from API responses; no plaintext HTTP or auth redirects) |
| Private TOS URL | Exactly one of `tos_signature` (`X-Tos-Signature`) or `tos_access` (`X-Tos-Access`) for snapshot fetch (never persisted). TOS Connector accepts `tos_prefix` + `exclude` |
| Web Crawl | `depth`, `max_pages`, `include_paths` / `exclude_paths` (path-prefix match, e.g. `"/docs/"`), `allow_external_links`, `skip_download_links` (default `true`) |
| Whole Website | `site` (`true`/`false`), plus `webfeed` overrides such as `max_pages` |
| Feishu / Lark | `feishu_access_token` (user token), `feishu_refresh_token` (for user-token watch; refreshed via matching server `FEISHU_APP_ID`/`FEISHU_APP_SECRET`), `feishu_app_id` (requires host Client Assertion provider), `lark_file: {"tenant_access_token": "..."}` (one-time single doc; mutually exclusive with user token), `feishu_recursive` (Wiki children), `feishu_max_download_bytes` (default 1 GiB/import) |

**Contract Notes**:
- **Target Scopes & Permissions**: Targets accept `viking://resources/...`, home alias `viking://~/resources/...`, `viking://user/{user_id}/resources/...`, or `viking://user/{user_id}/peers/{peer_id}/resources/...` (`user_id`/`peer_id` must be safe single segments without `/`, `.`, `..`, `:`, `+`; uid-less `viking://user/resources/...` is rejected). Omitting both `to` and `parent` falls back to user/server `add_targets.resource_uri`. Write permission is checked before enqueue; unreadable collisions auto-suffix `_1`, `_2`.
- **Async & Routing**: With `wait=false`, native imports return `result.status="success"` (Git imports run full background stages `queued`/`fetching`/`parsing`/`finalizing`/`processing_queue`; other built-in parsers finish parse/persist before returning) while Connector imports return `result.status="accepted"`. Neither implies completion—poll `GET /api/v1/tasks/{task_id}`. External Understanding imports (e.g. direct Feishu) may lack `root_uri` until parsed. `tos://` cannot fall back to built-in accessors.
- **Partial First Imports**: Only a genuinely empty, newly reserved native target commits partial results under `strict=false`; zero successful files, root/auth errors, or any existing-target update failure rejects the import. Nested ZIP failures report archive-qualified paths (`bundle.zip/path/to/file`).
- **Feishu & Credentials**: Mindnote images require `docs:document.media:download` (missing media permission preserves text and original image links); custom domains require `feishu.oauth_base_url`. Watch credentials are stored in internal `viking://resources/.watch_tasks.json` (encrypted at rest only when VikingFS encryption is enabled). Use [Content API](content.md) instead of `add_resource` for direct plain-text edits.

**HTTP API**

```bash
# Import from URL with tags
curl -X POST http://localhost:1933/api/v1/resources -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"path":"https://example.com/guide.md","to":"viking://resources/guide.md","reason":"User guide","tags":["team=search","env=prod"]}'

# Watch a private HTTPS Git repo
curl -X POST http://localhost:1933/api/v1/resources -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"path":"https://git.example.com/team/repo.git","to":"viking://resources/repo","watch_interval":60,"args":{"branch":"main","auth_config":{"username":"oauth2","token":"pat-xxx"}}}'

# Import a Feishu doc with a one-time user token (add watch_interval + feishu_refresh_token for watch)
curl -X POST http://localhost:1933/api/v1/resources -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"path":"https://example.feishu.cn/docx/doc_token","args":{"feishu_access_token":"u-..."}}'
```

**Python SDK**

```python
res = client.add_resource(
    path="https://docs.openviking.ai/",
    parent="viking://~/resources/docs",
    options={"create_parent": True, "args": {"depth": 1, "max_pages": 10}},
)
task = client.get_task(res["task_id"])
```

**TypeScript SDK**

```typescript
const res = await client.addResource("https://example.com/docs", {
  to: "viking://resources/docs/",
  args: { parse_mode: "no_split" },
});
```

**Go SDK**

```go
res, err := client.AddResource(ctx, "./documents/guide.md", &openviking.AddResourceOptions{
    Reason: "User guide",
    Args:   map[string]any{"parse_mode": "no_split"},
})
```

**Response**

```json
{"status": "ok", "result": {"status": "success", "root_uri": "viking://resources/guide.md", "task_id": "uuid-xxx"}}
```

## Temporary Upload

`POST /api/v1/resources/temp_upload` (`multipart/form-data`)

Stages a local file for subsequent `POST /api/v1/resources` or [Skills](skills.md) / [OVPack](ovpack.md) calls. Python and Go SDKs call this automatically for local paths (`upload.mode = "shared"` in `ovcli.conf` / `Config{UploadMode: "shared"}` for distributed mode).

| Form Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `file` | UploadFile | Yes | — | Local file (pack local directories as `.zip` for raw HTTP) |
| `upload_mode` | string | No | `"local"` | `"local"` (single-node) or `"shared"` (distributed storage, returns `shared_<upload_id>`, reusable within `server.temp_upload.ttl_seconds`, default 12h) |
| `telemetry` | boolean | No | `false` | Return operation telemetry |

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/resources/temp_upload \
  -H "X-API-Key: your-key" \
  -F "file=@./documents/guide.md" \
  -F "upload_mode=shared"
```

**Response**

```json
{"status": "ok", "result": {"temp_file_id": "shared_7f3c1b8d4f2e4b1bb0f6e8b2d9a4c123"}}
```

## Shared Resource Operations

Apply [Filesystem](filesystem.md) copy, move, and delete strictly to children of `viking://resources/`. The shared root itself, other namespaces, and `.` / `..` segments are rejected. Authentication and filesystem ACLs apply (`DELETE` requires `MANAGE`, removes vectors, refreshes parent summaries, syncs affected watches, and keeps existing memories and their `resource_refs`).

| Operation | Parameters | Success `result` |
|---|---|---|
| `POST /api/v1/resources/cp` | JSON body: `from_uri` (req), `to_uri` (req), `recursive` (bool, default `false`; required `true` for directories) | `{"from", "to", "recursive"}` |
| `POST /api/v1/resources/mv` | JSON body: `from_uri` (req), `to_uri` (req) | `{"from", "to"}` |
| `DELETE /api/v1/resources?uri={uri}` | Query: `uri` (req), `recursive` (bool, default `false`), `wait` (bool, default `true`) | `{"uri"}` (plus `task_id` when `wait=false`) |

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/resources/cp \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"from_uri":"viking://resources/guide.md","to_uri":"viking://resources/guide-copy.md","recursive":false}'

curl -X POST http://localhost:1933/api/v1/resources/mv \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"from_uri":"viking://resources/guide-copy.md","to_uri":"viking://resources/guide-renamed.md"}'

curl -X DELETE "http://localhost:1933/api/v1/resources" \
  -H "X-API-Key: your-key" --get \
  --data-urlencode "uri=viking://resources/guide-renamed.md" \
  --data-urlencode "recursive=false" --data-urlencode "wait=true"
```

## Reindex

`POST /api/v1/content/reindex`

Validates and repairs semantic artifacts and/or vector records for existing `viking://` content without importing new files. In `api_key` mode, `viking://resources/...` requires an admin key; regular user keys may reindex only their own `viking://user/<user_id>/...` (or `viking://~/...`); root keys cannot access tenant data APIs.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `uri` | string | Yes | — | Target Viking URI (path variables resolved). Supported: `viking://`, `viking://user`, `viking://user/<user_id>`, `viking://resources/...`, `viking://user/<user_id>/memories/...`, `viking://user/<user_id>/skills/...` (sessions rejected/skipped) |
| `mode` | string | No | `"vectors_only"` | `"vectors_only"` repairs missing/stale L0/L1/L2 vectors by fingerprint without rewriting summaries; `"semantic_and_vectors"` refreshes `.abstract.md`/`.overview.md` and vectors |
| `wait` | boolean | No | `true` | Wait for completion; set `false` for async task (`task_type="admin_reindex"`) |
| `force` | boolean | No | `false` | Bypass fingerprint equality and rebuild all in-scope resource/skill files and directory levels |
| `recursive` | boolean | No | `true` | Process descendants (`false` rebuilds only a resource/skill directory's own L0/L1; namespace reindex requires `true`) |
| `tags` | string[] | No | `null` | Retrieval tags written on rebuilt records; omitted or `[]` + `replace` preserves existing tags |
| `tag_mode` | string | No | `"replace"` | `"replace"`, `"append"`, or `"clear"` |

**Contract Notes**:
- Unknown request body fields are ignored. Only one reindex may run per URI and owner (`409 CONFLICT` on concurrent requests).
- Orphan vectors are deleted only after complete reads on both storage and vector sides (retried up to 3 times); missing direct targets return `NOT_FOUND` (reindex an existing parent scope to clean leftovers). Memory reindex uses file L2 and cleans legacy `#chunk_NNNN` records.
- Non-transactional: skipped/failed records do not receive updated `tags`. Non-text resource files without a summary or fallback vector count as `unsupported_records`.
- Poll async runs via `GET /api/v1/tasks/{task_id}` or list via `GET /api/v1/tasks?task_type=admin_reindex&resource_id=viking://resources`. Synchronous runs return `status="completed"`, `scanned_records`, `rebuilt_records`, `deleted_records`, `unsupported_records`, `failed_records`, `duration_ms`, and `warnings`.

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/content/reindex \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d '{"uri":"viking://resources","mode":"vectors_only","wait":false,"force":true,"tags":["team=search"]}'
```

**Python SDK**

```python
res = client.reindex(uri="viking://resources", mode="vectors_only", wait=False, force=True)
task = client.get_task(res["task_id"])
```

**TypeScript SDK**

```typescript
const res = await client.reindex("viking://resources/docs/", {
  force: true,
  tags: ["team=search"],
  tagMode: "append",
});
```

**Go SDK**

```go
// Non-nil ReindexOptions defaults Wait to Go's zero value (false); pass nil for wait=true.
res, err := client.Reindex(ctx, "viking://resources", &openviking.ReindexOptions{
    Mode: "vectors_only", Force: true, Tags: []string{"team=search"}, TagMode: "replace",
})
```

**Response**

```json
{"status": "ok", "result": {"uri": "viking://resources", "mode": "vectors_only", "object_type": "resource", "status": "accepted", "task_id": "task_xxx"}}
```

## Resource Watches

Manage recurring sync tasks created via `POST /api/v1/resources` with `watch_interval > 0`. Every single-watch endpoint supports dual-key addressing: path `{task_id}` (optional `?to_uri=` cross-check; mismatch returns `400`) or query `?to_uri={to_uri}` (returns `409 Conflict` if multiple accessible Watches share that target, requiring `{task_id}`). Unauthorized or missing tasks return `404`.

**Ownership & Scheduling**:
- Within an account, only one native Watch may own a resolved target (even while paused; duplicates return `409 Conflict`). Connector Watches may share targets with any Watch and do not hold target locks against `mkdir`/`rm`/`mv`/`cp`; running native Watches retain occupancy protection until the active run settles.
- Re-importing never updates or resumes an existing Watch—use `PATCH` or `DELETE`. Pausing (`is_active: false`) keeps `watch_interval` intact and still allows manual `trigger`. Removing a Watch deletes only its schedule, not imported content.

### List & Pagination (`GET /api/v1/watches`)

| Query Param | Type | Default | Description |
|---|---|---|---|
| `active_only` | boolean | `false` | Return only watches with `is_active=true` (keep consistent across pages) |
| `to_uri` | string | — | Return single matching watch object instead of a list (`400` if combined with `limit`/`cursor`) |
| `limit` | integer | — | Page size `1–200`; enables keyset pagination (`created_at DESC, task_id DESC`) returning `{tasks, total, has_more, next_cursor}` |
| `cursor` | string | — | Opaque `next_cursor` from previous page (defaults page size to `100` if `limit` omitted; `400` if invalid) |

### Update Body (`PATCH /api/v1/watches/{task_id}`, `PATCH /api/v1/watches?to_uri={to_uri}`)

All fields optional (at least one required); unknown fields return `400 INVALID_ARGUMENT`.

| Field | Type | Description |
|---|---|---|
| `watch_interval` | float | New cadence in minutes (must be `> 0`; use `is_active: false` to pause) |
| `is_active` | boolean | Pause (`false`) or resume (`true`) without altering `watch_interval` |
| `reason` / `instruction` | string | Update stored reason or semantic processing instruction |
| `credential_state` | object | Control-plane-only Connector auth notification (`account_id`, `resource_id`, `user_id`, `ov_user_id`, `ov_account_id`, `type`, `platform`, positive `version`, boolean `authorized`); cannot combine with fields above |

**HTTP API**

```bash
# Paginated list of active watches
curl -s "http://localhost:1933/api/v1/watches?active_only=true&limit=100" -H "X-API-Key: your-key"

# Inspect, pause, trigger, or delete by task_id or ?to_uri=
curl -s "http://localhost:1933/api/v1/watches/{task_id}" -H "X-API-Key: your-key"
curl -X PATCH "http://localhost:1933/api/v1/watches/{task_id}" \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" -d '{"is_active": false}'
curl -X POST "http://localhost:1933/api/v1/watches/{task_id}/trigger" -H "X-API-Key: your-key"
curl -X DELETE "http://localhost:1933/api/v1/watches?to_uri=viking://resources/guide.md" -H "X-API-Key: your-key"
```

**Python SDK**

```python
watches = client.list_watches(active_only=True)
client.update_watch(to_uri="viking://resources/guide.md", is_active=False)
client.trigger_watch(to_uri="viking://resources/guide.md")
client.delete_watch(to_uri="viking://resources/guide.md")
```

**TypeScript SDK**

```typescript
const watches = await client.listWatches({ activeOnly: true });
await client.updateWatch({ toUri: "viking://resources/guide.md" }, { isActive: false });
await client.triggerWatch({ toUri: "viking://resources/guide.md" });
await client.deleteWatch({ toUri: "viking://resources/guide.md" });
```

**Go SDK**

```go
watches, _ := client.ListWatches(ctx, &openviking.ListWatchesOptions{ActiveOnly: true})
_, _ = client.UpdateWatch(ctx, openviking.UpdateWatchOptions{ToURI: "viking://resources/guide.md", IsActive: openviking.Bool(false)})
_, _ = client.TriggerWatch(ctx, openviking.WatchRef{ToURI: "viking://resources/guide.md"})
_, _ = client.DeleteWatch(ctx, openviking.WatchRef{ToURI: "viking://resources/guide.md"})
```

**Response**

`GET /api/v1/watches` returns `{tasks, total}` (plus `has_more`, `next_cursor` when paginated); `GET /api/v1/watches/{task_id}` and `PATCH` return one task object directly in `result`. `DELETE` returns `{"task_id", "to_uri", "deleted": true}`. `POST .../trigger` returns `{"task_id", "to_uri", "scheduled": true}`—re-read the watch until `last_execution_time` updates, then inspect `last_status` (`completed`/`failed`/`cancelled`), `last_task_id`, and redacted `last_error` (≤ 500 chars). `source_type` reports explicit Connector `add_type` or native `feishu`/`git`/`url`/`local` (`null` if legacy).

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
        "watch_interval": 30,
        "is_active": true,
        "last_execution_time": null,
        "last_task_id": null,
        "last_status": null,
        "last_error": null,
        "next_execution_time": "2026-07-24T10:30:00"
      }
    ],
    "total": 1
  }
}
```

MCP exposes `list_watches()` and `cancel_watch(to_uri=...)` for listing and removal; use HTTP/SDK for pause, resume, cadence updates, or manual triggers.

## Related Documentation

- [Content API](content.md) · [HTTP API & SDK Conventions](overview.md) · [System & Tasks API](system-and-ops.md)
- [Filesystem API](filesystem.md) · [Resource Organization Guide](../../guides/features/resources.md) · [CLI Reference](../cli/ov.md)
