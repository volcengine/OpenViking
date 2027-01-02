---
description: Configure V2 multi-write backup storage, RAGFS query caching and distributed PathLock (Redis/Dynamic/PostgreSQL), and PostgreSQL QueueFS for shared competing consumers.
---

# Storage, Cache, and Queue

OpenViking runs on local embedded storage and SQLite QueueFS by default. Enable the optional subsystems below when you need asynchronous primary-to-backup file replication, query-result caching, distributed PathLock, or shared competing-consumer queues.

---

## V2 Multi-Write Storage

V2 multi-write designates one primary backend as the sole source of truth and asynchronously replicates mutations to one or more backup backends.

### Read, Write, and Consistency Semantics

- **Primary only for reads:** All direct reads hit the primary; backups never serve application reads.
- **Immediate primary return:** Primary writes return without waiting for metadata persistence or backup application. Replication is eventually consistent—a process crash between primary success and event persistence can lose one replication event, requiring a backup rebuild from primary.
- **Partitioned metadata on primary:** Multi-write metadata lives exclusively on the primary in fixed account partitions (`initial_partitions`, default `16`). Existing accounts keep their persisted partition count across config changes; partition expansion/shrinking is not supported.
- **No sync/retry API or CLI:** Monitor queue depth, worker failures, backup lag, and protocol status via Prometheus metrics (see [Monitoring & Diagnostics](../observability/monitoring.md)).

### Configuration

```json
{
  "storage": {
    "workspace": "./data",
    "agfs": {
      "backend": "local",
      "backups": {
        "initial_partitions": 16,
        "checkpoint_interval_secs": 86400,
        "reconcile_existing_data": false,
        "provider": "filesystem",
        "items": [
          {
            "name": "local-backup",
            "backend": "local",
            "params": {
              "workspace": "./data/backup"
            }
          }
        ]
      }
    }
  }
}
```

| Field (`backups.*`) | Default | Meaning |
| --- | --- | --- |
| `initial_partitions` | `16` | Metadata partitions created when an account initializes |
| `checkpoint_interval_secs` | `86400` | Checkpoint discovery interval (minimum `60`) |
| `reconcile_existing_data` | `false` | Scan existing primary files into V2 metadata on first enable |
| `provider` | `"filesystem"` | Metadata segment provider: `"filesystem"` or `"cache"` |
| `instance` | `"default"` | Named `cache.instances.<name>` used when `provider` is `"cache"` |

Each `items[]` entry requires a unique `name` (cannot be `"primary"`), `backend`, backend `params`, and optional per-backup `encryption` (see [Encryption & Public Access](../security/encryption-and-proxy.md)). Legacy V1 sync/ack/retry/exclude/redirect keys are warned and ignored.

### Enabling, Modifying Backups, and Rollback

- **First enable:** When `.multiwrite.json` is absent, startup initializes `V2/migrating`, starts foreground event submission, optionally scans existing primary files if `reconcile_existing_data: true`, and transitions to `stable`. Extra stale files on backups are not deleted. Always take a complete backup before enabling or rolling back binaries.
- **Adding, removing, or renaming backups:** Changing configured backup names relative to persisted `backend_states` resets V2 metadata and runs a full primary scan during startup. Perform this inside a maintenance window with application writes paused—full import does not replay historical deletes/moves and temporarily raises storage IOPS.

---

## RAGFS Query Cache, CacheRuntime, and PathLock

`CachedFileSystem` is an optional acceleration layer for read-only query results (`stat`, `read_dir`, `tree_directory`, `glob_directory`, and `grep`). The underlying storage backend remains authoritative.

> **Single-writer assumption for CacheFS:** Only one OpenViking/RAGFS process may write to a given cache namespace, and external systems must not mutate backend storage behind RAGFS's back. Distributed PathLock coordinates locks across processes but does **not** relax CacheFS's single-writer requirement.

### Shared CacheRuntime Architecture

```text
OpenViking -> RAGFS / MountableFS
  |-> CachedFileSystem --------\
  |-> QueueFS (backend="cache") +-> CacheRuntime -> RedisProvider (built-in)
  `-> RedisPathLockProvider ---/                `-> DynamicProvider (C ABI .so)
  `-> Backend FileSystem
```

`CacheRuntime` is configured under top-level `cache.instances` (must include `default`), and `service_name` (default `"openviking-server"`) supplies the Redis key namespace. Use distinct `service_name` values for independent deployments.

### Configuration Example

```json
{
  "service_name": "openviking-server",
  "cache": {
    "instances": {
      "default": {
        "provider": "redis",
        "params": {
          "mode": "standalone",
          "endpoints": ["redis://127.0.0.1:6379"],
          "pool_size": 32,
          "connect_timeout_ms": 10000,
          "command_timeout_ms": 5000,
          "default_ttl_seconds": 300
        }
      },
      "locks": {
        "provider": "redis",
        "params": {
          "endpoints": ["redis://127.0.0.1:6379"]
        }
      }
    }
  },
  "storage": {
    "workspace": "./data",
    "agfs": {
      "backend": "local",
      "cachefs": {
        "backend": "cache",
        "instance": "default",
        "shared_redis_ttl_seconds": 0
      },
      "pathlock": {
        "provider": "cache",
        "instance": "locks",
        "lock_expire_secs": 30.0
      }
    }
  }
}
```

### Key Options and Breaking Migrations

- **Redis params (`cache.instances.<name>.params`):** `mode` (`"standalone"`), `endpoints` (`redis://` or `rediss://` for TLS), `username`, `password_env`, `pool_size` (`32`), `connect_timeout_ms` (`10000`), `command_timeout_ms` (`5000`; **must be `> 0`**, explicit `0` is now rejected across Server, RAGFS, and Gateway), `default_ttl_seconds` (`300`; `0` = no TTL), `tls_insecure_skip_verify` (`false`). All Redis reads hit the primary node.
- **Shared Redis TTL (`storage.agfs.cachefs.shared_redis_ttl_seconds`):** When CacheFS shares Redis with QueueFS, cache-backed PathLock, or expiry scheduling, set this below `default_ttl_seconds` to cap cache retention (note Redis `maxmemory`/eviction still applies globally—use a dedicated Redis instance for hard isolation).
- **DynamicProvider (`provider: "dynamic"`):** Set `params.library` to an external `.so` exporting `openviking_cache_provider_v1` (contract in `crates/ragfs/include/openviking_cache_provider_v1.h`; used for YuanRong, Mooncake, or custom caches). Works with CacheFS and QueueFS; cache-backed PathLock requires built-in `redis`.
- **PathLock (`storage.agfs.pathlock`):** Supports `provider`: `"filesystem"` (default), `"memory"`, `"sqlite"`, `"postgres"` (set `postgres_dsn_env`, no Redis required—see [Server Configuration](../../reference/config/server.md)), or `"cache"` (Redis). Scoped Redis HASH keys use `{service_name}:ov:pathlock:{global|scope:_system|scope:account:{account}}:tokens`. PostgreSQL PathLock likewise partitions namespaces by `service_name` + path scope and uses path-hierarchical advisory locks (Exact shares ancestors and exclusively locks its own path; Tree exclusively locks its subtree node, blocking only overlapping paths), with single-statement PL/pgSQL hot-path functions over a connection pool; upgrade to the scoped/path-hierarchical protocol requires stopping writers, and initialization backfills legacy namespace rows. Never mix legacy single-HASH and scoped-key Redis binaries—stop old writers and wait at least `2 * lock_expire_secs`.

| Removed legacy setting | Canonical replacement |
| --- | --- |
| `storage.agfs.cache` | Top-level `cache.instances` + `storage.agfs.cachefs.backend: "cache"` |
| `storage.agfs.queuefs.backend: "redis"` & `queuefs.redis` | `storage.agfs.queuefs.backend: "cache"` + top-level `cache` |
| Redis `mode: "singleton"` | `mode: "standalone"` |
| `tls_enabled: true` | `rediss://` endpoint URL |
| `read_from_replica` / `command_timeout_ms: 0` | Removed / rejected; use positive `command_timeout_ms` |

### Invalidation, Coalescing, and Fail-Open Behavior

Query results live in HASH buckets (`{<service_name>}:ov:cache:v1:<path_key>:<op>`) tracked by a ZSET index (`{<service_name>}:ov:cacheidx:v1`) with `__epoch` version tokens and full request-envelope validation. Writes atomically `UNLINK` affected exact, parent, ancestor, and descendant (`ZSCAN`) buckets so concurrent reads cannot write back stale entries. Simultaneous misses within one process coalesce via an inflight table. Internal PathLock files (`.path.ovlock`, `.exact.ovlock.*`) bypass CacheFS. Cache `get`/`put`/`delete` errors always fail open to the authoritative backend.

---

## VikingFS Content Body Cache

`storage.agfs.content_cache` is an opt-in, process-local LRU+TTL cache for complete text bodies read through `VikingFS.read_file`. It runs only after URI resolution and ACL/namespace checks, so authorization and account results are never cached. Reads with `with_meta=True` or `max_bytes` always bypass it, and writes, deletes, copies, moves, snapshots, account cleanup, and direct AGFS mutations invalidate affected entries.

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `false` | Enable the text-body cache for each `VikingFS` instance |
| `ttl_seconds` | `600` | Cache entry lifetime in seconds (finite positive float) |
| `max_entries` | `4096` | Maximum number of cached entries per instance |
| `max_entry_bytes` | `262144` | Maximum UTF-8 body size eligible for caching |

> **Single-process / single-writer only:** The cache lives in the current Python process and is never synchronized across processes or replicas. Enable it only for single-process, single-writer deployments without external writes that bypass OpenViking. Keep it disabled for multi-replica deployments or when writes must be immediately consistent everywhere.

---

## PostgreSQL QueueFS

PostgreSQL QueueFS persists queues, messages, and consumer leases in PostgreSQL so multiple server/worker instances sharing a writable primary and `service_name` can compete to consume the same queue.

### Provision and Configure

1. Run the v1 schema once with an admin/migration role (runtime only executes DML; never creates or migrates tables):
   ```bash
   psql "$OV_QUEUE_PG_DSN" -v ON_ERROR_STOP=1 \
     -f crates/ragfs/src/plugins/queuefs/postgres_schema.sql
   ```
2. Grant minimal DML privileges to the runtime role:
   ```sql
   GRANT USAGE ON SCHEMA public TO queue_runtime;
   GRANT SELECT ON public.ov_queuefs_schema TO queue_runtime;
   GRANT SELECT, INSERT, UPDATE, DELETE
     ON public.ov_queuefs_queues, public.ov_queuefs_workers, public.ov_queuefs_messages
     TO queue_runtime;
   GRANT USAGE ON SEQUENCE public.ov_queuefs_messages_sequence_seq TO queue_runtime;
   ```
3. Export `OV_QUEUE_PG_DSN` on every server/worker and configure `ov.conf` (use `mode: "shared"` for competing consumers; switching from SQLite does not migrate queued local messages):

```json
{
  "service_name": "production",
  "storage": {
    "agfs": {
      "queuefs": {
        "mode": "shared",
        "backend": "postgres",
        "postgres_dsn_env": "OV_QUEUE_PG_DSN",
        "postgres_lease_seconds": 60
      }
    }
  }
}
```

### Delivery, Leases, and Maintenance

- **Durability & claiming:** Enqueue commits with `synchronous_commit=on` (require PostgreSQL `fsync`). Dequeue uses queue-scoped advisory locks + `FOR UPDATE SKIP LOCKED`, preserving `serial_key` ordering and `group_key` single-consumer ownership.
- **At-least-once delivery & heartbeats:** Each instance opens two connections (5s connect/statement timeout, 1s lock timeout) and renews its lease every `floor(postgres_lease_seconds / 3)` seconds, allowing tasks longer than the lease duration. ACK and retry require the claiming instance's live lease and ownership. Because delivery is at-least-once, design consumers to be idempotent on message IDs.
- **Recovery & cleanup:** Every `dequeue` recovers processing messages whose owner is missing or expired (live peers are never reset by startup or other servers; expired instances cannot revive and must restart). Periodically prune expired crashed worker rows if needed:
  ```sql
  DELETE FROM public.ov_queuefs_workers WHERE lease_expires_at <= clock_timestamp();
  ```
- **Security & multi-instance boundary:** `service_name` (1–256 UTF-8 bytes) is a cooperative logical namespace on standard logged tables without RLS; use separate databases/credentials for hostile tenant isolation. Verify contracts against a disposable PostgreSQL instance via `PG_BIN=/path/to/pg/bin python3 scripts/test_postgres_queuefs.py`.

## Related Documentation

- [Vector Backends](vector-backends.md) and [Backup & Restore](backup-and-restore.md)
- [Self-Hosted Deployment](../deployment/self-hosted.md)
- [Server Configuration Reference](../../reference/config/server.md)
- [Monitoring & Diagnostics](../observability/monitoring.md)
