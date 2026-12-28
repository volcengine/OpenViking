---
description: Export, import, and migrate OpenViking subtrees or full accounts with OVPack v3, reuse dense vector snapshots, and handle conflicts safely.
---

# OVPack Import and Export

**OVPack** (v3) is OpenViking's restorable ZIP archive format for migrating or backing up `viking://` trees. Archives store business files, L0/L1 sidecars, portable index scalars, optional dense vector snapshots, and a SHA-256 verified manifest.

For production maintenance-window backups and restore drills, see [Backup & Restore Runbook](../operate/storage/backup-and-restore.md). For full HTTP and SDK contracts, see [OVPack and Assets API](../reference/api/ovpack.md).

> **Security notice**: Exported `.ovpack` archives are **plaintext ZIP files** (not encrypted by storage encryption) and include user files and privacy configs. Protect archive storage and transport separately.

## Permissions and Scope

Requires API-key auth (`server.auth_mode: "api_key"` with `root_api_key`).

| Command | Caller | Scope |
| --- | --- | --- |
| `ov export` / `ov import` | `USER` or `ADMIN` (read source + write target parent) | One package root: `viking://resources/...`, `viking://user/...`, or `viking://agent/...` |
| `ov backup` / `ov restore` | `ROOT` or `ADMIN` of a single-user account only | `resources`, all `user/{id}` (incl. sessions), `agent`, MCP registries, and live context mount records |

Boundaries:
- **Excluded**: runtime internals (`temp`, `queue`, `upload`, locks, watch controls), account/API-key registries, path ACLs (restore keeps target ACLs), and Git snapshot history.
- **OVPack v3 only**: legacy manifest-less or v2 bundles must be re-exported as v3 from a compatible environment.
- **Sessions**: migrate under `viking://user/{user_id}/sessions/{session_id}` as files only (no vectorization triggered on import).

## Subtree Export and Cross-Service Migration

`ov import` takes the **target parent directory** as its second argument (source and target scopes must match; top-level scope bundles import into `viking://`):

```bash
# Export from service A
OPENVIKING_CLI_CONFIG_FILE=./ov-a.conf \
  ov export viking://resources/project-x ./project-x.ovpack

# Import into service B (--vector-mode recompute works across different embedding models)
OPENVIKING_CLI_CONFIG_FILE=./ov-b.conf ov mkdir viking://resources/imported
OPENVIKING_CLI_CONFIG_FILE=./ov-b.conf \
  ov import ./project-x.ovpack viking://resources/imported \
  --on-conflict fail --vector-mode recompute

# Wait for indexing and verify search
OPENVIKING_CLI_CONFIG_FILE=./ov-b.conf ov wait
OPENVIKING_CLI_CONFIG_FILE=./ov-b.conf ov find "key takeaway" --uri viking://resources/imported/project-x
```

Import structured trees into their matching parent (e.g. `viking://user/alice/memories` → `viking://user/alice/`) to avoid duplicated path segments.

## Migrate Live Context Nodes

`ov export` preserves node files unchanged and saves their mount records in `_ovpack/live_context_nodes.jsonl`, using the same format and integrity checks as account backup/restore. Only records for archived files referencing the exporting user's private tools or shared agent tools are included; orphaned records are omitted. Readable nodes referencing another user's private tools are exported as files without their bindings, so import does not restore those bindings. Account `backup` still includes all users' mount records. Bundles store this metadata in the first part and count it against the part size limit.
Tool URIs are not rewritten, and MCP registrations and credentials are not migrated. Register the referenced MCPs in the target environment before executing nodes.
When no mount records are exported, `export` omits both the JSONL file and `backup_files`, preserving ordinary-package compatibility with older OVPack v3 servers. Packages containing mount records require a server that supports this metadata format.

Single-file and multi-part `ov import` validate the JSONL records and their correspondence to archived files before writing, then map node URIs to the destination paths. They preserve `user_id`, `created_at`, `input_revision`, arguments, and node settings. Export/import do not contact MCP servers or refresh tool revisions. Private tool references must belong to the importing user; shared agent tools are also allowed.
Inspect availability with `ov mcps mounts`; execution validates tools and arguments. Archives without JSONL metadata import as ordinary files: mount records are not reconstructed from frontmatter. Re-export from the source to migrate bindings.

`--on-conflict skip` leaves existing targets and their mount records unchanged. Overwrite removes records for nodes replaced by ordinary files or deleted from the target.
Failed file writes restore their previous mount records; completed files and records remain. Resolve the failure and retry with overwrite.

## Dense Vector Snapshots and Consistency Checks

Exports omit vectors by default so the target recomputes them. When both sides share an **identical dense-only embedding config** (provider, model, dimensions, and parameters), pass `--include-vectors` to skip recomputation (unsupported on hybrid indexes):

```bash
ov system consistency viking://resources/project-x   # Check index completeness first
ov export viking://resources/project-x ./project-x.ovpack --include-vectors
ov import ./project-x.ovpack viking://resources/imported --vector-mode auto
```

| `--vector-mode` | Behavior |
| --- | --- |
| `auto` (default) | Restores compatible dense snapshot when present; otherwise recomputes |
| `recompute` | Ignores bundled vectors and always recomputes |
| `require` | Requires a compatible dense snapshot; fails if missing or incompatible |

## Full Account Backup, Sharding, and Restore

Use `ov backup` / `ov restore` for full accounts (use `--max-part-size` above `pack.max_single_file_bytes`, default 256MB; download rate defaults to `20` MB/s, pass `--max-download-mbps 0` for unlimited):

```bash
ov backup ./backups/acme --max-part-size 256MB --max-download-mbps 20
ov restore ./backups/acme --on-conflict overwrite
```

Both ordinary `backup` and each account bundle in `backup --full` include MCP registrations and all mount records, including orphaned records. All registries are combined in `_ovpack/mcps.json`: `agent` holds the shared registry and `user/{user_id}` holds each private registry, preserving the complete document including `version` and `servers`. Accounts without registry files produce `{}`. Mounts are stored at `_ovpack/live_context_nodes.jsonl`. The manifest's `backup_files` list records paths, sizes, and SHA-256 hashes. Bundles store these files only in the first part and count their bytes against its size budget; exceeding that budget fails.

Full dumps use `full-dump.json` v3 for account identities, settings, and the file inventory. Older full dumps, inline mount metadata, and the previous separate-registry-file format are rejected; generate new backups. Full restore validates every account's metadata, including registry owners against its saved users, before modifying any account. Historical mount records under deleted users' paths are preserved by both backup and restore without recreating those users or their private registries. Full restore preserves private registries belonging to target-only users; ordinary restore replaces the complete registry set.

`restore` preserves `user_id`, `created_at`, `input_revision`, arguments, and Privacy references without contacting MCP servers or rebuilding records against target tools. Tool files and persisted Privacy credentials travel with business files. External credential services and remote MCP servers are not backed up. Existing missing tools, missing nodes, or `REVIEW` states are not automatically repaired.

Restoring to an API-key server: Root keys cannot call tenant pack endpoints directly. Create a single-user target account with the same admin `user_id` as the source, then run `ov restore --on-conflict overwrite` with its admin key. Accounts and API keys are not recreated.

Quiesce all writes, including MCP registration, mounting, and Privacy updates. Restore completes business files first, replaces the registry file set, then replaces mount records in a SQLite transaction. An empty JSONL clears old records. Legacy ordinary backups without `backup_files` retain file-only behavior and do not clear registries or mounts. Files, registries, and SQLite do not share a global transaction; keep writes paused and retry the same archive with `overwrite` after a failure.

## Conflict Policies and Verification

| `--on-conflict` | `ov import` | `ov restore` |
| --- | --- | --- |
| `fail` (default) | Returns `409 CONFLICT` if target root exists | Rejects existing scope roots, nonempty registries, or mount records |
| `overwrite` | Replaces existing root and rebuilds index | Replaces files and metadata and **deletes target-only paths inside declared scopes** |
| `skip` | Skips entire root (no per-file merge) | Skips the entire restore on conflict |

- **Pre-write verification**: verify manifest v3, path safety, per-file SHA-256 hashes, internal backup files, registry structure and owners, JSONL records, and vector compatibility before modifying the target. Duplicate node URIs fail validation.
- **No automatic rollback**: back up important data before overwriting. Interrupted `overwrite` runs can be resumed by re-running with `--on-conflict overwrite`; tasks retain `target_may_be_partial: true` until background indexing finishes.
- **Portable scalars**: `type`, `context_type`, `level`, `name`, `description`, `tags`, and `abstract` are preserved; runtime IDs, timestamps, and ownership regenerate on the target.

## Common Errors

| Error | Resolution |
| --- | --- |
| `Missing ovpack manifest` / `Unsupported ovpack format_version` | Re-export as OVPack v3 from a compatible environment |
| `sha256 does not match manifest` | Archive is corrupted or tampered; discard and re-export |
| `source scope does not match target scope` | Import into a parent in the same scope (or `viking://` for top-level roots) |
| `Backup ovpack packages must be restored` | Use `ov restore` instead of `ov import` |
| `incomplete OpenViking vector index snapshot` | Run `ov system consistency <uri>` and repair missing records |
| `dense vector snapshot is incompatible` | Use `--vector-mode recompute` or match embedding configs |

## Related Documentation

- [Backup & Restore Runbook](../operate/storage/backup-and-restore.md) · [OVPack and Assets API](../reference/api/ovpack.md)
- [Snapshots and Versioning](snapshots.md) · [Authentication Setup](../operate/security/authentication.md)
