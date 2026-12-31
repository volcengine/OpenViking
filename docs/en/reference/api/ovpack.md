---
description: HTTP and SDK API reference for OVPack export, import, account backup, restore, async downloads, and OpenViking Assets resolve/preflight.
---

# OVPack & Assets API

Package, migrate, back up, and restore OpenViking data with `.ovpack` archives, and validate `openviking-assets/1` manifests before ingestion.

- **Async execution**: All four `/api/v1/pack/*` endpoints wait by default (`wait=true`). Pass `"wait": false` to receive `result.task_id`, then poll `GET /api/v1/tasks/{task_id}` until `completed` (handle `failed`/`cancelled`). Async import/restore requires uploading archives with `upload_mode=shared` on `POST /api/v1/resources/temp_upload`. Completed export/backup artifacts are retained for 24 hours.
- **Format & hidden files**: OVPack v3 ZIP archives store user files under `<root>/files/` and metadata under `<root>/_ovpack/` (`manifest.json`, `index_records.jsonl`, optional `dense.f32`). Runtime fields (`id`, `uri`, `account_id`, `created_at`, `updated_at`, `active_count`) regenerate on import. Hidden files in scope are preserved, while dot-prefixed files/subtrees skip vector checks, snapshots, and restore-time indexing (regular directories' `.abstract.md` and `.overview.md` still supply L0/L1).
- **Conventions**: JSON responses follow [HTTP API & SDK Conventions](overview.md). Workflows: [OVPack Guide](../../features/ovpack.md), [Backup & Restore Runbook](../../operate/storage/backup-and-restore.md), and [Resources Guide](../../features/resources.md).

## OVPack Transfer

Export/import do not support live context migration. Node files are handled as ordinary files, without migrating mount records; use backup/restore to preserve bindings.

### Export OVPack

`POST /api/v1/pack/export` · Auth: `USER / ADMIN / ROOT` (URI ACL applies)

Packages a `viking://` subtree as an OVPack v3 single-file ZIP stream or multi-part bundle.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Body | `string` | Yes | — | Viking URI to export |
| `include_vectors` | Body | `boolean` | No | `false` | Export pure-dense float32 vector snapshot; rejected on hybrid vector indexes |
| `max_part_size` | Body | `integer` | No | `null` | Max bytes per part for multi-part mode (e.g. `268435456`); omitted = single-file mode capped by `pack.max_single_file_bytes` (default 256 MiB) |
| `wait` | Body | `boolean` | No | `true` | Wait for completion; set `false` to run asynchronously and return `task_id` |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/pack/export \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources/my-project/","include_vectors":false,"wait":false}'
```

**Response** (`wait=false`; poll `GET /api/v1/tasks/{task_id}` until `completed`)

```json
{
  "status": "ok",
  "result": {
    "task_id": "ceee086a-542a-4e03-90d7-3381d872d249",
    "status": "accepted"
  }
}
```

**Response fields**: With `wait=false`, poll `GET /api/v1/tasks/{task_id}` until `completed` (handle `failed`/`cancelled`); completed single-file tasks expose `download_path`, `filename`, and `size` (bytes), while multi-part tasks expose `manifest.download_path` and `parts[].{part_index,filename,size,sha256,download_path}`. With `wait=true` and no `max_part_size`, streams raw `Content-Type: application/zip` (no JSON envelope). With `wait=true` and `max_part_size`, returns JSON with `task_id`, `kind: "openviking.ovpack.bundle"`, `manifest`, and `parts[]`. Errors: `400 INVALID_ARGUMENT` (hybrid index with `include_vectors=true`, size cap exceeded, unknown field), `403 PERMISSION_DENIED`, `404 NOT_FOUND`.

**SDK**: Python `client.export_ovpack(uri, to, include_vectors=..., max_part_size=...)` · TypeScript `client.exportOVPack(uri, to, includeVectors, options)` · Go `client.ExportOVPack(ctx, uri, to, opts)`

### Import OVPack

`POST /api/v1/pack/import` · Auth: `USER / ADMIN / ROOT` (`write` on `parent`; `manage` on existing target to overwrite; `ROOT` for `viking://resources` or `viking://agent` root overwrite)

Imports a regular `.ovpack` archive (rejects backup packages) previously uploaded via `POST /api/v1/resources/temp_upload`. Rejects legacy `vectorize`/`force` fields, missing manifests, `format_version != 3`, mismatched `context_type`, or size/`sha256`/`content_sha256` mismatches.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `parent` | Body | `string` | Yes | — | Target parent URI (`viking://` required for top-level `resources`/`agent` packs) |
| `temp_file_id` | Body | `string` | Conditional | `null` | Single-file upload ID (mutually exclusive with multi-part fields) |
| `manifest_temp_file_id` | Body | `string` | Conditional | `null` | Multi-part `manifest.json` upload ID (requires `part_temp_file_ids`) |
| `part_temp_file_ids` | Body | `string[]` | Conditional | `null` | Multi-part `.ovpack` upload IDs ordered by `part_index` |
| `on_conflict` | Body | `string` | No | `"fail"` | `fail` (`409 CONFLICT`), `overwrite` (replace target root), or `skip` (root-level skip) |
| `vector_mode` | Body | `string` | No | `"auto"` | `auto` (restore compatible dense snapshot or recompute), `recompute`, or `require` |
| `wait` | Body | `boolean` | No | `true` | Set `false` for async execution (requires `upload_mode=shared` on `temp_upload`) |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/pack/import \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"temp_file_id":"tmp_123","parent":"viking://resources/imported/","on_conflict":"fail","vector_mode":"auto","wait":false}'
```

**Response** (`wait=false`; completed task and `wait=true` return `{"uri": "viking://resources/imported/my-project/"}`)

```json
{
  "status": "ok",
  "result": {
    "task_id": "a7b8c9d0-1234-4567-89ab-cdef01234567",
    "status": "accepted"
  }
}
```

**Response fields**: Poll `GET /api/v1/tasks/{task_id}` until `completed` (handle `failed`/`cancelled`) to read `result.uri` (sync `wait=true` returns `{"uri": "..."}` directly). Dense vector compatibility checks provider, model, input mode, query/document params, and dimensions; session files (`viking://user/{user_id}/sessions/...`) do not vectorize; `.abstract.md`/`.overview.md` restore as sidecars; `.relations.json` is excluded. Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `409 CONFLICT` (`error.details.resource` when `on_conflict="fail"` collides).

**SDK**: Python `client.import_ovpack(file_path, parent, on_conflict=..., vector_mode=...)` · TypeScript `client.importOVPack(source, parent, options)` · Go `client.ImportOVPack(ctx, filePath, parent, opts)`

## Account Backup & Restore

### Full Backup & Restore (ROOT Only)

Full backup and restore operate across **all registered accounts** (identities, groups, account settings, content, ACLs, frozen-file policy, MCP documents, and Live Context bindings; excludes deployment config, API keys, watch control files, and derived relations — restore preserves existing target API keys, target-only identities, and their private MCP registries while replacing backed-up account scopes, settings, and MCP documents). Account identities are written into `full-dump.json` (v3 compact JSON, default 256 MiB cap via `pack.full_dump_manifest_max_bytes`). MCP documents and mount records use `_ovpack/mcps.json` and `_ovpack/live_context_nodes.jsonl` in each account bundle, shared with ordinary backup. Older full dump versions must be regenerated.

All full-operation endpoints require `ROOT`, run asynchronously, and return HTTP `202` (`{"status":"ok","result":{"task_id":"...","status":"accepted"}}`):

| Method | Path | Notes |
|---|---|---|
| POST | `/api/v1/admin/full-backup` | JSON `{"max_part_size": 268435456}` (accepts optional `max_part_size` only; always async with vectors; passing `wait`/`include_vectors` returns `400`) |
| GET | `/api/v1/tasks/{task_id}` | Poll progress; backup completes with `result.download_path`, restore completes with `result.restored=true` |
| GET | `/api/v1/pack/download/{task_id}` | Shared download endpoint: returns `result.files[]` (`path`, `size`, `sha256`, `download_path`); `/manifest` fetches `full-dump.json`; `/parts/{part_index}` fetches 1-based parts |
| POST | `/api/v1/admin/full-restore/upload` | Multipart `file`, always uses ROOT admin staging under `viking://upload/.full-restore/` (rejects `upload_mode=local`; regular user temp uploads cannot be used), returns `result.temp_file_id` (`full_restore_...`). Successful restore tasks delete the staging files; failed tasks keep them for retry |
| POST | `/api/v1/admin/full-restore` | JSON `{"wait": false, "manifest_temp_file_id": "full_restore_...", "part_temp_file_ids": ["full_restore_..."]}` (ordered ascending by ASCII relative path; rejects `wait=true`, `on_conflict`, `vector_mode`) |

- **Limits & quiescing**: Unlimited total size and file count by default (optional positive caps `pack.full_dump_max_bytes` / `pack.full_dump_max_files`); per-file limit remains 512 MiB (`temp_upload.shared_max_size_bytes`). Full restore currently supports local VikingFS deployments with exclusive workspace process locking. Stop all business, background, and external storage writes before submitting and throughout execution (write-stage failures may set `target_may_be_partial: true` with no cross-provider rollback — keep writes stopped, verify the old task ended, and retry with the same archive).
- **`trusted` mode ROOT access**: Supplying only the Root API key (omitting account/user/role headers) authorizes admin uploads, full backup/restore, task queries, and downloads; upload and submit must use the same owner.
- **CLI (full backup/restore use HTTP API or CLI; language SDKs cover account-level backup/restore)**:

```bash
ov backup --full --sudo --max-part-size 256MB
ov task status <backup-task-id> --sudo
ov restore ./full-dump.ovpack --full --sudo        # or pass a directory ./backup-directory
ov task status <restore-task-id> --sudo
```

### Backup Account

`POST /api/v1/pack/backup` · Auth: `ADMIN / ROOT`

Exports a restore-only `.ovpack` archive containing `viking://resources`, all `viking://user/{user_id}` trees (including `sessions` and privacy-config directories that may hold external-service secrets), and `viking://agent`. Excludes `temp`, `queue`, user accounts, and OpenViking API keys. Only `ROOT` or `ADMIN` can call this endpoint for an account with a single `ADMIN` user; multi-user accounts are rejected (for all-account dumps, use `POST /api/v1/admin/full-backup` as `ROOT`). Public single-account backup includes MCP registries (`_ovpack/mcps.json`) and all Live Context mount records (`_ovpack/live_context_nodes.jsonl`), including orphaned records; it does not capture path ACLs or expose ACL or mount options. Archives are unencrypted ZIPs read live; pause all writes, including MCP registration, mounting, and Privacy updates, during backup.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `include_vectors` | Body | `boolean` | No | `false` | Export pure-dense float32 vector snapshot; rejected on hybrid indexes |
| `max_part_size` | Body | `integer` | No | `null` | Max bytes per part for multi-part mode; omitted = single-file mode |
| `wait` | Body | `boolean` | No | `true` | Wait for completion; set `false` to run asynchronously and return `task_id` |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/pack/backup \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d '{"include_vectors":false,"wait":false}'
```

**Response** (`wait=false`; poll `GET /api/v1/tasks/{task_id}` until `completed`)

```json
{
  "status": "ok",
  "result": {
    "task_id": "ceee086a-542a-4e03-90d7-3381d872d249",
    "status": "accepted"
  }
}
```

**Response fields**: Follows the same async/sync/multi-part response contract as [Export OVPack](#export-ovpack). With `wait=true` and no `max_part_size`, streams `Content-Type: application/zip` with `Content-Disposition: attachment; filename="openviking-backup.ovpack"`. Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`.

**SDK**: Python `client.backup_ovpack(to, include_vectors=..., max_part_size=...)` · TypeScript `client.backupOVPack(to, includeVectors, options)` · Go `client.BackupOVPack(ctx, to, opts)`

### Restore Backup

`POST /api/v1/pack/restore` · Auth: `ADMIN / ROOT`

Restores a backup archive created by `POST /api/v1/pack/backup` into the matching scope roots of the current account. Only `ROOT` or `ADMIN` can call this endpoint for an account with a single `ADMIN` user; multi-user accounts are rejected. Public data restore preserves target ACLs and restores MCP registries and Live Context mount records from the archive, without exposing ACL or mount restoration options. With `on_conflict=overwrite`, it replaces the complete registry set and mount records in restored scopes, preserving original mount fields and Privacy references without contacting upstream MCP servers; empty snapshots clear the corresponding target metadata. Legacy ordinary backups without `backup_files` restore files only and leave target registries and mounts unchanged. Data restore does not create user accounts or restore API keys; create matching `user_id` accounts and issue new keys in the target environment. Accepts legacy v3 backups containing only `resources` and `user`; backups containing `agent` require a server supporting that scope.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `temp_file_id` | Body | `string` | Conditional | `null` | Single-file upload ID (mutually exclusive with multi-part fields) |
| `manifest_temp_file_id` | Body | `string` | Conditional | `null` | Multi-part `manifest.json` upload ID (requires `part_temp_file_ids`) |
| `part_temp_file_ids` | Body | `string[]` | Conditional | `null` | Multi-part `.ovpack` upload IDs ordered by `part_index` |
| `on_conflict` | Body | `string` | No | `"fail"` | `fail` (`409 CONFLICT`), `overwrite` (replace declared scopes), or `skip` (scope-root-level skip) |
| `vector_mode` | Body | `string` | No | `"auto"` | `auto`, `recompute`, or `require` |
| `wait` | Body | `boolean` | No | `true` | Set `false` for async execution (requires `upload_mode=shared` on `temp_upload`) |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/pack/restore \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d '{"temp_file_id":"tmp_123","on_conflict":"overwrite","vector_mode":"auto","wait":false}'
```

**Response** (`wait=false`; completed task and `wait=true` return `{"uri": "viking://"}`)

```json
{
  "status": "ok",
  "result": {
    "task_id": "7f3c1e2a-9b4d-4c81-a2f0-112233445566",
    "status": "accepted"
  }
}
```

**Response fields**: Poll `GET /api/v1/tasks/{task_id}` until `completed` (handle `failed`/`cancelled`) to read `result.uri` (`"viking://"`). With `on_conflict="overwrite"`, declared scopes are replaced (missing paths created, matching paths overwritten, target-only paths in those scopes deleted; undeclared scopes and excluded runtime/control files stay intact) with **no automatic backup or rollback**—back up the target first, and if interrupted, submit a fresh `overwrite` restore with the same package. Async tasks may report `target_may_be_partial: true` until terminal success (including indexing). `on_conflict="skip"` skips at the scope-root level only after full manifest, checksum, and vector-metadata validation (corrupt backups always fail). Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED`, `409 CONFLICT`, `412 FAILED_PRECONDITION`.

**SDK**: Python `client.restore_ovpack(file_path, on_conflict=..., vector_mode=...)` · TypeScript `client.restoreOVPack(source, options)` · Go `client.RestoreOVPack(ctx, filePath, opts)`

## Async Archive Downloads

### Download Single-File Archive

`GET /api/v1/pack/download/{task_id}` · Auth: `USER / ADMIN / ROOT` (same submitting identity; `ADMIN / ROOT` for backups)

Streams the `.ovpack` ZIP archive produced by a completed single-file export or backup task (retained for 24 hours).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `task_id` | Path | `string` | Yes | — | Completed single-file export or backup task ID |

**Request**

```bash
curl -f http://localhost:1933/api/v1/pack/download/ceee086a-542a-4e03-90d7-3381d872d249 \
  -H "X-API-Key: your-key" \
  --output archive.ovpack
```

**Response**

```http
HTTP/1.1 200 OK
Content-Type: application/zip
Content-Disposition: attachment; filename*=UTF-8''my-project.ovpack
Content-Length: 1048576

<ovpack binary stream>
```

**Response fields**: Raw `application/zip` binary stream (no JSON envelope). Errors: `400 INVALID_ARGUMENT` (multi-part task; use manifest/part endpoints), `403 PERMISSION_DENIED` (backup without `ADMIN`/`ROOT`), `404 NOT_FOUND` (missing, foreign owner, or expired), `412 FAILED_PRECONDITION` (task not yet `completed`).

**SDK**: Handled automatically by SDK export and backup methods.

### Download Multi-Part Manifest

`GET /api/v1/pack/download/{task_id}/manifest` · Auth: `USER / ADMIN / ROOT` (same submitting identity; `ADMIN / ROOT` for backups)

Returns the `manifest.json` bundle descriptor for a completed multi-part (`max_part_size`) export or backup task.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `task_id` | Path | `string` | Yes | — | Completed multi-part export or backup task ID |

**Request**

```bash
curl -f http://localhost:1933/api/v1/pack/download/ceee086a-542a-4e03-90d7-3381d872d249/manifest \
  -H "X-API-Key: your-key"
```

**Response** (raw `manifest.json`, not wrapped in the standard JSON envelope)

```json
{
  "kind": "openviking.ovpack.bundle",
  "format_version": 3,
  "bundle_id": "b1c2d3e4f5a6",
  "root": {
    "name": "my-project"
  },
  "max_part_size": 268435456,
  "total_parts": 2,
  "total_files": 120,
  "total_bytes": 419430400,
  "total_dense_count": 0,
  "parts": [
    {
      "part_index": 1,
      "filename": "part-0001.ovpack",
      "size": 268400000,
      "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "content_sha256": "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
      "file_count": 70,
      "has_dense": false
    }
  ]
}
```

**Response fields**: Raw `application/json` with `Content-Disposition` attachment header; `parts[]` lists ordered 1-based parts with `sha256` and `content_sha256` checksums. Errors: `403 PERMISSION_DENIED`, `404 NOT_FOUND` (not a multi-part task, missing, foreign owner, or expired), `412 FAILED_PRECONDITION`.

**SDK**: Handled automatically by SDK multi-part export and backup methods.

### Download Archive Part

`GET /api/v1/pack/download/{task_id}/parts/{part_index}` · Auth: `USER / ADMIN / ROOT` (same submitting identity; `ADMIN / ROOT` for backups)

Streams one `.ovpack` part archive from a completed multi-part export or backup task. Verify downloaded bytes against `parts[].sha256` in the manifest.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `task_id` | Path | `string` | Yes | — | Completed multi-part export or backup task ID |
| `part_index` | Path | `integer` | Yes | — | 1-based part index matching `parts[].part_index` |

**Request**

```bash
curl -f http://localhost:1933/api/v1/pack/download/ceee086a-542a-4e03-90d7-3381d872d249/parts/1 \
  -H "X-API-Key: your-key" \
  --output part-0001.ovpack
```

**Response**

```http
HTTP/1.1 200 OK
Content-Type: application/zip
Content-Disposition: attachment; filename*=UTF-8''part-0001.ovpack
Content-Length: 268400000

<ovpack part binary stream>
```

**Response fields**: Raw `application/zip` binary stream for the requested part. Errors: `403 PERMISSION_DENIED`, `404 NOT_FOUND` (invalid `part_index`, missing task, foreign owner, or expired), `412 FAILED_PRECONDITION`.

**SDK**: Handled automatically by SDK multi-part export and backup methods.

## OpenViking Assets

Read-only validation endpoints for `openviking-assets/1` manifests before resource ingestion; neither endpoint clones repositories, creates resources, or starts sync tasks.

### Resolve Asset Manifest

`POST /api/v1/openviking-assets/resolve` · Auth: `USER / ADMIN / ROOT`

Parses and validates a self-contained Manifest (inline `catalog`) or a Manifest paired with `catalog_yaml`, returning a normalized asset plan.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `manifest_yaml` | Body | `string` | Yes | — | Complete Manifest YAML (`1`–`4,000,000` chars) |
| `catalog_yaml` | Body | `string` | No | `null` | Complete Catalog YAML (`1`–`4,000,000` chars); required when selecting by name, forbidden when Manifest defines inline `catalog` |
| `manifest_label` | Body | `string` | No | `"manifest.yaml"` | Source label used in error messages (`1`–`1,024` chars) |
| `catalog_label` | Body | `string` | No | `"catalog.yaml"` | Catalog label used in error messages (`1`–`1,024` chars) |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/openviking-assets/resolve \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"manifest_yaml":"protocol: openviking-assets/1\ncatalog:\n  - name: openviking\n    connector: git\n    watch_interval: 1440\n    params:\n      repo_url: https://github.com/volcengine/OpenViking\n      branch: main\n"}'
```

**Response**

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

**Response fields**: `asset_id` is a stable 12-character hash of connector, normalized `locator`, and `git_ref`; `watch_interval` is in minutes; `catalog` echoes `catalog_label` (or `manifest_label` for self-contained manifests). Errors: `400 INVALID_ARGUMENT` (schema details in `error.details.validation_errors`) on malformed YAML, unknown fields, unsupported `protocol`, non-empty `include`, conflicting/missing `catalog_yaml`, unknown asset name, invalid connector/URL/ref, or duplicate asset identities.

**SDK**: Python `client.resolve_openviking_assets(manifest_yaml, options=...)` · TypeScript `client.resolveOpenVikingAssets(manifestYaml, options)` · Go `client.ResolveOpenVikingAssets(ctx, manifestYAML, opts)`

### Preflight Git Access

`POST /api/v1/openviking-assets/preflight` · Auth: `USER / ADMIN / ROOT`

Runs read-only `git ls-remote` in the server environment to check repository and ref readability. When `commit` is provided, checks remote `HEAD` accessibility; exact SHA resolution happens during import fetch/checkout.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `name` | Body | `string` | Yes | — | Asset name (`1`–`256` chars) |
| `connector` | Body | `string` | Yes | — | Connector type; currently must be `"git"` |
| `repo_url` | Body | `string` | Yes | — | Git clone URL (`1`–`8,192` chars) |
| `branch` | Body | `string` | No | `null` | Branch or tag to verify (`1`–`1,024` chars); checks remote `HEAD` when omitted |
| `commit` | Body | `string` | No | `null` | Full 40-hex commit SHA; mutually exclusive with `branch` |
| `auth_config.username` | Body | `string` | No | `"oauth2"` | HTTP Basic username (`1`–`256` chars) |
| `auth_config.token` | Body | `string` | No | `null` | One-shot Git token passed via subprocess env; never persisted and disables server credential helper fallback |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/openviking-assets/preflight \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"name":"private-repo","connector":"git","repo_url":"https://github.com/example/private-repo","branch":"main","auth_config":{"username":"oauth2","token":"ghp_example"}}'
```

**Response**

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

**Response fields**: `locator` (normalized repository locator), `git_ref` (checked ref), `accessible` (`true` when readable). Errors: `400 INVALID_ARGUMENT`, `403 PERMISSION_DENIED` (missing repo or invalid credentials), `404 NOT_FOUND` (repo readable, branch/tag absent), `503 UNAVAILABLE` (DNS, network, or Git binary unavailable), `504 DEADLINE_EXCEEDED` (exceeded 15 s).

**SDK**: Python `client.preflight_openviking_asset(name, repo_url, options=...)` · TypeScript `client.preflightOpenVikingAsset(name, repoUrl, options)` · Go `client.PreflightOpenVikingAsset(ctx, name, repoURL, opts)`

## Related Documentation

- [OVPack Guide](../../features/ovpack.md)
- [Backup & Restore Runbook](../../operate/storage/backup-and-restore.md)
- [Resources & OpenViking Assets Guide](../../features/resources.md)
- [Resources & Content API](content.md)
- [Background Tasks API](system-and-ops.md)
- [HTTP API & SDK Conventions](overview.md)
