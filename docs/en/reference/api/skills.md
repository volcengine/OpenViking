---
description: HTTP API and SDK reference for installing, listing, reading, auditing, searching, validating, updating, and deleting agent Skills.
---

# Skills API

OpenViking stores, indexes, retrieves, and manages Skill packages (task instructions and auxiliary files); the consuming Agent or Harness handles activation, tool policies, and execution. Generic content/filesystem writes and snapshot restores cannot bypass this API to modify Skill packages.

For `SKILL.md` authoring, input formats, and workflow walkthroughs, see [Skills and Agent Evolution](../../guides/features/skills.md). For authentication, SDK setup, and standard response envelopes, see [HTTP API & SDK Conventions](overview.md).

## Scopes & Endpoints

Skills live under the authenticated user's private root `viking://user/{user_id}/skills/` (home alias `viking://~/skills/`) or the account-shared root `viking://agent/skills/`. Add target priority: request `target_uri` → user `add_targets.skill_uri` → server `user_config_defaults.add_targets.skill_uri` → user private root. Uid-less `viking://user/skills/` and peer-scoped skill roots are unsupported.

| Method | Path | SDK Method (Py / TS / Go) | Description |
| --- | --- | --- | --- |
| `POST` | `/api/v1/skills` | `add_skill` / `addSkill` / `AddSkill` | Install skill(s) or preview collection (`list_only=true`) |
| `GET` | `/api/v1/skills` | `list_skills` / `listSkills` / `ListSkills` | List installed skills across private/shared roots |
| `GET` | `/api/v1/skills/{skill_name}` | `get_skill` / `getSkill` / `GetSkill` | Read levels, file manifest, source, or integrity hashes |
| `GET` | `/api/v1/skills/{skill_name}/audit` | HTTP only | Get ownership and append-only change timeline |
| `POST` | `/api/v1/skills/find` | `find_skills` / `findSkills` / `FindSkills` | Semantic search grouped by Skill package |
| `POST` | `/api/v1/skills/validate` | `validate_skill` / `validateSkill` / `ValidateSkill` | Validate structured data or `SKILL.md` text |
| `PUT` | `/api/v1/skills/{skill_name}` | `update_skill` / `updateSkill` / `UpdateSkill` | Replace full package or refresh from Git source |
| `DELETE` | `/api/v1/skills/{skill_name}` | `delete_skill` / `deleteSkill` / `DeleteSkill` | Recursively delete package and privacy config |

## Add Skill

`POST /api/v1/skills`

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `data` | any | - | Inline `SKILL.md` text, structured dict (`name`, `description`, `content`), MCP tool dict (`inputSchema`, auto-converted with `_` → `-`), or Git / GitHub tree URL. Provide `data` or `temp_file_id`. |
| `temp_file_id` | string | - | Upload ID from `POST /api/v1/resources/temp_upload` (local `SKILL.md` or directory ZIP; takes precedence if both `data` and `temp_file_id` are sent). |
| `as_item` | bool | `false` | Declare the Skill directory as an [Item](retrieval.md#item-search-preview) on first install |
| `target_uri` | string | Target priority | Skills root (`viking://~/skills` or `viking://agent/skills`); `to`/`parent`/`root_uri` are rejected |
| `skills` | string[] | `[]` | Select subdirectory names from a directory/Git collection (`[]` or `["*"]` installs all) |
| `list_only` | bool | `false` | Inspect discoverable skills from a file/directory/Git source without installing (`skills`, `total`) |
| `source_metadata` | object | Auto-generated | Source tracking saved in `.source.json` (distinct from frontmatter `metadata`) |
| `wait` | bool | `false` | Wait for background whole-package summarization and indexing (`queue_status` returned) |
| `timeout` | float | `null` | Deprecated: accepted and ignored; set timeouts on the HTTP client |
| `telemetry` | bool \| object | `false` | Include operation telemetry summary |

Contract notes:
- Raw HTTP rejects host filesystem paths in `data`, rejects unknown fields, and does not auto-decode `.json` files. Python and Node.js TypeScript SDKs auto-upload local paths via `temp_upload` (`upload_mode=shared` only when distributed shared storage is required).
- Whole-package indexing is on by default (root L0 from metadata, root L1 from `SKILL.md`, auxiliary files/subdirs summarized and indexed; nested `SKILL.md` files stay attachments; upgrades need `semantic_and_vectors` reindex to populate missing summaries).
- `SKILL.md` uses hyphenated `allowed-tools` in frontmatter, while API summaries expose `allowed_tools` (`[]` cannot distinguish omitted vs explicit empty — read full `SKILL.md` before execution).
- Single install returns `task_id` — poll [Tasks API](system-and-ops.md) until `completed`; multi-skill install returns a non-atomic `installed[]`. In SDKs, put `target_uri`/`telemetry` in `options` and `skills`/`list_only`/`source_metadata`/`from_source` in `options["extra"]` (TS: `targetUri`/`extra`; Go: `TargetURI`/`Extra`).

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/skills \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"data": {"name": "search-web", "description": "Search the web", "content": "# search-web\n\nSearch current web sources."}}'

# Local file or directory ZIP via temp_upload
TEMP_FILE_ID=$(curl -s -X POST http://localhost:1933/api/v1/resources/temp_upload \
  -H "X-API-Key: your-key" -F "file=@./skills/my-skill/SKILL.md" | jq -r '.result.temp_file_id')
curl -X POST http://localhost:1933/api/v1/skills \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" -d "{\"temp_file_id\": \"$TEMP_FILE_ID\"}"
```

**Python SDK**

```python
result = client.add_skill(data="./skills/search-web/", options={"target_uri": "viking://~/skills"})
task = client.get_task(result["task_id"])
```

**TypeScript SDK**

```typescript
const result = await client.addSkill("./skills/search-web", { targetUri: "viking://~/skills" });
```

**Go SDK**

```go
result, err := client.AddSkill(ctx, "./skills/search-web/", &openviking.AddSkillOptions{TargetURI: "viking://~/skills"})
```

**Response**

```json
{
  "status": "ok",
  "result": {"status": "success", "root_uri": "viking://user/alice/skills/search-web", "uri": "viking://user/alice/skills/search-web", "name": "search-web", "auxiliary_files": 2, "task_id": "uuid-xxx"}
}
```

## List, Read & Audit Skills

- `GET /api/v1/skills` — query `node_limit` (`1000`) and optional `target_uri`. Without `target_uri`, merges private and shared roots (`root_uris[]`, keeping same-name skills differentiated by `root_uri`). Items include ownership/history summaries (`owner_user_id`, `created_by`/`created_at`, `updated_by`/`updated_at`, `current_revision`; `null` for legacy skills).
- `GET /api/v1/skills/{skill_name}` — reads skill metadata plus optional levels, content, manifest, source, and integrity hashes. Lookup tries `target_uri` (if given), then private root, then shared root (read/update/delete share this fallback — verify `root_uri` for same-name skills).
- `GET /api/v1/skills/{skill_name}/audit` (HTTP only) — returns ownership (`owner_user_id=created_by`, preserved across updates) and append-only events `{actor_user_id, occurred_at, operation, before_hash, after_hash, request_id}` (retained after delete with `after_hash=null`; hashes exclude generated L0/L1 summaries). Query: optional `target_uri` and `limit` (`1`–`1000`, default `50`).

`GET /api/v1/skills/{skill_name}` query parameters:

| Parameter | Default | Description |
| --- | --- | --- |
| `target_uri` | Unspecified | Skills root to try first (falls back to private then shared root on miss) |
| `level` | Unspecified | `0` abstract, `1` overview, `2` `SKILL.md`; omitted returns all three |
| `include_content` | Unspecified | `true` returns `content` and `content_sha256`; `false` omits content when `level` is omitted (`level=2` always returns content) |
| `include_files` | `true` | File/directory manifest (`name`, `path`, `uri`, `is_dir`, `kind`: `definition`\|`summary`\|`auxiliary`\|`directory`) |
| `include_integrity` | `false` | Tree-locked snapshot (requires `include_files=true`): adds `revision`, `files[].size`, `files[].sha256` (excludes `.source.json`). Limits: 512 entries, 16 MiB/file, 64 MiB total, concurrency 8 (`RESOURCE_EXHAUSTED`). HTTP & Python SDK only. |
| `include_source` | `false` | Include `.source.json` tracking (`source.tracked=false` when absent) |

**HTTP API**

```bash
curl "http://localhost:1933/api/v1/skills?node_limit=1000" -H "X-API-Key: your-key"
curl "http://localhost:1933/api/v1/skills/search-web?include_content=true&include_files=true&include_integrity=true" -H "X-API-Key: your-key"
curl "http://localhost:1933/api/v1/skills/search-web/audit?target_uri=viking://agent/skills&limit=50" -H "X-API-Key: your-key"
```

## Search Skills

`POST /api/v1/skills/find` groups semantic hits by full `root_uri` and ranks packages by their highest hit score (`total` is the returned array length; same-name skills across scopes stay distinct; scope, level, and ACL checks apply before grouping).

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `query` | string | Required | Search query text |
| `limit` | int | `10` | Maximum distinct Skills returned |
| `score_threshold` | float \| `null` | `null` | Minimum score (omitted uses retrieval default) |
| `level` | int[] \| `null` | `null` | Levels allowed to match, e.g. `[0]` or `[2]` (omitted searches all levels) |
| `target_uri` | string \| `null` | `null` | Search scope (omitted searches private and shared roots) |
| `telemetry` | bool \| object | `false` | Include operation telemetry summary |

`uri` and `level` report the actual highest-scoring hit (`.abstract.md`, `.overview.md`, or file), while `root_uri` and `skill_md_uri` address the package. Unlike MCP `find(context_type="skill")` (which rewrites hits to `SKILL.md`), `skills/find` keeps the actual hit URI and does not accept `read_content`.

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/skills/find \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"query": "search the internet", "limit": 5}'
```

**Python SDK**

```python
results = client.find_skills(query="search the internet", limit=5)
```

**TypeScript SDK**

```typescript
const results = await client.findSkills("search the internet", { limit: 5 });
```

**Go SDK**

```go
results, err := client.FindSkills(ctx, "search the internet", &openviking.FindSkillsOptions{Limit: 5})
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "root_uris": ["viking://user/default/skills", "viking://agent/skills"],
    "skills": [{"type": "skill", "name": "search-web", "uri": "viking://user/default/skills/search-web/.abstract.md", "root_uri": "viking://user/default/skills/search-web", "skill_md_uri": "viking://user/default/skills/search-web/SKILL.md", "description": "Search the web", "tags": [], "allowed_tools": [], "score": 0.87, "match_reason": "semantic", "level": 0}],
    "total": 1
  }
}
```

## Validate, Update & Delete Skills

- `POST /api/v1/skills/validate` — body: required `data` (structured dict or full `SKILL.md` text; SDK does not auto-upload paths) plus optional `strict` (`false`), `source_path`, `skill_dir_name`, `target_uri` (accepted, unused). Missing name/description or invalid YAML are errors; name/dir mismatch, name charset/length, and descriptions >1024 chars upgrade from warnings to errors under `strict=true`; body >500 lines stays a warning. Invalid inputs still return `status: "ok"` with `valid: false`, `errors[]`, `warnings[]`.
- `PUT /api/v1/skills/{skill_name}` — full-package replacement (name must match `skill_name`; not a rename/patch; include all retained auxiliary files). Body: `data` or `temp_file_id`, **or** `from_source: true` (cannot combine with `data`/`temp_file_id`; re-fetches recorded Git repo/ref/subdir), plus `target_uri`, `source_metadata`, `wait` (`false`), deprecated `timeout`, `telemetry` (`false`). No rollback if replacement fails after writes begin. Returns the `add_skill` shape with `"action": "update"`.
- `DELETE /api/v1/skills/{skill_name}` — optional query `target_uri` (same fallback as read). Recursively removes package and handles Skill privacy config. Returns `name`, `uri`, `root_uri`, `estimated_deleted_count` (vector records submitted for deletion), and `privacy_deleted`.

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/skills/validate \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"data": {"name": "search-web", "description": ""}, "strict": false}'

curl -X PUT http://localhost:1933/api/v1/skills/search-web \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"data": {"name": "search-web", "description": "Search the web", "content": "# search-web\n\nUpdated."}}'

curl -X PUT http://localhost:1933/api/v1/skills/search-web \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"from_source": true, "wait": true}'

curl -X DELETE "http://localhost:1933/api/v1/skills/old-skill" -H "X-API-Key: your-key"
```

**Response** (`validate` invalid / `delete`)

```json
{
  "status": "ok",
  "result": {"valid": false, "strict": false, "name": "search-web", "description": "", "tags": [], "allowed_tools": [], "body_lines": 0, "errors": [{"rule": "description_required", "message": "description is required", "field": "description"}], "warnings": []}
}
```

## Errors

Synchronous failures return the standard non-2xx error envelope (`INVALID_ARGUMENT` / `INVALID_URI`, `NOT_FOUND`, `PROCESSING_ERROR`, `RESOURCE_EXHAUSTED` for oversized integrity manifests). When `wait=false`, poll `task_id` for background failures.

## Related Documentation

- [Skills and Agent Evolution Guide](../../guides/features/skills.md)
- [Retrieval API](retrieval.md)
- [Resources & Content API](content.md)
- [Filesystem & WebDAV API](filesystem.md)
- [Sessions API](sessions.md)
- [Background Tasks API](system-and-ops.md)
- [MCP Integration](../../guides/agents/mcp.md)
