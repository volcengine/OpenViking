---
description: Save immutable file-tree snapshots, inspect history and diffs, restore earlier versions safely with forward commits, configure .ovgitignore rules, and set up S3 or SQL log indexes.
---

# Snapshots and Version Management

Snapshots capture immutable versions of a selected file tree. Multi-version management is enabled by default (`git.enabled: true`) and powered by [gitoxide](https://github.com/Byron/gitoxide) embedded in Rust RAGFS, maintaining one logical Git repository per `account_id` transparently — never run external `git` commands against it.

Snapshots version files only. They do **not** save uncommitted edits, excluded files, ACLs, or historical vector indexes (`restore` rebuilds vectors asynchronously when needed). Unlike `session commit` (which archives conversations and extracts memories), `snapshot commit` explicitly checkpoints file trees.

For full HTTP, SDK, and CLI parameter schemas, see [Snapshots, OVPack, and Assets API](../reference/api/snapshots.md).

## Quick Walkthrough: Commit, Diff, Preview, and Restore

Use an isolated directory to verify the full **commit → modify → diff → dry-run → restore → reindex** loop (connect first via [CLI Setup](../getting-started/cli.md)):

```bash
# 1. Write v1 and commit
ov mkdir viking://resources/onboarding-versions-v1
ov write viking://resources/onboarding-versions-v1/plan.md \
  --mode create --content "Feedback is exported every Friday." --wait
ov snapshot commit -m "onboarding v1" --paths viking://resources/onboarding-versions-v1 -o json
# Record commit_oid as <v1>

# 2. Modify and commit v2
ov write viking://resources/onboarding-versions-v1/plan.md \
  --content "Feedback is exported every Monday." --wait
ov snapshot commit -m "onboarding v2" --paths viking://resources/onboarding-versions-v1 -o json
# Record commit_oid as <v2>

# 3. Inspect historical file content and diff
ov snapshot show <v1> --path viking://resources/onboarding-versions-v1/plan.md
ov snapshot diff viking://resources/onboarding-versions-v1/plan.md --from <v1> --to <v2>

# 4. Always preview restore before modifying the workspace
ov snapshot restore <v1> viking://resources/onboarding-versions-v1 --dry-run -o json

# 5. Apply restore, verify file content, and inspect history
ov snapshot restore <v1> viking://resources/onboarding-versions-v1 -m "restore onboarding v1" -o json
ov read viking://resources/onboarding-versions-v1/plan.md
ov snapshot log --paths viking://resources/onboarding-versions-v1 -o json
```

If restore modifies or deletes indexed files, it returns a `task_id` for background semantic/vector rebuilding. Check completion before validating retrieval:

```bash
ov task status <task_id>
ov find "When is feedback exported?" --uri viking://resources/onboarding-versions-v1
```

In Python (`client.snapshot.*`):

```python
from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

root = "viking://resources/snapshot-demo"
client.write(uri=f"{root}/guide.md", content="# Guide\n\nv1\n", mode="create")
client.wait_processed()
v1 = client.snapshot.commit(message="v1 initial import", paths=[root])

client.write(uri=f"{root}/guide.md", content="# Guide\n\nv2\n", mode="replace")
client.wait_processed()
client.snapshot.commit(message="v2 update", paths=[root])

# Preview restore; re-run with dry_run=False after reviewing the plan
print(client.snapshot.restore(project_dir=root, source_commit=v1["commit_oid"], dry_run=True))
client.close()
```

## Core Semantics

### Commit scope and concurrency

`USER` and `ADMIN` callers must specify `paths` for `commit`/`log`, `project_dir` for `restore`, and a file `path` for `show`; only local `ROOT` may omit scope parameters.

| `commit(paths=...)` input | Behavior |
| --- | --- |
| Existing file URI | Snapshot that file |
| Existing directory URI | Recursively snapshot current files and record deletions of previously tracked files in that subtree |
| Missing URI | Record deletion of that path and its subtree from the prior snapshot (no-op if never tracked) |
| `[]` | Explicit empty scope; no changes |
| `None` / omitted | Entire account tree (`ROOT` only) |

A partial commit inherits the branch's previous snapshot outside the requested scope. To record a deletion, include the deleted URI or a covering parent directory in `paths` — omitting the URI leaves the old version in the snapshot.

For non-ROOT explicit-path commits, locking follows the runtime PathLock provider:
- **Existing file / directory**: acquires an `Exact` or `Tree` lock.
- **Missing path**: Filesystem PathLock skips locking (to avoid creating directories for lock files), while logical-path providers (Redis, SQLite, PostgreSQL, memory) acquire a `Tree` lock without creating business directories.
- Snapshots are not a globally atomic view of arbitrary concurrent I/O — finish writes in the target scope before committing. See [Reliability and Transactions](../concepts/reliability.md) and [Server Configuration](../reference/config/server.md).

### Forward-commit restore

`restore` uses **forward-commit** semantics: it reads `source_commit`, applies differences inside `project_dir`, and creates a **new commit on top of the current HEAD** (its parent is the prior HEAD, never `source_commit`).

- Files outside `project_dir` are untouched.
- If the source snapshot and HEAD trees already match inside `project_dir`, `restore` returns `result: "noop"` without writing a commit — even if uncommitted workspace edits differ.
- Restore uses current ACLs and may overwrite uncommitted workspace edits inside `project_dir`; inspect `--dry-run` first.

## Excluding Files with `.ovgitignore`

An account-root `.ovgitignore` file (UTF-8, max 64 KiB) excludes matching account-relative paths (e.g. `*.log`, `build/`, `/cache/**`) from `commit` snapshots, composing with built-in system pruning (`_system`, `tasks`, vector-index derived files).

Rules and limits:
- `.ovgitignore` itself is **never ignored** (so rule changes remain versioned) and never enters vector indexing.
- Rules apply **only during `commit`** — `restore`, `show`, and `log` treat historical commits as authoritative.
- Blank lines and `#` comments are ignored; `!` negation and Git backslash escaping are **unsupported** and cause `commit` to fail.
- Removing a previously tracked file via a new rule removes it from the next snapshot without touching the workspace file.

```bash
ov snapshot ignore-set --content "*.log" -o json
ov snapshot ignore-get -o json
ov snapshot ignore-delete -o json
```

In Python, use `client.snapshot.set_gitignore(content=...)`, `get_gitignore()`, and `delete_gitignore()`.

## Storage Backends, GC, and Path-Filtered Log Index

`git.backend` accepts `local` or `s3` and **inherits `storage.agfs.backend`** when omitted (`memory` maps to `local`). Restart the OpenViking service after editing `git` configuration.

### Local vs S3 object storage

- **Local backend**: When `git.local.base_dir` is empty, objects and refs are stored under `{storage.workspace}/.ovgit/{account_id}/`. `.ovgit` is internal and hidden from `viking://`. For physical backups, pause writes and copy the workspace and `.ovgit` together ([OVPack](ovpack.md) exports current files, not snapshot history).
- **S3 backend**: Stores objects under `{prefix}/{account}/...` (default `prefix: ".ovgit"`, `cas_mode: "native"` using S3 `If-Match`). `bucket`, `region`, `endpoint`, `access_key`, and `secret_key` inherit `storage.agfs.s3.*` when omitted (`bucket` and `region` are required). Use `use_path_style: false` for virtual-host endpoints like Volcengine TOS, and `true` for MinIO.

Ready-to-use templates: [ov.conf.git-local.example](https://github.com/volcengine/OpenViking/blob/main/examples/snapshot/ov.conf.git-local.example) and [ov.conf.git-s3-tos.example](https://github.com/volcengine/OpenViking/blob/main/examples/snapshot/ov.conf.git-s3-tos.example).

### Garbage collection (`git.snapshot.gc`)

- `git.snapshot.gc.enabled` defaults to `true` with `grace_seconds: 3600` (minimum `600`).
- On S3, physical GC requires an **unversioned bucket** verified via `GetBucketVersioning` at startup. Writers refresh reused objects older than 300 seconds (which would create new versions on a versioned bucket even if local GC is off).
- The server schedules physical reclamation through the shared [expiry store](../reference/config/server.md#shared-expiry-store). When several hosts share object storage, use the same Redis instance, namespace, shard count, and grace period, and synchronize their clocks. A read-only replica can keep Git enabled for reads while setting `git.snapshot.gc.enabled: false`; a writer must still schedule reclamation.

### Path-filtered log index (`git.snapshot.log`)

`git.snapshot.log` accelerates `snapshot/log?paths=...` without changing commits or API responses:

| Provider | Best for | Setup notes |
| --- | --- | --- |
| `sqlite` | Single-node (default) | Stored at `{storage.workspace}/_system/snapshot/log/snapshot_log.db` unless overridden with an absolute `sqlite.path` |
| `mysql` | Multi-instance | Provision schema with `openviking/service/sql/snapshot_log_mysql_init.sql`, grant DML on `snapshot_log`, `snapshot_commit`, and `snapshot_log_generation`, set `OPENVIKING_SNAPSHOT_LOG_DSN` |
| `postgres` | Multi-instance (PG 14+) | Provision schema with `openviking/service/sql/snapshot_log_postgres_init.sql`, grant DML + identity sequence `USAGE`, set `OPENVIKING_SNAPSHOT_LOG_POSTGRES_DSN` |
| `none` | Minimal / disabled | Falls back to Git history scan (capped at 1,000 candidate commits) |

Example PostgreSQL path-index configuration in `ov.conf`:

```json
{
  "git": {
    "enabled": true,
    "snapshot": {
      "log": {
        "provider": "postgres",
        "postgres": {
          "dsn_env": "OPENVIKING_SNAPSHOT_LOG_POSTGRES_DSN",
          "max_connections": 32,
          "connect_timeout_ms": 3000,
          "operation_timeout_ms": 3000
        }
      }
    }
  }
}
```

Multi-instance notes:
- Index rows and append locks are scoped by top-level `service_name` (1–64 ASCII letters/digits/`.`/`_`/`-`), allowing separate deployments to share a database safely.
- Runtime startup never creates or migrates MySQL/PostgreSQL tables. If the database is unreachable or missing tables at startup, that instance disables the index and falls back to scanning up to 1,000 candidate commits (restart after restoring DB access).
- PostgreSQL requires no extension or Python extra (handled by Rust binding), sets `statement_timeout`/`lock_timeout` from `operation_timeout_ms`, indexes branches up to 128 bytes and paths up to 2,048 bytes, and queues background backfill if an append times out.

## Related Documentation

- [Snapshots, OVPack, and Assets API](../reference/api/snapshots.md) — full HTTP, SDK, and CLI reference
- [Server Configuration](../reference/config/server.md) — `git`, PathLock, and storage backend fields
- [OVPack Import and Export](ovpack.md) — portable export/import of current context content
- [Storage and Cache](../operate/storage/storage-and-cache.md) — multi-write storage and S3 configuration
- [Reliability and Transactions](../concepts/reliability.md) — PathLock protocol and concurrency model
