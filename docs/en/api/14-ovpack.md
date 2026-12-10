# OVPack

The OVPack API imports, exports, backs up, and restores OpenViking data.

## Asynchronous operations

By default, the four endpoints return the file or URI in the original response. Set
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

Back up the current account as a restore-only `.ovpack` file. The backup includes
`viking://resources`, all `viking://user/{user_id}` content, and `viking://agent`. Sessions
are included through the user namespace under `user/{user_id}/sessions`. It
excludes internal runtime data such as `temp` and `queue`. `type=account` includes
registry metadata only.
Files under user privacy-config directories are included and can contain
external-service secrets. Only ROOT or ADMIN can call this endpoint. Set
`include_vectors=true` to include compatible
pure-dense vector snapshots; hybrid index types reject vector snapshot export.

The ZIP contains the exported file contents without encryption. Restoring a backup
that contains `agent` requires a server that supports that scope. The updated
server still accepts OVPack v3 backups containing only `resources` and `user`.

Backup reads live files and does not provide an atomic point-in-time snapshot.
Callers that require strict consistency should pause writes during the backup window.

Data backup works without a configured account store, including async and multi-part backups.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| type | string | No | data | `data` or `account`; `full` is reserved and returns 501 UNIMPLEMENTED |
| include_vectors | boolean | No | false | Optional dense snapshot for data; account accepts false or null and rejects true with 400 |
| max_part_size | integer | No | - | For data, the uncompressed payload target per v3 part; for account, the maximum finalized ZIP bytes per part |
| wait | boolean | No | true | Set false to submit an asynchronous backup |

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
ov backup ./backups/account.ovpack --type account
ov backup ./backups/account-sharded --type account --max-part-size 256MB
```

`type` selects business domains: `data` (backup default) or `account`.
`full` is reserved: backup and restore return HTTP 501 `UNIMPLEMENTED`
with the message `OVPack type full is not implemented`, before task submission or writes.
All use the existing OVPack stream, v3 multipart, and asynchronous task APIs.
`include_vectors` defaults to false for data. Account backup accepts omitted,
false, or null values; true returns HTTP 400.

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

### Account packages

Use the existing endpoints with `type`. Account metadata requires a configured
account store and ROOT or ADMIN. Account-only operations do not access content
or vector stores; asynchronous downloads use the existing artifact storage.

```text
POST /api/v1/pack/backup
POST /api/v1/pack/restore
```

Backup requests:

```json
{"type":"account","wait":false}
```

```json
{"type":"account","max_part_size":268435456,"wait":false}
```

Restore infers `type` from the manifest when omitted. An explicit type must
match the package. `on_conflict` and `vector_mode` are
data-only: supplying either for an explicit `type=account` restore, including
null, returns HTTP 400 before task submission. When type is inferred, asynchronous
restore validates the package in the worker and records invalid options as a task
failure. Submission does not download the uploaded archive.

```json
{"temp_file_id":"<id>","wait":false}
```

```json
{"temp_file_id":"<id>","type":"data","on_conflict":"overwrite","vector_mode":"recompute","wait":false}
```

The manifest records the business `type` and checksums. `_ovpack/account.jsonl`
is independent of index records; multipart archives carry ordered fragments
with per-part and aggregate checksums. Existing data packages without `type`
remain data packages. Account packages do not contain content, vectors, or ACL records.

Account sharding targets `max_part_size * 0.8` payload bytes and extends to the
end of a JSONL record. Each finalized ZIP must fit the original `max_part_size`;
oversized candidates are split again before publication. A single oversized
record may be split into byte fragments, which restore concatenates before
decoding and validating the complete snapshot. A limit too small for ZIP metadata
fails explicitly. The bundle manifest retains the original limit.

Local multipart exports and backups accept a precreated empty directory. They
stage output until completion, publish the manifest last, and clean their own
artifacts on failure so the same path can be retried. Nonempty directories and
concurrent exports to the same directory are rejected to preserve existing files.

Example artifact (group records must precede their membership records):

```jsonl
{"kind":"openviking.account","version":1,"account_id":"source"}
{"type":"user","user_id":"alice","role":"user","frozen_files":[]}
{"type":"group","group_id":"team"}
{"type":"membership","group_id":"team","user_id":"alice"}
```

The full file is validated before any registry write. Single-file archives use
the existing size limit; use `max_part_size` for larger snapshots.
Credentials and extra record fields are rejected. Empty groups are preserved.
Existing user keys and target-only users/groups survive; saved users regain their
roles and saved groups regain exact membership. Newly created users have no API key.
The snapshot account_id must equal the authenticated target account_id, even for ROOT.
A different instance may restore the same account ID; cross-account restore is rejected
before target-state reads. Target state is read once directly from the account
provider before mutation, bypassing Redis caches. Registry writes use batches of
at most 100 rows, with an asynchronous 100ms pause after each successful commit.
Frozen-file changes follow the same atomic batch limit; all obsolete restrictions
are removed before missing restrictions are added. Each frozen batch uses one
file registry read/write or one SQL transaction.
Reads and writes are not an atomic
transaction. Operators must serialize account restores and pause identity writes
across all callers and instances. No provider-wide restore mutex is supplied.
After fixing a failure, submit a fresh restore with the same package and no
on_conflict option; each attempt rereads state and recomputes remaining changes.
The fail/overwrite/skip policies apply only to data packages.
See the [guide](../guides/09-ovpack.md) for GLOBAL and frozen-setting restrictions.

```bash
ov backup ./backups/account.ovpack --type account
ov restore ./backups/account.ovpack
ov restore ./backups/account-sharded
```

SDKs use the existing methods: Python `backup_ovpack(to, type="account")`,
Go `BackupOVPack(ctx, to, &PackOptions{Type: "account"})`,
TypeScript `backupOVPack(to, undefined, {type: "account"})`.
Restore methods accept the same optional domain selection.

Account restore validates the complete package, restores users and groups,
then applies frozen settings. Data is backed up and restored separately.

---

### restore_ovpack

Restore a backup package created by `backup_ovpack` to the corresponding URI
roots in the target account. Regular import rejects backup packages. Vector handling follows
`vector_mode`; session files under the user namespace are restored without
vectorization. Only ROOT or ADMIN can call this endpoint, and it restores all
packaged user paths in the current account.

`on_conflict=overwrite` replaces content in the backup's declared scopes: missing paths
are created, matching paths are overwritten, and target-only paths in those scopes are
deleted. Excluded runtime/control files and other scopes remain. It does not automatically
back up or roll back old content; back up the target first if needed. After interruption,
submit a fresh overwrite restore with the same package. Tasks may report
`target_may_be_partial: true` until successful completion, including indexing. `skip`
remains a scope-root-level skip, but the complete manifest, content checksums,
and vector metadata are validated before it can return. Corrupt backups fail
even with `skip`.

Data restore leaves the account registry unchanged. Account restore replays identity
metadata and applies frozen settings without restoring content.
See the [OVPack guide](../guides/09-ovpack.md) for merge semantics and frozen-file restrictions.

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| temp_file_id | string | Yes | - | Temporary upload file ID |
| type | string | No | package type | `data` or `account`; must match the package; `full` returns 501 UNIMPLEMENTED |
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
