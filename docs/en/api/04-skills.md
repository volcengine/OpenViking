# Skills

OpenViking stores, indexes, retrieves, and manages Skill packages (task instructions and auxiliary files); the consuming Agent or Harness handles activation, tool policies, and execution. Generic content/filesystem writes and snapshot restores cannot bypass this API to modify Skill packages. All JSON responses follow [SDK, HTTP and CLI conventions](01-overview.md).

## Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `POST` | `/api/v1/skills` | `USER / ADMIN` | Install Skill(s) or preview a collection (`list_only=true`) |
| `GET` | `/api/v1/skills` | `USER / ADMIN` | List installed Skills across private and shared roots |
| `GET` | `/api/v1/skills/{skill_name}` | `USER / ADMIN` | Read L0/L1/L2 content, file manifest, source metadata, or integrity hashes |
| `PUT` | `/api/v1/skills/{skill_name}` | `USER / ADMIN` | Replace an entire Skill package or refresh from recorded Git source |
| `DELETE` | `/api/v1/skills/{skill_name}` | `USER / ADMIN` | Recursively delete a Skill package and its privacy config |
| `POST` | `/api/v1/skills/find` | `USER / ADMIN` | Semantic search grouped by Skill package |
| `POST` | `/api/v1/skills/validate` | `USER / ADMIN` | Validate structured Skill data or `SKILL.md` text |
| `GET` | `/api/v1/skills/{skill_name}/audit` | `USER / ADMIN` | Read persistent ownership and append-only change timeline |

## Storage, Processing & Format

- **Roots & targeting**: Skills live under the authenticated user's private root `viking://user/{user_id}/skills/` (home alias `viking://~/skills/`, always resolved to the private root independently of default add targets) or the account-shared root `viking://agent/skills/`. Add target priority: request `target_uri` → user `add_targets.skill_uri` → server `user_config_defaults.add_targets.skill_uri` → user private root. Uid-less `viking://user/skills/` and peer-scoped skill roots are unsupported (actor peer filtering applies only to peer memories/resources).
- **Package layout & whole-package indexing**: Each package `<root>/<skill-name>/` holds `.abstract.md` (L0 from metadata), `.overview.md` (L1 from `SKILL.md`), `SKILL.md` (L2), and auxiliary files/subdirectories. New Skills process the entire package by default: subdirectories use resource summaries, directory L0/L1 and supported L2 files are indexed, nested `SKILL.md` files stay ordinary attachments, and auxiliary files follow existing hidden-file filters, input limits, and media settings (images use image/text input; audio/video use text summaries with filename fallback). `wait=true` waits for the whole package. Upgrades do not auto-rebuild old Skills—use `semantic_and_vectors` reindex to populate missing summaries (vector-only rebuild does not create them).
- **`SKILL.md` frontmatter**: Required `name` (nonempty, ≤64 ASCII letters/digits/`_`/`-`; kebab-case recommended) and `description`. Optional `allowed-tools` (space-separated tool declarations or string list; parentheses may contain spaces), `tags` (`List[str]`), and `metadata` (preserved object, e.g. `metadata.vikingbot.requires`; OpenViking does not install dependencies). Use hyphenated `allowed-tools` in `SKILL.md`; parsed structured data and API summaries expose `allowed_tools` (`allowed_tools: []` cannot distinguish omitted vs explicit empty—read full `SKILL.md` before execution).
- **MCP Tool auto-conversion**: Dicts containing `inputSchema` are automatically converted to Skill Markdown (`_` → `-` in name, camelCase unchanged; `inputSchema.properties` and `required` rendered under `## Parameters`). Conversion creates documentation only and does not connect to an MCP server or register executable tools.

## Package Lifecycle

### Add Skill {#add-skill}

`POST /api/v1/skills` · Auth: `USER / ADMIN`

Installs one or more Skill packages (or previews discoverable skills when `list_only=true`) and queues whole-package summarization and indexing. Rejects unknown body fields and direct host filesystem paths; local `.json` files are not auto-decoded.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `data` | Body | `any` | Conditional | `null` | Inline `SKILL.md` text, structured object (`name`, `description`, `content`), MCP tool object (`inputSchema`), or Git / GitHub tree URL; supply `data` or `temp_file_id` |
| `temp_file_id` | Body | `string` | Conditional | `null` | Upload ID from `POST /api/v1/resources/temp_upload` (local `SKILL.md` or directory ZIP; takes precedence if both `data` and `temp_file_id` are sent) |
| `target_uri` | Body | `string` | No | Target priority | Skills root (`viking://~/skills` or `viking://agent/skills`); `to`/`parent`/`root_uri` are not valid fields |
| `skills` | Body | `string[]` | No | `[]` | Subdirectory names to install from a directory/Git collection (`[]` or `["*"]` installs all; selectors use directory names, not frontmatter names) |
| `as_item` | Body | `boolean` | No | `false` | Declare the Skill directory as an [Item](06-retrieval.md#item-search-preview) on first install |
| `list_only` | Body | `boolean` | No | `false` | Preview discoverable skills from a file, directory, or Git source without installing (not for inline dicts) |
| `source_metadata` | Body | `object` | No | Auto-generated | Source tracking saved to `.source.json` (distinct from frontmatter `metadata`) |
| `wait` | Body | `boolean` | No | `false` | Wait for whole-package queue processing and return `queue_status` |
| `timeout` | Body | `number` | No | `null` | Deprecated: accepted for compatibility and ignored; configure timeouts on the HTTP client |
| `telemetry` | Body | `boolean \| object` | No | `false` | Include operation telemetry summary |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/skills \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"data":{"name":"search-web","description":"Search the web for current information","content":"# search-web\n\nSearch current web sources."},"target_uri":"viking://~/skills"}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "status": "success",
    "root_uri": "viking://user/alice/skills/search-web",
    "uri": "viking://user/alice/skills/search-web",
    "name": "search-web",
    "auxiliary_files": 2,
    "task_id": "tsk_01j9x"
  }
}
```

**Response fields**: Single install returns `status`, `root_uri` (= `uri`), `name`, `auxiliary_files`, and `task_id` (poll [Tasks](17-tasks.md) until `completed`) or `queue_status` (`Semantic`/`Embedding` counts and `errors`) when `wait=true`. Multi-skill install returns a non-atomic `installed[]` array with independent task info; `list_only=true` returns `skills[]` and `total`. Python/Node.js SDKs and `ov` CLI auto-upload local paths via `temp_upload` (`upload_mode=shared` only for distributed shared storage: Python `ovcli.conf` `upload.mode = "shared"`, Rust `ov` `OPENVIKING_UPLOAD_MODE=shared`); MCP `add_skill` returns a one-time signed `temp_upload` URL for local paths with token-bound `target_uri`, `skills`, and `list_only`. Errors: `400 INVALID_ARGUMENT` / `INVALID_URI`, `500 PROCESSING_ERROR`.

**SDK**: Python `client.add_skill(data, wait=False, options={"target_uri", "telemetry", "extra": {"skills", "list_only", "source_metadata"}})` · TypeScript `client.addSkill(source, { wait, targetUri, telemetry, extra })` (local path auto-upload requires Node.js) · Go `client.AddSkill(ctx, data, &openviking.AddSkillOptions{Wait, TargetURI, Telemetry, Extra})`

### List Skills {#list-skills}

`GET /api/v1/skills` · Auth: `USER / ADMIN`

Lists installed Skills under `target_uri`, or merges private and account-shared roots without deduplicating same-name Skills (distinguished by `root_uri`).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `node_limit` | Query | `integer` | No | `1000` | Maximum entries scanned per skills root (`<= 0` uses `1000`) |
| `target_uri` | Query | `string` | No | `null` | Skills root to list (omitted merges private and shared roots) |

**Request**

```bash
curl "http://localhost:1933/api/v1/skills?node_limit=1000" -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "root_uris": ["viking://user/alice/skills", "viking://agent/skills"],
    "skills": [
      {
        "type": "skill",
        "name": "search-web",
        "uri": "viking://user/alice/skills/search-web",
        "root_uri": "viking://user/alice/skills/search-web",
        "skill_md_uri": "viking://user/alice/skills/search-web/SKILL.md",
        "description": "Search the web for current information",
        "tags": ["web"],
        "allowed_tools": [],
        "owner_user_id": "alice",
        "created_by": "alice",
        "created_at": "2026-04-20T09:00:00Z",
        "updated_by": "alice",
        "updated_at": "2026-04-20T09:00:00Z",
        "current_revision": "9f86d081884c7d659a2feaa0c55ad015"
      }
    ],
    "total": 1
  }
}
```

**Response fields**: Returns `root_uris[]` when `target_uri` is omitted or single `root_uri` when specified, `skills[]`, and `total`. Ownership and latest-change fields (`owner_user_id`, `created_by`/`created_at`, `updated_by`/`updated_at`, `current_revision`) are `null` for legacy Skills without history. Errors: `400 INVALID_URI` / `INVALID_ARGUMENT`.

**SDK**: Python `client.list_skills(node_limit=1000, target_uri=None)` · TypeScript `client.listSkills({ nodeLimit, targetUri })` · Go `client.ListSkills(ctx, &openviking.ListSkillsOptions{NodeLimit, TargetURI})`

### Get Skill {#get-skill}

`GET /api/v1/skills/{skill_name}` · Auth: `USER / ADMIN`

Reads one Skill's metadata, optional L0/L1/L2 text, recursive file manifest, source tracking, tree-locked integrity hashes, and full change `history`. Resolution tries `target_uri` first (also accepts `viking://system/compile/example-skills`), then falls back to private root then shared root—always inspect `root_uri` when managing same-name Skills.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `skill_name` | Path | `string` | Yes | — | Skill name |
| `target_uri` | Query | `string` | No | `null` | Skills root to try first (falls back to private/shared on miss) |
| `level` | Query | `integer` | No | `null` | `0` abstract, `1` overview, `2` `SKILL.md`; omitted returns all three levels |
| `include_content` | Query | `boolean` | No | `null` | `true` includes `content` + `content_sha256`; `false` disables content when `level` is omitted (`level=2` always includes content) |
| `include_files` | Query | `boolean` | No | `true` | Include recursive file/directory manifest (without hashes by default) |
| `include_integrity` | Query | `boolean` | No | `false` | Tree-locked snapshot (requires `include_files=true`): adds `revision`, `files[].size`, `files[].sha256`, `visible_content_sha256`, `stored_content_sha256` (excludes `.source.json`). Limits: **512 entries (incl. dirs), 16 MiB/file, 64 MiB total, concurrency 8**. HTTP & Python SDK only |
| `include_source` | Query | `boolean` | No | `false` | Include `.source.json` tracking (`source.tracked=false` when absent) |

**Request**

```bash
curl "http://localhost:1933/api/v1/skills/search-web?include_content=true&include_files=true&include_integrity=true" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "type": "skill",
    "name": "search-web",
    "uri": "viking://user/alice/skills/search-web",
    "root_uri": "viking://user/alice/skills/search-web",
    "skill_md_uri": "viking://user/alice/skills/search-web/SKILL.md",
    "description": "Search the web for current information",
    "tags": ["web"],
    "allowed_tools": [],
    "abstract": "name: search-web\ndescription: Search the web for current information",
    "overview": "# search-web\n\nSearch current web sources.",
    "content": "---\nname: search-web\ndescription: Search the web for current information\n---\n\n# search-web",
    "content_sha256": "e3b0c44298fc1c149afbf4c8996fb924",
    "revision": "a4f8b92c71d0e5c1f32ab89014cdef01",
    "files": [
      {"name": "SKILL.md", "uri": "viking://user/alice/skills/search-web/SKILL.md", "path": "SKILL.md", "is_dir": false, "kind": "definition", "size": 98, "sha256": "e3b0c44298fc1c149afbf4c8996fb924"}
    ],
    "owner_user_id": "alice",
    "created_by": "alice",
    "created_at": "2026-04-20T09:00:00Z",
    "updated_by": "alice",
    "updated_at": "2026-04-20T09:00:00Z",
    "current_revision": "9f86d081884c7d659a2feaa0c55ad015",
    "history": []
  }
}
```

**Response fields**: `content_sha256` is included whenever `content` is returned (even without `include_integrity`); `revision` hashes the sorted integrity manifest (`path`, `is_dir`, `size`, `sha256`—not a Git commit or `metadata.version`); `files[].kind` is `"definition"`, `"summary"`, `"auxiliary"`, or `"directory"`. Integrity snapshots hold one tree lock during the read, but subsequent file downloads can see later updates—consumers should verify file hashes and recheck `revision`. Errors: `400 INVALID_ARGUMENT`, `404 NOT_FOUND`, `429 RESOURCE_EXHAUSTED` (integrity limits exceeded).

**SDK**: Python `client.get_skill(skill_name, include_content=None, include_files=True, include_source=False, level=None, target_uri=None, include_integrity=False)` · TypeScript `client.getSkill(name, { includeContent, includeFiles, includeSource, level, targetUri })` · Go `client.GetSkill(ctx, skillName, &openviking.GetSkillOptions{IncludeContent, IncludeFiles, IncludeSource, Level, TargetURI})`

### Update Skill {#update-skill}

`PUT /api/v1/skills/{skill_name}` · Auth: `USER / ADMIN`

Replaces an entire Skill package in place (not a rename or partial patch: replacement `name` must match `skill_name`, include all auxiliary files to retain) or refreshes from a recorded Git source (`from_source=true`). Validates the new package before replacing without backup; keeps `SKILL.md` and `.source.json` until overwritten so failures can retry. Failures or cancellation while waiting cancel background work and wait for started writes to exit without restoring the old version.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `skill_name` | Path | `string` | Yes | — | Existing Skill name (must match replacement content `name`) |
| `data` | Body | `any` | Conditional | `null` | Replacement `SKILL.md`, structured/MCP object, or Git URL; provide `data`, `temp_file_id`, or `from_source=true` |
| `temp_file_id` | Body | `string` | Conditional | `null` | Replacement upload ID from `POST /api/v1/resources/temp_upload` |
| `from_source` | Body | `boolean` | Conditional | `false` | Re-fetch recorded Git repository, ref, and subdir; cannot combine with `data`/`temp_file_id` |
| `target_uri` | Body | `string` | No | `null` | Skills root to try first (same fallback as get) |
| `source_metadata` | Body | `object` | No | Auto-generated | Updated `.source.json` tracking |
| `wait` | Body | `boolean` | No | `false` | Wait for background processing |
| `timeout` | Body | `number` | No | `null` | Deprecated: accepted and ignored |
| `telemetry` | Body | `boolean \| object` | No | `false` | Include operation telemetry summary |

**Request**

```bash
curl -X PUT http://localhost:1933/api/v1/skills/search-web \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"from_source":true,"wait":true}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "status": "success",
    "action": "update",
    "root_uri": "viking://user/alice/skills/search-web",
    "uri": "viking://user/alice/skills/search-web",
    "name": "search-web",
    "auxiliary_files": 2,
    "task_id": "tsk_01j9y"
  }
}
```

**Response fields**: Same processing fields as [Add Skill](#add-skill) plus `"action": "update"` and optional `warnings[]`. Errors: `400 INVALID_ARGUMENT` (name mismatch, conflicting inputs, no recorded Git source), `404 NOT_FOUND`, `500 PROCESSING_ERROR`.

**SDK**: Python `client.update_skill(skill_name, data, wait=False, options={"target_uri", "telemetry", "extra": {"from_source", "source_metadata"}})` · TypeScript `client.updateSkill(name, source, { wait, sourceMetadata, targetUri, telemetry, extra })` · Go `client.UpdateSkill(ctx, skillName, data, &openviking.UpdateSkillOptions{Wait, SourceMetadata, TargetURI, Telemetry, Extra})`

### Delete Skill {#delete-skill}

`DELETE /api/v1/skills/{skill_name}` · Auth: `USER / ADMIN`

Recursively deletes the resolved Skill package (same target fallback as get), cleans up its associated Skill privacy configuration, and appends a delete event (`after_hash=null`) to its audit history.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `skill_name` | Path | `string` | Yes | — | Skill name to delete |
| `target_uri` | Query | `string` | No | `null` | Skills root to try first (falls back to private/shared on miss) |

**Request**

```bash
curl -X DELETE "http://localhost:1933/api/v1/skills/old-skill" -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "name": "old-skill",
    "uri": "viking://user/default/skills/old-skill",
    "root_uri": "viking://user/default/skills/old-skill",
    "estimated_deleted_count": 4,
    "privacy_deleted": false
  }
}
```

**Response fields**: `name`, `uri`, `root_uri`, `estimated_deleted_count` (vector records submitted for deletion, not physical file counts; eventual visibility), `privacy_deleted`, plus ownership summary fields. Errors: `400 INVALID_ARGUMENT`, `404 NOT_FOUND`.

**SDK**: Python `client.delete_skill(skill_name, target_uri=None)` · TypeScript `client.deleteSkill(name, targetUri)` · Go `client.DeleteSkill(ctx, skillName, &openviking.DeleteSkillOptions{TargetURI})`

## Discovery, Validation & Audit

### Search Skills {#find-skills}

`POST /api/v1/skills/find` · Auth: `USER / ADMIN`

Runs semantic search grouped by full Skill root URI and ranked by each package's highest-scoring hit (scope, level, and permission filters apply before grouping; the Skill root must also be accessible). Same-name Skills in private and shared roots stay distinct.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `query` | Body | `string` | Yes | — | Search text |
| `limit` | Body | `integer` | No | `10` | Maximum distinct Skills returned after merging private and shared scopes |
| `score_threshold` | Body | `number` | No | `null` | Minimum score; omitted uses underlying retrieval defaults |
| `level` | Body | `integer[]` | No | `null` | Allowed match levels (e.g. `[0]`, `[2]`); omitted allows all levels (unlike single-int `level` on get) |
| `target_uri` | Body | `string` | No | `null` | Search scope; omitted searches private and shared roots separately and merges |
| `telemetry` | Body | `boolean \| object` | No | `false` | Include operation telemetry summary |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/skills/find \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"query":"search the internet","limit":5}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "root_uris": ["viking://user/default/skills", "viking://agent/skills"],
    "skills": [
      {
        "type": "skill",
        "name": "search-web",
        "uri": "viking://user/default/skills/search-web/.abstract.md",
        "root_uri": "viking://user/default/skills/search-web",
        "skill_md_uri": "viking://user/default/skills/search-web/SKILL.md",
        "description": "Search the web for current information",
        "tags": [],
        "allowed_tools": [],
        "score": 0.87,
        "match_reason": "semantic",
        "level": 0
      }
    ],
    "total": 1
  }
}
```

**Response fields**: `uri` and `level` report the actual highest-scoring hit (`.abstract.md` for L0, `.overview.md` for L1, matching file for L2; `level=[2]` matches files only), `score`/`abstract` come from that hit, `root_uri`/`skill_md_uri` address the package, and `name`/`description`/`tags`/`allowed_tools` come from the Skill root; `total` is the returned array length. By contrast, MCP `find(context_type="skill")` rewrites every Skill hit to `<package_root>/SKILL.md` (so `read_content=true` reads `SKILL.md`; `skills/find` does not accept `read_content`), REST general `find`/`search` return individual hits (filter-only `find` retains stored record URIs with `score=0`), and MCP `search` collapses per package only when rendering. Errors: `400 INVALID_ARGUMENT` / `INVALID_URI`.

**SDK**: Python `client.find_skills(query, limit=10, score_threshold=None, level=None, telemetry=False, target_uri=None)` · TypeScript `client.findSkills(query, { limit, scoreThreshold, level, telemetry, targetUri })` · Go `client.FindSkills(ctx, query, &openviking.FindSkillsOptions{Limit, ScoreThreshold, Level, Telemetry, TargetURI})`

### Validate Skill {#validate-skill}

`POST /api/v1/skills/validate` · Auth: `USER / ADMIN`

Validates structured Skill data or full `SKILL.md` text against Agent Skills rules without installing files or checking registered tools and executable dependencies.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `data` | Body | `any` | Yes | — | Structured Skill object or full `SKILL.md` text (SDKs do not auto-upload local file paths) |
| `strict` | Body | `boolean` | No | `false` | Upgrade warnings (dir/name mismatch, name length/chars, description > 1024 chars) to errors; body > 500 lines stays a warning |
| `source_path` | Body | `string` | No | `null` | Report metadata only; never reads a server-local file |
| `skill_dir_name` | Body | `string` | No | `null` | Expected directory name checked against `name` |
| `target_uri` | Body | `string` | No | `null` | Accepted for compatibility; unused by validation |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/skills/validate \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"data":{"name":"search-web","description":""},"strict":false}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "valid": false,
    "strict": false,
    "name": "search-web",
    "description": "",
    "tags": [],
    "allowed_tools": [],
    "body_lines": 0,
    "errors": [{"rule": "description_required", "message": "description is required", "field": "description"}],
    "warnings": []
  }
}
```

**Response fields**: Invalid payloads still return HTTP `200` `status: "ok"` with `valid: false`, normalized metadata, `body_lines`, `errors[]`, and `warnings[]`. Missing name/description and invalid YAML are always errors. Errors: `400 INVALID_ARGUMENT` (unknown body fields).

**SDK**: Python `client.validate_skill(data, strict=False, source_path=None, skill_dir_name=None, target_uri=None)` · TypeScript `client.validateSkill(data, { strict, sourcePath, skillDirName, targetUri })` · Go `client.ValidateSkill(ctx, data, &openviking.ValidateSkillOptions{Strict, SourcePath, SkillDirName, TargetURI})`

### Get Skill Audit {#skill-audit}

`GET /api/v1/skills/{skill_name}/audit` · Auth: `USER / ADMIN`

Reads persistent ownership (`owner_user_id=created_by`, preserved across updates) and the append-only create/update/delete timeline, including for deleted Skills.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `skill_name` | Path | `string` | Yes | — | Skill name |
| `target_uri` | Query | `string` | No | `null` | Skills root to check (omitted checks private root then shared root) |
| `limit` | Query | `integer` | No | `50` | Maximum recent events returned (`1`–`1000`) |

**Request**

```bash
curl "http://localhost:1933/api/v1/skills/search-web/audit?target_uri=viking://agent/skills&limit=50" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "version": 1,
    "root_uri": "viking://agent/skills/search-web",
    "owner_user_id": "alice",
    "created_by": "alice",
    "created_at": "2026-04-20T09:00:00Z",
    "updated_by": "bob",
    "updated_at": "2026-04-21T10:00:00Z",
    "current_revision": "c1d2e3f4a5b60718293a4b5c6d7e8f90",
    "deleted": false,
    "events": [
      {
        "operation": "update",
        "actor_user_id": "bob",
        "occurred_at": "2026-04-21T10:00:00Z",
        "before_hash": "9f86d081884c7d659a2feaa0c55ad015",
        "after_hash": "c1d2e3f4a5b60718293a4b5c6d7e8f90",
        "request_id": "req_01j9z"
      }
    ]
  }
}
```

**Response fields**: `events[]` returns up to `limit` latest records (`operation`: `"create"` \| `"update"` \| `"delete"`, `actor_user_id`, `occurred_at`, `before_hash`, `after_hash` — `null` on delete; hashes exclude generated `.abstract.md`/`.overview.md` — and `request_id`). Errors: `400 INVALID_ARGUMENT` (`limit` outside `1`–`1000`), `404 NOT_FOUND`.

**SDK**: HTTP only (no Python, TypeScript, or Go wrapper)

## Related Documentation

- [Resource Management](02-resources.md) — Temporary uploads and resource management
- [File System](03-filesystem.md) — File and directory operations
- [Retrieval](06-retrieval.md) — General semantic search and Item Search
- [Sessions](05-sessions.md) — Tracking skill usage
- [Tasks](17-tasks.md) — Polling asynchronous import and update tasks
- [Context Types](../concepts/02-context-types.md) — Skill concept
- [MCP Integration](../guides/06-mcp-integration.md) — MCP `add_skill` and `find` behavior
- [VikingBot Skills](https://github.com/volcengine/OpenViking/blob/main/bot/docs/en/concepts/06-skills.md) — Local/remote activation, metadata, and execution
