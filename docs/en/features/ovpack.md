---
description: Export and import OpenViking content subtrees or full accounts with OVPack v3, migrate across services, reuse dense vector snapshots, and handle conflicts safely.
---

# OVPack Import and Export

**OVPack** (v3) is OpenViking's portable archive format for migrating or backing up `viking://` content trees. An `.ovpack` ZIP package stores files, semantic sidecars (`.abstract.md`, `.overview.md`), portable index scalar fields, and optional dense vector snapshots, verified by a checksummed manifest.

For production maintenance-window steps, async archive downloads, and isolated restore drills, see the [Backup and Restore Runbook](../operate/storage/backup-and-restore.md). For full HTTP, Python, and Go SDK signatures, see [Snapshots, OVPack, and Assets API](../reference/api/ovpack.md).

> **Security note**: Storage encryption does **not** encrypt exported packages — export reads through transparent decryption and writes plaintext into a standard ZIP. Protect `.ovpack` archives independently in storage and transit, and use external signatures if untrusted tampering is a concern.

## Prerequisites and Supported Scope

OVPack operations require API Key authentication (`server.auth_mode: "api_key"` with `server.root_api_key` configured; see [Authentication](../operate/security/authentication.md)).

| Flow | Allowed callers | Scope |
| --- | --- | --- |
| `export` / `import` | User or Admin (with read on source, write on target parent) | One package root under `viking://resources/...`, `viking://user/...`, or `viking://agent/...` |
| `backup` / `restore` | `ROOT` or `ADMIN` only, on an account with a single `ADMIN` user (multi-user accounts are rejected) | Combined account roots: `viking://resources`, all `viking://user/{user_id}` (including sessions), and `viking://agent` |

Scope boundaries:
- Sessions migrate via `viking://user/{user_id}/sessions/{session_id}` (the `viking://session/...` alias is not an OVPack scope) and restore file state only without triggering vectorization.
- Runtime/internal files (`temp`, `queue`, `upload`, locks, watch control files, `.relations.json`) are excluded, and data backup packages do not contain user accounts or the server API-key registry. User files (including privacy configs holding external credentials) **are** included — handle archives accordingly.
- Public backups omit path ACL, and restore preserves target ACL; ACL capture/restore options are not exposed in the CLI, API, or SDKs. Live Context mount handling is internal default-off preparation for future full orchestration: ordinary data backups do not read the mount index, ordinary restores preserve the target index, and no public mount options are exposed (internal opted-in restore validates bindings before writing, atomically replaces only the restored scopes, never copies the shared SQLite DB, and clears restored-scope bindings if restoring an older archive without bindings using internal `restore_live_context=True`).
- Only **OVPack v3** is accepted; legacy unmanifested or v2 packages must be imported into an older trusted environment and re-exported as v3.
- Before upgrading Multi-Write Storage from V1 to V2, pause all instances and take a full backup because in-place rollback is unsupported (see [Storage and Cache](../operate/storage/storage-and-cache.md)).

## Export, Import, and Cross-Service Migration

### Export and import within one service

The second argument to `ov import` is the **target parent directory**, not the final root URI:

```bash
ov export viking://resources/onboarding-en-v1 ./lighthouse.ovpack

ov mkdir viking://resources/onboarding-transfer-v1
ov import ./lighthouse.ovpack viking://resources/onboarding-transfer-v1 --vector-mode recompute
# Produces viking://resources/onboarding-transfer-v1/onboarding-en-v1
```

Wait for background vector indexing and verify content and retrieval:

```bash
ov tree viking://resources/onboarding-transfer-v1/onboarding-en-v1
ov read viking://resources/onboarding-transfer-v1/onboarding-en-v1/project/project.md
ov wait
ov find "What must be prepared before the Lighthouse pilot?" \
  --uri viking://resources/onboarding-transfer-v1/onboarding-en-v1
```

If `ov wait` times out (it waits on the service queue), check `ov status` and retry once processing finishes.

### Migrate between Service A and Service B

The two services do not need direct connectivity — your CLI host downloads from A and uploads to B using separate CLI configs (`ov-a.conf` and `ov-b.conf`):

```json
{
  "url": "https://openviking-a.example.com",
  "api_key": "your-service-a-user-key"
}
```

Restrict permissions on both configs, verify connectivity, then transfer:

```bash
chmod 600 ./ov-a.conf ./ov-b.conf
OPENVIKING_CLI_CONFIG_FILE=./ov-a.conf ov health
OPENVIKING_CLI_CONFIG_FILE=./ov-b.conf ov health

# Export from A (pause writes to the directory first for clean comparison)
OPENVIKING_CLI_CONFIG_FILE=./ov-a.conf ov export viking://resources/onboarding-en-v1 ./lighthouse-a-to-b.ovpack

# Import into B with vector recomputation (safe across different embedding models)
OPENVIKING_CLI_CONFIG_FILE=./ov-b.conf ov mkdir viking://resources/from-a-v1
OPENVIKING_CLI_CONFIG_FILE=./ov-b.conf ov import ./lighthouse-a-to-b.ovpack viking://resources/from-a-v1 \
  --on-conflict fail --vector-mode recompute

# Verify files, indexing, and search on B
OPENVIKING_CLI_CONFIG_FILE=./ov-b.conf ov wait
OPENVIKING_CLI_CONFIG_FILE=./ov-b.conf ov find "What must be prepared before the Lighthouse pilot?" \
  --uri viking://resources/from-a-v1/onboarding-en-v1
```

### Path and scope rules

- Source and target scopes must match (`resources` cannot import into `user`, and vice versa).
- Top-level scope packages (such as `viking://resources`) can only import to `viking://`; overwriting an existing `resources` or `agent` root requires `ROOT`.
- For structured paths, import into the matching parent so segments do not duplicate:
  - `viking://user/default/memories` → import to `viking://user/default/`
  - `viking://user/alice/sessions/sess_123` → import to `viking://user/alice/sessions/`

## Dense Vector Snapshots and Consistency Checks

By default, `ov export` omits dense vectors and `ov import` recomputes them using the target environment's embedding model. When source and target share the **exact same pure-dense embedding configuration** (provider, model, input mode, query/document params, and dimensions), you can carry vectors directly:

```bash
ov export viking://resources/my-project ./my-project.ovpack --include-vectors
ov import ./my-project.ovpack viking://resources/imported/ --vector-mode auto
```

| `--vector-mode` | Behavior |
| --- | --- |
| `auto` (default) | Restore dense snapshot if present and compatible; otherwise recompute |
| `recompute` | Ignore packaged vectors and always recompute |
| `require` | Require a compatible dense snapshot; fail on missing, incomplete, or mismatched vectors |

- Hybrid vector indexes (`VectorIndex.IndexType` hybrid) do **not** support `--include-vectors`. On import into a hybrid environment, `auto` recomputes and `require` fails.
- Before exporting vectors, OpenViking verifies index completeness. To run this check standalone (returns a summary and up to 20 missing records):

```bash
ov system consistency viking://resources/my-project
```

## Full-Account Backup, Multi-Part Archives, and Throttling

Do not run `ov export viking://` for full migration — use `ov backup` and `ov restore` (regular `ov import` rejects backup packages):

```bash
# Single-file backup (up to server pack.max_single_file_bytes, default 256MB)
ov backup ./backups/openviking.ovpack

# Multi-part export or backup when exceeding the single-file threshold
ov backup ./backups/openviking --max-part-size 256MB --max-download-mbps 20
ov export viking://resources/my-project ./exports/my-project --max-part-size 256MB

# Import and restore auto-detect a single .ovpack file or a multi-part directory / manifest.json
ov restore ./backups/openviking --on-conflict overwrite
```

Key operational notes:
- **Download throttling**: `export` and `backup` default to **20 MB/s** (`1 MB = 1,000,000 bytes`). Pass `--max-download-mbps 0` for unlimited download speed. This is a CLI-only flag covering all parts/retries per operation; intentional pacing does not trigger network read timeouts.
- **Live-read consistency**: `ov backup` reads live files and does not guarantee transactional consistency with concurrent writes (files and separately read metadata may reflect different points in time) — pause writes during the backup window if strict consistency is needed.
- **Restoring into an API-key target**: The root key cannot call tenant pack endpoints directly. For a new account, create it with an admin operator whose user ID is not in the backup, put the returned `user_key` into a dedicated CLI config, confirm only initial empty scope directories exist, and run `ov restore --on-conflict overwrite` (`fail` rejects even a fresh account because account creation creates empty scope directories). For an existing account containing business data, use its admin key (do not recreate the account), pause writes, back up the target first, and review package paths against target content before deciding what may be overwritten or deleted — or restore into a clean target. Afterward, register remaining users with the same `user_id` values (the target generates new API keys; source keys are never restored).

```bash
curl -f -X POST http://localhost:1933/api/v1/admin/accounts \
  -H "X-API-Key: $OPENVIKING_ROOT_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"account_id": "acme", "admin_user_id": "restore-operator"}'
```

## Conflict Policies, Replacement Behavior, and Validation

| `--on-conflict` | Regular `import` | Full `restore` |
| --- | --- | --- |
| `fail` (default) | Returns `409 CONFLICT` if target root exists | Rejects if scope roots exist |
| `overwrite` | Replaces existing root with package content and rebuilds index state; retry with `overwrite` if interrupted | Replaces matching paths and **deletes target-only paths** within the backup's declared scopes (other scopes and excluded runtime/control files remain; never writes aggregate `viking://user`) |
| `skip` | Root-level skip (returns existing URI without writing; no file-level merge) | Skips the whole restore if scope exists |

**Pre-write validation and multi-part staging:**
- Single-file and multi-part `import`/`restore` validate package integrity and vector compatibility **before mutating the target** — even with `--on-conflict skip`, a corrupt package fails. Validation checks the package root structure (no absolute paths, backslashes, or `..`), `<root>/_ovpack/manifest.json` (`kind: "openviking.ovpack"`, `format_version: 3`), exact file/directory inventory, per-file `size`/`sha256`, `content_sha256`, `_ovpack/index_records.jsonl`, and optional `_ovpack/dense.f32` (little-endian float32 array indexed by float offset).
- Multi-part validation also checks every part, cross-part paths, and bundle counts. Validated local parts stay on disk until application finishes (requiring temporary disk space for the uploaded bundle), with only one ZIP reader open at a time. Multi-part vector recomputation is submitted only after every part's files have been applied.

**Overwrite mechanics and retry without rollback:**
- `overwrite` prepares file metadata and vector IDs without copying old files or exporting old vectors (metadata and vector IDs still consume memory proportional to target size). Preparation failures leave target content unchanged.
- On unencrypted storage, matching files check sizes before reading plaintext to compare checksums; on encrypted storage, plaintext is compared directly without relying on ciphertext sizes. Identical files skip writes; files without checksums are written directly.
- Old vectors are cleared before replacement; file/directory type conflicts remove the conflicting path and its descendants first; target-only files are removed after all package files and synchronous vectors are applied. Explicit target ACL rules are retained in index metadata while semantic vectors are replaced, and their placeholder embeddings are rebuilt during index restoration or recomputation.
- **No automatic rollback**: There is no rollback option. Before replacing valuable data, run `ov backup` yourself or restore into a clean target. Failure to record the initial writing state aborts before any mutation. A failure, cancellation, or crash after writing starts may leave partial content or indexes — submit a fresh `ov import` or `ov restore --on-conflict overwrite` with the same package to finish replacement. Tasks retain `target_may_be_partial: true` until terminal success including background indexing (`files_written: true` alone does not establish index completion).
- **Concurrency boundary**: Pack task locks serialize `import`/`restore` tasks only; they do not provide a maintenance mode blocking ordinary business reads/writes or task cancellation. Pause business writes externally during restore windows and verify task completion and index consistency.

Portable scalar fields (`type`, `context_type`, `level`, `name`, `description`, `tags`, `abstract`) are preserved; runtime fields (`id`, `uri`, `account_id`, `owner_user_id`, `owner_space`, `created_at`, `updated_at`, `active_count`) are regenerated on the target.

## Common Errors

| Error | Cause | Fix |
| --- | --- | --- |
| `Missing ovpack manifest` / `Unsupported ovpack format_version` | Legacy or v2 package | Re-export as OVPack v3 from a compatible server |
| `sha256 does not match manifest` / `entries do not match manifest` | Corrupt or manually edited archive | Discard and re-export from a trusted source |
| `source scope does not match target scope` | Cross-scope import (e.g. `user` into `resources`) | Import into a parent in the same scope |
| `Top-level scope ovpack packages must be imported to viking://` | Top-level package imported under a nested path | Use `viking://` as the parent |
| `Backup ovpack packages must be restored` | Backup package passed to `ov import` | Use `ov restore` |
| `incomplete OpenViking vector index snapshot` | Missing vector records during `--include-vectors` | Run `ov system consistency <uri>`, wait for indexing or reindex |
| `dense vector snapshot is incompatible` | Embedding model/params/dimensions differ | Use `--vector-mode recompute` or match embedding config |

## Related Documentation

- [Backup and Restore Runbook](../operate/storage/backup-and-restore.md) — production backup windows, async tasks, and restore drills
- [Snapshots, OVPack, and Assets API](../reference/api/ovpack.md) — HTTP, Python, and Go SDK reference
- [Snapshots and Version Management](snapshots.md) — Git-backed file history (note: OVPack exports current files, not snapshot history)
- [Authentication](../operate/security/authentication.md) — configuring `api_key` mode and creating accounts
- [Storage and Cache](../operate/storage/storage-and-cache.md) — Multi-Write Storage V1-to-V2 backup prerequisites
