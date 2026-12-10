# OVPack Import and Export

OVPack is OpenViking's recoverable content package format for migrating or
backing up supported content trees under `viking://`. It stores file content,
semantic sidecar files, portable index scalar fields, and optional dense vector
snapshots.

For maintenance-window steps, asynchronous archive completion, download, and an
isolated restore rehearsal, see the
[Backup and Restore Runbook](./ovpack-backup-runbook.md).

OVPack is not a raw ZIP copy and is not a trusted publishing format. Import
validates the manifest, file list, directory list, and checksums so package
content cannot drift from the manifest. If an attacker can rewrite both content
and manifest, rely on external signatures, secure transport, and access control.

Storage encryption does not encrypt the exported package. Export reads through the transparent decryption layer and writes plaintext content into a normal ZIP archive. Protect the `.ovpack` file independently during storage and transfer; possession of the archive is enough to read its content without the source storage key.

## Supported Scope

Regular `export/import` handles one package root:

- `viking://resources/...`
- `viking://user/...`
- `viking://agent/...`

Full migration uses the separate `backup/restore` flow. It packages public
scope roots together (these are namespace roots, not a statement that their content is publicly readable):

- `viking://resources`
- all `viking://user/{user_id}` content in the current account
- `viking://agent`

Only ROOT or ADMIN can call `backup/restore`, and these operations traverse all
user content within the current account. Use `ov backup <file.ovpack> --type account`
to save user IDs, user roles (user/admin/global), groups, memberships,
and frozen-file settings;
the default `--type data` contains data only.
Identity snapshots exclude API keys, key hashes, OAuth tokens, ROOT keys, service
configuration, and plugin role definitions. Embedded/dev deployments without an
account store can produce content-only backups; explicitly requesting account
backup requires a configured store. User files, including privacy
configuration containing external credentials, remain part of the content tree.

Sessions are included through the user namespace at
`viking://user/{user_id}/sessions/{session_id}`. The
`viking://session/...` alias is not an OVPack v3 import/export scope.

Internal or runtime data such as `temp`, `queue`, `upload`, lock files, watch
control files, and `.relations.json` are outside the OVPack migration scope.

## Working with Multi-Write Storage

V2 startup imports current V1 primary files into partitioned metadata and
removes V1 sidecars. It does not remove extra old files from backups. Pause
all instances and take a complete backup before the first V2 startup.

Once import starts, in-place rollback is unsupported. Restore the complete
pre-import backup to return to V1. After startup, verify primary content with
normal file APIs and monitor backup lag through Prometheus metrics.

For more details, see the [Multi-Write Storage Guide](./13-multi-write-storage.md).

## Quick Start

### Export and Import a Resource Directory

```bash
ov export viking://resources/my-project ./exports/my-project.ovpack
ov import ./exports/my-project.ovpack viking://resources/imported/
```

The import target is the parent directory, not the final root. If the package
root is `my-project`, the imported URI is:

```text
viking://resources/imported/my-project
```

To replace an existing root, first back up that target and confirm its entire subtree may be removed:

```bash
ov import ./exports/my-project.ovpack viking://resources/imported/ --on-conflict overwrite
```

### Export Vector Snapshots

By default, export does not store dense vectors. Import recomputes vectors in
the target environment:

```bash
ov export viking://resources/my-project ./exports/my-project.ovpack
ov import ./exports/my-project.ovpack viking://resources/imported/
```

If the export and import environments use the same embedding configuration, you
can explicitly include a dense vector snapshot:

```bash
ov export viking://resources/my-project ./exports/my-project.ovpack --include-vectors
ov import ./exports/my-project.ovpack viking://resources/imported/ --vector-mode auto
```

`--vector-mode` controls how import handles package vectors:

| Value | Behavior |
| --- | --- |
| `auto` | Default. Restore a dense snapshot when present and embedding metadata is compatible; otherwise recompute vectors. |
| `recompute` | Ignore package dense snapshots and always recompute vectors. |
| `require` | Require a compatible dense snapshot. Missing, incomplete, model-mismatched, or dimension-mismatched snapshots fail import. |

Compatibility checks compare the package embedding provider, model, input,
query/document parameters, and dimensions with the current environment. OVPack
vector snapshots currently support pure dense indexes only. If the underlying
`VectorIndex.IndexType` is hybrid, `--include-vectors` fails the export. When
importing into a hybrid-index environment, `auto` recomputes vectors and
`require` fails.

Before exporting a dense vector snapshot, OpenViking runs a data consistency
check. It verifies that content expected to be in the vector index already has
matching index records. Missing records fail the export so the package does not
carry an incomplete index snapshot.

You can call the consistency check directly when debugging data state:

```bash
ov system consistency viking://resources/my-project
```

The API returns only a summary and at most 20 missing records. It does not return
the full expected-record list. When `--include-vectors` export fails, error
details include only one missing key to keep logs small.

Python SDK:

```python
report = client.check_consistency(uri="viking://resources/my-project")
print(report["ok"], report["missing_records"])
```

Go SDK:

```go
report, err := client.CheckConsistency(ctx, "viking://resources/my-project")
if err != nil {
    return err
}
fmt.Println(report["ok"], report["missing_records"])
```

HTTP API:

```bash
curl -X POST http://localhost:1933/api/v1/system/consistency \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d '{"uri":"viking://resources/my-project"}'
```

### Full Backup and Restore

Do not use `export viking://` for full migration. Use a backup package:

```bash
ov backup ./backups/openviking.ovpack
```

When exported or backed-up content exceeds the single-file threshold (default `256MB`, configurable via `pack.max_single_file_bytes`), the server rejects single-file mode and instructs callers to use multi-part sharding. Both `export` and `backup` accept `--max-part-size` to produce an OVPack v3 multi-part directory (`manifest.json` + `part-0001.ovpack`...); a single file larger than the part threshold occupies its own part:

```bash
# Multi-part export and backup (defaults to 256MB when no size value is given)
ov export viking://resources/my-project ./exports/my-project --max-part-size 256MB
ov backup ./backups/openviking --max-part-size 256MB

# Import and restore auto-detect a single .ovpack file or a multi-part directory / manifest.json
ov import ./exports/my-project viking://resources/imported/
ov restore ./backups/openviking --on-conflict overwrite
```

Backup packages can only be restored with `restore`; regular `import` rejects
them.

Limit client download bandwidth for export and backup:

```bash
ov backup ./backups/openviking --max-part-size 256MB --max-download-mbps 20
ov export viking://resources/my-project ./exports/my-project.ovpack --max-download-mbps 10
```

Backup/export downloads default to **20 MB/s**. Use `--max-download-mbps` to
override the rate, or `--max-download-mbps 0` for unlimited downloads.
The rate is a CLI option only; there is no `ovcli.conf` setting.
Rates accept decimals and use MB/s (1 MB = 1,000,000 bytes). All parts, retries,
and the manifest share one budget per operation, measured in downloaded response
content bytes. Separate clients or concurrent operations have separate budgets.
Chunked reads and pacing apply backpressure; network buffers can still burst briefly.
This does not limit server-side file reads, compression, or vector export work,
and has no effect on task submissions that do not download an artifact.
When capped, `timeout` still bounds connection, response-header, and individual
network-read waits; intentional pacing does not count toward the read timeout.

Backup reads live files and is not an atomic point-in-time snapshot. Content
that changes during backup may represent different moments. Pause writes during
the backup window when strict consistency is required.

In API key mode, a new target needs an account and an admin identity **before** restore. The root key can create that identity but cannot call tenant-scoped pack APIs. Set `OPENVIKING_ROOT_API_KEY` to the target root key, then call the target server to create the account with a restore operator whose user ID is absent from the package:

```bash
curl -f -X POST http://localhost:1933/api/v1/admin/accounts \
  -H "X-API-Key: $OPENVIKING_ROOT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"account_id": "acme", "admin_user_id": "restore-operator"}'
```

Use the returned `user_key` as `api_key` in a dedicated target client config, for example `restore.ovcli.conf`:

```json
{
  "url": "http://localhost:1933",
  "api_key": "<target-admin-user-key>"
}
```

Account initialization already creates scope directories. Consequently, `fail` rejects a restore even when this new account contains no business data; choosing a different restore operator does not avoid that scope-level check. Confirm that the target contains **only the newly created account's initial content**, then restore with `overwrite`:

```bash
OPENVIKING_CLI_CONFIG_FILE=./restore.ovcli.conf \
  ov restore ./backups/openviking.ovpack --on-conflict overwrite
```

For an existing target account, use its admin key instead of creating it again. If it contains business data, do not run this command unchanged: pause writes, back up the target, and review the package paths against target content before deciding what may be overwritten or deleted, or use a separate clean target. `overwrite` replaces matching paths and deletes target-only paths in the backup's declared scopes; a file/directory type conflict can remove the existing subtree. `fail` checks for existing scope roots, not individual file conflicts, and `skip` skips the whole restore when a scope exists. Each backup/restore is account-scoped; repeat with the appropriate identity for other accounts.

Select business domains with `--type`: data and account are separate packages.
Vector snapshots remain optional for data.
`--type full` is reserved and fails with `OVPack type full is not implemented`.

The package manifest declares `data` or `account` and checksums.
Account JSONL occupies `_ovpack/account.jsonl`; multipart packages split it into
ordered fragments. Data and optional vectors retain their existing structure.
Account parts target 80% of `--max-part-size` at JSONL record boundaries, then
check the finalized ZIP size against the full limit. Oversized parts are split
again before publication, using byte fragments for an oversized single record.
Restore joins fragments before parsing; a limit below ZIP metadata overhead fails.
Local multipart output accepts precreated empty directories, stages a complete
bundle before publication, and cleans failed output for same-path retries.
Existing nonempty directories and concurrent exports to the same path are rejected.
Backup defaults to data. Restore infers the domain from the package when omitted.
Data omits vectors by default. Pause identity and content writes
when consistency is required; capture has no cross-store snapshot transaction.

Back up and restore the account and data separately:

```bash
ov backup ./backups/account.ovpack --type account
ov backup ./backups/openviking.ovpack
# Use the same account ID on the initialized target instance:
ov restore ./backups/account.ovpack
ov restore ./backups/openviking.ovpack --on-conflict overwrite
# Changed embedding model: recompute vectors.
ov restore ./backups/openviking.ovpack --vector-mode recompute --on-conflict overwrite
```

Account operations require a configured account store and ROOT or ADMIN; they do not
require content or vector storage. They support existing asynchronous tasks;
artifact transport still uses the configured temporary storage. Account backup
accepts omitted, false, or null `include_vectors`; true returns HTTP 400.
Supplying `on_conflict`/`vector_mode` for account restore returns HTTP 400,
including explicit null values.
Account restore restores missing users, roles, group memberships and frozen settings
in the current target account. The
snapshot `account_id` must equal the authenticated target account_id, including for ROOT.
Another instance may restore the same account ID; cross-account restore is rejected
before any target-state read. Existing users retain
their API keys, and restored roles immediately affect authorization. Newly
restored users have no API key; generate target keys through the admin
regenerate-key API before switching clients. Explicit data restore never replays
account metadata. An explicit restore type must match the package.

Identity restoration merges the snapshot: target-only users and groups survive;
groups named in the snapshot regain exactly their saved membership, and saved
users regain their roles. Content follows `on_conflict`. For example, after
backing up A at T1 and deleting A/creating B at T2, an overwrite restore at T3
recreates A and its data while retaining B's identity. B's content absent from the
backup is deleted within the declared scopes. A's old key is not reactivated.

The entire JSONL file, structure and references are validated before registry changes.
Account/deletion state and permissions
are checked once, immediately before the first identity change, and the
read state is reused for identity restoration. ADMIN cannot create GLOBAL users,
change their freezes, or add/remove their group memberships through restore. GLOBAL
roles cannot be changed in place, including by ROOT. Restore cannot demote the
executing ADMIN. Ordinary frozen-setting writes still require a USER target.
Restore replays historical ADMIN restrictions, and GLOBAL restrictions for ROOT,
through the existing atomic frozen-file core after identities. It cannot bypass
path validation, the ten-file limit or active-user checks. Saved restrictions
continue to block applicable content writes.
Single archives use the existing size limit; use multipart for larger snapshots.
Each membership is a separate record; empty groups
are preserved. Maintenance reads include the complete account without truncating users.
Backup reads user roles, frozen settings, and
pending-deletion state together; a user pending deletion rejects the backup.
FileStore reads persisted users once. MySQL/PostgreSQL scan users, groups, and
memberships with keyset cursors and a default batch size of 1,000 rows; each
batch releases its database connection. Account status checks do not count users.
`server.account_store.params.maintenance_batch_size` sets the batch size and
`maintenance_concurrency` limits simultaneous maintenance reads per store
instance (default: 1, shared by backup and restore preflight). For RedisMySQL,
set both options inside `server.account_store.params.mysql`; these reads bypass
Redis. Waiting for admission does not occupy a database connection, and online
authentication does not use this limiter. Multiple workers/instances each have
their own limit. The complete result is still assembled in memory; the batch
size is not a total account-size or memory limit. These reads
do not form an atomic snapshot. Pause identity management as well as content
writes during backup/restore. Registry and content writes have no shared
transaction or automatic rollback; failures can leave partial identity changes.
User creation, role changes and group creation use typed atomic batches of at most
100 records. Membership differences use the existing per-group methods in chunks
of at most 100 users. Frozen-file changes also use typed atomic batches of at most
100 records: restore removes all obsolete restrictions before adding missing ones.
Each frozen batch uses one file registry read/write or one SQL transaction. After each successful
commit, restore waits asynchronously for 100ms outside the transaction and its locks.
Operators must serialize account restores across synchronous calls, tasks and
instances; there is no provider-wide restore mutex or whole-restore transaction.
After fixing a failure, submit a fresh restore using the same OVPack package,
without on_conflict. Each attempt rereads authoritative state and recomputes
remaining changes. Data restore retains its fail/overwrite/skip policies.

## Python SDK

Use source credentials for export/backup and a separately configured target client for import/restore across deployments. The full restore examples below assume you have completed the target-account and overwrite checks above. Queue completion alone does not prove a successful index rebuild; inspect errors and run a consistency check.

```python
from openviking_sdk import SyncHTTPClient


def migrate_project():
    client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
    client.initialize()
    try:
        client.export_ovpack(
            uri="viking://resources/my-project",
            to="./exports/my-project.ovpack",
            include_vectors=False,
        )

        imported_uri = client.import_ovpack(
            file_path="./exports/my-project.ovpack",
            parent="viking://resources/imported/",
            on_conflict="fail",
            vector_mode="auto",
        )
        print(imported_uri)
        print(client.wait_processed())
        print(client.check_consistency(uri=imported_uri))
    finally:
        client.close()
```

Data backup and restore:

```python
client.backup_ovpack(to="./backups/account.ovpack", type="account")
client.backup_ovpack(
    to="./backups/openviking.ovpack",
    include_vectors=True,
)
client.restore_ovpack(file_path="./backups/account.ovpack")
client.restore_ovpack(
    file_path="./backups/openviking.ovpack",
    on_conflict="overwrite",
    vector_mode="auto",
)
```

## Go SDK

```go
outPath, err := client.ExportOVPack(
    ctx,
    "viking://resources/my-project",
    "./exports/my-project.ovpack",
    &openviking.PackOptions{IncludeVectors: false},
)
if err != nil {
    return err
}

importedURI, err := client.ImportOVPack(
    ctx,
    outPath,
    "viking://resources/imported/",
    &openviking.ImportPackOptions{
        OnConflict: "fail",
        VectorMode: "auto",
    },
)
if err != nil {
    return err
}
fmt.Println(importedURI)
```

Full backup:

```go
backupPath, err := client.BackupOVPack(
    ctx,
    "./backups/openviking.ovpack",
    &openviking.PackOptions{Type: "data", IncludeVectors: true},
)
if err != nil {
    return err
}

restoredURI, err := client.RestoreOVPack(
    ctx,
    backupPath,
    &openviking.ImportPackOptions{
        OnConflict: "overwrite",
        VectorMode: "auto",
    },
)
if err != nil {
    return err
}
fmt.Println(restoredURI)
```

For account metadata, use `&openviking.PackOptions{Type: "account"}` for backup
and `&openviking.ImportPackOptions{Type: "account"}` for restore, without data
options. `Type: "full"` is reserved and returns UNIMPLEMENTED.

## HTTP API

HTTP export returns a file stream directly. HTTP import and restore first upload
the local `.ovpack`, then call the pack endpoint with `temp_file_id`.

Export:

```bash
curl -f -X POST http://localhost:1933/api/v1/pack/export \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d '{"uri":"viking://resources/my-project","include_vectors":false}' \
  --output my-project.ovpack
```

Import:

```bash
TEMP_FILE_ID=$(
  curl -fsS -X POST http://localhost:1933/api/v1/resources/temp_upload \
    -H "X-API-Key: your-admin-key" \
    -F "file=@./exports/my-project.ovpack" \
  | jq -er ".result.temp_file_id"
)

curl -f -X POST http://localhost:1933/api/v1/pack/import \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d "{
    \"temp_file_id\": \"$TEMP_FILE_ID\",
    \"parent\": \"viking://resources/imported/\",
    \"on_conflict\": \"fail\",
    \"vector_mode\": \"auto\"
  }"
```

Full backup:

```bash
curl -f -X POST http://localhost:1933/api/v1/pack/backup \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-admin-key" \
  -d '{"include_vectors":true}' \
  --output openviking-backup.ovpack
```

## Conflict Policy

`on_conflict` only applies when the import root already exists.

| Value | Behavior |
| --- | --- |
| `fail` | Default. Return `409 CONFLICT` when the target root exists. |
| `overwrite` | Replace the existing root with package content and rebuild index state; retry with overwrite if interrupted. |
| `skip` | Return the existing root URI without writing package content. |

Single-file and multi-part import/restore validate package integrity and vector compatibility
before changing the target. Multi-part validation also checks every part, cross-part paths,
and bundle counts. All validated local parts remain available until application finishes;
this requires temporary disk space for the uploaded bundle. Only one ZIP reader is open at a time.

Overwrite prepares file metadata and vector IDs without copying old files or exporting old
vectors. On unencrypted storage it checks sizes before reading matching files to compare
plaintext checksums; encrypted storage compares plaintext without using ciphertext sizes.
Identical file writes are skipped. Files without checksums are written directly. Metadata and vector
IDs still consume memory proportional to the target size. Old vectors are cleared before
replacement; target-only files are removed after all package files and synchronous vectors
are applied. Type conflicts remove the conflicting path and its descendants first.
Preparation failures leave target content unchanged.
Explicit target ACL rules are retained in index metadata while semantic vectors are replaced.
Their placeholder embeddings are rebuilt during index restoration or recomputation.

There is no automatic rollback or rollback option. Before replacing valuable data, run
`ov backup` yourself or restore into a clean target. A failure, cancellation, or crash after
writing starts may leave partial content or indexes. Submit a fresh `ov import` or
`ov restore` with `--on-conflict overwrite` and the same package to complete replacement.
Tasks retain `target_may_be_partial: true` until successful terminal completion, including
background indexing; `files_written: true` alone does not establish index completion.
Failure to record the initial writing state aborts before content mutation.

For full restore, replacement is limited to the scopes declared by the backup. Target-only
paths in those scopes are deleted; other scopes and excluded runtime/control files remain.
Restore does not write the aggregate `viking://user` container itself.
`skip` skips the whole existing root or restore, rather than merging individual files.
Multi-part recomputation is submitted only after every part's files have been applied.
Pack task locks serialize import/restore tasks; they do not provide a maintenance mode
that blocks ordinary business reads/writes or task cancellation. Pause business writes
externally for the restore window and verify task completion and index consistency.

Every conflict policy first validates the complete manifest, files, checksums,
and vector metadata. A corrupt package fails even with `skip`; it cannot return
success without validation.

## Package Layout

OVPack v3 is a standard ZIP archive with one package root directory:

```text
my-project/
my-project/files/
my-project/files/notes.txt
my-project/files/.abstract.md
my-project/files/.overview.md
my-project/_ovpack/
my-project/_ovpack/index_records.jsonl
my-project/_ovpack/dense.f32                # only with --include-vectors and exportable vectors
my-project/_ovpack/manifest.json
```

`files/` stores user content with the same relative paths used by OpenViking.
Dotfiles are no longer escaped with `_._`. `_ovpack/` stores OVPack internal
metadata and is not imported as user content.

The following manifest is illustrative (placeholder checksums do not form a valid package). It stores package structure, file checksums, and checksums for
internal index files. It does not inline per-file index records:

```json
{
  "kind": "openviking.ovpack",
  "format_version": 3,
  "root": {
    "name": "my-project",
    "uri": "viking://resources/my-project",
    "scope": "resources"
  },
  "entries": [
    {"path": "", "kind": "directory"},
    {
      "path": "notes.txt",
      "kind": "file",
      "size": 5,
      "sha256": "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
    }
  ],
  "content_sha256": "b2a6e9582119c7510d68e3446de3e71a486934bf450d68f65596259ed1cf7997",
  "index": {
    "records": {
      "path": "_ovpack/index_records.jsonl",
      "count": 2,
      "sha256": "..."
    },
    "dense": {
      "path": "_ovpack/dense.f32",
      "count": 1,
      "dtype": "float32",
      "byte_order": "little",
      "dimensions": 1024,
      "sha256": "...",
      "embedding": {
        "provider": "volcengine",
        "model": "doubao-embedding-vision-251215",
        "input": "multimodal",
        "dimensions": 1024
      }
    }
  }
}
```

`entries[].path == ""` means the package root directory itself. Nested paths are
stored as relative paths:

```json
[
  {"path": "", "kind": "directory"},
  {"path": "docs", "kind": "directory"},
  {"path": "docs/a.md", "kind": "file", "size": 12, "sha256": "..."}
]
```

`index_records.jsonl` contains one index record per line and can describe files,
directories, and the root directory:

```jsonl
{"record_id":"r000001","path":"","kind":"directory","level":0,"text":"root abstract","scalars":{"abstract":"root abstract","context_type":"resource","level":0}}
{"record_id":"r000002","path":"notes.txt","kind":"file","level":2,"scalars":{"abstract":"note summary","tags":"demo"},"vector":{"dense":{"offset":0,"dimensions":1024}}}
```

`dense.f32` is a contiguous little-endian float32 array. The
`vector.dense.offset` in `index_records.jsonl` is a float offset, not a byte
offset. In the example above, `offset=0, dimensions=1024` means reading 1024
float values from float offset 0.

## Index Fields

By default, export stores portable index scalar fields:

```text
type, context_type, level, name, description, tags, abstract
```

These fields are regenerated in the target environment and are not restored
from the package:

```text
id, uri, account_id, owner_user_id, owner_space,
created_at, updated_at, active_count
```

User ownership is rebuilt from `viking://user/{user_id}` paths. The independent
`--type account` OVPack carries identity metadata; export/import and data backup/restore
do not migrate identities. API keys are excluded from identity snapshots.

With `--include-vectors`, export also stores pure-dense vectors and embedding
metadata. Even when import restores dense snapshots, runtime fields are rebuilt
from the target URI, target account, and current time. Hybrid indexes do not
currently support vector snapshot export.

## Import Validation

Import validates the entire package before writing package content. Core checks:

1. ZIP members must be under one package root and cannot contain absolute paths, backslashes, drive letters, or `..`.
2. `<root>/_ovpack/manifest.json` must exist.
3. `kind` must be `openviking.ovpack`, and `format_version` must equal the currently supported version.
4. `root.name` must match the ZIP root, and the leaf of `root.uri` must also match `root.name`.
5. The file set and directory set declared by the manifest must exactly match ZIP content.
6. Each file `size` and `sha256` must match actual content.
7. `content_sha256` must match the sorted file inventory.
8. `_ovpack/index_records.jsonl` and optional `_ovpack/dense.f32` must match manifest hashes, counts, and dimensions.
9. Source scope and target scope must match; structured scopes such as `user` also keep root depth stable.
10. No package content is written before validation passes; conflict handling also runs before writes.

Typical rejection examples:

```text
INVALID_ARGUMENT: Missing ovpack manifest
INVALID_ARGUMENT: ovpack file sha256 does not match manifest
INVALID_ARGUMENT: ovpack entries do not match manifest
INVALID_ARGUMENT: ovpack source scope does not match target scope
INVALID_ARGUMENT: ovpack package does not contain a dense vector snapshot
```

## Import Path Rules

Regular subtree packages import into a parent directory in the same scope and
keep the package root:

```bash
ov export viking://resources/a ./exports/a.ovpack
ov import ./exports/a.ovpack viking://resources/imported/
```

Result:

```text
viking://resources/imported/a
```

Top-level scope packages can only be imported to `viking://`. Overwriting an existing `resources` or `agent` root requires the ROOT role.

```bash
ov export viking://resources ./exports/resources.ovpack
ov import ./exports/resources.ovpack viking:// --on-conflict overwrite
```

These imports are rejected:

```bash
# A resources package cannot be imported into user.
ov import ./exports/a.ovpack viking://user/alice/

# A user session subtree cannot be imported into resources.
ov import ./exports/sess_123.ovpack viking://resources/

# A session subtree cannot use itself as parent, which would create
# sessions/sess_123/sess_123.
ov import ./exports/sess_123.ovpack viking://user/alice/sessions/sess_123/
```

## Memories and Sessions

Memory directories have fixed structures. Import the package into the matching
parent directory to avoid duplicate path segments.

User memories:

```bash
ov export viking://user/default/memories ./exports/user-memories.ovpack
ov import ./exports/user-memories.ovpack viking://user/default/ --on-conflict overwrite
```

Session data:

```bash
ov export viking://user/alice/sessions/sess_123 ./exports/sess_123.ovpack
ov import ./exports/sess_123.ovpack viking://user/alice/sessions/ --on-conflict overwrite
```

Sessions restore file state only and do not trigger vectorization.

Result:

```text
viking://user/alice/sessions/sess_123
```

## Old Packages and Future Versions

The current implementation only accepts OVPack v3. Legacy packages without a
manifest do not provide a file set, directory set, or checksums, so OpenViking
cannot tell whether content was removed, modified, or mixed in. They are
rejected by default. To migrate a legacy package, import it in a trusted old
environment first, then re-export it with OVPack v3.

OVPack v2 packages are also rejected by current OpenViking. Re-export old
packages with a current server before importing them here.

Future package versions are not silently accepted either. Upgrade OpenViking or
re-export from an environment that can read that version.

## Common Errors

| Error | Common cause | Fix |
| --- | --- | --- |
| `Missing ovpack manifest` | Legacy package without a manifest | Re-export as v3 in a trusted environment. |
| `Unsupported ovpack format_version` | Package format version is not currently supported | Upgrade OpenViking or re-export. |
| `sha256 does not match manifest` | File or internal index content was changed | Discard the package or re-export from a trusted source. |
| `ovpack entries do not match manifest` | ZIP content is missing files/directories or includes extra files/directories | Discard the package or re-export. |
| `source scope does not match target scope` | Cross-scope import, such as user into resources | Import into a parent directory in the same scope. |
| `source path is incompatible with target path` | Structured scope root depth would change | Import into the correct system parent directory. |
| `Top-level scope ovpack packages must be imported to viking://` | A top-level scope package was imported to a non-root parent | Import to `viking://`. |
| `Backup ovpack packages must be restored` | A backup package was imported with regular import | Use `ov restore`. |
| `Resource already exists` | Target root already exists | Choose a new target parent, use `--on-conflict skip` to keep the existing root, or back it up and use `--on-conflict overwrite` to replace it. |
| `incomplete OpenViking vector index snapshot` | `--include-vectors` found missing index records in the export range | Run `ov system consistency <uri>` to locate the issue, then wait for processing or reindex. |
| `dense vector snapshot is incompatible` | Package embedding metadata does not match current config | Use `--vector-mode recompute`, or switch to a compatible config. |

## FAQ

**Can I manually extract and inspect OVPack files?**

Yes. OVPack is a ZIP file and can be opened with ordinary ZIP tools. Do not edit
it manually before import, because edits break manifest validation. If both
manifest and content are changed, use external signatures and trusted sources to
decide whether the package is safe.

**Why are vectors not exported by default?**

Vectors are reusable only when the embedding model, input mode, parameters, and
dimensions are fully compatible. Recomputing by default is safer. Use
`--include-vectors` with `--vector-mode auto/require` when you need faster cold
migration and know the environments are compatible.

**What if large package imports are slow?**

Import preserves packaged semantic sidecars and enqueues vector recomputation when a compatible dense snapshot is not restored. For large migrations,
use `--include-vectors` to reduce recomputation, or split content into smaller
OVPack files and import them in batches.
