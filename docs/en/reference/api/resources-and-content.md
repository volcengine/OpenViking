---
description: HTTP API reference for importing resources, reading L0/L1/L2 content, and managing scheduled resource watches.
---

# Resources, Content & Watches API

HTTP API reference for importing resources, reading L0/L1/L2 content, and managing scheduled resource watches.

---

## Resource Management

Resources are external knowledge that agents can reference. This page covers resource import, scheduled updates, and temporary uploads. See the [data organization guide](../../guides/features/resources.md) for directory conventions and [OVPack](snapshots-and-ovpack.md) for package export and import.

### Core Concepts

#### Resource Types

OpenViking supports various resource types, categorized by functionality:

**Documents**

| Type | Extensions | Description |
|------|------------|-------------|
| PDF | `.pdf` | Supports local parsing and MinerU API conversion |
| Markdown | `.md`, `.markdown`, `.mdown`, `.mkd` | Native support, extracts structure and stores in segments |
| HTML | `.html`, `.htm` | Cleans navigation/ads and extracts content, converts to Markdown |
| Word | `.doc`, `.docx`, `.docm`, `.odt`, `.rtf` | Uses anydoc to extract text, headings, tables, and embedded images into Markdown |
| Plain Text | `.txt`, `.text` | Direct import and processing |
| EPUB | `.epub` | Uses anydoc to convert e-book content and embedded images to Markdown |

**Spreadsheets & Presentations**

| Type | Extensions | Description |
|------|------------|-------------|
| Excel | `.xlsx`, `.xls`, `.xlsm`, `.xlsb`, `.ods`, `.csv` | Uses anydoc to convert worksheets to Markdown tables |
| PowerPoint | `.pptx`, `.ppt`, `.pptm`, `.pps`, `.ppsx`, `.ppsm`, `.pot`, `.odp` | Uses anydoc to extract slide content and embedded images into Markdown |

**Code**

| Type | Resource Name | Description |
|------|---------------|-------------|
| Code Files | `*.py`, `*.js`, ... | Supports common programming languages (Python, JavaScript, Go, Rust, Java, etc.) |
| Git Protocol Repository | `git://...` | Git URL, local directory, `.zip` package, respects `.gitignore` and automatically filters `.git`, `node_modules` and other directories |
| Git Code Hosting Platform | `https://github.com/{org}/{repo}` | URLs from GitHub, GitLab, Bitbucket and other code hosting platforms |
| Raw Files from Git Hosting | `https://github.com/{org}/{repo}/raw/{branch}/{path}` | Raw file download URLs from GitHub, GitLab, Bitbucket and other platforms |

**Media**

| Type | Resource Name | Description |
|------|---------------|-------------|
| Images | `*.jpg`, `*.jpeg`, `*.png`, `*.gif` ... | Various image formats, descriptions generated via VLM (Experimental) |
| Video | `*.mp4`, `*.avi`, `*.mov` ... | Stores the original file; optional VLM understanding requires compatible media configuration |
| Audio | `*.mp3`, `*.wav`, `*.m4a` ... | Stores the original file; optional VLM understanding requires compatible media configuration |

Audio/video parsers validate and store the original files. Content understanding runs later during semantic processing and is disabled by default (`vlm.media.enabled=false`). Enable it with a compatible provider/model; understanding formats and size limits differ from import formats. This is not a built-in Whisper transcription or local keyframe-extraction pipeline. See [audio/video configuration](../config/server.md).

**Cloud Documents**

| Type | Description |
|------|-------------|
| Feishu/Lark | URL-based, supports doc/docx, wiki, sheets, bitable, mindnote/mindnotes, slides, Drive files, and directory collections. Wiki imports include only the entry document by default; set `args.feishu_recursive=true` to include child nodes. By default uses server-side app credentials from FEISHU_APP_ID and FEISHU_APP_SECRET; request-scoped application imports pass only `args.feishu_app_id` and require a Client Assertion provider. User-token imports can pass `args.feishu_access_token`, and user-token watches also pass `args.feishu_refresh_token`. Mindnote and wiki-wrapped Mindnote require `mindnote:node:read` on the token used for import |

**Web Pages (recursive web crawler)**

| Type | Resource Name | Description |
|------|---------------|-------------|
| Single page / recursive crawl | `https://host/path` | By default only the entry page is fetched. Set `args.depth > 0` to crawl same-host links breadth-first; `args.max_pages` only bounds how many pages are collected. Each page is extracted to Markdown with trafilatura. Supported `args`: `depth`, `max_pages`, `include_paths`, `exclude_paths`, `allow_external_links`, `skip_download_links`. Download links discovered on pages are skipped by default (`skip_download_links=true`) to avoid importing sidecar files such as `llms.txt`; set it to `false` to download same-host file links and count them toward `max_pages`. `include_paths`/`exclude_paths` use **path-prefix** matching (e.g. `/docs/` matches only paths starting with `/docs/`, never substrings like `/blog/docs-tips`). |

> Routing: sitemap-looking URLs (`https://host/sitemap.xml`, `https://host/feed.xml`, `*.atom`, ...) and explicit `args.site=true` are delegated to the whole-website ingestion below; Git hosting URLs such as `https://github.com/{org}/{repo}` are delegated to the Code section above.

**Whole Website (sitemap / RSS / Atom)**

| Type | Resource Name | Description |
|------|---------------|-------------|
| Sitemap | `https://host/sitemap.xml`, `https://host/sitemap-index.xml` | Parses the sitemap and ingests listed pages within the configured limits as a single resource tree (one child node per page). Nested `<sitemapindex>` is followed recursively. The whole site becomes one resource under `viking://resources/<host>`. |
| RSS / Atom feed | `https://host/rss.xml`, `https://host/atom.xml`, `https://host/feed` | Parses RSS 2.0 / Atom and ingests each entry as a tree node; the article body is fetched from its link (or taken inline when the feed carries full content). |
| Whole-site auto-discovery | `https://host` + `args.site=true` | Forces whole-site ingestion for a bare domain or ordinary page: discovers the site's sitemap/RSS via robots.txt, HTML `<link rel="alternate">` autodiscovery, and conventional paths, then ingests it. |

Crawling is bounded and non-recursive beyond the listed pages, and is governed by the `parsers.webfeed` config (`max_pages`, `max_concurrency`, `politeness_delay`, `same_host_only`, `respect_robots`, `max_depth`); robots.txt is honored when `respect_robots=true` (the default). Set `watch_interval` on a sitemap/feed URL to keep the listed pages refreshed: on each run new pages are added and removed pages drop automatically. When adding a single homepage (without `args.site`), the response may append a one-line hint suggesting whole-site ingestion — it never auto-crawls.

#### Resource Processing Pipeline

Resources go through the following processing stages when added:

```
Source Input -> Parse -> Resource Tree Build -> Persistence -> Semantic Processing
    ↓           ↓            ↓                 ↓               ↓
  URL/File    Parser    TreeBuilder        AGFS       Summarizer/Vector
```

##### Routing and waiting

OpenViking first checks whether the source and request parameters qualify for Connector ingestion. Connector runs ingestion outside the standard pipeline. Otherwise, formats selected by [`parser_api`](../config/server.md) use the external Understanding parser; remaining formats use built-in parsers. External parsing replaces only the Parse stage and returns to TreeBuilder and the standard storage/semantic pipeline. Feishu documents already normalized to Markdown by an accessor bypass external parsing.

Connector requires an exact `to` target and does not support `wait=true`. A `tos://` source cannot fall back to a built-in accessor. Git may fall back when Connector does not apply, except when Connector-only credentials were supplied. For supported standard-pipeline requests, `wait=true` waits for work belonging to this import, not unrelated work in the global queues; an HTTP request timeout does not imply that the import was cancelled. The legacy per-import `timeout` parameter is deprecated: requests still accept it, but ignore its value. Configure HTTP timeouts on the client.

##### Stage 1: Parse
- Uses `UnifiedResourceProcessor` to parse content based on resource type
- Supports multiple formats: documents (PDF/Markdown/Word), spreadsheets (Excel/PPT), code, media files, etc.
- Parsed results are written to a temporary VikingFS directory
- Media parsers validate and store original files; VLM descriptions are generated later during semantic processing when the corresponding configuration is enabled

##### Stage 2: Resource Tree Build (TreeBuilder)
- `TreeBuilder.finalize_from_temp()` scans the temporary directory structure
- Builds resource tree nodes, handles URI conflicts (auto-renames)
- Establishes relationships between directories and resources

##### Stage 3: Persistence
- Checks if target URI already exists
- New resources: moves temporary files to permanent AGFS location
- Existing resources: retains temporary tree for subsequent diff comparison
- Acquires lifecycle lock to prevent concurrent modifications
- Cleans up temporary directory

##### Stage 4: Semantic Processing
- **Summary Generation**: `Summarizer` generates L0 (abstract) and L1 (overview)
- **Vector Index**: Vectorizes content for semantic search
- Processed asynchronously via `SemanticQueue`; use the returned `task_id` to check completion

##### Non-Wait Git Repository Imports
- For Git repository sources with `wait=false`, OpenViking validates the repository, resolves the target URI, reserves the final `root_uri`, and returns before clone/parse/finalize completes.
- The immediate response contains `status`, `root_uri`, and `task_id`; fetching, parsing, finalizing, and queue waiting continue in a persistent background task.
- Poll `GET /api/v1/tasks/{task_id}` to inspect task state. Git resource import tasks use stages such as `queued`, `fetching`, `parsing`, `finalizing`, and `processing_queue`.
- External Understanding imports can also return before parsing finishes: direct Feishu ingestion submits the URL, while HTTP file ingestion identifies and uploads the file before queueing the external response for follow-up. Poll the returned `task_id`; a direct Feishu import may not have a `root_uri` until the parsed title is known.
- Ordinary imports through built-in parsers with `wait=false` finish fetching/parsing/finalizing before responding; their `task_id` tracks the remaining semantic and embedding work.

#### Incremental Updates for Resources

Resource incremental updates are implemented via the **Watch Task** mechanism:

##### Watch Task Creation
- Set `watch_interval > 0` (in minutes) when calling `add_resource` with a re-readable source, such as a URL, sitemap, or RSS feed, to create a watch task
- Uploaded content referenced by `temp_file_id` is a static snapshot and cannot be watched. The Python HTTP SDK also uploads local files/directories as snapshots, so do not combine a local path with `watch_interval > 0`; re-add it when the local source changes
- You may specify `to` to define the target URI; if omitted, the task binds to the `root_uri` returned by this import
- Pointing a watch at a sitemap/RSS/Atom URL keeps the listed pages in sync: each refresh re-reads the feed and rebuilds the tree, so newly published pages are added and removed pages drop automatically
- `WatchManager` handles task persistence
- Supports multi-tenant permission control (ROOT/ADMIN/USER permission levels)

##### Target Ownership

- Within an account, only one native Watch may own a resolved target, even while paused. Connector Watches do not participate in this target exclusivity.
- Connector Watches may share a target with any Watch. Repeating the same source and target creates another independent Watch; imports do not update or reactivate an existing Watch. The same source imported into different targets also gets separate Watches.
- Connector Watches are created before the initial import and held by the scheduler until that import records its result.

##### Task Scheduling & Execution
- `WatchScheduler` checks for due tasks every 60 seconds
- Default concurrency control prevents duplicate execution
- Due tasks automatically re-invoke `add_resource`
- Updates task's last execution time and next execution time

##### Task Management Operations
- **Create**: `watch_interval > 0` creates a new task subject to the target ownership rules above; incompatible occupancy returns `409 Conflict`.
- **Update or resume**: Use `PATCH /api/v1/watches/{task_id}` to change parameters or set `is_active: true`. Re-importing does not update or reactivate a task.
- **Pause or delete**: Use `PATCH /api/v1/watches/{task_id}` with `is_active: false` to pause, or `DELETE /api/v1/watches/{task_id}` to release the target. A native import with an explicit `to` and `watch_interval <= 0` pauses the single accessible Watch on that target; multiple accessible Watches produce `409 Conflict`. A one-off Connector import leaves existing Watches untouched.
- **Query**: Use the task ID, or the target URI when it identifies a single accessible Watch. URI lookup returns `409 Conflict` for multiple accessible Watches; use `task_id` to query, update, or delete an individual task.

#### add_resource

Add a resource to the knowledge base. The SDK supports local files/directories, URLs, and other sources. Raw HTTP calls accept remote URLs through `path` or uploaded local files through `temp_file_id`. Uploaded content is a static snapshot, so it cannot be combined with `watch_interval > 0`.

##### 1. Overview

This endpoint is the core entry point for resource management. It supports various resource sources and returns a `task_id` by default so callers can query processing status.

**Processing Flow**:
1. Identify and validate the resource source (URL or uploaded temporary file)
2. Resolve the target URI
3. Call the corresponding format Parser; `args.parse_mode` controls whether the converted Markdown body may be split
4. Build the directory tree and write to AGFS
5. Run post-ingest processing according to `processing_mode`: `semantic_and_vectors` generates semantic artifacts and vectors; `vectors_only` skips semantic understanding and only enqueues file vectorization
6. Return a `task_id` by default; callers confirm completion through the Task API
7. If `reason` is non-empty, append it to the fixed resource reason session and commit through the normal memory extraction pipeline so suitable user memories can reference the resource URI
8. Set up scheduled update task if `watch_interval` is specified

##### 2. Interface and Parameter Description

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| path | string | No | - | Remote resource URL (HTTP/HTTPS/Git). Mutually exclusive with `temp_file_id` |
| temp_file_id | string | No | - | Temporary upload file ID. Mutually exclusive with `path` |
| to | string | No | - | Final location for this import. If the target already exists, it is refreshed. Mutually exclusive with `parent` |
| parent | string | No | - | Parent Viking URI (resource placed under this directory). Mutually exclusive with `to` |
| as_item | bool | No | False | Import into a new directory as an [Item](retrieval.md) or reuse an existing Item root. Requires a directory target on commercial VikingDB |
| item_attrs | object | No | omitted | String map on the Item root. Requires `as_item=true` |
| create_parent | bool | No | False | Automatically create parent directory if it does not exist (server-side flag) |
| add_type | string | No | None | Explicit connector type; requires `path` and exact `to`, and cannot be combined with `parent` or `temp_file_id` |
| source_name | string | No | None | Source display name; uploaded files use their original filename when omitted |
| reason | string | No | "" | Reason for adding the resource. When non-empty, OpenViking runs it through the normal session memory extraction pipeline with the resource URI and records resource references in the resulting memory |
| instruction | string | No | "" | Processing instructions for semantic extraction (experimental feature) |
| wait | bool | No | False | Whether to wait for semantic processing and vectorization to complete before returning |
| timeout | float | No | None | Deprecated: accepted for compatibility and ignored; configure HTTP timeouts on the client |
| strict | bool | No | False | Strict scanner/parser checks; false allows partial first native imports only, while incomplete updates always fail |
| ignore_dirs | string | No | None | Directory names to ignore (comma-separated) |
| include | string | No | None | File patterns to include (glob) |
| exclude | string | No | None | File patterns to exclude (glob) |
| directly_upload_media | bool | No | True | Whether to directly upload media files |
| preserve_structure | bool | No | None | Whether to preserve directory structure |
| args | object | No | `{}` | Parser/accessor options; see the source-specific notes below. Core request fields remain outside `args`, except Connector-owned options described below. |
| watch_interval | float | No | 0 | Scheduled update interval (minutes). >0 creates a new Watch for a re-readable source, subject to target ownership rules; uploaded `temp_file_id` snapshots cannot be watched. <=0 creates no Watch: native imports with explicit `to` pause a single accessible task (409 if ambiguous), while Connector imports leave Watches untouched. Explicit `to` wins, otherwise the Watch binds to the imported `root_uri`. |
| is_active | bool | No | True | Initial Watch scheduling state. `false` requires `watch_interval > 0` and either `to` or `parent`. `parent` is supported for native Feishu URL and Git imports; Connector imports still require an exact `to`. The initial import still runs once and the Watch remains paused afterward |
| processing_mode | string | No | `semantic_and_vectors` | Post-ingest processing mode. `semantic_and_vectors` is the normal flow: generate semantic artifacts (`.abstract.md`, `.overview.md`) and vectors. `vectors_only` skips semantic understanding/VLM summarization and only vectorizes current resource files |
| tags | string[] | No | None | Explicit `k=v` retrieval tags written with generated vector records. An empty list with `replace` does not change existing tags |
| tag_mode | string | No | `replace` | Tag write mode: `replace`, `append`, or `clear`; `clear` removes existing tags without requiring `tags` and ignores supplied tag values |
| acl | object | No | None | Direct ACL for the final import root; requires manage. Omission preserves existing permissions. See [ACL API](admin-and-acl.md). |
| telemetry | TelemetryRequest | No | False | Whether to return telemetry data |

**Source-specific `args`**

- Native HTTPS Git imports and watches accept HTTP Basic credentials over TLS as `args.auth_config={"username":"oauth2","token":"..."}`; `username` defaults to `oauth2`. Git `branch` or `commit` remains at the top level of `args`.
- To import a private TOS object through its HTTP(S) URL, pass exactly one non-empty string: `args.tos_signature` (sent as `X-Tos-Signature`) or `args.tos_access` (sent as `X-Tos-Access`). TOS credentials are used only for the current HEAD/GET fetch, which is staged as a snapshot; they are not persisted to resource metadata or queue jobs.
- `args.parse_mode` accepts `default` (existing splitting behavior) or `no_split` (parse and convert each source document to one Markdown body).
- `args.site=true/false` forces/opts out of whole-site (sitemap/RSS) ingestion, `args.max_pages` etc. override the `webfeed` config; the recursive web crawler accepts `args.depth`, `args.max_pages`, `args.include_paths`, `args.exclude_paths`, `args.allow_external_links`, `args.skip_download_links`.
- Feishu user-token imports pass `args.feishu_access_token`.
- Application imports accept only `args.feishu_app_id`. It requires a host-injected provider registered with `set_feishu_client_assertion_provider_factory`; standalone Core reports missing credentials if no provider is available. A request App ID never borrows an Account default Secret.
- Explicit tenant tokens use `args.lark_file={"tenant_access_token":"..."}` for direct native document fetching. User and tenant tokens are mutually exclusive. Tenant tokens support one-time ingestion only; use application credentials for directories and Watches.
- `feishu.oauth_base_url` selects the OAuth endpoint; Public domains use the SDK OAuth defaults; custom domains require an explicit OAuth base URL. Async jobs and Watches preserve application identity in private auth state and reacquire tokens when restored.
- Core `add_resource` fields such as `path`, `to`, `watch_interval`, and `include` are not allowed inside `args`. Native imports also reject `args.exclude`; TOS Connector imports accept it with `args.tos_prefix`.

**Additional Notes**:
- `to` and `parent` cannot be specified together. `to` is the final save location: a missing target is created, and an existing target is refreshed. If the target is a directory, old files or subdirectories that are not produced by the current import may be removed. `parent` is the destination directory, and is the right option for adding a new resource under an existing directory; use `create_parent=true` or CLI `--parent-auto-create` when that directory should be created automatically. When the imported `root_uri` is the same as `to`, semantic and vector processing reuse unchanged content and process only the changed parts.
- Creating a resource requires write access to its target parent; updating an existing explicit `to` requires write access to that target. These checks run before the task is queued. Automatic naming uses actual URI occupancy, so an unreadable collision selects `_1`, `_2`, and so on instead of attempting an overwrite.
- With `wait=false`, native imports return `status=success` after queue submission; Connector imports return `status=accepted`. Neither means background processing has completed. Use the returned `task_id` for the final status.
- If both `to` and `parent` are omitted, the server may use the current user's `add_targets.resource_uri` override, then `server.user_config_defaults.add_targets.resource_uri`. If neither is set, legacy target resolution is unchanged.
- Resource targets may use public `viking://resources/...`, the home alias `viking://~/resources/...`, explicit user `viking://user/{user_id}/resources/...`, or peer `viking://user/{user_id}/peers/{peer_id}/resources/...` paths. The home alias is expanded to the canonical path using the authenticated request identity; the uid-less spelling `viking://user/resources/...` is rejected with an error pointing at `viking://~/resources/...`.
- `user_id` and `peer_id` path segments must be safe single-segment identifiers, for example `alice` or `web-visitor-alice`. Values with path separators, `.`, `..`, `:`, or `+` are rejected.
- `path` and `temp_file_id` cannot be specified together
- Raw HTTP calls for local files require first uploading via [temp_upload](#temp-upload) to obtain `temp_file_id`
- Only Git repository sources use full background import when `wait=false`; OpenViking performs repository preflight and target planning before returning the `task_id`.
- Native HTTPS Git credentials in `args.auth_config` remain request-local when `watch_interval <= 0`. When `watch_interval > 0`, OpenViking stores the repository-bound username/token in private watch state and restores it only for later Git fetches. The credentials are excluded from ordinary queue payloads and watch API/MCP/CLI responses. Git PATs have no generic refresh flow; rotate an expired or revoked token by recreating the watch. Legacy URL-embedded credentials such as `https://user:token@host/repo.git` remain accepted and are passed through unchanged; because that URL is also the source identifier, it may be recorded in process arguments, logs, queues, resource metadata, and watch state. Prefer `args.auth_config` for new integrations. Plaintext HTTP authentication and authenticated redirects for `args.auth_config` remain rejected.
- The token travels in the HTTPS request body. Keep diagnostic request-body dumping disabled in production because explicitly enabling it can record secrets.
- Memory generated from `reason` is extracted through the same pipeline as `session.commit`. It uses `reason`, the resource URI, available source name, and available directory abstract; it does not inspect or expand the full resource content. OpenViking writes to existing memory types such as `entities`, `events`, or `preferences`, not a dedicated resource memory directory.
- Deleting a resource leaves existing memory content and its resource references in place.
- Other sources with `wait=false` finish source parsing, target resolution, and AGFS writes before returning. Only semantic and embedding queues continue asynchronously.
- `processing_mode=vectors_only` does not call the VLM semantic-understanding stage and does not generate or refresh `.abstract.md` / `.overview.md`. For existing targets, it preserves existing semantic artifacts and existing semantic vectors. It still updates the resource tree, vectorizes current non-hidden files when `build_index=true`, and removes detail vectors for files deleted during refresh.
- `processing_mode` belongs to `add_resource`. The admin `reindex` API/CLI continues to use `mode` (`vectors_only`, `semantic_and_vectors`) for maintenance operations on already-ingested data.
- When `watch_interval > 0`, the watch task binds to `to` if provided; otherwise it binds to the `root_uri` returned by this import. If no stable `root_uri` is available, the request fails and asks for an explicit `to`.
- For Connector imports, `is_active=false` creates the paused Watch before submission. Native Feishu and Git imports carry `is_active` through the resource queue and create the Watch after resolving the imported resource URI. In both cases, the initial import still runs once and periodic scheduling remains disabled.
- Feishu/Lark app-token imports do not pass `args.feishu_access_token`. OpenViking keeps the existing app credential flow and the SDK obtains an app/tenant token from `app_id` and `app_secret`. This mode supports both one-time imports and `watch_interval > 0`.
- Wiki imports resolve the backing object type before routing. Wiki-backed Drive files are downloaded and parsed as ordinary files. Native Slides (`/slides/{token}` or a Wiki pointing to Slides) are exported to PPTX, then parsed by the configured built-in or Understanding backend. This also applies to Slides in recursive Wiki and Drive folder imports. The calling identity needs export/download permission; readable Wiki metadata alone is insufficient. Slides export has a 120-second timeout. Drive files and Slides exports are downloaded in chunks and stop when `args.feishu_max_download_bytes` is exceeded (default: 1 GiB per import, shared across members of a directory import).
- Feishu/Lark Mindnote URLs may use `/mindnote/{token}` or `/mindnotes/{token}`. Wiki URLs that resolve to `obj_type=mindnote` use the same reader. Mindnote uses the same authentication selection as other Feishu imports: `args.feishu_access_token` selects a user token, otherwise OpenViking falls back to the configured app/tenant token. The selected token must have `mindnote:node:read`.
- Mindnote node images use Feishu's Drive media API and the same token type as the Mindnote import. User-token imports forward the user token to media download; app-token imports use the configured app credentials. The selected token must allow `docs:document.media:download`. If media download is unavailable, the text import still succeeds and keeps the original image reference.
- Feishu/Lark one-time user-token imports pass `args={"feishu_access_token": "u-..."}` with `watch_interval <= 0`. OpenViking uses that user token only for the current import and does not store it.
- Feishu/Lark user-token watches pass `args={"feishu_access_token": "u-...", "feishu_refresh_token": "r-..."}` with `watch_interval > 0`; server-side application credentials refresh the user token.
- User-token watches use `FEISHU_APP_ID` and `FEISHU_APP_SECRET`, or `feishu.app_id` and `feishu.app_secret` in `ov.conf`. Feishu refresh tokens are bound to their issuing app, so the server-side credentials must match the supplied user token.
- Watch task token state and private application identity are stored in the internal `viking://resources/.watch_tasks.json` control file and hidden from watch API/MCP/CLI responses. If VikingFS file encryption is enabled, this control file is encrypted at rest; otherwise the server-side control file contains this private state in plaintext.
- For local directory inputs, scanning respects `.gitignore` files (root and nested) with standard Git semantics; `ignore_dirs`, `include`, and `exclude` further refine what is ingested.
- First native directory ingestion is best-effort in non-strict mode only when at least one selected file succeeds: failed files are reported in `meta.failed_files` while successful files are committed. Leaf failures from nested ZIP files are reported with archive-qualified paths such as `bundle.zip/path/to/file` and retain their remote task IDs. If no file succeeds, or the filters select no processable files, the task fails and no empty resource directory is retained.
- `args.parse_mode=no_split` still invokes the normal format Parser. PDF, Word, PowerPoint, HTML, and other supported documents are converted to Markdown, but heading-, paragraph-, and size-based splitting is skipped. A directory import applies this independently to each supported document and continues to honor `.gitignore`, filters, and `preserve_structure`. Directory files configured for Understanding fall back to their native Parser in this mode; a file type without native parsing support is recorded in `meta.failed_files` without preventing other selected files from succeeding.
- For a single-file input in `no_split` mode, when parsing produces exactly one visible file and `to` is omitted, that file is stored directly under the resolved parent (for example, `guide.md` becomes `viking://resources/guide.md`). No wrapper directory or directory-level `.abstract.md` / `.overview.md` is created. If parsing also produces images or other visible files, the wrapper directory is retained. An explicit `to` is always preserved as the exact final URI.
- `no_split` changes only the stored Markdown layout. Semantic processing, file vectorization, and any internal embedding chunking remain unchanged. Relative Markdown links are resolved against the same no-split output layout, so links do not point to split-only paths. Understanding is not called for directory files in this mode.
- To create or update plain text directly, use [content/write](#write) instead of `add_resource`. Semantic processing and embeddings are refreshed automatically after resource ingestion and content writes.

##### 3. Usage Examples

###### Non-strict first imports

For a new target's first native import, `strict=false` (the default) permits
successful documents to be committed when some selected documents fail. The
result reports `status="partial"`, `import_complete=false`, and `failed_files`.
`strict=true` refuses incomplete results. Unsupported formats and deliberate
filters retain the existing scanner behavior; no new import-policy option is added.

**Existing-target updates are unchanged:** actual read/parse failures reject the
round, even with `strict=false`. Old content, tags, indexes, target/child ACLs and
ancestor summaries are not deleted, quarantined or rebuilt. Complete updates use
the existing pipeline. Automatic source-revocation cleanup is outside this change.

The first-import gate checks the final URI under its target lock: the current
job owns the new reservation, the target has no business/summary content, the
account-scoped vector inventory is empty. Completed Task and Watch execution
history is not queried: after all old content, metadata and index/ACL records
have been removed, the same URI can be newly reserved for a partial import.
Old empty directories, orphan index/ACL records, and a retry after a partial
import are updates, not first imports. Inventory errors
fail closed, including when `build_index=false`.

Authentication failures, root access failures and zero successful documents still
fail. Async acceptance is not completion; inspect the Task result. A Watch's first
partial result does not advance the source checkpoint. Later Watch rounds are
updates and refuse incomplete snapshots. The change provides no cross-store
atomic transaction or rollback guarantee. Delegated Connectors retain their
existing external processing behavior.

```python
await client.add_resource(
    "https://example.feishu.cn/wiki/your_node",
    to="viking://resources/new-docs",
    options={"strict": False, "args": {"feishu_recursive": True},
             "watch_interval": 60},
)
```

CLI defaults to non-strict first imports; `--strict` requires a complete first
import. REST uses its existing `strict` field; MCP uses the non-strict default.

These examples use the default asynchronous mode without waiting parameters. Save the returned `task_id` and query the [Task API](system-and-ops.md). Read summaries or search the imported content only after the task reaches `completed`.

**HTTP API**

```
POST /api/v1/resources
Content-Type: application/json
```

```bash
# Add resource from URL
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "path": "https://example.com/guide.md",
    "reason": "User guide documentation"
  }'

# Import and watch a private HTTPS Git repository
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "path": "https://git.example.com/team/private-repo.git",
    "to": "viking://resources/private-repo",
    "watch_interval": 60,
    "args": {
      "branch": "main",
      "auth_config": {
        "username": "oauth2",
        "token": "replace-with-your-token"
      }
    }
  }'

# Add a resource and only build vectors, without VLM semantic understanding
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "path": "https://example.com/guide.md",
    "to": "viking://resources/guide",
    "processing_mode": "vectors_only"
  }'

# Recursively crawl a site: expand along same-host links; depth bounds
# how many levels, max_pages bounds how many pages are collected
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "path": "https://docs.openviking.ai/en/getting-started/01-introduction",
    "args": { "depth": 1, "max_pages": 10 }
  }'

# Add from local file (requires temp_upload first)
TEMP_FILE_ID=$(
  curl -s -X POST http://localhost:1933/api/v1/resources/temp_upload \
    -H "X-API-Key: your-key" \
    -F "file=@./documents/guide.md" \
  | jq -r '.result.temp_file_id'
)

curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d "{
    \"temp_file_id\": \"$TEMP_FILE_ID\",
    \"to\": \"viking://resources/guide.md\",
    \"reason\": \"User guide\"
  }"

# Add to the current user's private resource root
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d "{
    \"temp_file_id\": \"$TEMP_FILE_ID\",
    \"parent\": \"viking://~/resources/docs\",
    \"create_parent\": true
  }"

# Add retrieval tags with the generated vector records for search/find filters
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d "{
    \"temp_file_id\": \"$TEMP_FILE_ID\",
    \"to\": \"viking://resources/tagged-guide.md\",
    \"tags\": [\"team=search\", \"env=test\"],
    \"tag_mode\": \"replace\"
  }"

# Add a Feishu document with a one-time user access token
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "path": "https://example.feishu.cn/docx/doc_token",
    "args": {
      "feishu_access_token": "u-..."
    }
  }'

# Add a Feishu Mindnote (a wiki URL backed by Mindnote is also supported)
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "path": "https://example.feishu.cn/mindnote/mindnote_token",
    "args": {
      "feishu_access_token": "u-..."
    }
  }'

# Add a Feishu document with scheduled user-token refresh
curl -X POST http://localhost:1933/api/v1/resources \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "path": "https://example.feishu.cn/docx/doc_token",
    "to": "viking://resources/feishu/doc",
    "watch_interval": 1440,
    "args": {
      "feishu_access_token": "u-...",
      "feishu_refresh_token": "r-...",
      "feishu_app_id": "cli_...",
      "feishu_app_secret": "..."
    }
  }'
```

**Python SDK**

```python
from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

# Add local file
result = client.add_resource(
    path="./documents/guide.md",
    options={"reason": "User guide documentation"},
)
print(f"Task ID: {result['task_id']}")

# Parse each document to Markdown without splitting its body
result = client.add_resource(
    path="./documents",
    options={"args": {"parse_mode": "no_split"}},
)

# Add from URL to specific location
result = client.add_resource(
    path="https://example.com/api-docs.md",
    to="viking://resources/external/api-docs.md",
    options={"reason": "External API documentation"},
)

# Recursively crawl a site (same-host BFS; depth levels, max_pages cap)
result = client.add_resource(
    path="https://docs.openviking.ai/en/getting-started/01-introduction",
    options={
        "args": {"depth": 1, "max_pages": 10},
    },
)

# Recursive crawl with path-prefix filters, also downloading file links
result = client.add_resource(
    path="https://docs.openviking.ai/",
    options={
        "args": {
            "depth": 2,
            "max_pages": 50,
            "include_paths": ["/en/"],
            "exclude_paths": ["/changelog"],
            "skip_download_links": False,
        },
    },
)

# Add to the current user's private resource root
result = client.add_resource(
    path="./documents/guide.md",
    parent="viking://~/resources/docs",
    options={
        "create_parent": True,
    },
)

# Check the latest import task; use its results after it reaches completed
print(client.get_task(result["task_id"]))

# Enable scheduled updates for a re-readable URL
client.add_resource(
    path="https://example.com/guide.md",
    to="viking://resources/guide.md",
    options={
        "watch_interval": 60,  # Update every 60 minutes
    },
)

# Add a Feishu document with a one-time user access token
client.add_resource(
    path="https://example.feishu.cn/docx/doc_token",
    options={"args": {"feishu_access_token": "u-..."}},
)

# Add a Feishu Mindnote with an explicit user token
client.add_resource(
    path="https://example.feishu.cn/mindnote/mindnote_token",
    options={"args": {"feishu_access_token": "u-..."}},
)

# Add a Feishu document with scheduled user-token refresh
client.add_resource(
    path="https://example.feishu.cn/docx/doc_token",
    to="viking://resources/feishu/doc",
    options={
        "watch_interval": 1440,
        "args": {
            "feishu_access_token": "u-...",
            "feishu_refresh_token": "r-...",
            "feishu_app_id": "cli_...",
            "feishu_app_secret": "...",
        },
    },
)
```

**TypeScript SDK**

```typescript
const task = await client.addResource("https://example.com/docs", {
  to: "viking://resources/docs/",
  args: { parse_mode: "no_split" },
});
console.log(task.task_id);
```

**Go SDK**

```go
result, err := client.AddResource(ctx, "./documents/guide.md", &openviking.AddResourceOptions{
    Reason: "User guide documentation",
    Args:   map[string]any{"parse_mode": "no_split"},
})
if err != nil {
    return err
}
fmt.Println(result["task_id"])
```

**Response Example**

**HTTP API Response (default asynchronous mode)**

```json
{
  "status": "ok",
  "result": {
    "status": "success",
    "root_uri": "viking://resources/guide",
    "task_id": "uuid-xxx"
  }
}
```

Use the returned `task_id` to poll `/api/v1/tasks/{task_id}` for queue completion. For Git repository sources with `wait=false`, the same endpoint tracks the full background import and the completed task result contains the full import result, including `queue_status`.

---

<a id="watch-management"></a><a id="add_skill"></a>

#### temp_upload

Upload a temporary file for subsequent importing of local files via [add_resource](#add-resource) or [add_skill](skills.md).

##### 1. Overview

This endpoint uploads a local file into temporary server-managed storage and returns a `temp_file_id` for subsequent API calls. This is a helper endpoint typically not called directly but used automatically via the SDK or CLI.

**Processing Flow**:
1. Receive uploaded file
2. Choose temporary upload backend based on `upload_mode`
3. Save the file and record original filename
4. Return temporary file ID

##### 2. Interface and Parameter Description

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| file | UploadFile | Yes | - | Uploaded file (multipart/form-data) |
| telemetry | bool | No | False | Whether to return telemetry data |
| upload_mode | string | No | `"local"` | Temporary upload mode. `local` keeps the existing single-node behavior. `shared` uploads to shared temporary storage for distributed deployments. |

Notes:

- The default is `local`, so existing clients keep the original behavior unless they explicitly opt into `shared`.
- Use `upload_mode=shared` only when you explicitly want distributed shared temporary uploads.
- `shared` mode returns a `temp_file_id` in the `shared_<upload_id>` form. The same account can consume it repeatedly while it remains available.
- New shared uploads create an internal `viking://upload/<created_at_ms>-<uuid>/` directory containing `content` and `meta`. The 13-digit Unix-millisecond timestamp in the directory name is the upload creation time; `meta` is written last and marks a completed upload. These objects are not part of the normal filesystem browsing surface.
- Shared uploads remain for `server.temp_upload.ttl_seconds` (12 hours by default). Each new shared upload makes one listing of the internal upload root, parses the creation timestamp from each first-level upload directory, and recursively removes expired directories without relying on filesystem modification times.

##### 3. Usage Examples

**HTTP API**

```
POST /api/v1/resources/temp_upload
Content-Type: multipart/form-data
```

```bash
curl -X POST http://localhost:1933/api/v1/resources/temp_upload \
  -H "X-API-Key: your-key" \
  -F "file=@./documents/guide.md"
```

Distributed / shared upload:

```bash
curl -X POST http://localhost:1933/api/v1/resources/temp_upload \
  -H "X-API-Key: your-key" \
  -F "file=@./documents/guide.md" \
  -F "upload_mode=shared"
```

**Python SDK**

The `add_resource`, `add_skill` and other endpoints in the Python SDK automatically handle local file uploads, no need to call this endpoint manually. To opt into distributed shared temporary uploads in HTTP client mode, set `upload.mode` to `"shared"` in `ovcli.conf`.

**Go SDK**

`client.AddResource`, `client.AddSkill`, `client.ImportOVPack`, and
`client.RestoreOVPack` automatically call `temp_upload` for local files. Set
`openviking.Config{UploadMode: "shared"}` to request shared temporary uploads.

**Response Example**

```json
{
  "status": "ok",
  "result": {
    "temp_file_id": "upload_abc123def456.md"
  },
  "telemetry": {
    "operation_id": "550e8400-e29b-41d4-a716-446655440000"
  }
}
```

Possible shared response:

```json
{
  "status": "ok",
  "result": {
    "temp_file_id": "shared_7f3c1b8d4f2e4b1bb0f6e8b2d9a4c123"
  }
}
```

---

#### Shared resource operations

These HTTP endpoints apply the corresponding [filesystem operations](filesystem.md) to children of `viking://resources/`. The shared root itself, other namespaces and paths containing `.` or `..` segments are rejected. Copy and move validate both source and destination. Authentication and filesystem ACL checks apply.

#### Copy a Shared Resource

Copy a file or directory together with its vector records. Overwrite, merge, and rollback follow the filesystem copy operation.

**HTTP**

```http
POST /api/v1/resources/cp
```

| Body parameter | Type | Required | Default | Description |
|----------------|------|----------|---------|-------------|
| `from_uri` | string | Yes | - | Source shared resource URI |
| `to_uri` | string | Yes | - | Destination shared resource URI |
| `recursive` | boolean | No | `false` | Must be true when copying a directory |

```bash
curl -X POST http://localhost:1933/api/v1/resources/cp \
  -H "X-API-Key: your-key" \
  -H "Content-Type: application/json" \
  --data '{"from_uri":"viking://resources/guide.md","to_uri":"viking://resources/guide-copy.md","recursive":false}'
```

The success response uses `status: "ok"` and includes `from`, `to`, and
`recursive` in `result`.

#### Move or Rename a Shared Resource

Move a resource within the shared subtree. Both URIs must be children of
`viking://resources/`, with the same namespace restrictions as copying.

**HTTP**

```http
POST /api/v1/resources/mv
```

| Body parameter | Type | Required | Description |
|----------------|------|----------|-------------|
| `from_uri` | string | Yes | Source shared resource URI |
| `to_uri` | string | Yes | Destination shared resource URI |

```bash
curl -X POST http://localhost:1933/api/v1/resources/mv \
  -H "X-API-Key: your-key" \
  -H "Content-Type: application/json" \
  --data '{"from_uri":"viking://resources/guide-copy.md","to_uri":"viking://resources/guide-renamed.md"}'
```

The success response uses `status: "ok"` and includes `from` and `to` in
`result`.

#### Delete a Shared Resource

Delete a child of `viking://resources/`. This operation requires MANAGE access,
removes associated vector records, refreshes parent semantic metadata, and
synchronizes affected watches.

Existing memories retain their content and `resource_refs`, including memories
generated from `reason` during import.

**HTTP**

```http
DELETE /api/v1/resources?uri={uri}
```

| Query parameter | Type | Required | Default | Description |
|-----------------|------|----------|---------|-------------|
| `uri` | string | Yes | - | Shared resource URI to delete; the shared root is not allowed |
| `recursive` | boolean | No | `false` | Delete a directory recursively |
| `wait` | boolean | No | `true` | Confirm that the deletion task has completed |

```bash
curl -X DELETE "http://localhost:1933/api/v1/resources" \
  -H "X-API-Key: your-key" \
  --get \
  --data-urlencode "uri=viking://resources/guide-renamed.md" \
  --data-urlencode "recursive=false" \
  --data-urlencode "wait=true"
```

The success response includes the deleted `uri` in `result`. With `wait=false`,
use the returned `task_id`, when present, to
track completion through the [Task API](system-and-ops.md).

---

---

## Content

The Content API reads L0/L1/L2 content, writes text, and maintains semantic and vector indexes for stored content.

#### abstract()

Read the target object's abstract: directories return the L0 summary from `.abstract.md`, excluding the OKF header; files return the stored `abstract` from their L2 vector record without reading the body or generating a summary on demand. Directory abstracts have a default limit of 256 characters; this is not a token count.

File URIs return the file's own abstract instead of falling back to the parent directory. An empty or unset abstract in an existing record returns an empty string; a missing file or L2 index record returns `NOT_FOUND`. A file's abstract may lag behind its current body.

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| uri | str | Yes | - | File or directory Viking URI |

**Python SDK**

```python
abstract = client.abstract(uri="viking://resources/docs/")
print(f"Abstract: {abstract}")
# Output: "Documentation for the project API, covering authentication, endpoints..."
```

**TypeScript SDK**

```typescript
const abstract = await client.abstract("viking://resources/docs/");
console.log(abstract);
```

**Go SDK**

```go
abstract, err := client.Abstract(ctx, "viking://resources/docs/")
if err != nil {
    return err
}
fmt.Println(abstract)
```

**HTTP API**

```
GET /api/v1/content/abstract?uri={uri}
```

```bash
curl -X GET "http://localhost:1933/api/v1/content/abstract?uri=viking://resources/docs/" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": "Documentation for the project API, covering authentication, endpoints..."
}
```

---

#### overview()

Read the L1 overview for a directory, excluding the OKF header.

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| uri | str | Yes | - | Viking URI (must be a directory) |

**Python SDK**

```python
overview = client.overview(uri="viking://resources/docs/")
print(f"Overview:\n{overview}")
```

**TypeScript SDK**

```typescript
const overview = await client.overview("viking://resources/docs/");
console.log(overview);
```

**Go SDK**

```go
overview, err := client.Overview(ctx, "viking://resources/docs/")
if err != nil {
    return err
}
fmt.Println(overview)
```

**HTTP API**

```
GET /api/v1/content/overview?uri={uri}
```

```bash
curl -X GET "http://localhost:1933/api/v1/content/overview?uri=viking://resources/docs/" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": "## docs/\n\nContains API documentation and guides..."
}
```

---

#### read()

Read the complete text of an L0, L1, or L2 file.

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| uri | str | Yes | - | Viking URI (e.g. `viking://resources/docs/api.md`) or a 32-character hex vector record `id` (returned by `stat()`) |
| offset | int | No | 0 | Starting line number (0-indexed) |
| limit | int | No | -1 | Number of lines to read, `-1` means read to end |
| with_meta | bool | No | false | Read stored metadata including `timestamp_version`; Python uses `with_meta`, TypeScript uses `withMeta`, Go uses `ReadMeta()`, CLI uses `--with-meta` |
| raw | bool | No | false | Skip default sanitization and MEMORY_FIELDS cleanup, and restore Skill/Session placeholders according to Privacy settings. Live Context nodes return only their stored definition without tool execution. In Python, use `client.read_raw(uri)`. |

**Notes**

- A complete Live Context read (`raw=false`, `offset=0`, `limit=-1`) returns the node definition and body guidance followed by the evaluated tool result under `## Live Result`. Paginated reads do not execute the tool.
- `read()` accepts file URIs only. Passing an existing directory URI returns `INVALID_ARGUMENT` (`400`), not `NOT_FOUND`. This error carries a structured `details` payload — `details.expected` is `"file"`, `details.actual` is `"directory"`, and `details.resource` is the offending URI (present on the HTTP path) — so clients can detect a file-vs-directory mismatch programmatically (for example, fall back to `list`) instead of string-matching the message.
- `read()` (including `raw=true`) rejects known binary file types (images, audio, video, PDFs, Office documents, archives, executables, etc.) with `INVALID_ARGUMENT` (`400`) and `details: {"resource": "<uri>", "expected": "text", "actual": "binary"}`, pointing callers to `GET /api/v1/content/download` and `ov get`. Text formats such as `.svg` and `.ts` remain readable.
- Instead of a Viking URI, you may pass the 32-character hex `id` returned by `stat()` for a file. The server looks up the URI via the vector index and applies the same permission checks. Because indexing is asynchronous, a newly returned ID might not be resolvable immediately; lookup also fails if the corresponding vector record has been deleted. In both cases, the server returns `NOT_FOUND` and indicates that the data may not have been indexed yet or may have been deleted.
- Public URI parameters accept `resources`, `user`, and `agent` scopes. For session files, use `viking://user/{user_id}/sessions/{session_id}/messages.jsonl` or the current user's `viking://~/sessions/{session_id}/messages.jsonl` home alias. The old `viking://session/...` scope and internal scopes such as `temp` and `queue` return `INVALID_URI`.
- Sensitive information handling: normal reads (`raw=false`) preserve existing placeholders and replace matching registered values with placeholders when enabled by `privacy.mode`. For files outside Skills and Sessions, automatic replacement is enabled only in `auto_strict` mode. Use `raw=true` to skip automatic replacement; Skill and Session placeholders are then restored if `privacy.restore=true`. Restoration affects only the returned content, not the stored file; see [Privacy Configs](../../concepts/security-and-privacy.md).

**Python SDK**

```python
content = client.read(uri="viking://resources/docs/api.md")
print(f"Content:\n{content}")
```

**TypeScript SDK**

```typescript
const content = await client.read("viking://resources/docs/api.md", 0, -1);
console.log(content);
```

**Go SDK**

```go
content, err := client.Read(ctx, "viking://resources/docs/api.md", 0, -1)
if err != nil {
    return err
}
fmt.Println(content)
```

**HTTP API**

```
GET /api/v1/content/read?uri={uri}
```

```bash
curl -X GET "http://localhost:1933/api/v1/content/read?uri=viking://resources/docs/api.md" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": "# API Documentation\n\nFull content of the file..."
}
```

The HTTP envelope adds `meta` (`null` by default). With `with_meta=true`, it contains `{"timestamp_version":1796601600123}` from a fresh stat before reading; ordinary reads add no version stat. Line slicing and Privacy projections retain this version; live MCP output and unavailable versions return `null`.
Python/TypeScript `read()` keep returning strings by default; `with_meta=True` / `withMeta: true` returns `{content, meta}` (Python `meta["timestamp_version"]`, TypeScript `meta.timestampVersion`). Go uses `ReadMeta()` with `Meta.TimestampVersion`.
Versions derive from the stored modification time in Unix milliseconds; `modTime` is unchanged. S3 retains second precision, and reads do not lock writers: versions are not unique revisions and metadata/body are not an atomic snapshot. Use `expected_sha256` as well when byte identity is required.

---

#### write()

Write a file and automatically refresh related semantics and vectors.

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| uri | str | Yes | - | File URI to write |
| content | str | Yes | - | New content to write |
| mode | str | No | `replace` | `replace` overwrites an existing file or creates a missing file; `append` appends to an existing file or creates a missing file; `create` is a compatibility alias for `replace` |
| wait | bool | No | `false` | Wait for background semantic/vector refresh |
| use_snapshot | bool | No | `false` | Save the written file as a snapshot under the content lock|
| defer_processing | bool | No | `false` | For indexed namespaces, save content without scheduling semantic or vector processing; FILE_ONLY processing is unchanged |
| timeout | float | No | None | Deprecated: accepted for compatibility and ignored; configure HTTP timeouts on the client |
| tags | string[] | No | Unset | Explicit retrieval tags for the written file, for example `["team=search", "env=prod"]` |
| tag_mode | string | No | `replace` | Tag update mode: `replace` overwrites tags, `append` merges by key, and `clear` removes existing tags without requiring `tags` |
| resolve_conflicts | bool | No | false | Resolve conflicts |
| expected_timestamp_version | integer | No | None | Require the observed timestamp version from a versioned read to match before writing |

**Notes**

- `expected_timestamp_version` is checked with a fresh backend stat under the write lock. A changed version or missing file returns `CONFLICT` (HTTP 409) before content, snapshots, or indexing tasks are written. Omitted or `null` preserves the existing behavior; `0` is a valid version. Empty strings, numeric strings, booleans, floats, and negative values are rejected.
- Timestamp CAS errors include `details.conflict_type="timestamp_version_mismatch"`, `expected_timestamp_version`, and `actual_timestamp_version` (null when the target is missing or its version is unavailable). Batch `conflicts` preserves these details.
- CacheFS query metadata retains milliseconds in the `v2` cache namespace. During rolling upgrades, bypass query caching until all writers use `v2`, because old writers only invalidate `v1`. Old entries expire when a TTL is configured; non-expiring entries and the old index require separate cleanup after the upgrade.
- Use the Skill API to edit an installed Skill, including files inside its `resources/` and `memories/` directories. This applies to every combination of `wait` and `defer_processing`.
- `replace`, `append`, and the `create` compatibility alias create a missing target file. `append` uses the supplied content as the initial file content in that case; `create` otherwise behaves exactly like `replace`. Directory targets return `INVALID_ARGUMENT` (HTTP 400) before timestamp comparison.
- Creating a missing file with any mode only accepts text-writable extensions: `.md`, `.txt`, `.json`, `.yaml`, `.yml`, `.toml`, `.py`, `.js`, `.ts`. Parent directories are created automatically for every write mode.
- Existing `.abstract.md` and `.overview.md` bodies may be updated, but public APIs cannot create them. A body-only request preserves stored OKF metadata; a full-OKF request must match the stored metadata. Unknown metadata fields are silently dropped. A sidecar body write rebuilds only the directory's existing L0/L1 vectors and does not regenerate semantics.
- A single write creates a persistent content-write task only when both flags are false. In that case it returns a `task_id` after saving the file.
- With `wait=true`, the request saves the file and completes its summaries and search index updates before returning. Directory summaries follow the existing change threshold. Eligible parents are submitted as independent semantic refresh tasks. The write waits for submission, and the worker updates the directory summaries in the background.
- `defer_processing=true` takes precedence over `wait`. It saves the file and, if requested, its snapshot under the same lock. Indexed namespaces report `deferred` for the semantic and vector statuses. Run `reindex()` when the new content should be searchable. Deferral cannot be combined with an effective tags or ACL update or with `resolve_conflicts=true`.
- Both direct modes omit `task_id`. File-only namespaces such as `viking://system/` report `skipped` for both indexing statuses and do not support reindexing.
- Use `processing_mode` to select the indexing work. The public API rejects the removed `regenerate_semantics` and `revectorize` flags.
- If indexing the file fails after the content is committed, the API returns an error and the saved content remains readable.
- When non-empty `tags` are supplied, tags are included in the file's first vector upsert rather than updated after processing. Omitting `tags`, or using `tags: []` with `tag_mode: "replace"`, preserves existing tags. Use `tag_mode: "clear"` to remove all existing tags; `clear` ignores any supplied tag values.
- `resolve_conflicts=true` indicates that the edit is intended to resolve conflicts.

**Python SDK**

```python
result = client.write(
    uri="viking://resources/docs/api.md",
    content="# Updated API\n\nFresh content.",
    mode="replace",
    options={"tags": ["team=search", "env=prod"], "tag_mode": "replace"},
)
print(result["root_uri"])
```

**TypeScript SDK**

```typescript
await client.write("viking://resources/docs/new.md", "# New document\n", {
  tags: ["team=search", "env=prod"],
  tagMode: "replace",
});
```

**Go SDK**

```go
result, err := client.Write(
    ctx,
    "viking://resources/docs/api.md",
    "# Updated API\n\nFresh content.",
    &openviking.WriteOptions{
        Mode: "replace",
        Tags: []string{"team=search", "env=prod"},
        TagMode: "replace",
    },
)
if err != nil {
    return err
}
fmt.Println(result["root_uri"])
```

**HTTP API**

```
POST /api/v1/content/write
```

```bash
curl -X POST "http://localhost:1933/api/v1/content/write" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "uri": "viking://resources/docs/api.md",
    "content": "# Updated API\n\nFresh content.",
    "mode": "replace",
    "tags": ["team=search", "env=prod"],
    "tag_mode": "replace"
  }'
```

**Response when `wait=true` and refresh completes**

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
    "semantic_status": "complete",
    "vector_status": "complete",
    "queue_status": null
  }
}
```

---

#### batch_write()

Write multiple files below one Resource or Memory directory, then refresh the affected semantic and vector indexes once after all writes finish.

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `root_uri` | string | Yes | - | Existing Resource or Memory directory containing every target |
| `operations` | array | Yes | - | File writes to validate and apply |
| `wait` | boolean | No | `true` | Wait for semantic/vector refresh |
| `use_snapshot` | boolean | No | `false` | Save successful writes in one snapshot before releasing content locks |
| timeout | float | No | None | Deprecated: accepted for compatibility and ignored; configure HTTP timeouts on the client |
| `telemetry` | boolean/object | No | `false` | Include operation telemetry |
| `processing_mode` | string | No | `semantic_and_vectors` | One processing mode for the whole batch: `semantic_and_vectors` or `vectors_only` |
| `defer_processing` | boolean | No | `false` | For indexed namespaces, save files without scheduling semantic or vector work; the caller schedules later processing. FILE_ONLY processing is unchanged |
| `skip_conflicts` | boolean | No | `false` | Preserve targets that fail revision or existence guards and return their conflict details while compatible operations continue |

Each operation contains:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `uri` | string | Yes | Target file URI below `root_uri` |
| `content` | string | Conditional | UTF-8 text; exactly one of `content` and `content_base64` is required |
| `content_base64` | string | Conditional | Base64-encoded bytes; not supported for Memory targets |
| `mode` | string | No | `replace` (default), `append`, `create`, or `upsert` |
| `expected_sha256` | string | No | Require the existing bytes to match this lowercase SHA-256 digest |
| `expected_timestamp_version` | integer | No | Check the file timestamp version under the batch locks before any writes; omitted or `null` disables the check; must otherwise be a nonnegative integer |
| `if_absent` | boolean | No | Create only when the target does not exist; incompatible with `expected_sha256`, `expected_timestamp_version`, and `append` |
| `resolve_conflicts` | boolean | No | Treat this replacement as manual conflict resolution for an existing Resource Markdown file |
| `tags` | string[] | No | - | Explicit retrieval tags for this file |
| `tag_mode` | string | No | `replace` | Tag write mode for this file: `replace`, `append`, or `clear` |
| `acl` | object | No | - | Direct ACL for this file; requires manage permission on the file |

**Notes**

- Operation count, individual file size, and total content size have no application-level quotas.
- All targets must be files below `root_uri`, use the same context type, and have unique canonical URIs.
- Resource targets may use any safe file extension; Memory targets retain the text extension allowlist and do not accept binary content.
- `create`, `replace`, and `upsert` are compatible spellings for setting the requested final body: they overwrite an existing file and create a missing one. `append` appends when the file exists and creates it with the supplied body when it does not.
- `processing_mode` applies to the whole batch; operations cannot mix semantic modes. `vectors_only` maintains changed-file vectors without refreshing parent semantics.
- `tags`, `tag_mode`, and `acl` apply per operation. Tags travel with the file's first vector upsert; `clear` does not require `tags` and ignores supplied tag values.
- `expected_sha256` and `if_absent` are checked while all target locks are held. With `skip_conflicts=true`, failed guards are returned in `conflicts` without overwriting those targets; permission, transport, and write failures remain errors.
- `expected_timestamp_version` follows the same conflict handling. Every operation is checked before any writes; it may be combined with `expected_sha256` to require both guards to pass.
- Directory targets are classified before timestamp comparison: they return `INVALID_ARGUMENT` unless `skip_conflicts=true`, which records a directory conflict and skips that operation.
- `resolve_conflicts=true` compares the previous and edited Markdown, preserves conflict history, and updates `has_conflict` and `conflict_num` tags. It applies to `replace` and its `create` compatibility alias, requires text content, and cannot be combined with `defer_processing`; non-existing, non-Resource, non-Markdown, `append`, and `upsert` targets keep ordinary write behavior.
- The batch acquires exact locks for all targets before validating and writing. Disjoint files can be written concurrently. Overlapping writes and parent-directory moves or deletions still conflict. File locks protect the batch and its associated work. Parent refresh runs independently.
- Batch writes submit changes once per direct parent directory. Parent refreshes run independently under the same rules as `write()`.
- An underlying I/O failure can still leave writes completed earlier in the batch visible.
- Existing `.abstract.md` and `.overview.md` bodies may be replaced or appended. OpenViking preserves and validates protected OKF metadata and rebuilds only the directory's existing L0/L1 vectors for these operations.
- `semantic_status` and `vector_status` report semantic and vector work tracked by the batch. Parent directory refresh runs in a separate task.
- Every successful request creates one persistent `content_batch_write` Task. Without deferral, it enqueues one root message on the `ContentWrite` QueueFS queue; the default SQLite QueueFS backend persists that message, while `backend=memory` does not survive process exit. `wait=false` returns `task_id` after enqueue; `wait=true` waits for terminal completion and omits `task_id`.
- For indexed namespaces, `defer_processing=true` creates no `ContentWrite`, `Semantic`, or `Embedding` QueueFS message: the Task is completed directly after the content commit. `wait=false` returns an already-terminal `task_id`; `wait=true` reads the same terminal result and omits `task_id`. With `use_snapshot=true`, successful writes are saved in one snapshot before the Task completes. The caller schedules later processing, for example with `reindex()`. Effective tags/ACL updates and `resolve_conflicts=true` are rejected in this mode.
- FILE_ONLY batches keep their existing behavior with either value of `defer_processing`: semantic/vector statuses are `skipped`, and a `ContentWrite` root message completes the Task without indexing. `wait=false` returns after enqueue; `wait=true` waits for that Task. Namespace and parameter validation still applies, and FILE_ONLY targets do not support reindex.
- If formal content commits but asynchronous refresh enqueue fails, the body is kept. Re-run with the final body using `replace`, `create`, or `upsert`; do not blindly replay an already-successful `append`, because it would append twice.

**Python SDK**

```python
result = client.batch_write(
    root_uri="viking://resources/wiki",
    operations=[
        {
            "uri": "viking://resources/wiki/new.md",
            "content": "# New page\n",
            "mode": "upsert",
        },
        {
            "uri": "viking://resources/wiki/existing.md",
            "content": "# Updated page\n",
            "mode": "replace",
            "resolve_conflicts": True,
        },
    ],
    wait=True,
)
```

**TypeScript SDK**

```typescript
const result = await client.batchWrite("viking://resources/wiki", [
  {
    uri: "viking://resources/wiki/new.md",
    content: "# New page\n",
    mode: "upsert",
  },
]);
console.log(result);
```

**Go SDK**

```go
content := "# New page\n"
result, err := client.BatchWrite(ctx, "viking://resources/wiki", []openviking.BatchWriteOperation{
    {URI: "viking://resources/wiki/new.md", Content: &content, Mode: "upsert"},
}, nil)
if err != nil {
    return err
}
fmt.Println(result)
```

**HTTP API**

```
POST /api/v1/content/batch-write
```

```bash
curl -X POST http://localhost:1933/api/v1/content/batch-write \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "root_uri": "viking://resources/wiki",
    "operations": [
      {
        "uri": "viking://resources/wiki/new.md",
        "content": "# New page\n",
        "mode": "upsert"
      }
    ],
    "wait": true
  }'
```

**Response when `wait=true` and refresh completes**

```json
{
  "status": "ok",
  "result": {
    "root_uri": "viking://resources/wiki",
    "created": ["viking://resources/wiki/new.md"],
    "updated": [],
    "unchanged": [],
    "semantic_status": "complete",
    "vector_status": "complete",
    "queue_status": {
      "Semantic": {
        "processed": 1,
        "error_count": 0,
        "errors": []
      }
    }
  }
}
```

The CLI does not currently expose batch write directly.

---

#### download()

Download a file as raw bytes. This is intended for images, PDFs, and other non-text content. The response uses `application/octet-stream` and returns the filename through `Content-Disposition`.

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `uri` | string | Yes | File URI to download |

**Python SDK**

```python
from pathlib import Path

Path("logo.png").write_bytes(
    client.download_bytes("viking://resources/images/logo.png")
)
```

**TypeScript SDK**

```typescript
import { writeFile } from "node:fs/promises";

const bytes = await client.downloadBytes("viking://resources/images/logo.png");
await writeFile("logo.png", bytes);
```

**Go SDK**

```go
// Requires the os package.
data, err := client.DownloadBytes(ctx, "viking://resources/images/logo.png")
if err != nil {
    return err
}
if err := os.WriteFile("logo.png", data, 0600); err != nil {
    return err
}
```

**HTTP API**

```http
GET /api/v1/content/download?uri={uri}
```

```bash
curl --get http://localhost:1933/api/v1/content/download \
  -H "X-API-Key: your-key" \
  --data-urlencode "uri=viking://resources/images/logo.png" \
  --output logo.png
```

**Response**

On success, the endpoint returns HTTP `200` with the raw file bytes instead of the standard JSON envelope:

```http
HTTP/1.1 200 OK
Content-Type: application/octet-stream
Content-Disposition: attachment; filename*=UTF-8''logo.png

<binary body>
```

`ov get <uri> <local-path>` downloads through the HTTP API above and writes the file to a local path.

---

#### ensure_directory_index()

Ensure semantic indexes for one existing directory without replacing its L0/L1 content or tags. If both `.abstract.md` and `.overview.md` are absent, create only L0 using `fallback_abstract`. Existing summaries remain unchanged; only missing indexes are built, without an LLM call. Files, unsupported namespaces, empty or malformed summaries, and permission failures return errors.

**Python SDK**

```python
result = client.ensure_directory_index(
    uri="viking://resources/project/",
    fallback_abstract="This is the compile generated folder",
    wait=True,
)
client.set_tags(
    uri="viking://resources/project/",
    tags=["compile_target=true"],
    mode="append",
    recursive=False,
)
```

TypeScript exposes `client.ensureDirectoryIndex(uri, fallbackAbstract, { wait: true })`; Go exposes `client.EnsureDirectoryIndex(ctx, uri, fallbackAbstract, nil)` with readiness waiting enabled by default.

**HTTP API**

```http
POST /api/v1/content/ensure_directory_index
Content-Type: application/json

{
  "uri": "viking://resources/project/",
  "fallback_abstract": "This is the compile generated folder",
  "wait": true
}
```

`uri` and a non-empty `fallback_abstract` are required. `wait` defaults to `true`: the response confirms that indexes for all existing summary levels are readable. With `wait=false`, missing indexes are queued and the result includes `task_id`; `indexed_levels` lists only levels already readable at response time. The operation checks directory write access and does not process descendants.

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

---

#### set_tags()

Set explicit tags used by retrieval filters. `replace` replaces existing tags, `append` applies ordered `k=v`, `k+=number`, and `k-=number` patches, and `clear` removes existing tags. Arithmetic uses finite decimal values, treats a missing key as zero, and may produce negative results. It is a read-modify-write operation, not an atomic increment. When the target is a directory, `recursive=true` applies the update to files below it.

**Python SDK**

```python
result = client.set_tags(
    uri="viking://resources/project/",
    tags=["team=search", "env=prod"],
    mode="replace",
    recursive=True,
)

batch = client.batch_set_tags(
    ["viking://resources/project/a.md", "viking://resources/project/b.md"],
    ["used_count+=1"],
    mode="append",
)
```

**TypeScript SDK**

```typescript
const result = await client.setTags(
  "viking://resources/project/",
  ["team=search", "env=prod"],
  { mode: "replace", recursive: true },
);
const batch = await client.batchSetTags(
  ["viking://resources/project/a.md", "viking://resources/project/b.md"],
  ["used_count+=1"],
  { mode: "append" },
);
```

**Go SDK**

```go
result, err := client.SetTags(
    ctx,
    "viking://resources/project/",
    []string{"team=search", "env=prod"},
    &openviking.SetTagsOptions{Mode: "replace", Recursive: true},
)
batch, err := client.BatchSetTags(
    ctx,
    []string{"viking://resources/project/a.md", "viking://resources/project/b.md"},
    []string{"used_count+=1"},
    &openviking.SetTagsOptions{Mode: "append"},
)
```

**HTTP API**

```http
POST /api/v1/content/set_tags
POST /api/v1/content/batch_set_tags
Content-Type: application/json
```

```bash
curl -X POST http://localhost:1933/api/v1/content/set_tags \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "uri":"viking://resources/project/",
    "tags":["team=search","env=prod"],
    "mode":"replace",
    "recursive":true
  }'
```

`POST /api/v1/fs/attrs/set_tags` is an equivalent compatibility path currently used by the Python, TypeScript, and Go SDKs and the CLI.

The batch endpoint accepts 1-50 URIs and returns `items` plus `failed`. A target with no semantic record is a successful item with `tags_updated=false`; only actual errors appear in `failed`.

**Response**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/project/",
    "updated_uris": [
      "viking://resources/project/guide.md"
    ],
    "root_uri": "viking://resources/project/",
    "context_type": "resource",
    "tags": [
      "team=search",
      "env=prod"
    ],
    "mode": "replace",
    "success_count": 1,
    "skipped_count": 0,
    "failed_count": 0,
    "tags_updated": true
  }
}
```

`updated_uris` contains the semantic record URIs actually updated. For recursive directory updates, `success_count`, `skipped_count`, and `failed_count` summarize all targets.

---

#### reindex()

Validate and repair semantic and/or vector artifacts for existing content already stored in OpenViking. For resources and skills, reindex compares persisted content with existing vector records: missing or stale records are rebuilt, vector records whose content no longer exists are deleted, and matching records are skipped. Deletion is allowed only after both sides are read completely. Use `force=true` to rebuild existing content unconditionally; completeness checks still apply.

This API operates on existing `viking://...` content. It does not import new files. For normal ingestion, use [Resources](./resources-and-content.md).

**Authentication**

- In `api_key` mode, shared `viking://resources/...` targets require an admin key. A regular user key may reindex only its own `viking://user/<user_id>/...` namespace, including the equivalent `viking://~/...` home alias. A root key cannot access tenant-scoped data APIs.
- Python HTTP client / CLI: sends the current authenticated identity

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| uri | str | Yes | - | Viking URI to reindex |
| mode | str | No | `vectors_only` | Reindex mode: `vectors_only` or `semantic_and_vectors` |
| wait | bool | No | `true` | Whether to wait for completion |
| force | bool | No | `false` | Skip fingerprint equality and reprocess every available resource/skill file and directory level in scope |
| recursive | bool | No | `true` | Whether to process descendants recursively; both resource/skill rebuild modes honor this option |
| tags | list[str] | No | `null` | Write tags to every successfully rebuilt vector record. Omitting tags, or passing an empty list with `replace`, preserves existing tags |
| tag_mode | str | No | `replace` | Tag write mode: `replace`, `append`, or `clear`; `clear` removes existing tags without requiring `tags` |

The HTTP request body ignores unknown fields to preserve compatibility while clients and servers evolve independently. `uri` may use OpenViking path variables accepted by other content APIs; it is resolved before validation.

**Supported URI scopes**

- `viking://`
- `viking://user`
- `viking://user/<user_id>`
- `viking://resources`
- `viking://resources/...`
- `viking://user/<user_id>/memories/...`
- `viking://user/<user_id>/skills`
- `viking://user/<user_id>/skills/<skill_name>`

Session namespaces are not supported by `reindex()`. Requests for
`viking://session/...` or `viking://user/<user_id>/sessions/...` are rejected;
when reindexing a broader user namespace, session subtrees are skipped.

For a concrete user root, namespace reindex processes `resources`, skill packages, memory shards, peer resources/memories, and other indexed files or custom top-level directories. Broad operations use shallow paginated discovery and skip session, privacy, internal settings, and storage-control subtrees. An actor-peer view must use an explicit visible content target because a broader namespace cannot provide a complete persisted-content view.

Namespace reindex discovers targets from both persisted content and existing vector records. It reads and reuses one complete lightweight vector-record list per supported URI prefix, so it can clean missing content roots. Retryable failures or record-count changes retry the whole read at most three times; an incomplete read is never used for deletion. Directly requesting an already-missing target still returns `NOT_FOUND`; use an existing parent scope or namespace to remove its leftover vectors. A concrete content request never expands to sibling scopes.

Memory uses the original file's L2 and no longer generates virtual `#chunk_NNNN` records. Reindex removes records whose content is gone and all legacy chunks, including a requested file's own old chunks. If the original memory file cannot be processed, its existing L2 is preserved, and real files whose names resemble chunk URIs are not deleted.

Memory directory L0/L1 records require a nonempty, valid `.abstract.md`/`.overview.md` source for the respective level. A confirmed missing or empty source removes old records at that level; IO or format errors preserve them, increase `failed_records`, and add a warning. The other level and healthy files continue processing.

For `semantic_and_vectors`, a memory directory removes records whose content is gone first, then reuses the same processing flow as `add_resources` and waits for the related semantic and vector work. An exact memory file only rebuilds its own L2 and removes legacy chunks; it does not regenerate directory semantics.

**Modes**

- `vectors_only`: compares current content fingerprints with vector-record fingerprints and rebuilds only missing or stale L0/L1/L2 records; it does not rewrite `.abstract.md` or `.overview.md`
- `semantic_and_vectors`: repairs semantic artifacts first, then updates the corresponding L0/L1/L2 vectors

For `resource` and `skill`, `semantic_and_vectors` refreshes directory/file semantic artifacts, including `.abstract.md` and `.overview.md`. For `memory`, it rebuilds the current persisted memory subtree semantics and vectors.

Both resource/skill modes share one persisted-content scan and one lightweight vector-record read. Each source is read once and reused during later processing. `force=true` bypasses fingerprint equality but still performs completeness and scope checks.

For a resource/skill directory, `recursive=false` limits both modes to the target directory's own L0/L1 records. Direct children are used only to aggregate the target directory; they are not scanned or rebuilt. Namespace reindex requires `recursive=true` and uses stored descriptions to rebuild a namespace directory’s own L0/L1 records. Memory remains on the existing reindex path.

When non-empty `tags` are provided, tags are saved in the same write as each vector record produced by reindex; reindex does not call `set_tags` afterwards. Directory and namespace reindex operations apply tags to successfully rebuilt directory L0/L1 and leaf L2 records. `replace` overwrites existing tags, while `append` merges by key. `replace` with an empty tag list is a no-op. `clear` removes existing tags and does not require `tags`; if values are supplied with `clear`, they are ignored.

Subtree reindex is not transactional. Records skipped because no semantic source is available, or records whose embedding fails, do not receive the new tags.

**Python SDK**

```python
result = client.reindex(
    uri="viking://resources",
    mode="vectors_only",
    wait=False,
    options={
        "tags": ["team=search", "env=prod"],
        "tag_mode": "replace",
    },
)
print(result)
```

```python
result = client.reindex(
    uri="viking://user/default/skills",
    mode="semantic_and_vectors",
    force=True,
    wait=False,
)
print(result["status"])
```

**TypeScript SDK**

```typescript
console.log(await client.reindex("viking://resources/docs/", {
  force: true,
  tags: ["team=search"],
  tagMode: "append",
}));
```

**Go SDK**

With non-`nil` `ReindexOptions`, omitting `Wait` uses Go's zero value `false`;
only `opts=nil` applies the SDK default `wait=true`.

```go
result, err := client.Reindex(ctx, "viking://resources", &openviking.ReindexOptions{
    Mode: "vectors_only",
    Force: true,
    Tags: []string{"team=search"},
    TagMode: "replace",
})
if err != nil {
    return err
}
fmt.Println(result["status"])
```

**HTTP API**

```
POST /api/v1/content/reindex
```

There is no `/api/v1/maintenance/reindex` endpoint. Use `/api/v1/content/reindex`.

```bash
curl -X POST http://localhost:1933/api/v1/content/reindex \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d '{
    "uri": "viking://resources",
    "mode": "vectors_only",
    "wait": false,
    "force": true,
    "tags": ["team=search", "env=prod"],
    "tag_mode": "replace"
  }'
```

**Asynchronous response (`wait=false`)**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources",
    "mode": "vectors_only",
    "object_type": "resource",
    "status": "accepted",
    "task_id": "task_xxx"
  }
}
```

Poll the returned task through the task API:

```bash
curl -X GET http://localhost:1933/api/v1/tasks/task_xxx \
  -H "X-API-Key: your-admin-key"
```

Reindex background tasks use `task_type="admin_reindex"` and `resource_id` equal to the requested `uri`, so they can also be listed with:

```text
GET /api/v1/tasks?task_type=admin_reindex&resource_id=viking://resources
```

Task records are persisted under `/local/{account_id}/_system/tasks/{user_id}/{task_id}.json` and can be queried after restart.

**Result fields**

| Field | Description |
|-------|-------------|
| status | `completed` for synchronous completion, `accepted` for background execution |
| uri | Requested URI after path-variable resolution |
| object_type | Inferred target type, such as `resource`, `skill`, `memory`, `user_namespace`, `skill_namespace`, or `global_namespace` |
| mode | Effective reindex mode |
| scanned_records | Number of records or semantic sources considered |
| rebuilt_records | Number of vector records successfully rebuilt |
| deleted_records | Number of vector records confirmed to have no corresponding content and deleted |
| unsupported_records | Number of records skipped because no usable vector source was available |
| failed_records | Number of records that failed while rebuilding |
| duration_ms | Synchronous run duration in milliseconds |
| warnings | Recoverable per-record warnings |
| task_id | Background task ID, present only when `wait=false` |

**Behavior notes**

- Reindex does not delete the whole vector collection. It overwrites records for live content and deletes only records confirmed to have no corresponding content.
- Only one reindex task can run for the same URI and owner at a time. A concurrent request for the same target returns a conflict.
- For resource files, text files can use file content when no summary is available. Non-text files require a generated summary or existing vector record fallback; otherwise they are counted as unsupported.

**Current limitations**

- Reindex uses the best currently recoverable source inputs. It is not guaranteed to replay the exact historical embedding input byte-for-byte in every case.
- Memory semantic reindex is based on the currently persisted memory tree. It does not reconstruct the original chronological memory-extraction pipeline.

---

---

## Resource Watches

The Watch API manages periodic resource checks, pausing, resuming, and manual triggers.

#### Watch Management

List, inspect, update, and trigger watch tasks created via [`add_resource`](#add-resource) with `watch_interval > 0`. Use REST (`/api/v1/watches`) or `ov task watch` for the full set of operations. MCP provides `list_watches` and `cancel_watch` for listing and removal.

##### 1. Overview

Locate a task by `task_id`, or use `to_uri` when exactly one accessible task matches. Connector Watches can share a target with any Watch; URI lookup then returns `409 Conflict` when multiple accessible Watches match and requires a `task_id`. If both keys are supplied, they must identify the same task or the request returns `400`.

For Connector Watches, `to` is the import destination and may be a shared parent directory.
Connector Watches do not participate in target exclusivity; only two native Watches
with the same target in one account conflict.
Registration, manual triggers, and periodic runs do not acquire a data-directory lock
on `to`, and running Connector Watches do not block `mkdir`, `rm`, `mv`, or `cp`.
Each Watch still permits only one run at a time. File operations retain their own
PathLocks. Public `mkdir` still checks native Watch running occupancy: when the
creation path equals, contains, or lies under a running native Watch's target, it
waits and reports busy on timeout. The Watch coordination paths for `rm`, `mv`,
and `cp` also retain native Watch running protection. This protection continues
while a native Watch is paused or deleted until its current run settles. Removing or moving
an import directory does not cancel a running Connector; it may continue writing
to the destination submitted for that run.

**Operations**:
- **List** (`GET /api/v1/watches`) — returns `{tasks, total}`; pass `?active_only=true` to filter, `?limit=100` for pagination, or `?to_uri=...` for a single-task lookup
- **Show** (`GET /api/v1/watches/{task_id}`) — inspect one task; optional `?to_uri=` performs a cross-key sanity check
- **Update** (`PATCH /api/v1/watches/{task_id}` or `PATCH /api/v1/watches?to_uri=...`) — partial update of `watch_interval`, `is_active`, `reason`, `instruction`. `is_active` is independent of `watch_interval`: change `is_active` to pause/resume without losing the configured cadence.
- **Delete** (`DELETE /api/v1/watches/{task_id}` or `DELETE /api/v1/watches?to_uri=...`)
- **Trigger** (`POST /api/v1/watches/{task_id}/trigger` or `POST /api/v1/watches/trigger?to_uri=...`) — fire-and-forget refresh; returns immediately while the underlying re-ingest runs in the background

##### 2. Interface and Parameter Description

For every single-task endpoint the path `{task_id}` can be replaced with a `?to_uri=` query argument. The CLI `<key>` argument is auto-classified: any value starting with `viking://` routes to the by-URI path, anything else is treated as a task ID (other URI schemes such as `http://` are rejected locally to avoid silent 404s).

**`GET /watches` pagination**

| Parameter | Type | Description |
|-----------|------|-------------|
| limit | integer | Page size, 1–200. Enables pagination when supplied. |
| cursor | string | Copy `next_cursor` from the previous response; defaults to a page size of 100 when `limit` is omitted. |
| active_only | boolean | Defaults to false; keep the same value on subsequent pages. |

Paged responses contain `{tasks, total, has_more, next_cursor}`. `total` counts all
currently visible matching Watches, not just this page; `next_cursor` is `null`
on the last page. Ordering is `created_at DESC, task_id DESC`. Cursors work across
MySQL nodes sharing the same service and table, and must retain the same caller
identity and filter. Invalid cursors or combining pagination with `to_uri`
return `400`. Without `limit` and `cursor`, the existing unpaged response is preserved.

Each page is a live read. Newer Watches inserted after the first page are visible
on a fresh traversal; deleting the cursor's Watch does not invalidate the next
page. MySQL applies a keyset predicate and `LIMIT`, projecting public fields
without loading credentials or checkpoints into the application. The File store
scans its existing memory cache with bounded page selection and does not reread
the snapshot. Exact totals still require counting matching rows.

**`PATCH /watches` body** (all fields optional; at least one is required)

| Field | Type | Description |
|-------|------|-------------|
| watch_interval | float | New cadence in minutes. Must be `> 0`; use `is_active=false` to pause without losing the cadence. |
| is_active | bool | Toggle activation without losing the cadence (pause / resume). |
| reason | string | Update the recorded reason for the watch. |
| instruction | string | Update semantic processing instruction. |

Automatic scheduling reads current parameters and reserves each selected Watch
before returning from due selection; native Watches also hold their target lock
during reservation. Edits after reservation
apply to the next run. Pausing prevents future automatic selection; a selected or running job
continues, and manual triggering remains available while paused.

The managed Connector control plane may also submit a separate `credential_state` notification, without combining it with the fields above. It contains the reference owner fields `account_id`, `resource_id`, `user_id`, `ov_user_id`, `ov_account_id`, `type`, `platform`, a positive storage `version`, and boolean `authorized`. The kernel verifies the private watch reference and ignores stale or duplicate notifications. Revocation records a credential pause; reauthorization resumes only watches with that marker. Explicit manual pause/resume clears the marker. Execution history is preserved. The watermark and marker stay in private watch storage; historical paused watches without a marker retain their state.

Unrecognized fields are rejected with HTTP `400` and `INVALID_ARGUMENT` (`extra="forbid"` on the request model). Fields left unset preserve their current values.

##### 3. Usage Examples

**HTTP API**

```bash
# List active watch tasks (drop ?active_only to include paused ones)
curl -s "http://localhost:1933/api/v1/watches?active_only=true" \
  -H "X-API-Key: your-key"

# First page; pass its next_cursor to continue with the same filter
curl -s "http://localhost:1933/api/v1/watches?active_only=true&limit=100" \
  -H "X-API-Key: your-key"
curl -sG "http://localhost:1933/api/v1/watches" \
  -H "X-API-Key: your-key" \
  --data-urlencode "active_only=true" --data-urlencode "limit=100" \
  --data-urlencode "cursor=<next_cursor>"

# Pause a watch without losing its cadence
curl -X PATCH "http://localhost:1933/api/v1/watches/<task_id>" \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"is_active": false}'

# Trigger an immediate refresh (fire-and-forget; returns before the re-ingest finishes)
curl -X POST "http://localhost:1933/api/v1/watches/<task_id>/trigger" \
  -H "X-API-Key: your-key"

# Resolve by URI instead of task ID
curl -X DELETE "http://localhost:1933/api/v1/watches?to_uri=viking://resources/guide.md" \
  -H "X-API-Key: your-key"
```

**Python SDK**

The following uses `SyncHTTPClient`; await each call with `AsyncHTTPClient`.

```python
watches = client.list_watches(active_only=True)
client.update_watch(to_uri="viking://resources/guide.md", is_active=False)
client.trigger_watch(to_uri="viking://resources/guide.md")
client.delete_watch(to_uri="viking://resources/guide.md")
```

**TypeScript SDK**

```typescript
const watches = await client.listWatches({ activeOnly: true });
await client.updateWatch(
  { toUri: "viking://resources/guide.md" },
  { isActive: false },
);
await client.triggerWatch({ toUri: "viking://resources/guide.md" });
await client.deleteWatch({ toUri: "viking://resources/guide.md" });
```

**Go SDK**

```go
watches, err := client.ListWatches(ctx, &openviking.ListWatchesOptions{
    ActiveOnly: true,
})
updated, err := client.UpdateWatch(ctx, openviking.UpdateWatchOptions{
    ToURI:    "viking://resources/guide.md",
    IsActive: openviking.Bool(false),
})
triggered, err := client.TriggerWatch(ctx, openviking.WatchRef{
    ToURI: "viking://resources/guide.md",
})
deleted, err := client.DeleteWatch(ctx, openviking.WatchRef{
    ToURI: "viking://resources/guide.md",
})
_, _, _, _ = watches, updated, triggered, deleted
```

**Response**

Listing tasks returns:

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
    "total": 1
  }
}
```

`source_type` is optional provenance metadata. Explicit Connector `add_type` values take
precedence (for example, `tos` or `feishu_project`); native imports report `feishu`, `git`,
`url`, or `local`. Legacy or unclassified watches return `null`.

Before the first run, `last_task_id`, `last_status`, and `last_error` are `null`. After a run,
`last_task_id` points to the corresponding ingestion task (and can remain `null` for preflight
failures), while `last_status` is `completed`, `failed`, or `cancelled`. On failure,
`last_error` contains a credential-redacted error limited to 500 characters. Use
`ov task status <last_task_id>` for the ingestion task details.

Getting one task and a successful update return the same task object directly in `result`. Delete and trigger return:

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

`scheduled=true` only confirms that background execution was scheduled. It does not mean
re-ingestion has completed; read the task again until `last_execution_time` changes, then inspect
`last_status` and `last_error`.

**MCP**

```text
list_watches()                                            # one line per task; URIs only, no task_ids surfaced
cancel_watch(to_uri="viking://resources/guide.md")        # idempotent removal by URI
```

Removing a Watch removes its schedule, not the imported resource. MCP exposes listing and removal. To create a Watch, use [`add_resource`](#add-resource) with `watch_interval`. Use the CLI or REST API to pause, resume, trigger, or change the cadence of an existing Watch. Re-importing does not update an existing Watch.

---

---

## Related Documentation

- [HTTP API & SDK Conventions](overview.md)
- [CLI Command Reference](../cli/ov.md)
