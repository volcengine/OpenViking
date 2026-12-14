# OVPack Import and Export

OVPack (v3) is OpenViking's recoverable content package format for migrating or backing up supported `viking://` trees. An `.ovpack` ZIP archive stores user files, semantic sidecar files (`.abstract.md`, `.overview.md`), portable index scalar fields, and optional dense vector snapshots, verified against a checksummed manifest.

For maintenance-window steps, asynchronous archive download, and an isolated restore rehearsal, see the [Backup and Restore Runbook](./ovpack-backup-runbook.md). For full HTTP and SDK signatures, see the [OVPack API](../api/14-ovpack.md).

> **Integrity and encryption**: OVPack is neither a raw ZIP copy nor a trusted publishing format. Import verifies the manifest, file/directory sets, and checksums before mutating the target; if an attacker can rewrite both content and manifest, rely on external signatures, secure transport, and access control. Storage encryption does **not** encrypt exported archives — export reads through transparent decryption and writes plaintext into a normal ZIP. Protect `.ovpack` files independently in storage and transit.

## Supported Scope

| Flow | Allowed callers | Scope |
| --- | --- | --- |
| `export` / `import` | `ROOT`, `ADMIN`, or `USER` (with source read and target write) | One package root under `viking://resources/...`, `viking://user/...`, or `viking://agent/...` |
| `backup` / `restore` | `ROOT` or `ADMIN` only, in a single-admin account | Combined account namespace roots: `viking://resources`, all `viking://user/{user_id}` in the current account, and `viking://agent` |

Key scope and permission boundaries:

- **Namespace roots**: `backup`/`restore` packages the account's public scope roots (namespace roots, not publicly readable content). Backup packages can only be restored with `restore`; regular `import` rejects them.
- **Single-admin HTTP restriction**: `/api/v1/pack/backup` and `/api/v1/pack/restore` currently require an account with a single active admin user (`user_count == 1`). Multi-user accounts, non-sole admins, or unregistered accounts receive `403` (`OVPack backup and restore are not supported for multi-user accounts`).
- **Accounts, keys, and ACLs**: Data backup packages exclude user accounts and the server API-key registry, while user files (including privacy configs holding external credentials) **are** included. Public backups omit path ACLs, and restore preserves target ACLs; ACL capture/restore options and any `type` parameter are not exposed in the CLI, API, or SDKs.
- **Sessions and excluded runtime data**: Sessions migrate through `viking://user/{user_id}/sessions/{session_id}` (the `viking://session/...` alias is not an OVPack v3 scope) and restore file state only without triggering vectorization. Internal/runtime data (`temp`, `queue`, `upload`, lock files, watch control files, `.relations.json`) is excluded.
- **Multi-Write Storage (V1 → V2)**: V2 startup imports current V1 primary files into partitioned metadata and removes V1 sidecars without removing extra old backup files. Pause all instances and take a full backup before first V2 startup; in-place rollback is unsupported (restore the pre-import backup to return to V1). Verify primary content with file APIs and monitor backup lag via Prometheus. See the [Multi-Write Storage Guide](./13-multi-write-storage.md).

## Export, Import, and Path Rules

The second argument to `ov import` is the **target parent directory**, not the final root URI:

```bash
ov export viking://resources/my-project ./exports/my-project.ovpack
ov import ./exports/my-project.ovpack viking://resources/imported/
# Produces viking://resources/imported/my-project
```

To replace an existing root, back up that target first and confirm its entire subtree may be removed:

```bash
ov import ./exports/my-project.ovpack viking://resources/imported/ --on-conflict overwrite
```

For cross-service migration, export with source credentials and import with a separately configured target CLI config (`OPENVIKING_CLI_CONFIG_FILE=./target.ovcli.conf`) or target SDK client; pause writes during export for clean comparison, then verify indexing and consistency (`ov wait` / `client.wait_processed()` and `ov system consistency <uri>`).

**Path and scope rules**:

- Regular subtree packages must import into a parent directory in the same scope and preserve the package root name.
- Top-level scope packages (`viking://resources`, `viking://agent`) can only be imported to `viking://`; overwriting an existing `resources` or `agent` root requires the `ROOT` role (`ov import ./exports/resources.ovpack viking:// --on-conflict overwrite`).
- Fixed-structure paths must import into their matching parent to avoid duplicated segments:
  - User memories: export `viking://user/default/memories` → import to `viking://user/default/`.
  - Sessions: export `viking://user/alice/sessions/sess_123` → import to `viking://user/alice/sessions/`.
- Cross-scope imports (e.g., `resources` into `user`, `user` session into `resources`) and self-parenting (importing `sess_123` into `.../sessions/sess_123/`) are rejected.

## Dense Vector Snapshots and Consistency

By default, export omits dense vectors and import recomputes them in the target environment. When source and target share the exact same embedding configuration, include a dense snapshot for faster cold migration:

```bash
ov export viking://resources/my-project ./exports/my-project.ovpack --include-vectors
ov import ./exports/my-project.ovpack viking://resources/imported/ --vector-mode auto
```

| `--vector-mode` | Behavior |
| --- | --- |
| `auto` | Default. Restore a dense snapshot when present and embedding metadata matches; otherwise recompute. |
| `recompute` | Ignore package dense snapshots and always recompute vectors. |
| `require` | Require a compatible dense snapshot; fail if missing, incomplete, or mismatched in model or dimensions. |

Compatibility checks compare embedding `provider`, `model`, `input`, query/document parameters, and `dimensions`. Snapshots support **pure dense indexes only**: if `VectorIndex.IndexType` is hybrid, `--include-vectors` export fails; importing into a hybrid environment recomputes under `auto` and fails under `require`.

Before exporting a dense snapshot, OpenViking runs a **consistency check** confirming that every indexable item in range has a vector record. Missing records fail export (with one missing key in error details to keep logs small). Run the check manually when debugging:

```bash
ov system consistency viking://resources/my-project
```

The endpoint (`POST /api/v1/system/consistency`; Python `client.check_consistency(uri=...)`; Go `client.CheckConsistency(ctx, uri)`) returns a summary and at most 20 missing records.

## Full Backup and Restore

Do not use `ov export viking://` for full migration — use `ov backup` and `ov restore`:

```bash
ov backup ./backups/openviking.ovpack
```

### Multi-Part Sharding and Download Throttling

When packaged data exceeds the single-file limit (default `256MB`, configurable via `pack.max_single_file_bytes`), the server rejects single-file mode and requires multi-part sharding. Pass `--max-part-size` (defaults to `256MB` when no size value is given) to produce an OVPack v3 multi-part directory (`manifest.json` + `part-0001.ovpack`...); a single file larger than the threshold occupies its own part. `import` and `restore` auto-detect a single `.ovpack` file or a multi-part directory / `manifest.json`:

```bash
ov export viking://resources/my-project ./exports/my-project --max-part-size 256MB
ov backup ./backups/openviking --max-part-size 256MB --max-download-mbps 20

ov import ./exports/my-project viking://resources/imported/
ov restore ./backups/openviking --on-conflict overwrite
```

`--max-download-mbps` limits client download bandwidth (default **20 MB/s**; `0` for unlimited; CLI-only, not configurable in `ovcli.conf`). It accepts decimals in MB/s (1 MB = 1,000,000 bytes) with one shared response-byte budget per operation across all parts, retries, and manifest (separate clients/operations have separate budgets). Chunked backpressure can still see brief network-buffer bursts; it does not throttle server-side reads, compression, vector export, or non-download task submissions. Intentional pacing does not count toward `timeout`.

Backup reads live files and is **not** an atomic point-in-time snapshot; pause writes during the backup window when strict consistency is required.

### Target Account Setup and Restore (API Key Mode)

In API key mode, a new target needs an account and admin identity **before** restore (the root key creates the account but cannot call tenant-scoped pack APIs). Create the account with a restore operator whose user ID is not in the package:

```bash
curl -f -X POST http://localhost:1933/api/v1/admin/accounts \
  -H "X-API-Key: $OPENVIKING_ROOT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"account_id": "acme", "admin_user_id": "restore-operator"}'
```

Put the returned `user_key` into a dedicated target client config (`restore.ovcli.conf`):

```json
{
  "url": "http://localhost:1933",
  "api_key": "<target-admin-user-key>"
}
```

Account initialization already creates scope directories, so `--on-conflict fail` rejects restore even on a brand-new account. Confirm the target holds **only initial account content**, then restore with `overwrite`:

```bash
OPENVIKING_CLI_CONFIG_FILE=./restore.ovcli.conf \
  ov restore ./backups/openviking.ovpack --on-conflict overwrite
```

For an existing target account, use its admin key rather than re-creating it; if it contains business data, pause writes, back up the target, and inspect paths before deciding what `overwrite` may replace or delete (or restore into a clean target). After restore, register remaining users with matching `user_id`s (existing user directories do not create user accounts; target generates new API keys and never restores source keys) and verify reads with each user's key before switching clients.

## SDK and HTTP API Quick Reference

For complete request/response schemas and async task polling, see [OVPack API](../api/14-ovpack.md). Queue completion alone does not prove a successful index rebuild — inspect task errors and run a consistency check.

| Operation | HTTP Endpoint | Python (`SyncHTTPClient`) | Go (`Client`) |
| --- | --- | --- | --- |
| Export | `POST /api/v1/pack/export` (streams file) | `export_ovpack(uri, to, include_vectors=False)` | `ExportOVPack(ctx, uri, to, &PackOptions{...})` |
| Import | `POST /api/v1/resources/temp_upload` → `POST /api/v1/pack/import` | `import_ovpack(file_path, parent, on_conflict="fail", vector_mode="auto")` | `ImportOVPack(ctx, filePath, parent, &ImportPackOptions{...})` |
| Backup | `POST /api/v1/pack/backup` (streams file) | `backup_ovpack(to, include_vectors=False)` | `BackupOVPack(ctx, to, &PackOptions{...})` |
| Restore | `POST /api/v1/resources/temp_upload` → `POST /api/v1/pack/restore` | `restore_ovpack(file_path, on_conflict="fail", vector_mode="auto")` | `RestoreOVPack(ctx, filePath, &ImportPackOptions{...})` |

HTTP import/restore first uploads the local `.ovpack` via `POST /api/v1/resources/temp_upload` to obtain `temp_file_id`, then passes `temp_file_id` (plus `parent` for import, `on_conflict`, `vector_mode`) to the pack endpoint.

## Conflict Policy, Overwrite, and Retry Rules

`on_conflict` applies when the target root (or declared backup scope root) already exists. Every conflict policy validates the complete manifest, files, checksums, and vector metadata **before** checking conflicts or mutating the target — a corrupt package fails even with `skip`.

| Value | Behavior |
| --- | --- |
| `fail` | Default. Return `409 CONFLICT` when the target root (or any declared backup scope root) exists. |
| `overwrite` | Replace existing root / declared scopes with package content, delete target-only paths in those scopes, and rebuild index state. |
| `skip` | Return the existing root URI without writing; skips the entire root or restore rather than merging per file. |

Operational guarantees and limits:

- **Pre-write validation and staging**: Multi-part import/restore validates all parts, cross-part paths, and counts before mutation, keeping validated parts on temp disk until completion while opening one ZIP reader at a time. Preparation failures leave target content unchanged.
- **Overwrite mechanics**: Prepares file metadata and vector IDs (memory proportional to target size) without copying old files or exporting old vectors. On unencrypted storage, size is checked before reading plaintext to compare checksums; encrypted storage compares plaintext directly. Identical files skip writes; checksum-less files write directly. Old vectors are cleared before replacement; target-only files are deleted after all package files and synchronous vectors apply; file/directory type conflicts remove the conflicting path and its descendants first. Explicit target ACL rules stay in index metadata while semantic vectors are replaced, and their placeholder embeddings rebuild during index restore/recomputation.
- **No automatic rollback**: Back up valuable data with `ov backup` or restore to a clean target first. Failure, cancellation, or crash after writing starts can leave partial content or indexes; re-submit a fresh `ov import` or `ov restore` with `--on-conflict overwrite` and the same package to finish replacement. Tasks retain `target_may_be_partial: true` until terminal success including background indexing (`files_written: true` alone does not mean indexing completed); failure to record the initial writing state aborts before mutation.
- **Scope and concurrency**: Full restore replaces only scopes declared by the backup (never writing the aggregate `viking://user` container) and submits multi-part recomputation only after all parts' files apply. Pack task locks serialize pack tasks only — they do not block ordinary business reads/writes or task cancellation; pause business writes externally during the restore window.

## OVPack v3 Format, Index Fields, and Validation

OVPack v3 is a standard ZIP archive with one package root directory (can be inspected with normal ZIP tools, but manual edits invalidate manifest checksums):

```text
my-project/
├── files/                     # User content at relative OpenViking paths (no _._ dotfile escaping)
│   ├── notes.txt
│   ├── .abstract.md
│   └── .overview.md
└── _ovpack/                   # Internal metadata (not imported as user content)
    ├── manifest.json          # kind="openviking.ovpack", format_version=3, root, entries, content_sha256, index
    ├── index_records.jsonl    # One JSON record per line (files, dirs, root path="")
    └── dense.f32              # Contiguous little-endian float32 array (only with --include-vectors)
```

In `index_records.jsonl`, `vector.dense.offset` is a **float offset** (not a byte offset): `offset=0, dimensions=1024` reads 1024 `float32` values starting at float index `0`.

**Index fields**:

- **Exported portable scalars**: `type`, `context_type`, `level`, `name`, `description`, `tags`, `abstract`.
- **Regenerated on target** (never restored from package): `id`, `uri`, `account_id`, `owner_user_id`, `owner_space`, `created_at`, `updated_at`, `active_count`. User ownership is rebuilt from `viking://user/{user_id}` paths.

**Import validation checks** (all run before writes):

1. All ZIP members sit under one root without absolute paths, backslashes, drive letters, or `..`.
2. `<root>/_ovpack/manifest.json` exists with `kind: "openviking.ovpack"` and `format_version: 3`.
3. `root.name` matches the ZIP root and the leaf of `root.uri`.
4. Manifest file/directory sets match ZIP contents exactly; every file `size` and `sha256` and overall `content_sha256` match.
5. `_ovpack/index_records.jsonl` and optional `_ovpack/dense.f32` match manifest hashes, counts, and dimensions.
6. Source and target scopes match, and structured scopes (such as `user`) preserve root depth.

**Version compatibility**: Only OVPack v3 is accepted. Legacy unmanifested packages and OVPack v2 packages are rejected (import them in a trusted older environment and re-export as v3). Future format versions are not silently accepted.

## Common Errors

| Error | Cause | Fix |
| --- | --- | --- |
| `403` `...not supported for multi-user accounts` | Account has multiple users, caller is not the sole admin, or account is unregistered | Run `backup`/`restore` only on a single-admin account (register additional users after restore). |
| `Missing ovpack manifest` | Legacy package without manifest | Re-export as v3 in a trusted environment. |
| `Unsupported ovpack format_version` | Package is v2 or a newer unsupported version | Upgrade OpenViking or re-export as v3. |
| `sha256 does not match manifest` | File or internal index content altered | Discard package or re-export from a trusted source. |
| `ovpack entries do not match manifest` | Missing or extra files/directories in ZIP | Discard package or re-export. |
| `source scope does not match target scope` | Cross-scope import (e.g., `user` into `resources`) | Import into a parent in the same scope. |
| `source path is incompatible with target path` | Structured scope root depth would change | Import into the matching system parent directory. |
| `Top-level scope ovpack packages must be imported to viking://` | Top-level scope imported to a non-root parent | Import to `viking://`. |
| `Backup ovpack packages must be restored` | Backup package passed to regular `import` | Use `ov restore`. |
| `Resource already exists` | Target root exists under `on_conflict=fail` | Pick a new parent, use `--on-conflict skip`, or back up target and use `--on-conflict overwrite`. |
| `incomplete OpenViking vector index snapshot` | Missing index records during `--include-vectors` export | Run `ov system consistency <uri>`, wait for processing, or reindex. |
| `dense vector snapshot is incompatible` | Embedding metadata differs from target config | Use `--vector-mode recompute` or match embedding config. |

For slow large imports, preserve packaged semantic sidecars and use `--include-vectors` (when embeddings match) or split content into multiple OVPack packages imported in batches.

## Related Documentation

- [Backup and Restore Runbook](./ovpack-backup-runbook.md) — maintenance windows, async downloads, and restore rehearsals
- [OVPack API](../api/14-ovpack.md) — HTTP endpoints, async tasks, and SDK signatures
- [Multi-Write Storage Guide](./13-multi-write-storage.md) — V1 → V2 migration backups
- [Encryption Guide](./08-encryption.md) — migrating into encrypted storage
