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
| `ov backup` / `ov restore` | `ROOT` or `ADMIN` of a single-admin account only | Combined `resources`, all `user/{id}` (incl. sessions), and `agent` |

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

Restoring to an API-key server: Root keys cannot call tenant pack endpoints directly. Create a fresh target account + operator admin via Root, confirm only initial empty scope directories exist, and run `ov restore --on-conflict overwrite` with the admin key; afterward register remaining users with the same `user_id` values (new API keys are issued).

## Conflict Policies and Verification

| `--on-conflict` | `ov import` | `ov restore` |
| --- | --- | --- |
| `fail` (default) | Returns `409 CONFLICT` if target root exists | Rejects if scope root exists |
| `overwrite` | Replaces existing root and rebuilds index | Replaces matching paths and **deletes target-only paths inside declared scopes** |
| `skip` | Skips entire root (no per-file merge) | Skips restore if scope exists |

- **Pre-write verification**: single and multi-part imports verify manifest v3, path safety, per-file SHA-256 hashes, and vector compatibility before modifying the target.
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
