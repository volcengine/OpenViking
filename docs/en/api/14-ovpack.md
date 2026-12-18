# OVPack

The OVPack API imports, exports, backs up, and restores OpenViking data.

## Full dump (ROOT only)

Full dump transfers all registered accounts, including identities and groups,
account settings, content, ACLs, frozen-file policy, MCP documents and live-context
bindings. It excludes deployment configuration, API keys, watch control files and
derived relations. Existing target API keys and target-only identities survive;
saved accounts' content scopes, settings and MCP documents are replaced. Dumps may
contain secrets from settings and MCP connections; protect them like source storage.

Account identities are stored in `full-dump.json` (version 2). Ordinary data
backups contain account content without the account registry.

Full backup uses `/api/v1/admin/full-backup`, and full restore uses
`/api/v1/admin/full-restore`, with inputs uploaded through
`/api/v1/admin/full-restore/upload`. These endpoints require ROOT. Full dumps share
the download endpoints with account bundles. Both full submissions return HTTP 202 with
`{"status":"ok","result":{"task_id":"…","status":"accepted"}}`. Query the task
explicitly; full submission never waits for execution.

Full backup is always asynchronous and always includes vectors. Its request accepts
only the optional `max_part_size`; other fields such as `wait` and `include_vectors`
are rejected with HTTP 400.

| Method | Path | Input or result |
|---|---|---|
| POST | `/api/v1/admin/full-backup` | JSON `{"max_part_size":268435456}`; asynchronous and always includes vectors |
| GET | `/api/v1/tasks/{task_id}` | Status; a successful backup returns `result.download_path`, and a successful restore returns `result.restored=true` |
| GET | `/api/v1/pack/download/{task_id}` | For account bundles and full dumps, `result.files`: ordered entries with `path`, `size`, `sha256`, `download_path`; single-file account backups retain their byte response |
| GET | `/api/v1/pack/download/{task_id}/manifest` | The account `manifest.json` or full `full-dump.json` |
| GET | `/api/v1/pack/download/{task_id}/parts/{part_index}` | One file after the manifest, numbered from 1 |
| POST | `/api/v1/admin/full-restore/upload` | Multipart `file`; always uses shared storage; keep `result.temp_file_id` |
| POST | `/api/v1/admin/full-restore` | JSON `{"wait":false,"manifest_temp_file_id":"shared_…","part_temp_file_ids":["shared_…",…]}` |

For full restore, upload `full-dump.json` as the manifest and order all other
upload IDs by their relative paths in ascending ASCII order. Before queueing,
the server checks the manifest kind and version, derives the paths, and checks
the part count. All uploads must finish
before submitting either account or full restore. Full restore rejects explicit
`wait=true`, `on_conflict` and `vector_mode`; omit these fields or use `wait=false`.

Upload every full restore input through `/api/v1/admin/full-restore/upload`.
This endpoint ignores the ordinary upload default and rejects `upload_mode=local`.
Ordinary resource uploads cannot be used for full restore. In trusted mode, a
Root API Key alone authorizes admin upload, full backup/restore, task status reads
and all indexed archive downloads. Omit account, user and role headers when reading
tasks or downloading full dumps: these key-only requests use ROOT with
`trusted`/`trusted` identity. Requests with tenant headers retain their USER/ADMIN
role and cannot read full-dump tasks or artifacts. ROOT reads first look up the
current owner, then allow an unscoped lookup only for full-dump tasks (downloads
only for full backups); artifacts are read under the task's recorded owner.
The file task store's unscoped lookup depends on cached records, so use key-only
submission as well for reliable reads after a restart. Restore uploads and
submission must use the same owner. Key-only task listing uses ROOT; ROOT cannot
cancel tasks.

When using HTTP directly, download each indexed file and check its SHA-256. Keep
the relative paths when storing or restoring `full-dump.json` and its referenced account data bundles. Backup
files are available to the submitter after completion and expire with the task.
Restore uploads must belong to the submitting ROOT identity. The server validates
the complete inventory, file checksums and account data before changing data.

By default, full dumps have no total-size or file-count limit. Administrators
can set positive `pack.full_dump_max_bytes` and `pack.full_dump_max_files` limits;
omitted or `null` values mean unlimited, with no fixed file-count ceiling.
The default limits remain 512 MiB per file (`temp_upload.shared_max_size_bytes`)
and 256 MiB for the compact JSON manifest `full-dump.json`
(`pack.full_dump_manifest_max_bytes`). Raise the manifest limit if needed for
deployments with many accounts or users.
Storage and processing failures still fail the task. `max_part_size` is a target for inner
OVPack parts. A file that exceeds the upload limit causes the backup task to
fail before it publishes any files. Allow server disk space to stage the dump.
Full restore currently requires local VikingFS and an exclusive workspace
process lock; shared or clustered filesystems are not supported for full restore.

Before submitting a backup or starting a restore, stop business writes,
background writers and external storage writes. Keep them stopped through
queueing and execution; the server does not stop them. If a restore fails after
writing begins, the result can contain `target_may_be_partial: true`. There is
no cross-provider rollback or automatic replay after that point. Keep writers
stopped until the original task terminates and retry with the same unchanged dump.

```bash
ov backup --full --sudo --max-part-size 256MB
ov task status <backup-task-id> --sudo
# Retrieve the completed backup through the HTTP file endpoints above.
ov restore ./full-dump.ovpack --full --sudo
ov task status <restore-task-id> --sudo
```

`--sudo` selects the configured `root_api_key`. Full restore accepts a directory,
its `full-dump.json`, or a stored ZIP/ZIP64 `.ovpack` containing that manifest and
the account data bundles. The CLI validates the inventory and uploads entries individually.
For a directory, use `ov restore ./backup-directory --full --sudo`.

Use the HTTP API or CLI for full backup and restore. The language SDKs expose
account-level backup and restore.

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
- For native local indexes, OVPack v3 stores each directory's own Item UUID and attributes as index scalars, not inherited UUIDs. This does not require a vector snapshot.
- Runtime fields such as `id`, `uri`, `account_id`, `created_at`, `updated_at`, and `active_count` are regenerated in the target environment and are not restored from the package.
- OVPack does not add package-size, file-count, or directory-depth limits; the practical limit comes from ZIP, the storage backend, and the runtime environment.

**Code Entry Points**:
- `openviking/server/routers/pack.py:export_ovpack` - HTTP router
- `openviking/service/pack/service.py` - Core service implementation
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
- `openviking/service/pack/service.py` - Core service implementation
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

Account-level data backup does not read the Live Context mount index, and ordinary
restore preserves the target index. This API exposes no mount options. Full backup
and restore handle Live Context bindings and their node content through the ROOT
admin endpoints described at the start of this page.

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
