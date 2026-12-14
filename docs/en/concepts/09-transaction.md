# Path Locks and Crash Recovery

OpenViking uses **path locks** and **persistent queue recovery** to protect the consistency of core write operations (`rm`, `mv`, `add_resource`, `session.commit`), coordinate concurrent writes, and resume queued session work after restarts. These primitives do **not** form an atomic transaction across VikingFS, VectorDB, and QueueManager.

## Design Philosophy and Principles

VikingFS is the source of truth and VectorDB is a derived index (rebuildable from retained source data, whereas lost source data requires backups). Therefore:

> **Better to miss a search result than to return a bad one.**

1. **Write-exclusive**: Different owners participating in the protocol cannot hold conflicting path locks simultaneously.
2. **On by default**: Protected writes acquire locks automatically; ordinary reads and low-level `mkdir` pass through without locking.
3. **Concurrency protection only**: Runtime leases do not provide cross-store undo, journaling, or atomic commit.
4. **Persistent task recovery**: The `SessionCommit` queue resumes session Phase 2; corresponding persistent queues recover derived resource processing.
5. **Locks and queues work together**: Business paths may enqueue while holding a lock and hand off the lease; retry and deduplication depend on each task protocol rather than universal enqueue idempotency.

## Architecture

<PathLockDiagram />

**Two core components**:

- **Path Lock System**: Rust RAGFS `PathLockManager` and its Provider own runtime locks; Python services acquire, reuse, hand off, and release leases via the binding (there is no public Python SDK `LockContext` class). Leases separate logical scope (`covered_paths`) from token locations (`lock_paths`): an **owned lease** controls refresh, release, and handoff, while a **borrowed lease** proves coverage without permission to release the outer lock. Release validates ownership, stale tokens are reclaimed on later acquisitions, and releasing a lock never undoes persisted changes.
- **Persistent `SessionCommit` Queue (`session_commit`)**: `session.commit` Phase 2 uses durable `SessionCommitMsg` entries rather than a standalone redo log. Phase 1 persists archive metadata and enqueues the message; after a restart, QueueManager resumes leftover jobs from the saved archive and state. Because memory extraction invokes LLMs, replaying Phase 2 does not guarantee identical generated text.

## Protected Write Flows and Consistency Boundaries

| Operation | Lock mode | Ordering and failure boundary |
| --- | --- | --- |
| `rm(uri)` | `tree` for directory; `exact` for file | **Delete VectorDB index first, then FS file.** Index failure leaves the source intact (safe to retry); FS failure leaves an unindexed file (safe to retry). `rm` also cleans orphan vectors when the target is missing. |
| `mv(old_uri, new_uri)` | Public `VikingFS.mv`: `tree` on both src & dst for dirs; `exact` on both for files (`src_is_dir`) | Copy to target → strip any lock files copied with a dir → update VectorDB URIs → delete source → release. On index-update failure, attempts target cleanup; updates or cleanup may be partial, so inspect before retrying. |
| Derived sidecars (`.abstract.md`, `.overview.md`) | `coalesce_version` + brief `exact` lock on sidecars | Concurrent writes to sibling docs or memory files (e.g., `preferences/theme.md`, `preferences/editor.md`) take separate `ExactPathLock`s without blocking each other or needing a long `TreeLock`. Background refreshes filter stale runs by `coalesce_version` per dirty key and acquire `ExactPathLock` briefly during sidecar writeback. |

### `add_resource` Planned Commit Flow

First-time add and incremental update share one planned commit path guarded by a lifecycle `TreeLock` on `final_uri`:

1. Acquire the resource lock on `final_uri` and build the **R/N/F/V snapshot** (R: normalized request intent; N: parsed artifact inventory; F: current formal resource tree; V: current vector records, skipped when `build_index=false`).
2. Compile a `ContextUpdatePlan`, apply content actions synchronously to `final_uri`, and clean up the parser artifact.
3. Enqueue direct index actions and, when needed, a `SemanticMsg` carrying `SemanticPlan`.
4. Hand off the resource lock to semantic processing (or release immediately if no semantic work is queued).

Formal content may briefly lead derived summaries and vectors; during processing, concurrent `rm` on the path fails with `ResourceBusyError`. Automatic naming (`_1`, `_2`) runs in `ResourceProcessor` (`exists()` check, then non-blocking `TreeLock` on a free candidate). On restart, persistent QueueFS retains `SemanticMsg`/`SemanticPlan` and semantic workers adopt or reacquire `covered_paths` (conflicts or unrecoverable handoffs can still fail the task — check task state).

### `session.commit()` Two-Phase Flow

Phase 1 holds an `EXACT` lock on the session root to establish the commit boundary, while unpredictable LLM calls run outside the lock in Phase 2:

1. **Phase 1 (locked)**: Read messages and policy, allocate archive number, split archived/retained messages → persist archive messages and metadata → enqueue `SessionCommitMsg` and create task → persist retained live messages, session metadata, and `phase1` ready marker → release lock and return `task_id` (or `skipped`).
2. **Phase 2 (background)**: Read archived messages and generate summaries → extract/update memories and schedule derived processing → write `memory_diff.json` and completion marker.

| Failure point | What to check |
| --- | --- |
| Before Phase 1 publishes | Preparation may be partial; inspect archive state and live messages instead of assuming directory existence means success. |
| Enqueued before `phase1` ready marker | Background worker validates Phase 1 state and attempts failure marking on error; task existence alone does not prove success. |
| During Phase 2 extraction/writes | Persistent queue resumes processing, though LLM retries may generate different wording. |
| After Phase 2 | Verify terminal task status, archive completion marker, and persisted memory changes. |

## Lock Hierarchy, Conflict Matrix, and Path Normalization

Exact (`E`) and Tree (`T`) define operation scope independently of target state (existing file, existing directory, or missing path). Business paths release or hand off leases in `finally`; conflicts raise busy/lock-acquisition errors.

| Requested \ Held (other owner, same scope) | `EXACT` same path | `TREE` same path | `EXACT` descendant | `TREE` ancestor |
| --- | --- | --- | --- | --- |
| **`EXACT` (E)** | Conflict | Conflict | — | Conflict |
| **`TREE` (T)** | Conflict | Conflict | Conflict | Conflict |

Key rules:

- `Exact(/docs)` does **not** conflict with `Exact(/docs/a.md)`, nor does `Tree(/docs/a.md)` expand to `Tree(/docs)` or conflict with sibling `Exact(/docs/b.md)`. Recursive deletion requires `Tree`.
- **Path normalization**: Lock paths must be absolute. `PathLockManager` rejects empty/relative paths, repeated `/`, `.` or `..` segments, and NUL with `InvalidRequest` before acquisition or coverage checks (a single trailing `/` is stripped except at `/`). Redis, SQLite, and PostgreSQL require normalized paths; Redis Lua batch acquisition validates every request before mutating tokens.
- **Protocol coverage (`PathLockWrappedFS`)**: `Exact` protects create, write, truncate, and non-recursive remove; `Tree` protects `remove_all`. File rename locks `Exact` on both paths; low-level directory rename locks `Tree` on source and `Exact` on destination (public `mv` locks `Tree` on both). `read`, `stat`, directory listing, and `mkdir` pass through. The OS does not block I/O that bypasses this protocol.

## Providers and Configuration

Full provider config examples, PostgreSQL DDL/permissions, and deployment limits live in [Server Configuration](../configuration/01-server.md#cache-and-storage). Path locks default to `storage.agfs.pathlock.provider = "filesystem"` with fixed runtime wait timeout `0.0` s (`storage.transaction` is a deprecated compatibility layer where `lock_timeout` and `redo_recovery_enabled` are ignored and `lock_expire` auto-maps only when `lock_expire_secs` is unset).

| `storage.agfs.pathlock` Parameter | Default | Notes |
| --- | --- | --- |
| `provider` | `"filesystem"` | `"filesystem"`, `"memory"`, `"sqlite"`, `"postgres"`, or `"cache"` |
| `instance` | `"default"` | Named Redis instance in `cache.instances` when `provider="cache"` (uses top-level `service_name` as namespace) |
| `sqlite_path` | `{workspace}/_system/pathlock/pathlock.db` | Single-host local disk only; never EFS/NFS/SMB or independent container-local DBs |
| `postgres_dsn_env` | `null` | Required for `postgres`; env var holding the shared writable primary DSN |
| `lock_expire_secs` | `30.0` | Seconds before an unrefreshed lock becomes stale (`>= 1.0`) |

> **Shared-EFS & QueueFS note**: For replicas sharing EFS across containers or hosts, use `provider="postgres"` or `provider="cache"` (Redis). Switching PathLock alone does **not** move QueueFS off its default SQLite backend — restart recovery requires a persisted QueueFS backend (SQLite, cache with durable provider, or PostgreSQL; `memory` loses queued work on exit).

### Filesystem Provider Protocol

For every target state (existing file, existing directory, or missing path `/docs/a`), the filesystem provider writes a parent sidecar `/docs/.exact.ovlock.a.<sha1_prefix>` (`<sha1_prefix>` hashes the full backend path):

```text
{owner_id}:{time_ns}:{lock_type}    # lock_type is E (Exact) or T (Tree)
```

Placing the token in the parent ensures recursive deletion of `/docs/a` never removes its lock before lease release. Conflict checks still dual-read legacy `<target>/.path.ovlock` tokens for upgrade compatibility, while new tokens are written only to the sidecar.

- **Acquisition loop** (200 ms poll; default timeout `0` raises `LockAcquisitionError`):
  1. Check target path and ancestor `TREE` locks (plus all descendants in `TREE` mode; a missing directory has no descendants), removing stale locks.
  2. Only when conflict-free, create any missing sidecar parent chain without creating the locked target itself (rollback and release clean tokens without removing created empty parents; see [Snapshot scope and concurrency](../guides/15-snapshot.md#commit-scope-and-concurrency) for snapshot policy).
  3. Write token, perform TOCTOU double-check (on conflict, later `(timestamp, handle_id)` backs off to prevent livelock), and verify token ownership.
- **Protocol cutover**: Old versions do not inspect new ancestor sidecars, so old and new filesystem-provider instances must not write concurrently. Stop writes, drain active leases/handoffs, stop all old instances, then start new instances (zero-downtime rolling upgrades require a two-stage dual-read/write-legacy bridge release first).

### Cache (Redis), PostgreSQL, SQLite, and Memory Providers

- **Cache (`cache` / Redis)**: Stores `{owner_id}:{time_ns}:{lock_type}` in Redis HASH fields (`field = logical_path`) via atomic Lua batch scripts, partitioned by scope using `{service_name}` as the Redis Cluster hash tag:
  ```text
  {service_name}:ov:pathlock:global:tokens
  {service_name}:ov:pathlock:scope:_system:tokens
  {service_name}:ov:pathlock:scope:account:{account}:tokens
  ```
  `Exact` reads target + ancestors via `HMGET`; `Tree` scans its scope HASH via `HGETALL`. `Tree` locks at `/` or `/local` (spanning multiple HASHes) and cross-scope batches return `InvalidRequest` (use `/local/<account>`, `/local/_system`, or a descendant; `Exact` at `/` and `/local` stays supported).
- **PostgreSQL (`postgres`)**: Stores authoritative holder tokens in PostgreSQL and checks Exact/Tree conflicts, acquires batches, renews, and releases inside transactions guarded by a namespace advisory lock. All participants must share one writable primary, top-level `service_name`, and `lock_expire_secs`; the primary's clock governs expiry. Independent of Redis/CacheRuntime and does not move files or QueueFS into PostgreSQL.
- **SQLite (`sqlite`) & Memory (`memory`)**: `sqlite` coordinates local processes sharing one host-local DB file; `memory` coordinates within one process only.

## Lease Renewal, Invalidation, and Crash Recovery

- **Automatic refresh & stale cleanup**: `PathLockManager` refreshes active leases every `lock_expire / 3` (default 30 s is not a max operation duration; refresh stops on exit). Tokens older than `lock_expire` are stale and automatically reclaimed by subsequent matching acquisitions (including crash orphans).
- **Lost lease authorization**: Explicit and background refreshes enforce identical rules. A missing token or owner mismatch immediately invalidates every local lease under that owner sharing `lock_paths`, including pending handoffs (`Tree` ancestor and `Exact` descendant use separate tokens and do not cross-invalidate). On transport errors, each token retains authorization only until a monotonic deadline of `0.8 × lock_expire` (24 s default) since its last confirmed renewal — partial refreshes, reentry, and local handoffs never extend failed tokens, and write authorization checks enforce the deadline before the next heartbeat. Invalidated leases cannot authorize writes, refreshes, reuse, or handoffs, and never become valid again.
- **In-process cleanup & diagnostics**: Invalidated leases retry ownership-checked cleanup without deleting foreign-owned or still-referenced tokens; missing or foreign tokens finish cleanup immediately. After six heartbeat intervals (`2 × lock_expire`, 60 s default) from first invalidation, the manager logs remaining paths and forgets the entry (remaining provider tokens rely on expiry). The `pathlock lease invalidated` log preserves the first invalidation time and `reason` (`TokenLost`, `ConfirmationDeadlineExceeded` with `since_last_confirmation_ms` and `failures`, or `ReleaseFailed`), plus `lease_ref`, `owner_id`, and `affected_paths`. Checks revoke future authorization after loss or deadline expiry; they do not cancel already-authorized in-flight writes or provide storage-side fencing.

| Failure scenario | Defense | Recovery timing |
| --- | --- | --- |
| Crash while holding lock | Provider token auto-expires + stale detection | Next matching path/scope acquisition (default 30 s) |
| Crash during `add_resource` semantic processing | Lifecycle lock expires + `SemanticProcessor` adopts/reacquires on restart | Worker restart |
| Crash during `session.commit` Phase 2 | Persistent `SessionCommit` queue resumes from archive | Server / worker restart |
| Crash after enqueue, before worker runs | Persistent QueueFS (SQLite by default) | Worker restart |
| Orphan vector index | `rm` cleans related vectors even when FS target is missing | On `rm` request |

## Provider Switching, Handoff Recovery, and Alerts

### Switching Path Lock Providers {#switching-to-postgresql}

Filesystem, SQLite, Redis (`cache`), and PostgreSQL locks are **independent coordination domains** — a new provider never inspects another provider's tokens. Switching any provider (`filesystem` → `cache`, `filesystem` → `postgres`, or `cache` ↔ `postgres`) supports **single-instance cutover with downtime** only (business files and QueueFS stay in place):

1. Pause incoming requests and task submissions; disable automatic restart/scheduling policies that could revive old instances.
2. Stop the old server and every queue consumer/worker. Verify via process manager or orchestrator that all old PIDs/containers and heartbeat tasks have exited (**closing the port or waiting for token expiry does not prove old writers stopped** — an active `handoff` keeps renewing leases in memory, and dual writers across two domains can corrupt files).
3. Update `storage.agfs.pathlock.provider` (and Redis `cache.instances` or `postgres_dsn_env` per [Server Configuration](../configuration/01-server.md#cache-and-storage)).
4. Start the new instance, confirm pending queue jobs acquire fresh locks in the new provider and resume cleanly, then reopen traffic. Draining the queue or deleting old `.ovlock` files is not required.

### Handoff Recovery (`adopt_or_reacquire`)

New handoffs carry `handle_mode` (legacy payloads remain supported). Native adoption transfers only a live source holder; a missing/expired source or provider switch returns `HandoffRecoveryRequired`. Consumers call `adopt_or_reacquire` to validate the account context and coverage, then atomically reacquire the full `covered_paths` set with its Exact/Tree kinds under the original owner (inverting historic `.path.ovlock` Tree handles and using full operation requests for non-invertible Exact handles; never partially acquiring a mixed batch). When a historic message lacks coverage kind and original granularity is unknown, recovery conservatively acquires a `Tree` lock and logs a warning (potentially reducing concurrency). Malformed coverage and invalid local ownership do not reacquire; `owner_lease_ref` (`lease_ref` + `ownership_ref`) is a live local capability and cannot recover across restarts or provider switches. Duplicate deliveries whose holder was already consumed also enter recovery, so business writes must be idempotent.

### Blocked Recovery Retries and Prometheus Alerts

QueueFS has no global retry limit or dead-letter queue. `AddResource`, `Reindex`, `ContentWrite`, and `Semantic` consumers allow up to **8 retries per delivery chain** after the initial attempt for `HandoffRecoveryBlocked` (tracking `lock_handoff_retry` in replacement messages; a crash between enqueue and ACK can fork separate chains, so this is not a global cap). Each retry backs off `min(0.5 × 2^retry, 30)` seconds while holding the consumer slot; cancellation or enqueue failure leaves the original delivery unacknowledged. Exhaustion logs an error and marks the tracked task `FAILED` with a queryable reason (no automatic DLQ).

Each blocked attempt increments `openviking_pathlock_recovery_blocked_total{queue, outcome}` (`retry` or `exhausted`). Enable `server.observability.metrics.enabled` and `server.observability.metrics.exporters.prometheus.enabled`, scrape `/metrics`, and add alert rules (adjust thresholds to workload; investigate logged `task_id` and competing writers or backend availability before resubmitting):

```yaml
groups:
  - name: openviking-pathlock-recovery
    rules:
      - alert: OpenVikingPathlockRecoveryBlocked
        expr: sum by (queue) (increase(openviking_pathlock_recovery_blocked_total{outcome="retry"}[5m])) >= 8
        for: 1m
        labels:
          severity: warning
        annotations:
          summary: "OpenViking pathlock recovery is repeatedly blocked"
      - alert: OpenVikingPathlockRecoveryExhausted
        expr: sum by (queue) (increase(openviking_pathlock_recovery_blocked_total{outcome="exhausted"}[5m])) > 0
        labels:
          severity: critical
        annotations:
          summary: "OpenViking pathlock recovery retry limit reached"
```

See [Metrics](./12-metrics.md) and [Grafana and Prometheus](../guides/11-grafana-prometheus.md) for exporter setup.

## Related Documentation

- [Architecture](./01-architecture.md) — System architecture overview
- [Storage](./05-storage.md) — AGFS and vector store
- [Session Management](./08-session.md) — Session and memory management
- [Configuration](../configuration/01-server.md) — Server configuration reference
