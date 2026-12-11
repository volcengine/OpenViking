---
description: HTTP API reference for versioned user privacy configs, canonical references, field resolution, stored-content scanning, and text sealing.
---

# Privacy Configs API

Manage versioned sensitive values (such as API keys and tokens) by `category + target_key` in the authenticated user's space.

- **Availability**: Works independently of automatic privacy processing in [User Settings](admin.md) (even when `privacy.mode` is `off`).
- **Value exposure**: Value-reading endpoints return stored plaintext values; `/tree` and `/fields` never return values. `***` in examples is a placeholder, not automatic redaction.
- **Versioning & concurrency**: Identical `values` writes reuse the active version without creating a new snapshot. Activating a version changes only OpenViking storage and never rotates external provider credentials. Concurrent mutations on the same `(user, category, target_key)` immediately return `409 CONFLICT` without waiting or retrying.
- **Conventions**: Responses use the standard JSON envelope in [HTTP API & SDK Conventions](overview.md). For CLI commands (`ov privacy ...`, `ov privacy run ...`), see the [CLI Reference](../cli/ov.md); for concepts, see [Security & Privacy](../../concepts/security-and-privacy.md).

## Endpoints

| Method | Path | Summary |
|--------|------|---------|
| `GET` | `/api/v1/privacy-configs` | List categories with stored configs (includes `auto` once enrolled) |
| `GET` | `/api/v1/privacy-configs/tree` | List active targets and field metadata without values (optional query `category`) |
| `GET` | `/api/v1/privacy-configs/{category}` | List `target_key`s in a category |
| `GET` | `/api/v1/privacy-configs/{category}/{target_key}` | Get active config (`meta` + `current` with values) |
| `GET` | `/api/v1/privacy-configs/{category}/{target_key}/fields` | List active field names, `configured` status, and canonical references (no values) |
| `GET` | `/api/v1/privacy-configs/{category}/{target_key}/field?field={field}` | Get one field's reference; pass `reveal=true` to return its `value` (`field` required) |
| `POST` | `/api/v1/privacy-configs/resolve` | Reveal one field by canonical reference or field URI (`{"selector": "..."}`) |
| `POST` | `/api/v1/privacy-configs/{category}/{target_key}` | Replace full `values` map and activate new version (`category=auto` rejected) |
| `PATCH` | `/api/v1/privacy-configs/{category}/{target_key}` | Atomically merge `values` into active config; creates version `1` if absent |
| `DELETE` | `/api/v1/privacy-configs/{category}/{target_key}` | Delete target, metadata, and all versions (idempotent: `deleted: false` if absent) |
| `DELETE` | `/api/v1/privacy-configs/{category}/{target_key}/field?field={field}` | Remove one field from active config; deletes target if last field (`field` required) |
| `DELETE` | `/api/v1/privacy-configs/selector` | Delete a target or field by URI or canonical reference (`{"selector": "..."}`) |
| `GET` | `/api/v1/privacy-configs/{category}/{target_key}/versions` | List version numbers (`[1, 2, ...]`) |
| `GET` | `/api/v1/privacy-configs/{category}/{target_key}/versions/{version}` | Get one historical version snapshot |
| `POST` | `/api/v1/privacy-configs/{category}/{target_key}/activate` | Activate an existing version (`{"version": 2}`) |
| `POST` | `/api/v1/privacy-configs/scan` | Dry-run scan or `fix=true` repair of registered values in one stored URI |
| `POST` | `/api/v1/privacy-configs/seal` | Replace registered values in caller texts with canonical references; optional `enroll` |

## CRUD, References & Versioning

**Write request body (`POST` and `PATCH /api/v1/privacy-configs/{category}/{target_key}`)**:

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `values` | object | Yes | - | Full key-value map (`POST`) or partial fields to merge atomically (`PATCH`) |
| `change_reason` | string | No | `""` | Audit note (at most 1,024 characters) |
| `labels` | object | No | `null` | Metadata labels; `labels.description` is surfaced on targets in `/tree` |

**Canonical references & resolution**:
- Canonical format (always whitespace-free when emitted): <code v-pre>{{ov_privacy:&lt;owner&gt;:viking://~/privacy/&lt;category&gt;/&lt;target_key&gt;#/values/&lt;field&gt;}}</code>. Input parsing accepts spaces/tabs immediately inside outer braces and normalizes them.
- `GET .../field?field={field}&reveal=false` omits `value` by default; `reveal=true` returns that single field's `value` and never returns sibling fields. `configured` is `false` only for `null` or `""`.
- `POST /api/v1/privacy-configs/resolve` and `DELETE /api/v1/privacy-configs/selector` accept a canonical reference, `viking://~/privacy/...`, or explicit `viking://user/{user_id}/privacy/...`. A mismatched owner returns `403 PERMISSION_DENIED`.

**Reference-copy writes & deletion rules**:
- In `POST` or `PATCH`, a top-level string value that is a complete canonical reference to the caller's `credential` or `auto` field copies that field's current value instead of storing reference text (letting callers rename or rotate without seeing plaintext). A source in `auto` is deleted after the write succeeds; a source in `credential` is kept. Writing to `category=auto` is rejected with `400 INVALID_ARGUMENT`.
- Whenever at least one submitted value was a reference, every field in the response's `values` is returned as its own canonical reference so copied secrets are never echoed. Partial references embedded in longer strings, cross-user/other-category references, or missing targets return `400 INVALID_ARGUMENT`; references nested inside objects or arrays are stored verbatim.
- `DELETE .../field?field={field}` publishes a new active snapshot without that field while keeping historical snapshots; removing the last field deletes the complete target and returns `target_deleted: true`.
- Missing targets, fields, or versions return `404 NOT_FOUND` on reads, field deletes, and `activate`.

**HTTP API**

```bash
curl -X PATCH http://localhost:1933/api/v1/privacy-configs/credential/github-prod \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{"values": {"api_key": "ghp_secret"}, "change_reason": "rotate key", "labels": {"env": "prod"}}'

curl -X POST http://localhost:1933/api/v1/privacy-configs/resolve \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{"selector": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}"}'

curl -X POST http://localhost:1933/api/v1/privacy-configs/credential/github-prod/activate \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{"version": 1}'
```

Active config response (`GET /api/v1/privacy-configs/{category}/{target_key}`):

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

Tree response (`GET /api/v1/privacy-configs/tree?category=credential`):

```json
{
  "status": "ok",
  "result": {
    "owner_user_id": "alice",
    "categories": [{
      "category": "credential",
      "targets": [{
        "target_key": "github-prod",
        "version": 2,
        "fields": [{
          "field": "api_key",
          "configured": true,
          "reference": "{{ov_privacy:alice:viking://~/privacy/credential/github-prod#/values/api_key}}"
        }]
      }]
    }]
  }
}
```

## Scan & Seal

### Scan Stored Content (`POST /api/v1/privacy-configs/scan`)

Explicitly scan one persisted file or directory (`{"uri": "viking://~/resources/project-a", "fix": false, "node_limit": 1000}`). Broad scope scans are rejected.

- `fix=false` (default) is a dry run and never returns matched values; `fix=true` replaces matches and refreshes semantic/vector indexes asynchronously without waiting.
- **Quotas**: `node_limit` `1–1000`, 1 concurrent scan per process (concurrent requests return `429 RESOURCE_EXHAUSTED`), 20 file reads/s, 1 MiB/file, 16 MiB total input, 1,000 replacements/file, at most 32 reference details/file, at most 100 repaired files, and a 60-second cooperative budget.
- **Ambiguity**: Duplicate values across multiple fields are reported as `ambiguous` (by default a fixed deterministic order picks a restorable reference; set `OPENVIKING_PRIVACY_AMBIGUOUS_STRICT=1` to reject ambiguous matches).

### Seal Texts (`POST /api/v1/privacy-configs/seal`)

Replace the caller's registered `credential` and `auto` values (including historical versions of each target; `credential` wins over `auto`, current wins over earlier) in caller-supplied texts with canonical references, regardless of user privacy `mode`.

- **Request**: `texts` (1–1,024 items, total UTF-8 size `<= 16 MiB`), each `{"text": "...", "enroll": false}`. Matches string values `>= 6` chars, excludes `never_mask`, and skips existing <code v-pre>{{ov_privacy:...}}</code> spans.
- **Enrollment (`enroll: true`)**: Unregistered tokens matched by built-in detectors or user `custom_rules` are idempotently stored under `auto/<rule>-<suffix>` (field `token`, label `{"ov.rule": "<rule>"}`), up to 1,024 new enrollments per call. Promote an `auto` entry to a named target by writing its reference via `POST`/`PATCH`.
- **Response**: `result.revision` (opaque equality-only cache key updated on `credential`/`auto`/`never_mask`/`custom_rules` writes) and `result.texts[i]` (`null` if unchanged; otherwise `{"text", "replaced": [{"start", "end", "reference", "created", "temporary"}]}` using exclusive Unicode code-point offsets; `temporary=true` iff in `auto`; `created=true` is a per-call statistic and must not be cached).
- **Errors**: `< 1` or `> 1,024` items returns `400 INVALID_ARGUMENT`; `> 16 MiB` total, `> 1,024` enrollments (enrolls none), or `> 10,000` total replacements returns `429 RESOURCE_EXHAUSTED`. Errors never return original text; treat any non-`ok` outcome (including `404`) as failure.

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/privacy-configs/seal \
  -H "Content-Type: application/json" \
  -H "X-API-Key: <api-key>" \
  -d '{"texts": [{"text": "Token: ghp_exampletoken123", "enroll": true}, {"text": "plain output"}]}'
```

```json
{
  "status": "ok",
  "result": {
    "revision": "4f0c...-9a1b...",
    "texts": [
      {
        "text": "Token: {{ov_privacy:alice:viking://~/privacy/auto/github-k3j2m8#/values/token}}",
        "replaced": [
          {"start": 7, "end": 27, "reference": "{{ov_privacy:alice:viking://~/privacy/auto/github-k3j2m8#/values/token}}", "created": true, "temporary": true}
        ]
      },
      null
    ]
  }
}
```

## Validation & Capacity Limits

Violations return `400 INVALID_ARGUMENT` with `details` identifying field, reason, actual size, and limit without echoing sensitive values.

| Item | Limit |
|------|-------|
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
- [Gateway Overview](../../guides/gateway/overview.md)
