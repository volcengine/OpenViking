---
description: HTTP API and SDK reference for installing, listing, reading, auditing, searching, validating, updating, and deleting agent Skills.
---

# Skills API

OpenViking stores, indexes, retrieves, and manages Skill packages (task instructions and auxiliary files); the consuming Agent or Harness handles activation, tool policies, and execution. Generic content/filesystem writes and snapshot restores cannot bypass this API to modify Skill packages.

Skills live under the authenticated user's private root `viking://user/{user_id}/skills/` (home alias `viking://~/skills/`) or the account-shared root `viking://agent/skills/`. Add target priority: request `target_uri` → user `add_targets.skill_uri` → server `user_config_defaults.add_targets.skill_uri` → user private root. Uid-less `viking://user/skills/` and peer-scoped skill roots are unsupported.

For `SKILL.md` authoring and workflow walkthroughs, see [Skills and Agent Evolution](../../features/skills.md). For authentication, SDK setup, standard response envelopes, and error codes, see [HTTP API & SDK Conventions](overview.md).

## Endpoints

| Method | Path | Auth | Description |
|---|---|---|---|
| `POST` | `/api/v1/skills` | `USER / ADMIN` | Install Skill(s) or preview collection (`list_only=true`) |
| `GET` | `/api/v1/skills` | `USER / ADMIN` | List installed Skills across private and shared roots |
| `GET` | `/api/v1/skills/{skill_name}` | `USER / ADMIN` | Read levels, manifest, source metadata, or integrity hashes |
| `PUT` | `/api/v1/skills/{skill_name}` | `USER / ADMIN` | Replace full Skill package or refresh from Git source |
| `DELETE` | `/api/v1/skills/{skill_name}` | `USER / ADMIN` | Recursively delete Skill package and privacy config |
| `POST` | `/api/v1/skills/find` | `USER / ADMIN` | Semantic search grouped by Skill package |
| `POST` | `/api/v1/skills/validate` | `USER / ADMIN` | Validate structured Skill data or `SKILL.md` text |
| `GET` | `/api/v1/skills/{skill_name}/audit` | `USER / ADMIN` | Read persistent ownership and append-only change timeline |

## Package Lifecycle

### Add Skill

`POST /api/v1/skills` · Auth: `USER / ADMIN`

Installs one or more Skill packages (or previews discoverable skills when `list_only=true`) and queues whole-package summarization and indexing (root L0 from metadata, root L1 from `SKILL.md`, auxiliary files summarized and indexed; nested `SKILL.md` files stay attachments).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `data` | Body | any | Conditional | `null` | Inline `SKILL.md` text, structured object (`name`, `description`, `content`), MCP tool object (`inputSchema`, auto-converted with `_` → `-`), or Git / GitHub tree URL. Provide `data` or `temp_file_id`; raw HTTP rejects host filesystem paths and does not auto-decode `.json` files |
| `temp_file_id` | Body | string | Conditional | `null` | Upload ID from `POST /api/v1/resources/temp_upload` (local `SKILL.md` or directory ZIP; takes precedence if both `data` and `temp_file_id` are sent) |
| `target_uri` | Body | string | No | Target priority | Target skills root (`viking://~/skills` or `viking://agent/skills`); `to`/`parent`/`root_uri` are rejected |
| `skills` | Body | string[] | No | `[]` | Subdirectory names to install from a directory/Git collection (`[]` or `["*"]` installs all) |
| `as_item` | Body | bool | No | `false` | Declare the Skill directory as an [Item](retrieval.md#item-search-preview) on first install |
| `list_only` | Body | bool | No | `false` | Preview discoverable skills from a file, directory, or Git source without installing (returns `skills[]` and `total`) |
| `source_metadata` | Body | object | No | Auto-generated | Source tracking written to `.source.json` (distinct from frontmatter `metadata`) |
| `auth_config` | Body | object | No | Omitted | Request-local HTTPS Git auth: non-empty `token`, optional non-empty `username` (default `oauth2`); also supports `list_only`. Rejects inline/upload sources, non-HTTPS URLs, null/invalid auth, and unknown auth fields |
| `wait` | Body | bool | No | `false` | Block until background summarization and indexing finish (returns `queue_status`); prefer polling `task_id` |
| `timeout` | Body | float | No | `null` | Deprecated: accepted and ignored; configure timeouts on the HTTP client |
| `telemetry` | Body | bool \| object | No | `false` | Include operation telemetry summary |

Git credentials must be sent only in top-level `auth_config`, never in the URL or `source_metadata`. Git URLs with explicit authentication cannot contain query strings or fragments. Credentials are not saved in source metadata or tasks. Explicit invalid credentials do not fall back to ambient credentials. Skill POST/PUT bodies are excluded from HTTP body-dump diagnostics.

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/skills \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"data": {"name": "search-web", "description": "Search the web", "content": "# search-web\n\nSearch current web sources."}, "target_uri": "viking://~/skills"}'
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

**Response fields**: Single install returns `status`, `root_uri`, `uri`, `name`, `auxiliary_files`, and `task_id` — poll `GET /api/v1/tasks/{task_id}` ([Tasks API](system-and-ops.md)) until `completed` and handle `failed`/`cancelled`. Multi-skill install returns a non-atomic `{"installed": [...], "total": N}`; `list_only=true` returns `{"skills": [{"name", "description", "path"}], "total": N}`. Note: `SKILL.md` frontmatter uses hyphenated `allowed-tools`, while API summaries expose `allowed_tools` (`[]` cannot distinguish omitted vs explicit empty — read full `SKILL.md` before execution). Python/Node.js SDKs auto-upload local paths via `temp_upload` (`upload_mode=shared` only for distributed shared storage) and pass `skills`/`list_only`/`source_metadata` in `options["extra"]` (TS `extra`, Go `Extra`). Errors: `400 INVALID_ARGUMENT` / `INVALID_URI` (unknown fields, local paths, bad target), `500 PROCESSING_ERROR`.
**SDK**: Python `client.add_skill(data, wait=False, options=...)` · TypeScript `client.addSkill(data, options)` · Go `client.AddSkill(ctx, data, opts)`

### List Skills

`GET /api/v1/skills` · Auth: `USER / ADMIN`

Lists installed Skills under a specified root, or merges private and account-shared roots without deduplicating same-name Skills when `target_uri` is omitted.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `node_limit` | Query | int | No | `1000` | Maximum directory entries scanned per root (`<= 0` falls back to `1000`) |
| `target_uri` | Query | string | No | `null` | Skills root to list (omitted merges `viking://user/{user_id}/skills` and `viking://agent/skills`) |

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
        "description": "Search the web",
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

**Response fields**: Returns `root_uris[]` when `target_uri` is omitted, or single `root_uri` when specified; same-name Skills across scopes are distinguished by `root_uri`. Ownership and history summary fields (`owner_user_id`, `created_by`/`created_at`, `updated_by`/`updated_at`, `current_revision`) are `null` for legacy Skills without history. Errors: `400 INVALID_URI` / `INVALID_ARGUMENT`.
**SDK**: Python `client.list_skills(node_limit=1000, target_uri=...)` · TypeScript `client.listSkills(options)` · Go `client.ListSkills(ctx, opts)`

### Get Skill

`GET /api/v1/skills/{skill_name}` · Auth: `USER / ADMIN`

Reads one Skill's metadata, optional L0/L1/L2 content, recursive file manifest, source metadata, integrity hashes, and change history. Lookup tries `target_uri` (if provided), then private root, then shared root (verify `root_uri` when same-name Skills exist across scopes).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `skill_name` | Path | string | Yes | — | Skill name |
| `target_uri` | Query | string | No | `null` | Skills root to try first (falls back to private then shared root on miss; also accepts the system example root) |
| `level` | Query | int | No | `null` | `0` abstract, `1` overview, `2` `SKILL.md`; omitted returns all three levels |
| `include_content` | Query | bool | No | `null` | `true` includes `content` and `content_sha256`; `false` omits content when `level` is omitted (`level=2` always returns content) |
| `include_files` | Query | bool | No | `true` | Include recursive file/directory manifest (`name`, `path`, `uri`, `is_dir`, `kind`) |
| `include_integrity` | Query | bool | No | `false` | Tree-locked snapshot (requires `include_files=true`): adds `revision`, `files[].size`, `files[].sha256`, `visible_content_sha256`, `stored_content_sha256` (excludes `.source.json`). Limits: 512 entries, 16 MiB/file, 64 MiB total, concurrency 8. HTTP & Python SDK only |
| `include_source` | Query | bool | No | `false` | Include `.source.json` tracking (`source.tracked=false` when absent) |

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
    "description": "Search the web",
    "tags": ["web"],
    "allowed_tools": [],
    "abstract": "name: search-web\ndescription: Search the web",
    "overview": "# search-web\n\nSearch current web sources.",
    "content": "---\nname: search-web\ndescription: Search the web\n---\n\n# search-web",
    "content_sha256": "e3b0c44298fc1c149afbf4c8996fb924",
    "revision": "a4f8b92c71d0e5c1f32ab89014cdef01",
    "files": [
      {"name": "SKILL.md", "uri": "viking://user/alice/skills/search-web/SKILL.md", "path": "SKILL.md", "is_dir": false, "kind": "definition", "size": 74, "sha256": "e3b0c44298fc1c149afbf4c8996fb924"}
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

**Response fields**: `files[].kind` is `"definition"`, `"summary"`, `"auxiliary"`, or `"directory"`. `content_sha256` is always returned whenever `content` is included; `revision` hashes the sorted integrity manifest (not a Git commit). Errors: `404 NOT_FOUND`, `400 INVALID_ARGUMENT` (invalid `level` or skill name), `429 RESOURCE_EXHAUSTED` (integrity limits exceeded).
**SDK**: Python `client.get_skill(skill_name, ...)` · TypeScript `client.getSkill(name, options)` · Go `client.GetSkill(ctx, skillName, opts)`

### Update Skill

`PUT /api/v1/skills/{skill_name}` · Auth: `USER / ADMIN`

Replaces an entire Skill package in place (not a rename or partial patch; content `name` must match `skill_name` and include all retained auxiliary files) or refreshes it from its recorded Git source. Authentication or download failure occurs before package replacement and preserves the installed Skill.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `skill_name` | Path | string | Yes | — | Existing Skill name (must match replacement content `name`) |
| `data` | Body | any | Conditional | `null` | Replacement inline `SKILL.md`, structured/MCP object, or Git URL. Provide `data`, `temp_file_id`, or `from_source=true` |
| `temp_file_id` | Body | string | Conditional | `null` | Replacement upload ID from `POST /api/v1/resources/temp_upload` |
| `from_source` | Body | bool | Conditional | `false` | Re-fetch recorded Git repo, ref, and subdir from `.source.json` (cannot combine with `data` or `temp_file_id`) |
| `target_uri` | Body | string | No | `null` | Skills root to try first (same private → shared fallback as Get Skill) |
| `source_metadata` | Body | object | No | Auto-generated | Updated source metadata written to `.source.json` |
| `auth_config` | Body | object | No | Omitted | Same request-local token shape as Add Skill; requires `from_source=true` and a recorded HTTPS Git source. Supply credentials again for each manual refresh |
| `wait` | Body | bool | No | `false` | Wait for background summarization and indexing; prefer polling `task_id` |
| `timeout` | Body | float | No | `null` | Deprecated: accepted and ignored |
| `telemetry` | Body | bool \| object | No | `false` | Include operation telemetry summary |

**Request**

```bash
curl -X PUT http://localhost:1933/api/v1/skills/search-web \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"data": {"name": "search-web", "description": "Search the web", "content": "# search-web\n\nUpdated instructions."}}'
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
    "auxiliary_files": 0,
    "task_id": "tsk_01j9y"
  }
}
```

**Response fields**: Same processing result as Add Skill plus `"action": "update"`; poll `GET /api/v1/tasks/{task_id}` until `completed` and handle `failed`/`cancelled`. No automatic rollback occurs if replacement fails after writes begin (`SKILL.md` and `.source.json` remain until overwritten so failed updates can be retried). In SDKs, pass `from_source` via `options["extra"]` (TS `extra`, Go `Extra`). Errors: `404 NOT_FOUND`, `400 INVALID_ARGUMENT` (name mismatch, missing Git source, conflicting source inputs).
**SDK**: Python `client.update_skill(skill_name, data, ...)` · TypeScript `client.updateSkill(name, data, options)` · Go `client.UpdateSkill(ctx, skillName, data, opts)`

### Delete Skill

`DELETE /api/v1/skills/{skill_name}` · Auth: `USER / ADMIN`

Recursively deletes the resolved Skill package, appends a `delete` event to its persistent audit history, and removes its associated Skill privacy configuration.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `skill_name` | Path | string | Yes | — | Skill name to delete |
| `target_uri` | Query | string | No | `null` | Skills root to try first (same private → shared fallback as Get Skill) |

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
    "uri": "viking://user/alice/skills/old-skill",
    "root_uri": "viking://user/alice/skills/old-skill",
    "owner_user_id": "alice",
    "created_by": "alice",
    "created_at": "2026-04-20T09:00:00Z",
    "updated_by": "alice",
    "updated_at": "2026-04-21T10:15:00Z",
    "current_revision": null,
    "estimated_deleted_count": 4,
    "privacy_deleted": false
  }
}
```

**Response fields**: `name`, `uri`, `root_uri`, latest ownership summary (`current_revision: null`), optional `estimated_deleted_count` (vector records submitted for deletion; does not guarantee immediate index visibility), and `privacy_deleted`. Errors: `404 NOT_FOUND`, `400 INVALID_ARGUMENT`.
**SDK**: Python `client.delete_skill(skill_name, target_uri=...)` · TypeScript `client.deleteSkill(name, targetUri)` · Go `client.DeleteSkill(ctx, skillName, opts...)`

## Search, Validation & Audit

### Find Skills

`POST /api/v1/skills/find` · Auth: `USER / ADMIN`

Runs semantic search across Skill packages, groups hits by full `root_uri`, and ranks distinct packages by their highest hit score (scope, level, and ACL checks apply before grouping).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `query` | Body | string | Yes | — | Semantic search query text |
| `limit` | Body | int | No | `10` | Maximum distinct Skills returned after merging scopes |
| `score_threshold` | Body | float \| `null` | No | `null` | Minimum score cutoff (omitted uses retrieval default) |
| `level` | Body | int[] \| `null` | No | `null` | Allowed match levels, e.g. `[0]` or `[2]` (omitted searches all levels) |
| `target_uri` | Body | string \| `null` | No | `null` | Search scope (omitted searches private and shared roots separately and merges) |
| `telemetry` | Body | bool \| object | No | `false` | Include operation telemetry summary |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/skills/find \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"query": "search the internet", "limit": 5}'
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
        "uri": "viking://user/alice/skills/search-web/.abstract.md",
        "root_uri": "viking://user/alice/skills/search-web",
        "skill_md_uri": "viking://user/alice/skills/search-web/SKILL.md",
        "description": "Search the web",
        "tags": ["web"],
        "allowed_tools": [],
        "score": 0.87,
        "match_reason": "semantic",
        "level": 0,
        "abstract": "name: search-web\ndescription: Search the web"
      }
    ],
    "total": 1
  }
}
```

**Response fields**: `uri` and `level` report the actual highest-scoring hit (`.abstract.md`, `.overview.md`, or matching file), while `root_uri` and `skill_md_uri` address the package (unlike MCP `find(context_type="skill")`, which rewrites hits to `SKILL.md`; `skills/find` does not accept `read_content`). `total` is the returned array length; same-name Skills across scopes stay distinct. Errors: `400 INVALID_ARGUMENT` / `INVALID_URI`.
**SDK**: Python `client.find_skills(query, ...)` · TypeScript `client.findSkills(query, options)` · Go `client.FindSkills(ctx, query, opts)`

### Validate Skill

`POST /api/v1/skills/validate` · Auth: `USER / ADMIN`

Validates structured Skill data or full `SKILL.md` text against Agent Skills formatting rules without installing files or checking executable dependencies.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `data` | Body | any | Yes | — | Structured object or full `SKILL.md` text (SDKs do not auto-upload local file paths) |
| `strict` | Body | bool | No | `false` | Upgrade warnings (name/dir mismatch, name charset/length, description > 1,024 chars) to errors; body > 500 lines stays a warning |
| `source_path` | Body | string | No | `null` | Optional report label (never read from server filesystem) |
| `skill_dir_name` | Body | string | No | `null` | Expected directory name checked against `name` |
| `target_uri` | Body | string | No | `null` | Accepted for compatibility; unused during validation |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/skills/validate \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"data": {"name": "search-web", "description": ""}, "strict": false}'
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

**Response fields**: Invalid payloads still return HTTP `200` with `status: "ok"` and `valid: false`, reporting `{rule, message, field}` entries in `errors[]` and `warnings[]`. Missing name/description or invalid YAML are always errors. Errors: `400 INVALID_ARGUMENT` (unknown top-level request fields).
**SDK**: Python `client.validate_skill(data, ...)` · TypeScript `client.validateSkill(data, options)` · Go `client.ValidateSkill(ctx, data, opts)`

### Get Skill Audit

`GET /api/v1/skills/{skill_name}/audit` · Auth: `USER / ADMIN`

Reads a Skill's persistent ownership record (`owner_user_id=created_by`, preserved across updates) and append-only create/update/delete timeline, including records for deleted Skills.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `skill_name` | Path | string | Yes | — | Skill name |
| `target_uri` | Query | string | No | `null` | Skills root to check (omitted checks private root then shared root) |
| `limit` | Query | int | No | `50` | Maximum recent events returned (`1`–`1000`) |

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
        "event_id": "evt_01j9z",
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

**Response fields**: `events[]` returns the newest `limit` entries with `operation` (`"create"` \| `"update"` \| `"delete"`), `actor_user_id`, `occurred_at`, `before_hash`, `after_hash` (`null` on `delete`; hashes exclude generated `.abstract.md`/`.overview.md`), and `request_id`. Errors: `400 INVALID_ARGUMENT` (`limit` outside `1`–`1000`), `404 NOT_FOUND` (no history record).
**SDK**: HTTP only (no Python, TypeScript, or Go wrapper)

## Related Documentation

- [Skills and Agent Evolution Guide](../../features/skills.md)
- [Retrieval API](retrieval.md)
- [Content API](content.md)
- [Filesystem & WebDAV API](filesystem.md)
- [Sessions API](sessions.md)
- [System & Observability API](system-and-ops.md)
- [MCP Integration](../../agents/mcp.md)
