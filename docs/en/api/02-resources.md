# Resource Management

Resources are external knowledge that agents can reference. This page covers resource import, scheduled updates, and temporary uploads. See the [data organization guide](../guides/23-data-organize.md) for directory conventions and [OVPack](14-ovpack.md) for package export and import.

## Core Concepts

### Resource Types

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
| Excel | `.xlsx`, `.xls`, `.xlsm`, `.xlsb`, `.ods`, `.csv` | Uses anydoc to convert worksheets to Markdown tables; an `.xlsx` inside a MATLAB project goes through the project parser and is read cell by cell (see the MATLAB project table below) |
| PowerPoint | `.pptx`, `.ppt`, `.pptm`, `.pps`, `.ppsx`, `.ppsm`, `.pot`, `.odp` | Uses anydoc to extract slide content and embedded images into Markdown |

**Code**

| Type | Resource Name | Description |
|------|---------------|-------------|
| Code Files | `*.py`, `*.js`, ... | Supports common programming languages (Python, JavaScript, Go, Rust, Java, etc.) |
| Git Protocol Repository | `git://...` | Git URL, local directory, `.zip` package, respects `.gitignore` and automatically filters `.git`, `node_modules` and other directories |
| Git Code Hosting Platform | `https://github.com/{org}/{repo}` | URLs from GitHub, GitLab, Bitbucket and other code hosting platforms |
| Raw Files from Git Hosting | `https://github.com/{org}/{repo}/raw/{branch}/{path}` | Raw file download URLs from GitHub, GitLab, Bitbucket and other platforms |

**MATLAB / Simulink joint projects**

| Type | Extensions | Description |
|------|------------|-------------|
| Simulink model | `.slx`, `.mdl` | Reads SLX system XML from the ZIP container and legacy MDL text. Each subsystem gets its own JSON page whose actual XML controls classify ordinary, enabled, triggered, function-call, variant, action, iterator, resettable, message, and event-function semantics |
| Simulink data dictionary | `.sldd` | Extracts entry names, object types, dimensions, data types, values/conditions, and dictionary references |
| MATLAB data | `.mat` | Reads v5/v7 array metadata and bounded previews through SciPy, and v7.3 through HDF5/h5py; never executes stored objects; when it cannot read the file (h5py missing, damaged HDF5) the original is kept with a warning instead of failing the whole file |
| Live Script / code | `.mlx`, `.m` | Extracts MLX prose, headings, and code; preserves complete M source and identifies function declarations |
| Physical modeling | Simscape `.ssc`, `.sscp` | Preserves SSC components, conserving nodes, physical signals, and equations; protected SSCP gets an explicit opaque boundary. SLX `ConnectionPort`, `PMIOPort` / `lconn` / `rconn` become undirected conserving-network nodes, separate from ordinary inputs and outputs; directed physical signals are represented by SSC `inputs` / `outputs` |
| Apps, figures, and installers | `.mlapp`, `.fig`, `.mlappinstall`, `.mltbx`, `.jar`, `.ctf` | Splits MLAPP into three artifacts under `<name>.mlapp/`: `<name>.mlapp.m` (the classdef source from `matlab/document.xml`), `<name>.mlapp.json` (the component tree, properties, and design groups from `appdesigner/appModel.mat`, read through its MCOS workspace rather than the generic MAT export, with parents taken from each component's `SerializableChildren` property in the object table (no longer guessed from control positions, so menus, tabs, and button groups nest the way the app does)), and `<name>.mlapp.png` (the saved `metadata/appScreenshot.png`); reads chart type, axes, values, and annotations from FIG handle data (MAT v5 or v7.3/HDF5) or from the R2014b+ MCOS payload, and marks polar and geographic axes with `axis_type` so their charts read as polar or geographic plots rather than plain line charts, keeping only `<name>.fig.json` after the parse, with every series value inlined in that one file; parsed apps and figures no longer keep their source file, while `.mlappinstall` installers keep only the original bytes (no expansion, L0/L1 decides their purpose); a `.mltbx` toolbox expands its `fsroot` members that carry meaning (source, UI, models and FMU interfaces under `members/`) while binaries and nested packages are only named in the manifest; `.jar` and `.ctf` hold no readable member, so the archive itself stays as the resource with a manifest (member names, types, sizes, plus the JAR manifest and class list) for L0/L1 |
| Projects, requirements, and tests | `.prj`, `.mlproj`, `.slreqx`, `.slmx`, `.mldatx`, `.sltx` | Extracts container inventories and XML text; a `.mldatx` is read according to its members: a Simulink Test container becomes `tests.json` (suites, cases, inputs, criteria, results), a Simulation Data Inspector session becomes `session.json` (run settings, model, version, solver, time span, the signals it had checked with their blocks, and subplot ranges, while its Parquet sample chunks are counted, not decoded), and a container of neither shape keeps only its member inventory with the purpose left to L0/L1; requirement sets and test files keep only the parsed requirements, links, and results; `.mlproj` project archives compare each member with the imported tree by relative path, so a member the tree already holds is not stored twice and only missing members expand; `.sltx` template members under `fsroot` are parsed one by one into `members/` (models become system JSON, dictionaries become entries, scripts keep their source), and the archive bytes are dropped once every member is expanded, with a member that cannot be read recorded as failed rather than keeping the archive; does not run project tasks, requirement links, or tests |
| Standalone Stateflow / FMU / TLC | `.sfx`, `.fmu`, `.tlc` | Extracts SFX and FMU XML/inventory, including searchable `modelDescription.xml` interfaces; preserves TLC source without running tests, co-simulation, or code generation |
| Protected models, caches, and backups | `.slxp`, `.mdlp`, `.slxc`, `.autosave` | Preserves originals, verifiable metadata, and explicit unreadable boundaries; SLXP also exposes its visible container inventory without inventing model structure |
| MEX and editor backups | `.mexa64`, `.mexw64`, `.mexmaci64`, `.mexmaca64`, `.asv` | Preserves each platform MEX binary as a single file without disassembly or execution; ASV is an editor autosave duplicating a source file already in the project, and is excluded from ingestion |
| MATLAB P-code | `.p` | Preserves only the original file with no extra sidecar; L0/L1 decides its purpose, and dependency compilation can see it without inventing internal logic |
| Project spreadsheets | `.xlsx` | Not the project parser: Excel workbooks, Python scripts, images and other formats that are not MATLAB-specific follow OpenViking's normal pipeline (an `.xlsx` becomes Markdown pages through anydoc); only the project's own formats are parsed under the rules in this section |

MATLAB structure is not reduced to suffix routing: M files distinguish scripts, functions, and `classdef`, and retain `+package` namespaces, `@Class` method folders, inheritance declarations, and `%%` sections. Live Scripts, Apps, FIG, MAT, P-code, and MEX follow their respective format paths above. Simulink ingestion retains Model References, library links, Masks, Variant Subsystem and Variant Source/Sink instance parameters, emits Stateflow state/transition pages, and uses conserving-network semantics for Simscape.

MATLAB support is an explicit switch: install `openviking[matlab]` and pass `--args matlab:true` on import, for example `ov add-resource ./tests/parse/parsers/matlab_mini/project --args matlab:true --to viking://resources/matlab-mini --wait`. Without it the directory is imported as an ordinary one and no MATLAB extension (`.slx`, `.mlx`, `.mat`, `.m`, and the rest) selects the MATLAB parser; a single file needs the same argument. Nothing in the code decides by itself whether a directory is a MATLAB project. A file is stored as its original bytes only when its content cannot be fully parsed: plain source and configuration files, protected or encrypted containers, native binaries, packages that only get an inventory, and measurement files, whose channel decoders are best-effort. A container whose content is parsed (`.slx`, `.mdl`, `.sldd`, `.sfx`, `.mat`, `.mlx`, `.fig`, `.mlapp`, `.mldatx`, `.slreqx`, `.slmx`) is stored only as that parsed content, with the source size and SHA-256 in the parse metadata; if the parse reports content it could not expand (an HDF5 reference array in a MAT file, a MAT v7.3 file the reader cannot open, arrays a FIG summarizes, non-XML members of a test file, the Parquet sample chunks of an SDI session), the bytes are kept as well and `original_preserved` says so. Generated Markdown names include the source extension so same-stem `.m`, `.mat`, and other files cannot overwrite each other. A directory import with `matlab:true` skips derived files the way `.gitignore` does: `slprj/`, `sfprj/`, `<model>_*_rtw/`, `*.slxc`, and `*.autosave` are not ingested, and `codegen/` and `*.asv` are skipped as well. The default cache and code generation folders follow the folder MATLAB is working in (`pwd`), so they can appear at any level of the project; they are matched by name anywhere in the imported tree rather than only next to the model. When a project relocates `CacheFolder`/`CodeGenFolder` through `Simulink.fileGenControl`, the parser reads that setting statically from the project's `.m` scripts and excludes the renamed folder without needing MATLAB installed; expressions it cannot evaluate (`getenv`, `tempdir`) fall back to the defaults. Encrypted `.p`/`.slxp`/`.mdlp`/`.sscp` files are not skipped and still import as boundary pages. Each Stateflow chart is emitted in the directory of the block that owns it, named `<block>.stateflow.<source suffix>.json` (a standalone `.sfx` becomes `stateflow.json`), and the owning page's `stateflow` array gives its path relative to that page. It opens with the chart's kind (state chart, state transition table, truth table, MATLAB function), the action language its actions are written in (MATLAB or C, undeclared when the chart does not say), and its settings: parallel decomposition, sample time, Moore or Mealy, variant, app. States then nest recursively the way they do on the canvas, so substates and their own substates unfold inside the state that holds them, and a name used more than once is qualified by its path; parallel decomposition, boxes, history junctions, atomic subcharts with their ports, and states bound to a Simulink subsystem or action subsystem are marked, and entry/during/exit/on/bind actions are separate. Transitions sit in the state they are drawn in and are split into a leading comment, event, condition, condition action, transition action, and execution order; a transition into a history junction says which state's substates it restores, and a transition that a junction branches into is written as the whole path from its source through that junction's condition and action to where it ends. A flow chart (a graphical function, a chart that is all steps, or a flow attached to a state) is not written junction by junction but as `flow`: a step of code, a `cases` list in the order the chart tries them (the last one without a condition being the else), further steps of a branch under `then`, a jump back to an earlier branch marked `loop`, and entering a state marked `to`. Where the chart up to the junctions is a flow, the junctions disappear and what is left is the if/elseif/else, switch/case and loop structure a reader wants. Functions say which kind they are: MATLAB (full body), Simulink (called block path and signature), graphical (its own flow chart) or truth table (conditions, decisions, actions, and the MATLAB code generated from them), plus signature, inputs, outputs, and the events they notify. Events, data (scope, type, dimensions, initial value, range, logging), messages (queue length and overflow policy), and note boxes sit in the container they belong to. When Stateflow stores a label as rich text, which is a whole HTML document with fonts, sizes and colours, only its words are kept, one paragraph per line, so the styling reaches neither a state's name nor a note's text. The opening `summary` counts states, functions, notes, transitions, events, data, and messages; transitions are counted from state to state only, so an arrow that branches at a junction counts once for each state it reaches the steps of a flow chart and the transitions in or out of a subchart port are not transitions, which makes the number comparable across charts. A component the canvas leaves unnamed gets an English ordinal name such as `unnamed state 1`, `truth table 1`, or `Run port 1`; ports are numbered inside the component that owns them, and junctions are never numbered. No SSID or chart id, which only serve to index, appears in the output. Coverage follows the official StateflowExamples corpus (211 models and 276 charts); every component the corpus contains has its own fields. That corpus is not part of this repository: `tests/parse/parsers/matlab_mini` holds one self-made model with a single subsystem, chart and transition, and the tests that need the official corpus skip by default. P-code still requires a dedicated parser.

For a Simulink system whose JSON would exceed 16 MiB, the original page path holds an index with links to separate block and connection pages in `parts`. Follow those paths relative to the index to read the complete block and connection lists. Child subsystem and Stateflow links stay on the index page. A system that cannot be split at a record boundary follows the existing import size checks.

Oversized Stateflow charts also keep their original JSON path. Read each `parts` list at the chart, state, or function that owns it. Each item gives the array name and a sibling JSON page that holds those records in order. This also applies to standalone `.sfx` files.

After adding the `matlab-simulink` example Skill, run `ov compile --from viking://resources/DRLHevIps5_4 --to viking://resources/DRLHevIps5_4-patterns --skill viking://agent/skills/matlab-simulink` to compile evidence-backed filtering, fault-encoding, mode-control, and energy-management patterns. Deterministic parsing does not claim to reproduce dynamic simulation.

**Media**

| Type | Resource Name | Description |
|------|---------------|-------------|
| Images | `*.jpg`, `*.jpeg`, `*.png`, `*.gif` ... | Various image formats, descriptions generated via VLM (Experimental) |
| Video | `*.mp4`, `*.avi`, `*.mov` ... | Stores the original file; optional VLM understanding requires compatible media configuration |
| Audio | `*.mp3`, `*.wav`, `*.m4a` ... | Stores the original file; optional VLM understanding requires compatible media configuration |

Audio/video parsers validate and store the original files. Content understanding runs later during semantic processing and is disabled by default (`vlm.media.enabled=false`). Enable it with a compatible provider/model; understanding formats and size limits differ from import formats. This is not a built-in Whisper transcription or local keyframe-extraction pipeline. See [audio/video configuration](../guides/01-configuration.md).

**Cloud Documents**

| Type | Description |
|------|-------------|
| Feishu/Lark | URL-based, supports doc/docx, wiki, sheets, bitable, mindnote/mindnotes, slides, Drive files, and directory collections. Wiki imports include only the entry document by default; set `args.feishu_recursive=true` to include child nodes. By default uses app credentials from FEISHU_APP_ID and FEISHU_APP_SECRET; user-token imports can pass `args.feishu_access_token`, and user-token watches also pass `args.feishu_refresh_token` plus an optional `args.feishu_app_id` / `args.feishu_app_secret` pair. Mindnote and wiki-wrapped Mindnote require `mindnote:node:read` on the token used for import |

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

### Resource Processing Pipeline

Resources go through the following processing stages when added:

```
Source Input -> Parse -> Resource Tree Build -> Persistence -> Semantic Processing
    ↓           ↓            ↓                 ↓               ↓
  URL/File    Parser    TreeBuilder        AGFS       Summarizer/Vector
```

#### Routing and waiting

OpenViking first checks whether the source and request parameters qualify for Connector ingestion. Connector runs ingestion outside the standard pipeline. Otherwise, formats selected by [`parser_api`](../guides/01-configuration.md#parser-api) use the external Understanding parser; remaining formats use built-in parsers. External parsing replaces only the Parse stage and returns to TreeBuilder and the standard storage/semantic pipeline. Feishu documents already normalized to Markdown by an accessor bypass external parsing.

Connector requires an exact `to` target and does not support `wait=true`. A `tos://` source cannot fall back to a built-in accessor. Git may fall back when Connector does not apply, except when Connector-only credentials were supplied. For supported standard-pipeline requests, `wait=true` waits for work belonging to this import, not unrelated work in the global queues; an HTTP request timeout does not imply that the import was cancelled. The legacy per-import `timeout` parameter is deprecated: requests still accept it, but ignore its value. Configure HTTP timeouts on the client.

#### Stage 1: Parse
- Uses `UnifiedResourceProcessor` to parse content based on resource type
- Supports multiple formats: documents (PDF/Markdown/Word), spreadsheets (Excel/PPT), code, media files, etc.
- Parsed results are written to a temporary VikingFS directory
- Media parsers validate and store original files; VLM descriptions are generated later during semantic processing when the corresponding configuration is enabled

#### Stage 2: Resource Tree Build (TreeBuilder)
- `TreeBuilder.finalize_from_temp()` scans the temporary directory structure
- Builds resource tree nodes, handles URI conflicts (auto-renames)
- Establishes relationships between directories and resources

#### Stage 3: Persistence
- Checks if target URI already exists
- New resources: moves temporary files to permanent AGFS location
- Existing resources: retains temporary tree for subsequent diff comparison
- Acquires lifecycle lock to prevent concurrent modifications
- Cleans up temporary directory

#### Stage 4: Semantic Processing
- **Summary Generation**: `Summarizer` generates L0 (abstract) and L1 (overview)
- **Vector Index**: Vectorizes content for semantic search
- Processed asynchronously via `SemanticQueue`; use the returned `task_id` to check completion

#### Non-Wait Git Repository Imports
- For Git repository sources with `wait=false`, OpenViking validates the repository, resolves the target URI, reserves the final `root_uri`, and returns before clone/parse/finalize completes.
- The immediate response contains `status`, `root_uri`, and `task_id`; fetching, parsing, finalizing, and queue waiting continue in a persistent background task.
- Poll `GET /api/v1/tasks/{task_id}` to inspect task state. Git resource import tasks use stages such as `queued`, `fetching`, `parsing`, `finalizing`, and `processing_queue`.
- External Understanding imports can also return before parsing finishes: direct Feishu ingestion submits the URL, while HTTP file ingestion identifies and uploads the file before queueing the external response for follow-up. Poll the returned `task_id`; a direct Feishu import may not have a `root_uri` until the parsed title is known.
- Ordinary imports through built-in parsers with `wait=false` finish fetching/parsing/finalizing before responding; their `task_id` tracks the remaining semantic and embedding work.

### Incremental Updates for Resources

Resource incremental updates are implemented via the **Watch Task** mechanism:

#### Watch Task Creation
- Set `watch_interval > 0` (in minutes) when calling `add_resource` with a re-readable source, such as a URL, sitemap, or RSS feed, to create a watch task
- Uploaded content referenced by `temp_file_id` is a static snapshot and cannot be watched. The Python HTTP SDK also uploads local files/directories as snapshots, so do not combine a local path with `watch_interval > 0`; re-add it when the local source changes
- You may specify `to` to define the target URI; if omitted, the task binds to the `root_uri` returned by this import
- Pointing a watch at a sitemap/RSS/Atom URL keeps the listed pages in sync: each refresh re-reads the feed and rebuilds the tree, so newly published pages are added and removed pages drop automatically
- `WatchManager` handles task persistence
- Supports multi-tenant permission control (ROOT/ADMIN/USER permission levels)

#### Target Ownership

- Within an account, a native Watch exclusively owns its resolved target, even while paused. A new native Watch requires an unoccupied target; a Connector Watch cannot share with a native Watch.
- Multiple Connector Watches may share a target. Repeating the same source and target creates another independent Watch; imports do not update or reactivate an existing Watch. The same source imported into different targets also gets separate Watches.
- Connector Watches are created before the initial import and held by the scheduler until that import records its result.

#### Task Scheduling & Execution
- `WatchScheduler` checks for due tasks every 60 seconds
- Default concurrency control prevents duplicate execution
- Due tasks automatically re-invoke `add_resource`
- Updates task's last execution time and next execution time

#### Task Management Operations
- **Create**: `watch_interval > 0` creates a new task subject to the target ownership rules above; incompatible occupancy returns `409 Conflict`.
- **Update or resume**: Use `PATCH /api/v1/watches/{task_id}` to change parameters or set `is_active: true`. Re-importing does not update or reactivate a task.
- **Pause or delete**: Use `PATCH /api/v1/watches/{task_id}` with `is_active: false` to pause, or `DELETE /api/v1/watches/{task_id}` to release the target. A native import with an explicit `to` and `watch_interval <= 0` pauses the single accessible Watch on that target; multiple accessible Watches produce `409 Conflict`. A one-off Connector import leaves existing Watches untouched.
- **Query**: Use the task ID, or the target URI when it identifies a single accessible Watch. URI lookup returns `409 Conflict` for multiple accessible Watches; use `task_id` to query, update, or delete an individual task.

## API Reference

### add_resource

Add a resource to the knowledge base. The SDK supports local files/directories, URLs, and other sources. Raw HTTP calls accept remote URLs through `path` or uploaded local files through `temp_file_id`. Uploaded content is a static snapshot, so it cannot be combined with `watch_interval > 0`.

#### 1. API Implementation Overview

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

**Code Entry Points**:
- `sdk/python/openviking_sdk/client.py:AsyncHTTPClient.add_resource` - Python SDK entry
- `openviking/server/routers/resources.py:add_resource` - HTTP router
- `openviking/service/resource_service.py` - Core service implementation
- `crates/ov_cli/src/handlers.rs:handle_add_resource` - CLI handler

#### 2. Interface and Parameter Description

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| path | string | No | - | Remote resource URL (HTTP/HTTPS/Git). Mutually exclusive with `temp_file_id` |
| temp_file_id | string | No | - | Temporary upload file ID. Mutually exclusive with `path` |
| to | string | No | - | Final location for this import. If the target already exists, it is refreshed. Mutually exclusive with `parent` |
| parent | string | No | - | Parent Viking URI (resource placed under this directory). Mutually exclusive with `to` |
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
| acl | object | No | None | Direct ACL for the final import root; requires manage. Omission preserves existing permissions. See [ACL API](12-acl.md). |
| telemetry | TelemetryRequest | No | False | Whether to return telemetry data |

**Source-specific `args`**

- Native HTTPS Git imports and watches accept HTTP Basic credentials over TLS as `args.auth_config={"username":"oauth2","token":"..."}`; `username` defaults to `oauth2`. Git `branch` or `commit` remains at the top level of `args`.
- To import a private TOS object through its HTTP(S) URL, pass exactly one non-empty string: `args.tos_signature` (sent as `X-Tos-Signature`) or `args.tos_access` (sent as `X-Tos-Access`). TOS credentials are used only for the current HEAD/GET fetch, which is staged as a snapshot; they are not persisted to resource metadata or queue jobs.
- `args.parse_mode` accepts `default` (existing splitting behavior) or `no_split` (parse and convert each source document to one Markdown body).
- `args.site=true/false` forces/opts out of whole-site (sitemap/RSS) ingestion, `args.max_pages` etc. override the `webfeed` config; the recursive web crawler accepts `args.depth`, `args.max_pages`, `args.include_paths`, `args.exclude_paths`, `args.allow_external_links`, `args.skip_download_links`.
- Feishu user-token imports pass `args.feishu_access_token`.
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
- Feishu/Lark user-token watches pass `args={"feishu_access_token": "u-...", "feishu_refresh_token": "r-..."}` with `watch_interval > 0`. They may also pass `feishu_app_id` and `feishu_app_secret` together; OpenViking stores the pair in the private watch task state and uses it to refresh that watch's user token.
- If the request omits the app pair, user-token watches use `FEISHU_APP_ID` and `FEISHU_APP_SECRET`, or `feishu.app_id` and `feishu.app_secret` in `ov.conf`. Feishu refresh tokens are bound to their issuing app, so whichever app credentials are used must match the supplied user token.
- Watch task token state and request-supplied app credentials are stored in the internal `viking://resources/.watch_tasks.json` control file and hidden from watch API/MCP/CLI responses. If VikingFS file encryption is enabled, this control file is encrypted at rest; otherwise the server-side control file contains this private state in plaintext.
- For local directory inputs, scanning respects `.gitignore` files (root and nested) with standard Git semantics; `ignore_dirs`, `include`, and `exclude` further refine what is ingested.
- First native directory ingestion is best-effort in non-strict mode only when at least one selected file succeeds: failed files are reported in `meta.failed_files` while successful files are committed. Leaf failures from nested ZIP files are reported with archive-qualified paths such as `bundle.zip/path/to/file` and retain their remote task IDs. If no file succeeds, or the filters select no processable files, the task fails and no empty resource directory is retained.
- `args.parse_mode=no_split` still invokes the normal format Parser. PDF, Word, PowerPoint, HTML, and other supported documents are converted to Markdown, but heading-, paragraph-, and size-based splitting is skipped. A directory import applies this independently to each supported document and continues to honor `.gitignore`, filters, and `preserve_structure`. Directory files configured for Understanding fall back to their native Parser in this mode; a file type without native parsing support is recorded in `meta.failed_files` without preventing other selected files from succeeding.
- For a single-file input in `no_split` mode, when parsing produces exactly one visible file and `to` is omitted, that file is stored directly under the resolved parent (for example, `guide.md` becomes `viking://resources/guide.md`). No wrapper directory or directory-level `.abstract.md` / `.overview.md` is created. If parsing also produces images or other visible files, the wrapper directory is retained. An explicit `to` is always preserved as the exact final URI.
- `no_split` changes only the stored Markdown layout. Semantic processing, file vectorization, and any internal embedding chunking remain unchanged. Relative Markdown links are resolved against the same no-split output layout, so links do not point to split-only paths. Understanding is not called for directory files in this mode.
- To create or update plain text directly, use [content/write](12-content.md#write) instead of `add_resource`. Semantic processing and embeddings are refreshed automatically after resource ingestion and content writes.

#### 3. Usage Examples

##### Non-strict first imports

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

These examples use the default asynchronous mode without waiting parameters. Save the returned `task_id` and query the [Task API](17-tasks.md). Read summaries or search the imported content only after the task reaches `completed`.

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

**CLI**

`ov add-resource --wait` submits once and polls the task without an overall
deadline. Status-query timeouts, network errors, and HTTP 429/502/503/504
retry; 10 consecutive failures exit with a task recovery command.
Ctrl+C stops waiting without cancelling the task (exit 130).
The completed CLI result retains `task_id`.

```bash
# Add local file
ov add-resource ./documents/guide.md --reason "User guide"

# Parse each document to one Markdown body
ov add-resource ./documents --args parse_mode:no_split

# Add from URL
ov add-resource https://example.com/guide.md --to viking://resources/guide.md

# Recursively crawl a site: only the entry page is fetched unless depth>0
ov add-resource "https://docs.openviking.ai/en/getting-started/01-introduction" \
  --args="depth:1,max_pages:10"

# Recursive crawl with path-prefix filters (only /en/, exclude changelog)
ov add-resource "https://docs.openviking.ai/" \
  --args='{"depth":2,"max_pages":50,"include_paths":["/en/"],"exclude_paths":["/changelog"]}'

# Download links on pages are skipped by default; opt in to fetch PDF/TXT/MD etc.
ov add-resource "https://example.com/docs" \
  --args="depth:1,max_pages:20,skip_download_links:false"

# Check progress using the task_id returned by submission
ov task status TASK_ID

# Enable scheduled updates (check every 60 minutes)
ov add-resource https://github.com/example/repo.git --to viking://resources/my_repo --watch-interval 60

# Enable scheduled updates and bind to the URI created by this import
ov add-resource https://github.com/example/repo.git --watch-interval 60

# Pause a Watch through PATCH /api/v1/watches/{task_id} with {"is_active": false}.
# For a native import, --watch-interval 0 also pauses a single accessible target Watch.
# One-off Connector imports leave existing Watches untouched.

# Add a Feishu document with a one-time user access token
ov add-resource https://example.feishu.cn/docx/doc_token --args feishu_access_token:u-...

# Add a Feishu document with scheduled user-token refresh
ov add-resource https://example.feishu.cn/docx/doc_token \
  --to viking://resources/feishu/doc \
  --watch-interval 1440 \
  --args feishu_access_token:u-... \
  --args feishu_refresh_token:r-... \
  --args feishu_app_id:cli_... \
  --args feishu_app_secret:...

# Add with parent directory (parent must exist)
ov add-resource ./documents/guide.md --parent viking://resources/docs

# Add under the current user's private resource root
ov add-resource ./documents/guide.md --parent viking://~/resources/docs

# Add under a specific peer's private resource root
ov add-resource ./documents/guide.md \
  --parent viking://user/alice/peers/web-visitor-alice/resources/docs

# Add with parent directory (auto-create parent if it doesn't exist)
ov add-resource ./documents/guide.md -p viking://resources/docs/2026/05/07
# Or using full flag
ov add-resource ./documents/guide.md --parent-auto-create viking://resources/docs/2026/05/07

# Using path variables with auto-create
ov add-resource ./documents/guide.md -p viking://resources/docs/{calendar:today}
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

**CLI Response (Default Table Format)**

```
Note: Resource is being processed in the background.
Use 'ov task status <task_id>' to check progress, or 'ov task list' to see all tasks.
status       success
root_uri     viking://resources/01-overview
task_id      uuid-xxx
```

**CLI Response (JSON Format, using -o json)**

```json
{
  "ok": true,
  "result": {
    "status": "success",
    "root_uri": "viking://resources/01-overview",
    "task_id": "uuid-xxx"
  }
}
```

**Field Description**

| Field | Type | Description |
|-------|------|-------------|
| `status` | string | Native imports return `success` for both queued and synchronous results; Connector submissions return `accepted`. With `wait=false`, poll `task_id` to confirm completion. Request failures use the top-level error envelope; background failures appear in the Task API. |
| `root_uri` | string | Final URI of the resource in OpenViking |
| `task_id` | string | (Optional, only when `wait=false`) Task ID for polling `/api/v1/tasks/{task_id}`. Non-Git imports use it for queue tracking; Git repository imports use it for full background import tracking. |
| `temp_uri` | string | Temporary URI produced during import |
| `source_path` | string | Original source file path or URL |
| `meta` | object | Metadata from resource parsing (file type, size, etc.) |
| `errors` | array | List of errors encountered during processing |
| `warnings` | array | Optional warnings, including partial processing or memory-linking failures |
| `queue_status` | object | Queue summary when waiting synchronously or reading a completed task result; grouped by queue with `processed`, `requeue_count`, `error_count`, and `errors` |
| `memory_linking` | object | Optional result of linking the resource URI to memories generated from `reason`. `status="accepted"` means the memory commit is queued, not finished: poll `commit_task_id` via `/api/v1/tasks/{task_id}` for its result |

**Completed add-resource task result**

For Git repository sources with `wait=false`, the background task has `task_type="add_resource"` and `resource_id` equal to the returned `root_uri`. Running task records may include `stage`. Poll `/api/v1/tasks/{task_id}` until the task completes. Its nested `result` then contains the final queue summary and `context_count`:

```json
{
  "status": "ok",
  "result": {
    "task_id": "uuid-xxx",
    "task_type": "add_resource",
    "status": "completed",
    "resource_id": "viking://resources/guide",
    "result": {
      "status": "success",
      "root_uri": "viking://resources/guide",
      "queue_status": {
        "Embedding": {
          "processed": 11,
          "requeue_count": 0,
          "error_count": 0,
          "errors": []
        }
      },
      "context_count": 11
    }
  }
}
```

`context_count` is the number of contexts successfully produced and indexed by this upload task. A context is counted after its embedding record is written successfully. It is not the total number of contexts already stored under `root_uri`. If the server restarts before the task persists its final metrics, the field is omitted instead of reporting a partial count.

---

<a id="watch-management"></a><a id="add_skill"></a>

### temp_upload

Upload a temporary file for subsequent importing of local files via [add_resource](#add-resource) or [add_skill](04-skills.md#add-skill).

#### 1. API Implementation Overview

This endpoint uploads a local file into temporary server-managed storage and returns a `temp_file_id` for subsequent API calls. This is a helper endpoint typically not called directly but used automatically via the SDK or CLI.

**Processing Flow**:
1. Receive uploaded file
2. Choose temporary upload backend based on `upload_mode`
3. Save the file and record original filename
4. Return temporary file ID

**Code Entry Points**:
- `openviking/server/routers/resources.py:temp_upload` - HTTP router
- `openviking/service/resource_service.py` - Service implementation

#### 2. Interface and Parameter Description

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

#### 3. Usage Examples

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

**CLI**

CLI commands also automatically handle local file uploads, no need to call this endpoint manually.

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

### Shared resource operations

These HTTP endpoints apply the corresponding [filesystem operations](03-filesystem.md) to children of `viking://resources/`. The shared root itself, other namespaces and paths containing `.` or `..` segments are rejected. Copy and move validate both source and destination. Authentication and filesystem ACL checks apply.

### Copy a Shared Resource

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

### Move or Rename a Shared Resource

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

### Delete a Shared Resource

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
track completion through the [Task API](17-tasks.md).

---

## Related Documentation

- [File System](03-filesystem.md) - File and directory operations
- [Skills](04-skills.md) - Skill management APIs
- [Retrieval](06-retrieval.md) - Search and context acquisition
- [ovpack Guide](../guides/09-ovpack.md) - Detailed ovpack import/export documentation
- [OpenViking Assets](../guides/18-openviking-assets.md) - Declarative resource-set protocol and usage guide
