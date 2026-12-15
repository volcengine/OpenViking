# OVPack

The OVPack API imports, exports, backs up, and restores OpenViking data.

## Full dump (ROOT only)

Full dump transfers all registered accounts, including identities and groups,
account settings, content, ACLs, frozen-file policy, MCP documents and live-context
bindings. It excludes deployment configuration, API keys, watch control files and
derived relations. Existing target API keys and target-only identities survive;
saved accounts' content scopes, settings and MCP documents are replaced. Dumps may
contain secrets from settings and MCP connections; protect them like source storage.

These endpoints run synchronously and require ROOT in every auth mode that supports
account management. In `api_key` mode, use the ROOT API key on these dedicated paths.
The full HTTP routes are:

| Method | Path | Input | Result |
|---|---|---|---|
| POST | `/api/v1/pack/full-dump/backup` | JSON `{"include_vectors":true,"max_part_size":268435456}`; `{}` uses defaults | Downloadable `openviking-full-dump.zip` |
| POST | `/api/v1/pack/full-dump/upload` | Multipart `file`, optional `upload_mode=local\|shared` | `result.temp_file_id` |
| POST | `/api/v1/pack/full-dump/restore` | JSON `{"temp_file_id":"...","maintenance":true}` | `result.restored=true` |

`include_vectors` defaults to true; `max_part_size` limits each **inner** OVPack
part, not the outer ZIP. The ZIP uses stored regular files with `full-dump.json` at
its root. Restore rejects compressed entries, duplicate paths, symlinks and unsafe
paths, then validates every logical bundle and checksum before changing accounts.
Before extracting, ZIP admission limits entries to 100,000 (including the manifest),
the central directory to 64 MiB and `full-dump.json` to 32 MiB. The archive must
contain exactly the files listed in the manifest; extra or missing files are rejected.
ZIP64 is supported within these bounds. Backup enforces the same limits.
Both local and shared uploads enforce `temp_upload.shared_max_size_bytes`
(default 512 MiB); `max_part_size` does not change this outer ZIP limit.
Restore removes extraction staging and each shared download's local temporary copy,
including on provider failure. Uploaded sources remain subject to the temporary
store's TTL cleanup, so the same `temp_file_id` can be retried while it still exists.
TTL cleanup is best effort; `ttl_seconds=0` disables expiration.
Allow server disk space for both the dump directory and its ZIP while packaging, and for
restore staging. The directory is deleted as soon as the ZIP is complete; downloads
retain only the ZIP. Response cleanup runs on completion, disconnect, send failure
or cancellation. Abrupt process termination still requires operator cleanup.
Configure client/proxy timeouts for the entire operation. There is no `wait=false`
or task download contract for these endpoints.

Cross-account CLI operations are `ov backup --full` and `ov restore --full`.
Both remain ROOT-only; `--sudo` selects the ROOT key only in full mode.
Without `--full`, backup and restore keep their existing OVPack behavior.
Full backup includes vectors by default; use `--include-vectors=false` to omit them.
Full mode requires `--wait=true`. Both backup modes support `--max-download-mbps`
(default: 20 MB/s; 0 disables the limit). Full restore does not accept
`--on-conflict` or `--vector-mode`.
CLI and Python/Go/TypeScript full-dump downloads share the destination rules:
an empty path means the current directory; an existing directory receives
`openviking-full-dump.zip`; a file path without the `.zip` suffix gets it appended
(including `name.bin` → `name.bin.zip`). Missing parent directories are created.
SDK methods return the resulting path; CLI output includes it in the `file` field.
TypeScript `restoreFullDump` requires `fs.openAsBlob` (use Node.js 20+) for a
file-backed upload. It fails before upload if that capability is unavailable,
instead of reading the complete ZIP into a Buffer. Other SDK methods retain their
existing Node.js 18 compatibility. The server upload size limit still applies.

Stop all writers, background jobs and external storage writers before backup for
a consistent snapshot. Before restore, stop writers and keep them stopped through
success or retry. `maintenance=true` is a caller assertion; it does not pause jobs.
Restore is retryable and can partially apply before a failure; it has no rollback
across providers. Retry the same immutable ZIP while writers remain stopped.

```bash
ov backup ./full-dump.zip --full --sudo --max-part-size 256MB
ov restore ./full-dump.zip --full --sudo --maintenance
```

`--sudo` selects the configured `root_api_key`; omit it if the active key is already ROOT.

Python async/sync clients expose `backup_full_dump(path, include_vectors=True,
max_part_size=None)` and `restore_full_dump(path, maintenance=True)`. Go clients
expose `BackupFullDump(ctx, path, opts)` (nil opts include vectors) and
`RestoreFullDump(ctx, path, true)`. TypeScript exposes
`backupFullDump(path, true, {maxPartSize})` and `restoreFullDump(path, true)`.
Use an explicit local ZIP file path. Backup returns its path; restore returns
`{"restored":true}`. The SDKs use the dedicated ROOT upload endpoint automatically.

### backup_full_dump

`POST /api/v1/pack/full-dump/backup` downloads all registered accounts as a full
dump ZIP. ROOT authentication is required. Stop all writers before calling it.

| JSON parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| include_vectors | boolean | No | true | Include compatible vector snapshots |
| max_part_size | integer | No | null | Positive maximum bytes per inner OVPack part; does not limit the outer ZIP |

Send a JSON object (`{}` uses defaults). Unknown JSON fields are rejected.
Success returns HTTP 200 with `Content-Type: application/zip` and attachment
filename `openviking-full-dump.zip`, rather than a JSON envelope.

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/pack/full-dump/backup \
  -H "X-API-Key: $OPENVIKING_ROOT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"include_vectors":true,"max_part_size":268435456}' \
  --output full-dump.zip
```

### upload_full_dump

`POST /api/v1/pack/full-dump/upload` stages a full dump ZIP for restore.
ROOT authentication is required; use this dedicated endpoint for full dumps.

| Multipart field | Type | Required | Default | Description |
|---|---|---|---|---|
| file | file | Yes | - | Full dump ZIP |
| upload_mode | string | No | `temp_upload.default_mode` | `local` or `shared`; shared mode requires configured shared storage |

Both modes enforce the configured upload size limit described above. Success
returns a temporary file ID in the standard JSON envelope:

```json
{"status":"ok","result":{"temp_file_id":"uploaded-file-id"}}
```

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/pack/full-dump/upload \
  -H "X-API-Key: $OPENVIKING_ROOT_API_KEY" \
  -F "file=@full-dump.zip" \
  -F "upload_mode=local"
```

### restore_full_dump

`POST /api/v1/pack/full-dump/restore` restores all saved accounts from an
uploaded ZIP. ROOT authentication is required. Keep all writers stopped through
success or retry; this request does not pause them automatically.

| JSON parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| temp_file_id | string | Yes | - | Non-empty ID returned by the full-dump upload endpoint |
| maintenance | boolean | Yes | - | Must be `true`; asserts writers remain stopped |

Unknown JSON fields are rejected. Success returns the standard JSON envelope:

```json
{"status":"ok","result":{"restored":true}}
```

A failed restore can partially apply. Retry the same unchanged upload while its
temporary file still exists, keeping writers stopped. The archive validation and
cleanup rules above apply before and during logical restore.

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/pack/full-dump/restore \
  -H "X-API-Key: $OPENVIKING_ROOT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"temp_file_id":"uploaded-file-id","maintenance":true}'
```

## Asynchronous operations

This section applies to ordinary export, import, backup, and restore, not full dumps.
By default, these four endpoints return the file or URI in the original response. Set
`"wait": false` in the request JSON to receive `result.task_id` and query the outcome
with `GET /api/v1/tasks/{task_id}`. For asynchronous import and restore, upload with
`upload_mode=shared` on `POST /api/v1/resources/temp_upload`. The completed task
returns the URI once files and required indexes are ready.

Completed export and backup tasks return `download_path`, `filename`, and `size`
in bytes. The submitting identity can GET `download_path` with standard
authentication. The archive is retained with the completed task for 24 hours.
The CLI's `export`, `backup`, `import`, and `restore` commands wait by default.
With `--wait false`, they return the task ID immediately. Use `ov task status <task_id>` to
check the result. Omit the local output path for asynchronous export and backup, for example
`ov export viking://resources/project --wait false`.

## API Reference

Hidden files in the package scope are preserved. Vector checks, snapshots, and
restore-time indexing skip dot-prefixed files and entire dot-prefixed
directory trees. The `.abstract.md` and `.overview.md` files in regular
directories still supply those directories' L0/L1 records.

### export_ovpack

Export a resource tree as a `.ovpack` file.

#### 1. API Implementation Overview

Packages all resources under the specified URI into a `.ovpack` file for backup or migration. Available to ROOT, ADMIN, and USER roles; normal URI access controls still apply.

**Processing Flow**:
1. Verify user permissions
2. Traverse resources under the specified URI
3. Write content files and the OVPack manifest
4. Package into zip format (`.ovpack`)
5. Return as file stream

**Format Notes**:
- The exported ZIP stores user content unchanged under `<root>/files/` and internal metadata under `<root>/_ovpack/`.
- The manifest is stored at `<root>/_ovpack/manifest.json`.
- `entries[].path` is relative to the exported root; `""` means the root directory itself.
- File entries include `size` and `sha256`; `content_sha256` covers the sorted file list of `path`, `size`, and `sha256`.
- `_ovpack/index_records.jsonl` stores portable index scalar fields. With `include_vectors=true`, `_ovpack/dense.f32` stores a pure-dense float32 vector snapshot plus embedding metadata; vector indexes whose `VectorIndex.IndexType` is hybrid do not support vector snapshot export.
- Runtime fields such as `id`, `uri`, `account_id`, `created_at`, `updated_at`, and `active_count` are regenerated in the target environment and are not restored from the package.
- OVPack does not add package-size, file-count, or directory-depth limits; the practical limit comes from ZIP, the storage backend, and the runtime environment.

**Code Entry Points**:
- `openviking/server/routers/pack.py:export_ovpack` - HTTP router
- `openviking/service/pack_service.py` - Core service implementation
- `crates/ov_cli/src/handlers.rs:handle_export` - CLI handler

#### 2. Interface and Parameter Description

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| uri | string | Yes | - | Viking URI to export |
| include_vectors | boolean | No | false | Include a pure-dense vector snapshot; hybrid index types are rejected |
| max_part_size | integer | No | - | Maximum bytes per part for multi-part mode (e.g. `268435456`); omitted uses single-file mode and rejects payloads above `pack.max_single_file_bytes` (default 256MB) |
| wait | boolean | No | true | Whether to wait for completion; set `false` to return `task_id` immediately |

**Permission Requirements**: ROOT, ADMIN, or USER

#### 3. Usage Examples


**HTTP API**

```
POST /api/v1/pack/export
Content-Type: application/json
```

```bash
curl -X POST http://localhost:1933/api/v1/pack/export \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d '{
    "uri": "viking://resources/my-project/",
    "include_vectors": false
  }' \
  --output my-project.ovpack
```

**Python SDK**

```python
import openviking_sdk as ov

client = ov.SyncHTTPClient(url="http://localhost:1933", api_key="your-admin-key")
client.initialize()

try:
    output_path = client.export_ovpack(
        "viking://resources/my-project/",
        "./exports/my-project.ovpack",
        include_vectors=False,
    )
    print(output_path)
finally:
    client.close()
```

**TypeScript SDK**

```typescript
const outputPath = await client.exportOVPack(
  "viking://resources/docs/",
  "./exports/docs.ovpack",
  true,
);
console.log(outputPath);
```

**Go SDK**

```go
outPath, err := client.ExportOVPack(
    ctx,
    "viking://resources/my-project/",
    "./exports/my-project.ovpack",
    &openviking.PackOptions{IncludeVectors: false},
)
if err != nil {
    return err
}
fmt.Println(outPath)
```

**CLI**

```bash
# Export resource
ov export viking://resources/my-project/ ./exports/my-project.ovpack

# Export with a dense vector snapshot
ov export viking://resources/my-project/ ./exports/my-project.ovpack --include-vectors
```


**Response Example**

This endpoint returns a file stream (`Content-Type: application/zip`) without a JSON envelope.

---

### import_ovpack

Import a `.ovpack` file.

#### 1. API Implementation Overview

Imports a `.ovpack` file to a specified location for restoring or migrating data. Available to ROOT, ADMIN, and USER roles; normal URI access controls still apply.

**Processing Flow**:
1. Verify user permissions
2. Parse uploaded `.ovpack` file
3. Validate manifest metadata, paths, file and directory sets, file sizes, and checksums
4. Apply `on_conflict`
5. Import resources to target location and restore compatible vectors or enqueue recomputation, according to `vector_mode`

**Code Entry Points**:
- `openviking/server/routers/pack.py:import_ovpack` - HTTP router
- `openviking/service/pack_service.py` - Core service implementation
- `crates/ov_cli/src/handlers.rs:handle_import` - CLI handler

#### 2. Interface and Parameter Description

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| temp_file_id | string | Yes | - | Temporary upload file ID (obtained via [temp_upload](02-resources.md#temp-upload)) |
| parent | string | Yes | - | Target parent URI (import to this location) |
| on_conflict | string | No | fail | Conflict policy: `fail`, `overwrite`, or `skip` |
| vector_mode | string | No | auto | Vector handling: `auto`, `recompute`, or `require` |

**Permission Requirements**: ROOT, ADMIN, or USER. When ACL is enabled, importing to a new path requires `write` on its parent; overwriting an existing directory requires `manage` on that directory, without checking descendants individually.

**Behavior Notes**:
- The API no longer accepts `vectorize` or `force`.
- `vector_mode=auto` restores a compatible dense snapshot when present, otherwise recomputes vectors. `recompute` always ignores package vectors. `require` fails unless a compatible dense snapshot is present.
- Dense snapshot compatibility checks compare embedding provider, model, input mode, query/document parameters, and dimensions.
- Session files are part of the user namespace (`viking://user/{user_id}/sessions/...`) and do not trigger vectorization.
- `on_conflict=fail` returns a structured `409 CONFLICT` when the target root already exists.
- `on_conflict=overwrite` replaces the existing target root. `on_conflict=skip` keeps the existing target root and returns it without writing package contents. `skip` is root-level, not file-level.
- Packages without a manifest are rejected by default because they cannot provide content integrity guarantees.
- Packages with manifest entries are rejected if content files or directories are missing, extra files or directories are present, file sizes differ, per-file `sha256` differs, or `content_sha256` is missing or differs.
- Packages whose manifest `format_version` is not the current supported version (`3`) are rejected.
- `.abstract.md` and `.overview.md` are restored as semantic sidecars. `.relations.json` and OVPack internals are excluded.
- Manifest `context_type`, when present in index scalar metadata, must match the final import path semantics.
- Top-level packages such as `viking://resources` and `viking://agent` must be imported to `viking://`. Overwriting an existing `resources` or `agent` root requires the ROOT role.
- OVPack does not add import package-size, file-count, or directory-depth limits; the practical limit comes from ZIP, the storage backend, and the runtime environment.

#### 3. Usage Examples


**HTTP API**

```
POST /api/v1/pack/import
Content-Type: application/json
```

```bash
# Step 1: Upload .ovpack file
TEMP_FILE_ID=$(
  curl -s -X POST http://localhost:1933/api/v1/resources/temp_upload \
    -H "X-API-Key: your-admin-key" \
    -F "file=@./exports/my-project.ovpack" \
  | jq -r '.result.temp_file_id'
)

# Step 2: Import
curl -X POST http://localhost:1933/api/v1/pack/import \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d "{
    \"temp_file_id\": \"$TEMP_FILE_ID\",
    \"parent\": \"viking://resources/imported/\",
    \"on_conflict\": \"fail\",
    \"vector_mode\": \"auto\"
  }"
```

**Python SDK**

```python
import openviking_sdk as ov

client = ov.SyncHTTPClient(url="http://localhost:1933", api_key="your-admin-key")
client.initialize()

try:
    uri = client.import_ovpack(
        "./exports/my-project.ovpack",
        "viking://resources/imported/",
        on_conflict="fail",
        vector_mode="auto",
    )
    print(uri)
finally:
    client.close()
```

**TypeScript SDK**

```typescript
const uri = await client.importOVPack(
  "./exports/docs.ovpack",
  "viking://resources/",
  {
    onConflict: "fail",
    vectorMode: "auto",
  },
);
console.log(uri);
```

**Go SDK**

```go
uri, err := client.ImportOVPack(
    ctx,
    "./exports/my-project.ovpack",
    "viking://resources/imported/",
    &openviking.ImportPackOptions{
        OnConflict: "fail",
        VectorMode: "auto",
    },
)
if err != nil {
    return err
}
fmt.Println(uri)
```

**CLI**

```bash
# Import .ovpack file
ov import ./exports/my-project.ovpack viking://resources/imported/

# Explicit conflict policy
ov import ./exports/my-project.ovpack viking://resources/imported/ --on-conflict overwrite

# Require restoring a compatible dense vector snapshot
ov import ./exports/my-project.ovpack viking://resources/imported/ --vector-mode require
```


**Response Example**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://resources/imported/my-project/"
  },
  "telemetry": {
    "operation_id": "550e8400-e29b-41d4-a716-446655440000"
  }
}
```

**Conflict Error Example**

```json
{
  "status": "error",
  "error": {
    "code": "CONFLICT",
    "message": "Resource already exists at viking://resources/imported/my-project. Use on_conflict='overwrite' to replace it.",
    "details": {
      "resource": "viking://resources/imported/my-project"
    }
  }
}
```

---

### backup_ovpack

Live Context mount handling is reserved for future `dump all data` / full
orchestration. This API exposes no mount options: ordinary data backup does not
read the mount index, and ordinary data restore preserves the target index.
The internal capability is default-off; full orchestration remains unimplemented.

Public backup does not capture path ACL or expose ACL options.

Back up the current account as a restore-only `.ovpack` file. The backup includes
`viking://resources`, all `viking://user/{user_id}` content, and `viking://agent`. Sessions
are included through the user namespace under `user/{user_id}/sessions`. It
excludes internal runtime data such as `temp` and `queue`, as well as user
accounts and the keys used to authenticate to OpenViking. Files under user privacy-config directories are included and can contain external-service secrets.
Only ROOT or ADMIN can call this endpoint for an account with a single ADMIN user;
multi-user accounts are rejected. Set
`include_vectors=true` to include compatible
pure-dense vector snapshots; hybrid index types reject vector snapshot export.

The ZIP contains the exported file contents without encryption. Restoring a backup
that contains `agent` requires a server that supports that scope. The updated
server still accepts OVPack v3 backups containing only `resources` and `user`.

Backup reads live files and does not provide an atomic point-in-time snapshot.
Callers that require strict consistency should pause writes during the backup window.

```
POST /api/v1/pack/backup
```

```bash
curl -X POST http://localhost:1933/api/v1/pack/backup \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d '{"include_vectors":false}' \
  --output openviking-backup.ovpack
```

Go SDK:

```go
outPath, err := client.BackupOVPack(
    ctx,
    "./backups/openviking.ovpack",
    &openviking.PackOptions{IncludeVectors: true},
)
if err != nil {
    return err
}
fmt.Println(outPath)
```

CLI:

```bash
ov backup ./backups/openviking.ovpack
ov backup ./backups/openviking.ovpack --include-vectors
```

**Response**

On HTTP success, the endpoint returns an `application/zip` byte stream instead of the standard JSON envelope:

```http
HTTP/1.1 200 OK
Content-Type: application/zip
Content-Disposition: attachment; filename="openviking-backup.ovpack"

<ovpack binary body>
```

The Go SDK and CLI write the stream to the requested path and return or print that local path.

---

### restore_ovpack

Public data restore preserves target ACL and does not expose an ACL restoration option.

Restore a backup package created by `backup_ovpack` to the corresponding URI
roots in the target account. Regular import rejects backup packages. Vector handling follows
`vector_mode`; session files under the user namespace are restored without
vectorization. Only ROOT or ADMIN can call this endpoint for an account with a
single ADMIN user; multi-user accounts are rejected. It restores all packaged
user paths in the current account.

`on_conflict=overwrite` replaces content in the backup's declared scopes: missing paths
are created, matching paths are overwritten, and target-only paths in those scopes are
deleted. Excluded runtime/control files and other scopes remain. It does not automatically
back up or roll back old content; back up the target first if needed. After interruption,
submit a fresh overwrite restore with the same package. Tasks may report
`target_may_be_partial: true` until successful completion, including indexing. `skip`
remains a scope-root-level skip, but the complete manifest, content checksums,
and vector metadata are validated before it can return. Corrupt backups fail
even with `skip`.

Data restore does not create user accounts or restore API keys. After restoring into
a new environment, create users with the same packaged `user_id` values and use
the API keys generated by the target environment.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| temp_file_id | string | Yes | - | Temporary upload file ID |
| on_conflict | string | No | fail | Conflict policy: `fail`, `overwrite`, or `skip` |
| vector_mode | string | No | auto | Vector handling: `auto`, `recompute`, or `require` |

```
POST /api/v1/pack/restore
Content-Type: application/json
```

```bash
TEMP_FILE_ID=$(
  curl -s -X POST http://localhost:1933/api/v1/resources/temp_upload \
    -H "X-API-Key: your-admin-key" \
    -F "file=@./backups/openviking.ovpack" \
  | jq -r '.result.temp_file_id'
)

curl -X POST http://localhost:1933/api/v1/pack/restore \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d "{\"temp_file_id\":\"$TEMP_FILE_ID\",\"on_conflict\":\"overwrite\",\"vector_mode\":\"auto\"}"
```

Go SDK:

```go
uri, err := client.RestoreOVPack(
    ctx,
    "./backups/openviking.ovpack",
    &openviking.ImportPackOptions{
        OnConflict: "overwrite",
        VectorMode: "require",
    },
)
if err != nil {
    return err
}
fmt.Println(uri)
```

CLI:

```bash
ov restore ./backups/openviking.ovpack --on-conflict overwrite
ov restore ./backups/openviking.ovpack --on-conflict overwrite --vector-mode require
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "uri": "viking://"
  }
}
```

`uri` is the public scope root restored from the backup.

---

### Download an asynchronous export or backup

After an asynchronous export or backup succeeds, use `download_path` from the task result to download the `.ovpack`. The `task_id` identifies the export or backup task. Authenticate as the same identity that submitted the task. Downloading an account backup also requires the `ROOT` or `ADMIN` role. The archive is retained for 24 hours after the task completes.

```http
GET /api/v1/pack/download/{task_id}
GET /api/v1/pack/download/{task_id}/manifest
GET /api/v1/pack/download/{task_id}/parts/{part_index}
```

```bash
curl -f http://localhost:1933/api/v1/pack/download/ceee086a-542a-4e03-90d7-3381d872d249 \
  -H 'X-API-Key: your-key' \
  --output backup.ovpack
```

Single-file tasks stream `application/zip` from `GET /api/v1/pack/download/{task_id}`. Multi-part tasks (requested with `max_part_size`) return `manifest.download_path` (`/manifest`) and `parts[].download_path` (`/parts/{part_index}`) with `sha256` checksums for streamed part-by-part download. An unfinished task returns `412`. A missing task, a task owned by another identity, or an expired archive returns `404`.

---

## Related Documentation

- [OVPack Guide](../guides/09-ovpack.md) - format, migration, and workflows
- [Snapshots](11-snapshot.md) - workspace version management
- [Temporary Upload](02-resources.md#temp-upload) - upload packages before import
