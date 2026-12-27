---
description: HTTP API reference for versioned user privacy configs, canonical references, field resolution, stored-content scanning, and text sealing.
---

# Privacy Configs API

Manage versioned sensitive configurations (such as API keys and tokens) by `category + target_key` in the authenticated user's space.

- **Availability**: Works independently of automatic privacy processing in [User Settings](admin.md) (even when `privacy.mode` is `off`).
- **Value exposure**: Value-reading endpoints return stored plaintext values; `/tree` and `/fields` never return values. `***` in examples is an illustrative placeholder, not automatic redaction.
- **Versioning & concurrency**: Writing identical `values` reuses the active version without creating a new snapshot. Activating a version updates OpenViking storage only and never rotates external provider credentials. Concurrent writes on the same `(user, category, target_key)` immediately return `409 CONFLICT` without waiting or retrying.
- **Canonical reference & conventions**: Emitted canonical references are always whitespace-free: <code v-pre>{{ov_privacy:&lt;owner&gt;:viking://~/privacy/&lt;category&gt;/&lt;target_key&gt;#/values/&lt;field&gt;}}</code> (input parsers accept spaces/tabs immediately inside outer braces and normalize them). Responses follow the standard JSON envelope in [HTTP API & SDK Conventions](overview.md). For CLI usage, see the [CLI Reference](../cli/ov.md); for concepts, see [Security & Privacy](../../concepts/security-and-privacy.md).

## Discovery & Metadata

### List Categories

`GET /api/v1/privacy-configs` · Auth: Authenticated user

List categories that currently have stored privacy configs for the caller (includes `auto` once values have been enrolled).

**Parameters**: None.

**Request**

```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs \
  -H "X-API-Key: <api-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": ["credential", "session", "skill"]
}
```

**Response fields**: Array of category names with at least one stored target.
**SDK**: HTTP API only.

### Get Privacy Tree

`GET /api/v1/privacy-configs/tree` · Auth: Authenticated user

List active targets, active version numbers, and field metadata across categories without returning stored values or historical snapshots.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `category` | Query | string | No | `null` | Limit the tree to one category |

**Request**

```bash
curl -X GET "http://localhost:1933/api/v1/privacy-configs/tree?category=credential" \
  -H "X-API-Key: <api-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "owner_user_id": "alice",
    "categories": [
      {
        "category": "credential",
        "targets": [
          {
            "target_key": "github-prod",
            "version": 2,
            "description": "Production GitHub PAT",
            "fields": [
              {
                "field": "api_key",
                "configured": true,
                "reference": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}"
              }
            ]
          }
        ]
      }
    ]
  }
}
```

**Response fields**: `owner_user_id` authenticated user ID; `categories[].targets[]` active targets with `target_key`, `version`, optional `description` (from `labels.description` only), and `fields[]` (`field`, `configured`—`false` only for `null` or `""`—and canonical `reference`). Returns `400 INVALID_ARGUMENT` for an invalid `category`.
**SDK**: HTTP API only.

### List Targets in Category

`GET /api/v1/privacy-configs/{category}` · Auth: Authenticated user

List all `target_key` identifiers stored under one category.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `category` | Path | string | Yes | - | Privacy config category name |

**Request**

```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs/credential \
  -H "X-API-Key: <api-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": ["github-prod"]
}
```

**Response fields**: Array of `target_key` strings (empty array if no targets exist in `category`).
**SDK**: HTTP API only.

### List Active Fields

`GET /api/v1/privacy-configs/{category}/{target_key}/fields` · Auth: Authenticated user

List sorted field names, configuration status, and owner-bound canonical references for a target's active snapshot without returning values.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `category` | Path | string | Yes | - | Privacy config category |
| `target_key` | Path | string | Yes | - | Privacy config target key |

**Request**

```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs/credential/github-prod/fields \
  -H "X-API-Key: <api-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "owner_user_id": "alice",
    "category": "credential",
    "target_key": "github-prod",
    "version": 2,
    "fields": [
      {
        "field": "api_key",
        "configured": true,
        "reference": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}"
      }
    ]
  }
}
```

**Response fields**: `owner_user_id`, `category`, `target_key`, active `version`, and `fields[]` (`field`, `configured`, `reference`). Returns `404 NOT_FOUND` if the target does not exist.
**SDK**: HTTP API only.

## Reading & Resolving Values

### Get Active Config

`GET /api/v1/privacy-configs/{category}/{target_key}` · Auth: Authenticated user

Retrieve a target's metadata (`meta`) and active version snapshot (`current`), including stored plaintext values.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `category` | Path | string | Yes | - | Privacy config category |
| `target_key` | Path | string | Yes | - | Privacy config target key |

**Request**

```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs/credential/github-prod \
  -H "X-API-Key: <api-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "meta": {
      "category": "credential",
      "target_key": "github-prod",
      "active_version": 2,
      "latest_version": 2,
      "created_at": "2026-04-21T10:00:00+08:00",
      "updated_at": "2026-04-27T10:00:00+08:00",
      "updated_by": "alice",
      "last_accessed_at": "2026-04-27T10:00:00+08:00",
      "labels": {"env": "prod"}
    },
    "current": {
      "version": 2,
      "category": "credential",
      "target_key": "github-prod",
      "values": {"api_key": "***"},
      "created_at": "2026-04-27T10:00:00+08:00",
      "created_by": "alice",
      "change_reason": "rotate key"
    }
  }
}
```

**Response fields**: `meta` (`active_version`, `latest_version`, timestamps, `updated_by`, `labels`); `current` (`version`, `values` plaintext map, `created_at`, `created_by`, `change_reason`). Returns `404 NOT_FOUND` if the target does not exist.
**SDK**: HTTP API only.

### Get Field Reference or Value

`GET /api/v1/privacy-configs/{category}/{target_key}/field?field={field}` · Auth: Authenticated user

Read one active field's canonical reference and configuration status; pass `reveal=true` to explicitly include that single field's plaintext value.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `category` | Path | string | Yes | - | Privacy config category |
| `target_key` | Path | string | Yes | - | Privacy config target key |
| `field` | Query | string | Yes | - | Field name in current `values` (non-empty) |
| `reveal` | Query | boolean | No | `false` | Set `true` to include `value` in the response |

**Request**

```bash
curl -X GET "http://localhost:1933/api/v1/privacy-configs/credential/github-prod/field?field=api_key&reveal=false" \
  -H "X-API-Key: <api-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "owner_user_id": "alice",
    "category": "credential",
    "target_key": "github-prod",
    "field": "api_key",
    "version": 2,
    "configured": true,
    "reference": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}"
  }
}
```

**Response fields**: `owner_user_id`, `category`, `target_key`, `field`, `version`, `configured`, `reference`, plus `value` only when `reveal=true` (sibling fields are never returned). Returns `404 NOT_FOUND` if target or field is absent.
**SDK**: HTTP API only.

### Resolve Field by Selector

`POST /api/v1/privacy-configs/resolve` · Auth: Authenticated user

Explicitly reveal one active field's plaintext value from an owner-bound canonical reference or field-level privacy URI.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `selector` | Body | string | Yes | - | Canonical reference, `viking://~/privacy/...#/values/...`, or `viking://user/{user_id}/privacy/...#/values/...` (1–2,048 chars) |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/privacy-configs/resolve \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{
    "selector": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}"
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "owner_user_id": "alice",
    "category": "credential",
    "target_key": "github-prod",
    "field": "api_key",
    "version": 2,
    "configured": true,
    "reference": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}",
    "value": "***"
  }
}
```

**Response fields**: Same as `Get Field Reference or Value` with `value` included. Returns `403 PERMISSION_DENIED` if the explicit owner does not match the authenticated user, `400 INVALID_ARGUMENT` on malformed selector, `404 NOT_FOUND` if target or field is absent.
**SDK**: HTTP API only.

## Writing & Deleting Configs

### Upsert Config

`POST /api/v1/privacy-configs/{category}/{target_key}` · Auth: Authenticated user

Replace the complete `values` map for a target and activate the new version. Omitted keys are removed from the new snapshot; identical `values` reuses the active version.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `category` | Path | string | Yes | - | Target category (`auto` is rejected with `400 INVALID_ARGUMENT`) |
| `target_key` | Path | string | Yes | - | Target identifier |
| `values` | Body | object | Yes | - | Complete key-value map for the new snapshot |
| `change_reason` | Body | string | No | `""` | Audit note (at most 1,024 chars) |
| `labels` | Body | object | No | `null` | Metadata labels (`labels.description` is surfaced in `/tree`) |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/privacy-configs/credential/github-prod \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{
    "values": {"api_key": "ghp_secret", "base_url": "https://api.github.com"},
    "change_reason": "rotate key",
    "labels": {"env": "prod"}
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "version": 2,
    "category": "credential",
    "target_key": "github-prod",
    "values": {"api_key": "***", "base_url": "https://api.github.com"},
    "created_at": "2026-04-27T10:00:00+08:00",
    "created_by": "alice",
    "change_reason": "rotate key"
  }
}
```

**Response fields**: New/active version snapshot (`version`, `category`, `target_key`, `values`, `created_at`, `created_by`, `change_reason`, and optional `warnings` for `credential`). **Reference-copy**: a top-level string value that is a complete canonical reference to the caller's own `credential` or `auto` field copies that field's value (deleting an `auto` source on success, keeping a `credential` source) and replaces every field in the response's `values` with its own canonical reference so copied secrets are never echoed; partial, cross-user, other-category, or missing references return `400 INVALID_ARGUMENT`, while references nested inside objects/arrays are stored verbatim. Concurrent writes return `409 CONFLICT`.
**SDK**: HTTP API only.

### Patch Config Fields

`PATCH /api/v1/privacy-configs/{category}/{target_key}` · Auth: Authenticated user

Atomically merge `values` into the active config under the target write lock, preserving untouched fields; creates version `1` if the target does not exist.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `category` | Path | string | Yes | - | Target category (`auto` is rejected with `400 INVALID_ARGUMENT`) |
| `target_key` | Path | string | Yes | - | Target identifier |
| `values` | Body | object | Yes | - | Partial key-value updates merged into current `values` |
| `change_reason` | Body | string | No | `""` | Audit note (at most 1,024 chars) |
| `labels` | Body | object | No | `null` | Metadata labels |

**Request**

```bash
curl -X PATCH http://localhost:1933/api/v1/privacy-configs/credential/github-prod \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{
    "values": {"api_key": "{{ov_privacy:alice:viking://~/privacy/auto/github-k3j2m8#/values/token}}"},
    "change_reason": "promote auto token"
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "version": 3,
    "category": "credential",
    "target_key": "github-prod",
    "values": {
      "api_key": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}",
      "base_url": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/base_url}}"
    },
    "created_at": "2026-04-27T10:05:00+08:00",
    "created_by": "alice",
    "change_reason": "promote auto token"
  }
}
```

**Response fields**: New/active version snapshot. Supports the same reference-copy and `auto`-entry promotion rules as `Upsert Config` (returning canonical references in `values` whenever any submitted value was a reference). Returns `409 CONFLICT` on lock contention.
**SDK**: HTTP API only.

### Delete Config Target

`DELETE /api/v1/privacy-configs/{category}/{target_key}` · Auth: Authenticated user

Delete a target's active snapshot, metadata, and complete version history. Idempotent: returns `deleted: false` when the target does not exist.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `category` | Path | string | Yes | - | Privacy config category |
| `target_key` | Path | string | Yes | - | Privacy config target key |

**Request**

```bash
curl -X DELETE http://localhost:1933/api/v1/privacy-configs/credential/github-prod \
  -H "X-API-Key: <api-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "category": "credential",
    "target_key": "github-prod",
    "deleted": true
  }
}
```

**Response fields**: `category`, `target_key`, and `deleted` (`true` if removed, `false` if already absent). Returns `409 CONFLICT` on concurrent modification.
**SDK**: HTTP API only.

### Delete Config Field

`DELETE /api/v1/privacy-configs/{category}/{target_key}/field?field={field}` · Auth: Authenticated user

Remove one field from the active config. Publishes a new active snapshot while retaining historical versions; removing the last remaining field deletes the entire target and its history.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `category` | Path | string | Yes | - | Privacy config category |
| `target_key` | Path | string | Yes | - | Privacy config target key |
| `field` | Query | string | Yes | - | Field name to remove from active `values` |

**Request**

```bash
curl -X DELETE "http://localhost:1933/api/v1/privacy-configs/credential/github-prod/field?field=base_url" \
  -H "X-API-Key: <api-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "owner_user_id": "alice",
    "category": "credential",
    "target_key": "github-prod",
    "field": "base_url",
    "deleted": true,
    "scope": "field",
    "target_deleted": false,
    "active_version": 4
  }
}
```

**Response fields**: `scope` (`"field"`), `deleted` (`true`), `target_deleted` (`true` when the last field was removed and the entire target was deleted), `active_version` (new version number, or `null` when `target_deleted` is `true`). Returns `404 NOT_FOUND` if target or field is absent, `409 CONFLICT` on contention.
**SDK**: HTTP API only.

### Delete by Selector

`DELETE /api/v1/privacy-configs/selector` · Auth: Authenticated user

Delete either a complete target or a single active field using a target URI, field URI, or canonical reference.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `selector` | Body | string | Yes | - | Target URI (`viking://~/privacy/...`), field URI (`...#/values/{field}`), or canonical reference (1–2,048 chars) |

**Request**

```bash
curl -X DELETE http://localhost:1933/api/v1/privacy-configs/selector \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{
    "selector": "viking://~/privacy/credential/github-prod#/values/api_key"
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "owner_user_id": "alice",
    "category": "credential",
    "target_key": "github-prod",
    "field": "api_key",
    "deleted": true,
    "scope": "field",
    "target_deleted": true,
    "active_version": null
  }
}
```

**Response fields**: For a field selector, returns `scope: "field"`, `field`, `deleted`, `target_deleted`, and `active_version` (`404 NOT_FOUND` if field absent). For a target selector, returns `owner_user_id`, `category`, `target_key`, `deleted` (`false` if absent), and `scope: "target"`. Owner mismatch returns `403 PERMISSION_DENIED`; invalid selector returns `400 INVALID_ARGUMENT`.
**SDK**: HTTP API only.

## Version History

### List Versions

`GET /api/v1/privacy-configs/{category}/{target_key}/versions` · Auth: Authenticated user

List all stored version numbers for a target.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `category` | Path | string | Yes | - | Privacy config category |
| `target_key` | Path | string | Yes | - | Privacy config target key |

**Request**

```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs/credential/github-prod/versions \
  -H "X-API-Key: <api-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": [1, 2, 3]
}
```

**Response fields**: Sorted array of integer version numbers. Returns `404 NOT_FOUND` if the target does not exist.
**SDK**: HTTP API only.

### Get Version Snapshot

`GET /api/v1/privacy-configs/{category}/{target_key}/versions/{version}` · Auth: Authenticated user

Retrieve one historical or active version snapshot, including its stored `values`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `category` | Path | string | Yes | - | Privacy config category |
| `target_key` | Path | string | Yes | - | Privacy config target key |
| `version` | Path | integer | Yes | - | Version number to fetch |

**Request**

```bash
curl -X GET http://localhost:1933/api/v1/privacy-configs/credential/github-prod/versions/1 \
  -H "X-API-Key: <api-key>"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "version": 1,
    "category": "credential",
    "target_key": "github-prod",
    "values": {"api_key": "***"},
    "created_at": "2026-04-21T10:00:00+08:00",
    "created_by": "alice",
    "change_reason": "initial setup"
  }
}
```

**Response fields**: Version snapshot (`version`, `category`, `target_key`, `values`, `created_at`, `created_by`, `change_reason`). Returns `404 NOT_FOUND` if the target or version does not exist.
**SDK**: HTTP API only.

### Activate Version

`POST /api/v1/privacy-configs/{category}/{target_key}/activate` · Auth: Authenticated user

Switch the target's active pointer to an existing historical version (roll back or roll forward) without creating a new snapshot.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `category` | Path | string | Yes | - | Privacy config category |
| `target_key` | Path | string | Yes | - | Privacy config target key |
| `version` | Body | integer | Yes | - | Existing version number to activate |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/privacy-configs/credential/github-prod/activate \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{"version": 1}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "version": 1,
    "category": "credential",
    "target_key": "github-prod",
    "values": {"api_key": "***"},
    "created_at": "2026-04-21T10:00:00+08:00",
    "created_by": "alice",
    "change_reason": "initial setup"
  }
}
```

**Response fields**: Activated version snapshot. Affects OpenViking storage only and does not rotate external credentials. Returns `404 NOT_FOUND` if target or version is absent, `409 CONFLICT` on contention.
**SDK**: HTTP API only.

## Scan & Seal

### Scan Stored Content

`POST /api/v1/privacy-configs/scan` · Auth: Authenticated user

Explicitly scan one persisted file or directory for the caller's registered privacy values. Defaults to a dry run that never returns matched values; `fix=true` replaces matches and refreshes semantic/vector indexes asynchronously.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Body | string | Yes | - | Explicit persisted file or directory URI (1–2,048 chars; broad scope scans rejected) |
| `fix` | Body | boolean | No | `false` | `false` = dry run; `true` = replace matches and trigger async reindex |
| `node_limit` | Body | integer | No | `1000` | Maximum nodes enumerated (`1`–`1000`) |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/privacy-configs/scan \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{
    "uri": "viking://~/resources/project-a",
    "fix": false,
    "node_limit": 1000
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://user/alice/resources/project-a",
    "enumerated_files": 12,
    "scanned_files": 12,
    "scanned_bytes": 48200,
    "matched_files": 1,
    "repaired_files": 0,
    "dry_run": true,
    "truncated": false,
    "fix_truncated": false,
    "stop_reason": null,
    "skipped_files": {},
    "limits": {
      "max_nodes": 1000,
      "max_file_bytes": 1048576,
      "max_total_bytes": 16777216,
      "max_replacements_per_file": 1000,
      "max_reference_details_per_file": 32,
      "max_repaired_files": 100,
      "max_duration_seconds": 60.0,
      "files_per_second": 20.0,
      "max_concurrent_scans_per_process": 1
    },
    "matches": [
      {
        "uri": "viking://user/alice/resources/project-a/deploy.md",
        "occurrences": 1,
        "references": [
          "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}"
        ],
        "references_truncated": false,
        "ambiguous": [],
        "ambiguous_truncated": false,
        "fixable": true,
        "fixed": false
      }
    ],
    "reindex": []
  }
}
```

**Response fields**: Scan totals, `dry_run`, `truncated`/`fix_truncated`/`stop_reason`, `skipped_files`, enforced `limits`, per-file `matches`, and async `reindex` tasks. **Quotas & ambiguity**: 1 concurrent scan per process (`429 RESOURCE_EXHAUSTED` otherwise), 20 reads/s, 1 MiB/file, 16 MiB total, 1,000 replacements/file, 32 reference details/file, 100 repaired files, 60-second budget. Duplicate values across fields are reported in `ambiguous` (deterministic order picks a restorable reference by default; set `OPENVIKING_PRIVACY_AMBIGUOUS_STRICT=1` to reject ambiguous matches).
**SDK**: HTTP API only.

### Seal Texts

`POST /api/v1/privacy-configs/seal` · Auth: Authenticated user

Replace the caller's registered `credential` and `auto` values (including historical versions; `credential` wins over `auto`, active wins over earlier) in caller-supplied texts with canonical references, regardless of user `privacy.mode`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `texts` | Body | array | Yes | - | 1–1,024 text items whose UTF-8 sizes sum to at most 16 MiB |
| `texts[].text` | Body | string | Yes | - | Input text to seal |
| `texts[].enroll` | Body | boolean | No | `false` | Idempotently enroll unregistered tokens matched by built-in detectors or `custom_rules` into `auto/<rule>-<suffix>` (field `token`, label `{"ov.rule": "<rule>"}`) |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/privacy-configs/seal \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{
    "texts": [
      {"text": "Token: ghp_exampletoken123", "enroll": true},
      {"text": "plain output"}
    ]
  }'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "revision": "4f0c...-9a1b...",
    "texts": [
      {
        "text": "Token: {{ov_privacy:alice:viking://~/privacy/auto/github-k3j2m8#/values/token}}",
        "replaced": [
          {
            "start": 7,
            "end": 27,
            "reference": "{{ov_privacy:alice:viking://~/privacy/auto/github-k3j2m8#/values/token}}",
            "created": true,
            "temporary": true
          }
        ]
      },
      null
    ]
  }
}
```

**Response fields**: `revision` opaque equality-only cache key updated on `credential`/`auto`/`never_mask`/`custom_rules` writes; `texts[i]` is `null` if unchanged, otherwise `{text, replaced}` where `start`/`end` are exclusive Unicode code-point offsets in the original text, `temporary` is `true` iff in `auto`, and `created` is a per-call statistic (never cache it). Matches string values `>= 6` chars, excludes `never_mask`, and skips existing <code v-pre>{{ov_privacy:...}}</code> spans. Promote an `auto` entry to a named target by writing its reference via `Upsert Config` or `Patch Config Fields`. **Errors**: `< 1` or `> 1,024` items returns `400 INVALID_ARGUMENT`; `> 16 MiB` total, `> 1,024` new enrollments (enrolls none), or `> 10,000` total replacements returns `429 RESOURCE_EXHAUSTED`. Errors never return original text; treat any non-`ok` response (including `404`) as failure.
**SDK**: HTTP API only.

## Validation & Capacity Limits

Violations return `400 INVALID_ARGUMENT` with `details` identifying field, reason, actual size, and limit without echoing sensitive values.

| Item | Limit |
|---|---|
| `category` / `target_key` | Non-empty, `<= 255` ASCII chars (`[A-Za-z0-9_.-@]`, forbids `.`/`..`, at most one `@`). Non-conforming Session IDs fall back to `_` + 24 hex SHA-256 chars (`labels.session_id` records the original) |
| Top-level `values` fields | `<= 1,024` for `category=session`; `<= 128` for other categories |
| Field name / string value | Field name `<= 255` UTF-8 bytes (no control chars); single string `<= 64 KiB` UTF-8 |
| Serialized `values` / nesting | `<= 1 MiB` serialized; nesting `<= 16` levels; `<= 4,096` items per object/array |
| `labels` / `change_reason` | `labels`: `<= 64` entries and `<= 64 KiB` serialized; `change_reason`: `<= 1,024` chars |

## Related Documentation

- [HTTP API & SDK Conventions](overview.md)
- [Admin API](admin.md)
- [CLI Command Reference](../cli/ov.md)
- [Security & Privacy](../../concepts/security-and-privacy.md)
- [Gateway Overview](../../agents/gateway/overview.md)
