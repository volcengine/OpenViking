# Snapshots (Multi-Version Management) Guide

Snapshots save immutable versions of a selected file tree. Use `commit` to save a version, `log` to browse history, `show` to read an older file, and `restore` to recover saved content. Powered by [gitoxide](https://github.com/Byron/gitoxide) embedded in Rust RAGFS, OpenViking maintains one logical Git repository per `account_id` transparently—never run external `git` commands against it.

- Snapshots version the file tree only; ACLs and vector indexes are not versioned, and uncommitted or excluded files are not saved.
- `client.snapshot.commit()` saves file versions, whereas a session's `commit()` archives conversation and processes memory (some memory workflows call snapshot after updating experiences, which does not make snapshots automatic for every write).
- `restore` compares `source_commit` with `HEAD` and writes diffs to the workspace, which can overwrite uncommitted changes; always preview with `dry_run` first.

> For complete HTTP endpoints, parameters, ACL rules, and response schemas, see [Snapshots API](../api/11-snapshot.md).

## Commit scope and concurrency

`USER` and `ADMIN` callers must pass `paths` for `commit` and `log`, `project_dir` for `restore`, and a file `path` for `show`; only local `ROOT` mode may omit these scope parameters.

| `commit(paths=...)` input | Meaning |
| --- | --- |
| Existing file URI | Process that file |
| Existing directory URI | Recursively process current files and record deletions of previously snapshotted files in that subtree |
| Missing URI | Record deletion of that path and its subtree from the previous snapshot; no-op if neither existed there |
| `[]` | Explicit empty scope; no changes |
| `None` / omitted | Entire account tree (`ROOT` only) |

A partial commit starts from the branch's prior snapshot and preserves versions outside the requested scope. After deleting a file or directory, include the deleted URI or a covering parent in the next commit (dropping it omits the deletion). A trailing `/` does not declare a file or directory type, and there is no per-target type parameter.

For non-`ROOT` explicit-path commits, locks are selected from current target state before scope authorization and snapshot creation:

| Target state | Filesystem PathLock | Logical-path PathLock (Redis / SQLite / PostgreSQL / memory) |
| --- | --- | --- |
| Existing file | Exact | Exact |
| Existing directory | Tree | Tree |
| Missing path | Skip locking this target | Tree |

Filesystem skips missing targets to avoid creating business directories or parent chains just to store a lock token; the target still participates in deletion processing, though a concurrent recreation may be missed or read mid-write until a later commit. Logical-path providers query runtime handle mode via the native binding and take `Tree` locks without creating business directories (`memory` coordinates only within one client). While a lease holds, conflicting acquisitions on the same lock authority fail, though paths may still change between initial state check and lock acquisition. `ROOT` bypasses this explicit-path locking flow.

Snapshots are not a globally atomic view of arbitrary concurrent I/O; finish writes in the target scope before committing. Locks coordinate only operations participating in the [PathLock protocol](../concepts/09-transaction.md) (see [Server Configuration](../configuration/01-server.md) for SQLite/PostgreSQL PathLock setup).

## Workflow and Recovery

### CLI

```bash
# 1. Commit the current directory state
ov snapshot commit -m "v1 initial import" --paths viking://resources/my_project -o json

# 2. Browse history (newest first)
ov snapshot log --paths viking://resources/my_project --limit 10 -o json

# 3. Read a file from a saved commit (stdout, or --out-file to save locally)
COMMIT_OID="<commit-oid-from-above>"
ov snapshot show "$COMMIT_OID" --path viking://resources/my_project/guide.md
ov snapshot show "$COMMIT_OID" --path viking://resources/my_project/guide.md --out-file ./guide.md

# 4. Preview changes before restoring, then apply
ov snapshot restore "$COMMIT_OID" viking://resources/my_project --dry-run -o json
ov snapshot restore "$COMMIT_OID" viking://resources/my_project -m "restore to v1" -o json
```

### Python SDK

```python
from uuid import uuid4
from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()
root = f"viking://resources/snapshot-demo-{uuid4().hex[:8]}"

client.write(uri=f"{root}/guide.md", content="# Guide\n\nv1\n", mode="create")
print(client.wait_processed())
v1 = client.snapshot.commit(message="v1 initial import", paths=[root])
if not v1.get("commit_oid"):
    raise RuntimeError(f"No snapshot created: {v1}")

client.write(uri=f"{root}/guide.md", content="# Guide\n\nv2\n", mode="replace")
print(client.wait_processed())
client.snapshot.commit(message="v2 update", paths=[root])

for c in client.snapshot.log(limit=10, paths=[root]):
    print(c["oid"][:8], c["message"])

print(client.snapshot.show(v1["commit_oid"], path=f"{root}/guide.md"))
print(client.snapshot.restore(project_dir=root, source_commit=v1["commit_oid"], dry_run=True))
client.close()
```

Check `wait_processed()` for errors (queue completion alone does not prove index consistency), then rerun `restore(..., dry_run=False)` after reviewing the preview. For HTTP endpoints (`POST /api/v1/snapshot/commit`, `GET /log`, `GET /show`, `GET /diff`, `GET /diff-paths`, `POST /restore`), see [Snapshots API](../api/11-snapshot.md).

### Forward-Commit Restore Semantics

`restore` uses **forward-commit** semantics: it reads `source_commit`, applies diffs inside `project_dir` (leaving files outside untouched), and creates a **new commit on top of current `HEAD`** (parent is the prior `HEAD`, not `source_commit`).

- If `source_commit` and `HEAD` match within `project_dir`, `restore` returns `result: "noop"` without creating a commit even if working files differ.
- When files are written or deleted, the response includes a `task_id` you can poll via `GET /api/v1/tasks/{task_id}` to track the asynchronous vector index rebuild (see [Observability](05-observability.md) and [API Overview](../api/01-overview.md)).

## Excluding Files with `.ovgitignore`

`.ovgitignore` at the account root excludes matching files from `commit`, composing with built-in system pruning (`_system`, `tasks`, vector-index derived files).

- `.ovgitignore` itself is never ignored by its own rules (so rule changes remain auditable and restorable) and never enters vector indexing/retrieval.
- Rules affect **only `commit`**; `restore`, `show`, and `log` treat commit contents as authoritative. If a previously tracked file matches a new rule, the next `commit` removes it from the new snapshot without deleting the workspace file.
- **Syntax**: UTF-8 glob subset over account-relative `/`-separated paths (e.g. `*.log`, `build/`, `/cache/**`); blank lines, `#` comments, and trimmed whitespace are supported. `!` negation and Git backslash escaping are **unsupported** (`commit` fails with `invalid operation`). Maximum size is 64 KiB (validated up front on write).

```bash
ov snapshot ignore-set --content "*.log" -o json   # or --file ./my-rules
ov snapshot ignore-get -o json
ov snapshot ignore-delete -o json
```

In Python, use `client.snapshot.set_gitignore(content=...)`, `get_gitignore()`, and `delete_gitignore()`; `commit()` reports skipped candidates in `ignored`. HTTP routes (`GET`/`PUT`/`DELETE /api/v1/snapshot/ignore`) are documented in [Snapshots API](../api/11-snapshot.md).

## Storage Backends, GC, and Path-Filtered Log Index

Snapshots are enabled by default (`git.enabled: true`). `git.backend` (`local` or `s3`) **inherits `storage.agfs.backend`** when omitted (`memory` maps to `local`). Restart the OpenViking service after editing `git` configuration (reinitializing an HTTP SDK client does not reload server config).

> Ready-to-use templates: [ov.conf.git-local.example](https://github.com/volcengine/OpenViking/blob/main/examples/snapshot/ov.conf.git-local.example) and [ov.conf.git-s3-tos.example](https://github.com/volcengine/OpenViking/blob/main/examples/snapshot/ov.conf.git-s3-tos.example).

### Local Backend and `.ovgit` Layout

Recommended for single-node deployments. Leave `git.local.base_dir` empty so objects and refs live under `{storage.workspace}/.ovgit/{account_id}/`:

```json
{
  "storage": { "workspace": "./data" },
  "git": {
    "enabled": true,
    "backend": "local",
    "default_branch": "main",
    "local": { "base_dir": "" },
    "snapshot": {
      "log": {
        "provider": "sqlite",
        "sqlite": { "path": "/data/openviking/_system/snapshot/log/snapshot_log.db" }
      }
    }
  }
}
```

```text
data/                      # storage.workspace
├── viking/                # user-visible resource tree (viking://)
└── .ovgit/                # internal snapshot store (hidden from viking://)
    └── {account_id}/
        ├── objects/       # Git objects (commit/tree/blob)
        ├── refs/heads/main
        └── HEAD           # "ref: refs/heads/main"
```

`.ovgit` is internal and hidden from `viking://`; do not run external `git` against it. For physical backups or migration, pause writes and copy the workspace and `.ovgit` at the same checkpoint—[OVPack](09-ovpack.md) exports current content, not snapshot history.

### S3 Backend and CAS

Stores Git objects and refs under `{prefix}/{account}/...` in S3-compatible object storage (Volcengine TOS, MinIO, AWS S3); no local `.ovgit` is created. When `git.backend` is `s3`, `git.s3` is required with non-empty `bucket` and `region`; `bucket`, `region`, `endpoint`, `access_key`, and `secret_key` **inherit `storage.agfs.s3.*`** when omitted (empty credentials fall back to the SDK default credentials chain).

```json
{
  "storage": {
    "workspace": "./data"
  },
  "git": {
    "enabled": true,
    "backend": "s3",
    "default_branch": "main",
    "author_name": "viking-bot",
    "author_email": "bot@viking.local",
    "s3": {
      "bucket": "your-tos-bucket",
      "region": "cn-beijing",
      "endpoint": "https://tos-s3-cn-beijing.volces.com",
      "access_key": "<your-volcengine-ak>",
      "secret_key": "<your-volcengine-sk>",
      "prefix": ".ovgit",
      "use_path_style": false,
      "cas_mode": "native"
    },
    "snapshot": {
      "log": {
        "provider": "postgres",
        "postgres": {
          "dsn_env": "OPENVIKING_SNAPSHOT_LOG_POSTGRES_DSN",
          "max_connections": 16,
          "connect_timeout_ms": 3000,
          "operation_timeout_ms": 3000
        }
      }
    }
  }
}
```

| Field | Default | Description |
| --- | --- | --- |
| `git.enabled` / `git.backend` | `true` / inherits `storage.agfs.backend` | Enable snapshots; `local` or `s3` (`memory` → `local`) |
| `git.default_branch` / `author_name` / `author_email` | `main` / `viking-bot` / `bot@viking.local` | Default branch and commit author metadata |
| `git.local.base_dir` | `""` (`{storage.workspace}/.ovgit`) | Local Git store directory |
| `git.s3.bucket` / `region` / `endpoint` | Inherit `storage.agfs.s3.*` (`region`: `us-east-1`, `endpoint`: `""`) | Bucket and region required for S3; empty endpoint uses AWS S3 |
| `git.s3.prefix` / `use_path_style` / `cas_mode` | `.ovgit` / `true` / `native` | Key prefix; `true` for path-style (MinIO), `false` for virtual-host (TOS); `native` uses S3 conditional writes (`If-Match`) |
| `git.snapshot.gc.enabled` / `grace_seconds` / `scheduler` | `true` / `3600` (min `600`) / `local` | Background object reclamation after snapshot deletion; `local` or `expiry` |
| `git.snapshot.log.provider` | `sqlite` | Path history index: `sqlite`, `mysql`, `postgres`, or `none` |
| `git.snapshot.log.sqlite.path` | `{storage.workspace}/_system/snapshot/log/snapshot_log.db` | Optional absolute SQLite DB path |
| `git.snapshot.log.{mysql,postgres}.*` | `max_connections: 16`, `connect_timeout_ms: 3000` | `dsn_env` (`OPENVIKING_SNAPSHOT_LOG_DSN` / `OPENVIKING_SNAPSHOT_LOG_POSTGRES_DSN`); PG adds `operation_timeout_ms: 3000` |

### Garbage Collection (`git.snapshot.gc`)

- Per-account GC scans are spaced at least 1 hour from the previous scan's completion.
- On S3, physical GC requires an **unversioned bucket** verified via `GetBucketVersioning` at startup (if the check fails, inspect the warning, restore access, and restart). Writers refresh reused objects older than 300 seconds so peers using the minimum grace period collect safely during rollouts—on a versioned S3 bucket, this creates extra object versions even when local GC is disabled.
- For multi-instance deployments sharing an object store, use `scheduler: "expiry"` with identical `grace_seconds`, synchronized clocks, the same expiry namespace and shared cache, and running expiry publisher + queue worker. **Upgrade all expiry publishers and queue workers before enabling `"expiry"`** (older publishers discard unrecognized item types).

### Path-Filtered Log Index (`git.snapshot.log`)

Accelerates `snapshot/log?paths=...` without changing commits, stored files, or API responses:

| Provider | Best For | Notes |
| --- | --- | --- |
| `sqlite` | Single-node (default) | Stored at `{storage.workspace}/_system/snapshot/log/snapshot_log.db`; override with absolute `sqlite.path` |
| `mysql` | Multi-instance | Provision schema first; DSN read from `git.snapshot.log.mysql.dsn_env` |
| `postgres` | Multi-instance (PG 14+) | Provision schema first; DSN read from `git.snapshot.log.postgres.dsn_env` |
| `none` | Disabled | Keeps original Git history scan (capped at 1,000 candidate commits) |

- **MySQL**: Run provisioning SQL with a migration account before starting instances (on upgrade from single-table `snapshot_log` with `service_name`, it adds `snapshot_commit`, `snapshot_log_generation`, and `idx_snapshot_log_commit`), grant runtime DML, and export `OPENVIKING_SNAPSHOT_LOG_DSN`:

```bash
mysql -h HOST -u MIGRATION_USER -p openviking < openviking/service/sql/snapshot_log_mysql_init.sql
export OPENVIKING_SNAPSHOT_LOG_DSN='mysql://user:password@host:3306/openviking'
```

```sql
GRANT SELECT, INSERT, UPDATE, DELETE ON openviking.snapshot_log TO 'runtime_user'@'app_host';
GRANT SELECT, INSERT, UPDATE, DELETE ON openviking.snapshot_commit TO 'runtime_user'@'app_host';
GRANT SELECT, INSERT, UPDATE ON openviking.snapshot_log_generation TO 'runtime_user'@'app_host';
```

- **PostgreSQL (14+)**: Provision once with an admin/migration role, grant runtime DML plus `USAGE` on `snapshot_log`'s identity sequence and `SELECT, INSERT, UPDATE` on `snapshot_log_generation`, and export `OPENVIKING_SNAPSHOT_LOG_POSTGRES_DSN` (for a custom schema, add URL-encoded `options=-c search_path=your_schema`). No PG extension or Python extra is required (built into the Rust binding; standalone Rust uses `ragfs/postgres`):

```bash
psql "$OV_POSTGRES_ADMIN_DSN" -v ON_ERROR_STOP=1 -f openviking/service/sql/snapshot_log_postgres_init.sql
export OPENVIKING_SNAPSHOT_LOG_POSTGRES_DSN='postgresql://user:password@host:5432/openviking?sslmode=verify-full&sslrootcert=/etc/ssl/pg-ca.pem'
```

- **Runtime & multi-deployment rules**: Rows, indexes, and append locks are scoped by top-level `service_name` (1–64 ASCII letters/digits/`.`/`_`/`-`; `account` ≤ 64 bytes; use the same name across replicas and distinct names for separate deployments sharing a DB). Startup verifies tables and never creates/migrates MySQL or PostgreSQL schemas—if unreachable or incomplete, the instance disables the index and falls back to scanning up to **1,000 candidate commits** (restart after restoring DB access). Switching providers does not copy existing indexes (path queries trigger background backfill). PostgreSQL enforces `operation_timeout_ms` via `statement_timeout` and `lock_timeout` (append timeouts roll back and queue backfill), serializes per-branch appends with transaction advisory locks (atomic when latest commit matches parent), and indexes branches up to 128 bytes and paths up to 2,048 bytes.

## Related Documentation

- [Snapshots API](../api/11-snapshot.md) — full HTTP, SDK, and CLI reference
- [Server Configuration](../configuration/01-server.md) — complete `ov.conf` and PathLock reference
- [Multi-Write Storage Guide](13-multi-write-storage.md) — multi-backend resource replication
- [OVPack Import and Export](09-ovpack.md) — logical export/import of current content
- [Transactions & PathLock](../concepts/09-transaction.md) — PathLock protocol and concurrency model
