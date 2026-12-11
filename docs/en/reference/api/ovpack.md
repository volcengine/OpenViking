---
description: HTTP and SDK API reference for OVPack export, import, account backup, restore, async downloads, and OpenViking Assets resolve/preflight.
---

# OVPack & Assets API

Package, migrate, back up, and restore OpenViking data with `.ovpack` archives, and validate `openviking-assets/1` manifests before ingestion. See the [OVPack Guide](../../guides/features/ovpack.md), [Backup & Restore Runbook](../../operate/storage/backup-and-restore.md), and [Resources Guide](../../guides/features/resources.md) for workflows.

## Endpoints

| Method | Path | Purpose | Role / Auth |
|---|---|---|---|
| `POST` | `/api/v1/pack/export` | Export a URI subtree as `.ovpack` (single or multi-part) | ROOT, ADMIN, USER (URI ACL) |
| `POST` | `/api/v1/pack/import` | Import an uploaded `.ovpack` into a target parent URI | ROOT, ADMIN, USER (URI ACL) |
| `POST` | `/api/v1/pack/backup` | Export a restore-only full-account backup archive | ROOT or ADMIN |
| `POST` | `/api/v1/pack/restore` | Restore a backup archive into the current account | ROOT or ADMIN |
| `GET` | `/api/v1/pack/download/{task_id}` | Download single-file `.ovpack` from an async task | Same submitting identity |
| `GET` | `/api/v1/pack/download/{task_id}/manifest` | Download `manifest.json` from a multi-part async task | Same submitting identity |
| `GET` | `/api/v1/pack/download/{task_id}/parts/{part_index}` | Download one `.ovpack` part from a multi-part async task | Same submitting identity |
| `POST` | `/api/v1/openviking-assets/resolve` | Parse and validate an `openviking-assets/1` manifest | Standard server auth |
| `POST` | `/api/v1/openviking-assets/preflight` | Read-only `git ls-remote` repository/ref access check | Standard server auth |

**Async execution & hidden files:**
- All four pack endpoints wait by default (`wait=true`). Pass `"wait": false` to receive `result.task_id` and poll `GET /api/v1/tasks/{task_id}` until `completed` (handle `failed`/`cancelled`).
- Async import/restore requires uploading archives with `upload_mode=shared` on `POST /api/v1/resources/temp_upload`. Completed export/backup tasks return `download_path`, `filename`, and `size` (bytes), retained for 24 hours.
- Hidden files in scope are preserved in the archive, while dot-prefixed files and subtrees skip vector checks, snapshots, and restore-time indexing (regular directories' `.abstract.md` and `.overview.md` still supply L0/L1 records).

## Export OVPack

`POST /api/v1/pack/export` packages a `viking://` subtree into an OVPack v3 ZIP archive (`<root>/files/` for content, `<root>/_ovpack/manifest.json` with per-file `size`/`sha256` and `content_sha256`, `<root>/_ovpack/index_records.jsonl`, and optional `<root>/_ovpack/dense.f32`). Runtime fields (`id`, `uri`, `account_id`, `created_at`, `updated_at`, `active_count`) are regenerated on import.

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `uri` | string | Yes | — | Viking URI to export |
| `include_vectors` | bool | No | `false` | Export pure-dense float32 vector snapshot; rejected on hybrid vector indexes |
| `max_part_size` | int | No | `null` | Max bytes per part for multi-part mode (e.g. `268435456`); omitted = single-file mode capped by `pack.max_single_file_bytes` (default 256 MB) |
| `wait` | bool | No | `true` | Set `false` to run asynchronously and return `task_id` |

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/pack/export \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources/my-project/","include_vectors":false}' \
  --output my-project.ovpack
```

**Python SDK**
```python
out = client.export_ovpack("viking://resources/my-project/", "./my-project.ovpack", include_vectors=False)
```

**TypeScript SDK**
```typescript
const out = await client.exportOVPack("viking://resources/docs/", "./docs.ovpack", true);
```

**Go SDK**
```go
out, err := client.ExportOVPack(ctx, "viking://resources/my-project/", "./my-project.ovpack", &openviking.PackOptions{IncludeVectors: false})
```

**Response**: When `wait=true`, returns raw `Content-Type: application/zip` binary stream (no JSON envelope). When `wait=false`, returns `{"status":"ok","result":{"task_id":"..."}}`.

## Import OVPack

`POST /api/v1/pack/import` imports a regular `.ovpack` archive (rejects backup packages) uploaded via `POST /api/v1/resources/temp_upload`.

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `temp_file_id` | string | Conditional | `null` | Single-file upload ID (mutually exclusive with multi-part fields) |
| `manifest_temp_file_id` | string | Conditional | `null` | Multi-part `manifest.json` upload ID (requires `part_temp_file_ids`) |
| `part_temp_file_ids` | string[] | Conditional | `null` | Multi-part `.ovpack` upload IDs ordered by `part_index` |
| `parent` | string | Yes | — | Target parent URI (`viking://` required for top-level `resources`/`agent` packs) |
| `on_conflict` | string | No | `"fail"` | `fail` (`409 CONFLICT`), `overwrite` (replace target root), or `skip` (root-level skip) |
| `vector_mode` | string | No | `"auto"` | `auto` (restore compatible dense snapshot or recompute), `recompute`, or `require` |
| `wait` | bool | No | `true` | Set `false` for async task (`upload_mode=shared` required) |

**Validation & ACL rules:**
- Legacy `vectorize` and `force` fields are rejected.
- Packages without a manifest, with `format_version != 3`, mismatched `context_type`, missing/extra files or directories, or size/`sha256`/`content_sha256` mismatches are rejected.
- Dense vector compatibility checks provider, model, input mode, query/document params, and dimensions. Session files (`viking://user/{user_id}/sessions/...`) do not trigger vectorization. `.abstract.md`/`.overview.md` restore as sidecars; `.relations.json` and `_ovpack/` internals are excluded.
- With ACL enabled, new imports require `write` on `parent`; overwriting an existing directory requires `manage` on that directory (overwriting `viking://resources` or `viking://agent` requires `ROOT`).

**HTTP API**
```bash
TEMP_ID=$(curl -s -X POST http://localhost:1933/api/v1/resources/temp_upload \
  -H "X-API-Key: your-key" -F "file=@./my-project.ovpack" | jq -r '.result.temp_file_id')
curl -X POST http://localhost:1933/api/v1/pack/import \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d "{\"temp_file_id\":\"$TEMP_ID\",\"parent\":\"viking://resources/imported/\",\"on_conflict\":\"fail\",\"vector_mode\":\"auto\"}"
```

**Python SDK**
```python
uri = client.import_ovpack("./my-project.ovpack", "viking://resources/imported/", on_conflict="fail", vector_mode="auto")
```

**TypeScript SDK**
```typescript
const uri = await client.importOVPack("./docs.ovpack", "viking://resources/", { onConflict: "fail", vectorMode: "auto" });
```

**Go SDK**
```go
uri, err := client.ImportOVPack(ctx, "./my-project.ovpack", "viking://resources/imported/", &openviking.ImportPackOptions{OnConflict: "fail", VectorMode: "auto"})
```

**Response** (`200 OK`, or `409 CONFLICT` with `error.code: "CONFLICT"` and `error.details.resource` when `on_conflict="fail"` collides):
```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/imported/my-project/"
  }
}
```

## Backup Account

`POST /api/v1/pack/backup` (`ROOT` or `ADMIN` only) exports a restore-only `.ovpack` archive containing `viking://resources`, all `viking://user/{user_id}` trees (including `sessions` and privacy-config directories, which may hold external-service secrets), and `viking://agent`. It excludes `temp`, `queue`, user accounts, and OpenViking API keys.

- Archives are unencrypted ZIPs. Backups read live files without an atomic point-in-time snapshot; pause writes if strict consistency is required.
- Accepts `include_vectors` (bool, default `false`; hybrid indexes reject vector export), `max_part_size` (int, optional), and `wait` (bool, default `true`).

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/pack/backup \
  -H "Content-Type: application/json" -H "X-API-Key: your-admin-key" \
  -d '{"include_vectors":false}' --output openviking-backup.ovpack
```

**Go SDK**
```go
out, err := client.BackupOVPack(ctx, "./openviking-backup.ovpack", &openviking.PackOptions{IncludeVectors: true})
```

**Response**: When `wait=true`, streams `Content-Type: application/zip` with `Content-Disposition: attachment; filename="openviking-backup.ovpack"`. When `wait=false`, returns `{"status":"ok","result":{"task_id":"..."}}`.

## Restore Backup

`POST /api/v1/pack/restore` (`ROOT` or `ADMIN` only) restores a backup archive created by `POST /api/v1/pack/backup` to the matching scope roots in the current account. Accepts the same upload (`temp_file_id` or `manifest_temp_file_id` + `part_temp_file_ids`), `on_conflict` (`fail`/`overwrite`/`skip`, default `fail`), `vector_mode` (`auto`/`recompute`/`require`, default `auto`), and `wait` (default `true`) fields as `import`.

**Overwrite & failure contract:**
- `on_conflict="overwrite"` replaces content in the backup's declared scopes: missing paths are created, matching paths are overwritten, and target-only paths inside those scopes are deleted. Excluded runtime/control files and undeclared scopes remain intact.
- **No automatic backup or rollback**: back up the target before running an overwrite restore. If a restore is interrupted, submit a fresh `overwrite` restore with the same package.
- Async tasks may report `target_may_be_partial: true` until terminal success, including indexing completion.
- `on_conflict="skip"` skips at the scope-root level, but still validates the full manifest, content checksums, and vector metadata first; corrupt backups always fail.
- Restore does not create user accounts or restore API keys; create matching `user_id` accounts in the target environment and issue new keys. Servers accept legacy OVPack v3 backups containing only `resources` and `user`; backups containing `agent` require a server supporting that scope.

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/pack/restore \
  -H "Content-Type: application/json" -H "X-API-Key: your-admin-key" \
  -d '{"temp_file_id":"tmp_123","on_conflict":"overwrite","vector_mode":"auto","wait":false}'
```

**Go SDK**
```go
uri, err := client.RestoreOVPack(ctx, "./openviking-backup.ovpack", &openviking.ImportPackOptions{OnConflict: "overwrite", VectorMode: "require"})
```

**Response** (`wait=true`; `uri` is the restored scope root):
```json
{
  "status": "ok",
  "result": {
    "uri": "viking://"
  }
}
```

## Download Async Archives

After an async `export` or `backup` task reaches `completed`, fetch the artifact as the submitting identity (`ROOT` or `ADMIN` required for backups). Archives expire after 24 hours.

- `GET /api/v1/pack/download/{task_id}` — streams `application/zip` for single-file tasks.
- `GET /api/v1/pack/download/{task_id}/manifest` — returns multi-part manifest JSON (`manifest.download_path`).
- `GET /api/v1/pack/download/{task_id}/parts/{part_index}` — streams part archive matching `parts[].sha256`.

```bash
curl -f http://localhost:1933/api/v1/pack/download/ceee086a-542a-4e03-90d7-3381d872d249 \
  -H "X-API-Key: your-key" --output backup.ovpack
```

**Status codes**: `200` stream/JSON; `412` task not yet completed; `404` task missing, owned by another identity, or archive expired.

## OpenViking Assets API

Read-only endpoints for custom clients validating `openviking-assets/1` manifests before resource ingestion. Neither endpoint clones repositories, creates resources, or starts sync tasks.

### Resolve Manifest

`POST /api/v1/openviking-assets/resolve` parses and validates a self-contained Manifest (inline `catalog`) or a Manifest paired with `catalog_yaml`, returning a normalized asset plan.

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `manifest_yaml` | string | Yes | — | Complete Manifest YAML (`1`–`4,000,000` chars) |
| `catalog_yaml` | string | No | `null` | Complete Catalog YAML (`1`–`4,000,000` chars); required when selecting by name, forbidden when Manifest defines inline `catalog` |
| `manifest_label` | string | No | `"manifest.yaml"` | Source label for error reporting (`1`–`1,024` chars) |
| `catalog_label` | string | No | `"catalog.yaml"` | Catalog label for error reporting (`1`–`1,024` chars) |

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/openviking-assets/resolve \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"manifest_yaml":"protocol: openviking-assets/1\ncatalog:\n  - name: openviking\n    connector: git\n    watch_interval: 1440\n    params:\n      repo_url: https://github.com/volcengine/OpenViking\n      branch: main\n"}'
```

**Response** (`asset_id` is a stable 12-char hash of connector, normalized `locator`, and `git_ref`; `watch_interval` is in minutes; `catalog` echoes `catalog_label` or `manifest_label` for self-contained manifests):
```json
{
  "status": "ok",
  "result": {
    "protocol": "openviking-assets/1",
    "manifest": "manifest.yaml",
    "catalog": "manifest.yaml",
    "assets": [
      {
        "name": "openviking",
        "connector": "git",
        "repo_url": "https://github.com/volcengine/OpenViking",
        "branch": "main",
        "auth_ref": null,
        "watch_interval": 1440.0,
        "locator": "github.com/volcengine/OpenViking",
        "git_ref": "main",
        "asset_id": "a1b2c3d4e5f6"
      }
    ]
  }
}
```

**Errors**: Returns `400 INVALID_ARGUMENT` (with `error.details.validation_errors` for schema errors) on malformed YAML, unknown fields, unsupported `protocol`, non-empty `include`, mismatched `catalog`/`catalog_yaml`, missing catalog asset, invalid connector/URL/ref, or duplicate asset identities.

### Preflight Git Access

`POST /api/v1/openviking-assets/preflight` runs read-only `git ls-remote` in the server environment to check repository and ref readability. With `commit`, preflight checks `HEAD` accessibility; exact SHA resolution happens during import fetch/checkout.

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `name` | string | Yes | — | Asset name |
| `connector` | string | Yes | — | Currently must be `"git"` |
| `repo_url` | string | Yes | — | Git clone URL |
| `branch` | string | No | `null` | Branch or tag to verify; checks remote `HEAD` when omitted |
| `commit` | string | No | `null` | Full 40-hex commit SHA; mutually exclusive with `branch` |
| `auth_config.username` | string | No | `"oauth2"` | HTTP Basic username |
| `auth_config.token` | string | No | `null` | One-shot Git token passed via subprocess env; never persisted, disables server credential helper fallback |

**HTTP API**
```bash
curl -X POST http://localhost:1933/api/v1/openviking-assets/preflight \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"name":"private-repo","connector":"git","repo_url":"https://github.com/example/private-repo","branch":"main","auth_config":{"username":"oauth2","token":"ghp_example"}}'
```

**Response**:
```json
{
  "status": "ok",
  "result": {
    "name": "private-repo",
    "connector": "git",
    "locator": "github.com/example/private-repo",
    "git_ref": "main",
    "accessible": true
  }
}
```

**Errors**: `403 PERMISSION_DENIED` (missing repo or invalid credentials), `404 NOT_FOUND` (repo readable, requested branch/tag absent), `503 UNAVAILABLE` (DNS, network, or Git binary unavailable), `504 DEADLINE_EXCEEDED` (exceeded 15 s).

## Related Documentation

- [OVPack Guide](../../guides/features/ovpack.md)
- [Backup & Restore Runbook](../../operate/storage/backup-and-restore.md)
- [Resources & OpenViking Assets Guide](../../guides/features/resources.md)
- [Resources & Content API](content.md)
- [Background Tasks API](system-and-ops.md)
- [HTTP API & SDK Conventions](overview.md)
