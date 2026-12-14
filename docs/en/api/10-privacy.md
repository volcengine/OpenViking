# Privacy Configs

Privacy configs store versioned sensitive values (such as `api_key` and `token`) by `category + target_key` in the authenticated user's namespace (`viking://~/privacy/{category}/{target_key}`). Submitting unchanged values reuses the active version; activating a version updates only OpenViking storage and does not rotate or revoke credentials at external providers. Managing configs works even when automatic processing is disabled in [User settings](08-admin.md#user-settings). Value-reading endpoints return stored plaintext (`***` below is only a placeholder); tree and field-metadata endpoints omit values. Mutations to the same `category + target_key` require the target write lock and fail immediately with HTTP `409` (`CONFLICT`) without waiting or retrying. For authentication and error envelopes, see [API Overview](01-overview.md).

## Endpoints

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/v1/privacy-configs` | `USER / ADMIN` | List categories with stored configs |
| `GET` | `/api/v1/privacy-configs/tree` | `USER / ADMIN` | List active targets and field metadata without values |
| `GET` | `/api/v1/privacy-configs/{category}` | `USER / ADMIN` | List target keys under a category |
| `GET` | `/api/v1/privacy-configs/{category}/{target_key}` | `USER / ADMIN` | Get active config (`meta` + `current`) |
| `GET` | `/api/v1/privacy-configs/{category}/{target_key}/fields` | `USER / ADMIN` | List safe active-field metadata without values |
| `GET` | `/api/v1/privacy-configs/{category}/{target_key}/field?field={field}` | `USER / ADMIN` | Get a field reference; optionally reveal its value |
| `POST` | `/api/v1/privacy-configs/resolve` | `USER / ADMIN` | Explicitly reveal a field by reference or URI |
| `POST` | `/api/v1/privacy-configs/{category}/{target_key}` | `USER / ADMIN` | Upsert full values map and activate version |
| `PATCH` | `/api/v1/privacy-configs/{category}/{target_key}` | `USER / ADMIN` | Atomically merge fields; create missing target |
| `DELETE` | `/api/v1/privacy-configs/{category}/{target_key}` | `USER / ADMIN` | Delete target and complete version history |
| `DELETE` | `/api/v1/privacy-configs/{category}/{target_key}/field?field={field}` | `USER / ADMIN` | Remove one field from active config |
| `DELETE` | `/api/v1/privacy-configs/selector` | `USER / ADMIN` | Delete target or field by URI or reference |
| `GET` | `/api/v1/privacy-configs/{category}/{target_key}/versions` | `USER / ADMIN` | List version numbers |
| `GET` | `/api/v1/privacy-configs/{category}/{target_key}/versions/{version}` | `USER / ADMIN` | Get one version snapshot |
| `POST` | `/api/v1/privacy-configs/{category}/{target_key}/activate` | `USER / ADMIN` | Switch active version |
| `POST` | `/api/v1/privacy-configs/scan` | `USER / ADMIN` | Scan or repair registered values in stored content |
| `POST` | `/api/v1/privacy-configs/seal` | `USER / ADMIN` | Replace registered secrets in texts; optionally enroll new ones |

## Shared Path Parameters & Capacity Limits

Path parameters shared below: `category` (Path, string, required — e.g. `skill`, `session`, `credential`, `auto`), `target_key` (Path, string, required), and `version` (Path, int, required). Active configs return `meta` (`category`, `target_key`, `active_version`, `latest_version`, `created_at`, `updated_at`, `updated_by`, `last_accessed_at`, `labels`) and `current` (`version`, `category`, `target_key`, `values`, `created_at`, `created_by`, `change_reason`). Violations of the limits below return `400 INVALID_ARGUMENT` with field/reason/size/limit in `details`, never echoing secrets:

| Item | Limit |
|------|-------|
| `category` / `target_key` | 1–255 ASCII chars (`[A-Za-z0-9_.-@]`, no `.`/`..`, max one `@`). Session targets use session ID if valid, else `_` + first 24 hex chars of SHA-256 (original saved in `labels.session_id`) |
| `values` fields / names / strings | Max `1024` top-level fields (`session`) or `128` (others); field name 1–255 UTF-8 bytes, no control chars; string value max `64 KiB` UTF-8 |
| Serialized size / nesting / meta | `values`: max `1 MiB`, `16` JSON nesting levels, `4096` items/object or array; `labels`: max `64` entries / `64 KiB`; `change_reason`: max `1024` chars |

## Discovery & Read

### List Privacy Categories

`GET /api/v1/privacy-configs` · Auth: `USER / ADMIN`

Returns categories that contain stored configs for the current user (including `auto` once enrolled; sessions without extracted values create no config).

**Request**
```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs -H "X-API-Key: your-key"
```
**Response**
```json
{"status": "ok", "result": ["session", "skill"]}
```
**Response fields**: Array of category names. **SDK**: HTTP / CLI (`ov privacy categories`; no Python, TypeScript, or Go wrapper)

### List Privacy Tree

`GET /api/v1/privacy-configs/tree` · Auth: `USER / ADMIN`

Returns active categories, targets (including `labels.description` if set; other labels omitted), active version numbers, and safe field metadata without historical versions or stored values; targets without a current snapshot are skipped. HTTP and `ov privacy tree` include `auto`; MCP `privacy_tree` hides `auto` unless `category="auto"`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `category` | Query | string | No | `null` | Restrict output to one category (missing filtered category returns `targets: []`) |

**Request**
```bash
curl -X GET "http://localhost:1933/api/v1/privacy-configs/tree?category=credential" -H "X-API-Key: your-key"
```
**Response**
```json
{"status": "ok", "result": {"owner_user_id": "alice", "categories": [{"category": "credential", "targets": [{"target_key": "github", "version": 3, "fields": [{"field": "pat", "configured": true, "reference": "{{ov_privacy:alice:viking://~/privacy/credential/github#/values/pat}}"}]}]}]}}
```
**Response fields**: `owner_user_id`, `categories[].targets[]` (`target_key`, `version`, optional `description`, `fields[]`). `configured` is `false` only for `null` or `""` (`false` and `0` are `true`). Errors: `400 INVALID_ARGUMENT`. **SDK**: HTTP / CLI (`ov privacy tree [--references]`) / MCP (`privacy_tree`)

### List Privacy Targets

`GET /api/v1/privacy-configs/{category}` · Auth: `USER / ADMIN`

Lists target keys stored under `category`.

**Request**
```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs/skill -H "X-API-Key: your-key"
```
**Response**
```json
{"status": "ok", "result": ["byted-viking-search-knowledgebase"]}
```
**Response fields**: Array of `target_key` strings. **SDK**: HTTP / CLI (`ov privacy list <category>`)

### Get Active Config

`GET /api/v1/privacy-configs/{category}/{target_key}` · Auth: `USER / ADMIN`

Returns `meta` and active `current` snapshot (including stored values) for one target.

**Request**
```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs/skill/byted-viking-search-knowledgebase -H "X-API-Key: your-key"
```
**Response**
```json
{"status": "ok", "result": {"meta": {"category": "skill", "target_key": "byted-viking-search-knowledgebase", "active_version": 3, "latest_version": 5}, "current": {"version": 3, "category": "skill", "target_key": "byted-viking-search-knowledgebase", "values": {"api_key": "***", "base_url": "https://example.com"}}}}
```
**Response fields**: `meta` and `current`. Errors: `404 NOT_FOUND`. **SDK**: HTTP / CLI (`ov privacy get <category> <target_key>`)

### List Active Fields

`GET /api/v1/privacy-configs/{category}/{target_key}/fields` · Auth: `USER / ADMIN`

Lists active field names, configuration status, and owner-bound references without returning plaintext values (used by CLI single-field inference).

**Request**
```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs/credential/github-prod/fields -H "X-API-Key: your-key"
```
**Response**
```json
{"status": "ok", "result": {"owner_user_id": "alice", "category": "credential", "target_key": "github-prod", "version": 1, "fields": [{"field": "pat", "configured": true, "reference": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/pat}}"}]}}
```
**Response fields**: `owner_user_id`, `category`, `target_key`, `version`, `fields[]`. Errors: `404 NOT_FOUND`. **SDK**: HTTP / CLI

### Get or Reveal Field

`GET /api/v1/privacy-configs/{category}/{target_key}/field?field={field}` · Auth: `USER / ADMIN`

Returns one active field's metadata and owner-bound reference; set `reveal=true` to include that single field's plaintext `value` (sibling fields are never returned).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `field` | Query | string | Yes | — | Field name in active `values` (`min_length=1`) |
| `reveal` | Query | bool | No | `false` | Set `true` to include the plaintext `value` |

**Request**
```bash
curl --get http://localhost:1933/api/v1/privacy-configs/credential/github-prod/field -H "X-API-Key: your-key" --data-urlencode "field=api_key" --data-urlencode "reveal=false"
```
**Response**
```json
{"status": "ok", "result": {"owner_user_id": "alice", "category": "credential", "target_key": "github-prod", "field": "api_key", "version": 1, "configured": true, "reference": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}"}}
```
**Response fields**: Field metadata plus `value` when `reveal=true`. Errors: `404 NOT_FOUND`. **SDK**: HTTP / CLI (`ov privacy reference` / `ov privacy resolve`)

### Resolve Reference or URI

`POST /api/v1/privacy-configs/resolve` · Auth: `USER / ADMIN`

Explicitly reveals one field value from an owner-bound reference (<code v-pre>{{ov_privacy:alice:viking://~/privacy/...#/values/...}}</code>) or field URI (`viking://~/privacy/...#/values/...` or explicit `viking://user/{user_id}/privacy/...#/values/...`). Canonical references are whitespace-free; the parser accepts spaces/tabs immediately inside outer braces (e.g. <code v-pre>{{ ov_privacy:alice:... }}</code>) and normalizes them, rejecting internal whitespace.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `selector` | Body | string | Yes | — | Owner-bound reference or field URI (`1`–`2048` chars) |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/privacy-configs/resolve -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"selector": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}"}'
```
**Response**
```json
{"status": "ok", "result": {"owner_user_id": "alice", "category": "credential", "target_key": "github-prod", "field": "api_key", "version": 1, "configured": true, "reference": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}", "value": "***"}}
```
**Response fields**: Same as revealed field response. Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED` (explicit owner mismatch), `404 NOT_FOUND`. **SDK**: HTTP / CLI (`ov privacy resolve <selector>`)

## Write & Delete

<a id="upsert-privacy-config"></a>

### Upsert Privacy Config

`POST /api/v1/privacy-configs/{category}/{target_key}` · Auth: `USER / ADMIN`

Replaces the complete `values` map (omitted keys are removed; identical values reuse the current version) and activates the snapshot. Direct writes to `category=auto` fail with `INVALID_ARGUMENT`. A top-level string equal to a whole reference in the caller's `credential` or `auto` category copies that field's current value (deleting an `auto` source afterward without rolling back if cleanup fails; keeping `credential` sources) and returns every field in `values` as its own canonical reference so secrets are never echoed; any other top-level reference (wrong category/user, missing target, or embedded in a longer string) fails with `INVALID_ARGUMENT` while nested object/array references are stored verbatim. Store a short summary in `labels.description` (surfaced by `list_privacy_tree()`; MCP `privacy_upsert` accepts optional `description` up to 500 chars while preserving other labels).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `values` | Body | object | Yes | — | Complete key-value map for the new snapshot |
| `change_reason` | Body | string | No | `""` | Change audit reason (max `1024` chars) |
| `labels` | Body | object | No | `null` | Metadata labels (e.g. `{"env": "prod", "description": "..."}`) |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/privacy-configs/skill/byted-viking-search-knowledgebase -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"values": {"api_key": "secret-2", "base_url": "https://example.com"}, "change_reason": "rotate key", "labels": {"env": "prod"}}'
```
**Response**
```json
{"status": "ok", "result": {"version": 4, "category": "skill", "target_key": "byted-viking-search-knowledgebase", "values": {"api_key": "secret-2", "base_url": "https://example.com"}, "change_reason": "rotate key"}}
```
**Response fields**: Saved snapshot (`version`, `category`, `target_key`, `values`, `change_reason`, optional `warnings`). Errors: `400 INVALID_ARGUMENT`, `409 CONFLICT` (target lock held). **SDK**: HTTP / CLI (`ov privacy upsert --values-json|--values-file`) / MCP (`privacy_upsert`)

### Patch Privacy Config

`PATCH /api/v1/privacy-configs/{category}/{target_key}` · Auth: `USER / ADMIN`

Atomically merges `values` into the active snapshot under the target write lock (creating version `1` if absent, preserving untouched fields otherwise). Applies the same whole-value reference copy, reference-echo protection, and `category=auto` rejection rules as [Upsert Privacy Config](#upsert-privacy-config).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `values` | Body | object | Yes | — | Fields to merge into the active snapshot |
| `change_reason` | Body | string | No | `""` | Change audit reason |
| `labels` | Body | object | No | `null` | Optional metadata labels |

**Request**
```bash
curl -X PATCH http://localhost:1933/api/v1/privacy-configs/credential/github -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"values": {"pat": "{{ov_privacy:alice:viking://~/privacy/auto/github-k3j2m8#/values/token}}"}, "change_reason": "name enrolled token"}'
```
**Response**
```json
{"status": "ok", "result": {"version": 1, "category": "credential", "target_key": "github", "values": {"pat": "{{ov_privacy:alice:viking://~/privacy/credential/github#/values/pat}}"}, "change_reason": "name enrolled token"}}
```
**Response fields**: Saved snapshot (with references in `values` when any input was a reference). Errors: `400 INVALID_ARGUMENT`, `409 CONFLICT`. **SDK**: HTTP / CLI (`ov privacy upsert ... --field-<name>`)

### Delete Privacy Config

`DELETE /api/v1/privacy-configs/{category}/{target_key}` · Auth: `USER / ADMIN`

Deletes a target's current values, metadata, and complete version history; idempotent (`deleted: false` if missing).

**Request**
```bash
curl -X DELETE http://localhost:1933/api/v1/privacy-configs/credential/github-prod -H "X-API-Key: your-key"
```
**Response**
```json
{"status": "ok", "result": {"category": "credential", "target_key": "github-prod", "deleted": true}}
```
**Response fields**: `category`, `target_key`, `deleted`. Errors: `409 CONFLICT`. **SDK**: HTTP / CLI (`ov privacy delete <category> <target_key> --yes`)

### Delete Active Field

`DELETE /api/v1/privacy-configs/{category}/{target_key}/field?field={field}` · Auth: `USER / ADMIN`

Removes one field from the active config (publishes a new active version preserving history if fields remain; deletes the entire target and history with `target_deleted: true` when removing the final field).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `field` | Query | string | Yes | — | Field name to remove (`min_length=1`) |

**Request**
```bash
curl -X DELETE "http://localhost:1933/api/v1/privacy-configs/credential/github-prod/field?field=api_key" -H "X-API-Key: your-key"
```
**Response**
```json
{"status": "ok", "result": {"owner_user_id": "alice", "category": "credential", "target_key": "github-prod", "field": "api_key", "deleted": true, "scope": "field", "target_deleted": false, "active_version": 2}}
```
**Response fields**: `deleted`, `scope` (`"field"`), `target_deleted`, `active_version`. Errors: `400 INVALID_ARGUMENT`, `404 NOT_FOUND`, `409 CONFLICT`. **SDK**: HTTP / CLI (`ov privacy delete <category> <target_key> <field> --yes`)

### Delete by Selector

`DELETE /api/v1/privacy-configs/selector` · Auth: `USER / ADMIN`

Deletes a target or active field identified by a target URI, field URI, or owner-bound reference.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `selector` | Body | string | Yes | — | Target URI, field URI, or owner-bound reference (`1`–`2048` chars) |

**Request**
```bash
curl -X DELETE http://localhost:1933/api/v1/privacy-configs/selector -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"selector": "viking://~/privacy/credential/github-prod#/values/api_key"}'
```
**Response**
```json
{"status": "ok", "result": {"owner_user_id": "alice", "category": "credential", "target_key": "github-prod", "field": "api_key", "deleted": true, "scope": "field", "target_deleted": false, "active_version": 2}}
```
**Response fields**: `scope` (`"field"` or `"target"`), `deleted`, plus `target_deleted`/`active_version` for field deletions. Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `404 NOT_FOUND`, `409 CONFLICT`. **SDK**: HTTP / CLI (`ov privacy delete <selector> --yes`)

## Version Management

### List Versions

`GET /api/v1/privacy-configs/{category}/{target_key}/versions` · Auth: `USER / ADMIN`

Lists all recorded version numbers for a target.

**Request**
```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs/skill/byted-viking-search-knowledgebase/versions -H "X-API-Key: your-key"
```
**Response**
```json
{"status": "ok", "result": [1, 2, 3, 4]}
```
**Response fields**: Ascending integer version list. Errors: `404 NOT_FOUND`. **SDK**: HTTP / CLI (`ov privacy versions`)

### Get Version Snapshot

`GET /api/v1/privacy-configs/{category}/{target_key}/versions/{version}` · Auth: `USER / ADMIN`

Returns one historical version snapshot, including stored values.

**Request**
```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs/skill/byted-viking-search-knowledgebase/versions/2 -H "X-API-Key: your-key"
```
**Response**
```json
{"status": "ok", "result": {"version": 2, "category": "skill", "target_key": "byted-viking-search-knowledgebase", "values": {"api_key": "secret-1", "base_url": "https://example.com"}}}
```
**Response fields**: Version snapshot (`version`, `category`, `target_key`, `values`). Errors: `404 NOT_FOUND`. **SDK**: HTTP / CLI (`ov privacy version`)

### Activate Version

`POST /api/v1/privacy-configs/{category}/{target_key}/activate` · Auth: `USER / ADMIN`

Switches the active version pointer for a target (does not rotate or revoke credentials at external providers).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `version` | Body | int | Yes | — | Version number to activate |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/privacy-configs/skill/byted-viking-search-knowledgebase/activate -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"version": 2}'
```
**Response**
```json
{"status": "ok", "result": {"version": 2, "category": "skill", "target_key": "byted-viking-search-knowledgebase", "values": {"api_key": "secret-1", "base_url": "https://example.com"}}}
```
**Response fields**: Newly activated version snapshot. Errors: `404 NOT_FOUND`, `409 CONFLICT`. **SDK**: HTTP / CLI (`ov privacy activate`)

## Content Scanning & Sealing

### Scan Stored Content

`POST /api/v1/privacy-configs/scan` · Auth: `USER / ADMIN`

Explicitly scans one persisted file or directory URI (scope-wide scans are unsupported). Dry-run by default without echoing matched plaintext; `fix=true` replaces matches and triggers async semantic/vector refresh without waiting. Enforces 1 scan/process (`RESOURCE_EXHAUSTED` on concurrency), 20 file reads/s, 1 MiB/file, 16 MiB total input, 1,000 replacements/file, 32 reference details/matched file, 100 repaired files, and a cooperative 60 s budget. Duplicate values mapped to multiple Privacy fields report `ambiguous` (fixed-order restorable reference by default; set `OPENVIKING_PRIVACY_AMBIGUOUS_STRICT=1` to reject).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `uri` | Body | string | Yes | — | Target file or directory URI (`1`–`2048` chars) |
| `fix` | Body | bool | No | `false` | Replace matched values and refresh asynchronously |
| `node_limit` | Body | int | No | `1000` | Maximum nodes to visit (`1`–`1000`) |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/privacy-configs/scan -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"uri": "viking://~/resources/project-a", "fix": false, "node_limit": 1000}'
```
**Response**
```json
{"status": "ok", "result": {"matches": [], "matched_files": 0, "skipped_files": 0, "truncated": false, "stop_reason": null}}
```
**Response fields**: `matches`, `matched_files`, skipped counts, truncation flag, stop reason, and effective limits. Errors: `400 INVALID_ARGUMENT`, `429 RESOURCE_EXHAUSTED`. **SDK**: HTTP / CLI (`ov privacy scan --uri ... [--fix] [--node-limit N]`)

### Seal Texts

`POST /api/v1/privacy-configs/seal` · Auth: `USER / ADMIN`

Replaces registered `credential` and `auto` values (including historical versions so rotated tokens stay sealed; priority `credential` > `auto` and current > earlier) in caller-supplied texts with canonical references, working even when privacy `mode` is `off`; see [Seal secrets](../gateway/14-seal-secrets.md). Matching requires strings `>= 6` chars, excludes `never_mask`, skips existing <code v-pre>{{ov_privacy:...}}</code> spans, and follows storage-path ambiguity rules (deleting a target removes its history from sealing). With `enroll: true`, unregistered tokens detected by built-in detectors or `custom_rules` are idempotently stored in `auto` as `<rule>-<suffix>` (field `token`, label `{"ov.rule": "<rule>"}`, reference <code v-pre>{{ov_privacy:&lt;owner&gt;:viking://~/privacy/auto/&lt;target&gt;#/values/token}}</code>); rename them via [Upsert Privacy Config](#upsert-privacy-config).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|-----------|----|------|----------|---------|-------------|
| `texts` | Body | array | Yes | — | `1`–`1024` items (`{text, enroll=false}`), total UTF-8 size `<= 16 MiB`; `enroll: true` stores up to `1024` new tokens/call |

**Request**
```bash
curl -X POST http://localhost:1933/api/v1/privacy-configs/seal -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"texts": [{"text": "My new GitHub token is ghp_exampletoken123456, use it", "enroll": true}, {"text": "(tool output)"}]}'
```
**Response**
```json
{"status": "ok", "result": {"revision": "4f0c812a-9a1b304d", "texts": [{"text": "My new GitHub token is {{ov_privacy:alice:viking://~/privacy/auto/github-k3j2m8#/values/token}}, use it", "replaced": [{"start": 23, "end": 45, "reference": "{{ov_privacy:alice:viking://~/privacy/auto/github-k3j2m8#/values/token}}", "created": true, "temporary": true}]}, null]}}
```
**Response fields**: `revision` (opaque equality-only cache key changing on any `credential`/`auto`/`never_mask`/`custom_rules` write), `texts[i]` (`null` when unchanged; otherwise `{text, replaced[]}` with Unicode code-point `[start, end)`, `reference`, cacheable `temporary` for `auto` entries, and per-call-only `created` — never cache `created`). Errors: `400 INVALID_ARGUMENT` (count outside `1`–`1024`), `429 RESOURCE_EXHAUSTED` (`> 16 MiB`, `> 1024` enrollments with none saved, or `> 10,000` total replacements); never returns unchanged text on error — treat any non-`ok` (including HTTP `404` from older servers) as failure and do not forward plaintext. **SDK**: HTTP only

## CLI Quick Reference & `ov privacy run`

`ov privacy` wraps the endpoints above (`categories`, `list`, `tree [--references]`, `get`, `reference`, `resolve`, `upsert [--values-json|--values-file|--field-<name>]`, `versions`, `version`, `activate`, `delete --yes`, `scan --uri [--fix]`). Use `ov privacy run` to inject resolved <code v-pre>{{ov_privacy:...}}</code> references into local commands while re-sealing matching secrets in `stdout`/`stderr` (does not cover files written or network traffic). Prefer `--env` / `--env-file` so secrets stay out of process `argv`, and set `OPENVIKING_PRIVACY_RUN_STRICT=1` to reject references inside command arguments:

```bash
ov privacy run --env GITHUB_TOKEN='{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}' -- gh api user
ov privacy run --env-file ./privacy.env -- gh api user
```

## Related Documentation

- [API Overview](01-overview.md) · [Privacy Configs](../concepts/13-privacy.md) · [Secret sealing in the gateway](../gateway/14-seal-secrets.md)
- [Skills](04-skills.md) · [Sessions](05-sessions.md) · [File System](03-filesystem.md) · [System](07-system.md)
