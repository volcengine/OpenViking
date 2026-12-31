---
description: Understand OpenViking's path locks, write consistency order, crash recovery, QueueFS completion semantics, and grouped scheduling.
---

# Reliability & Recovery

OpenViking protects concurrent writes and recovers interrupted background work using two core mechanisms: **path locks** (owned by Rust RAGFS) and **persistent queues** (QueueFS). These primitives coordinate concurrency and recover derived work after restarts, though they do not form cross-store atomic transactions across VikingFS, VectorDB, and QueueManager.

## Design Philosophy

In OpenViking, the filesystem (RAGFS) is the source of truth and the vector database is a derived index. An index can be rebuilt from surviving source files, whereas lost source data requires backups. Write ordering therefore follows one guiding rule:

> **Better to miss a search result than to return a stale or broken one.**

<PathLockDiagram />

## Path Lock System

`PathLockManager` and its pluggable provider coordinate participating write operations (`rm`, `mv`, `add_resource`, `session.commit`, and sidecar writebacks). Ordinary reads, `stat`, `ls`, and low-level `mkdir` do not acquire locks unless a higher layer takes one explicitly, and OS-level I/O bypassing OpenViking is not blocked.

### Lock Types (`EXACT` vs. `TREE`)

| Held \ Requested | `EXACT` on same path | `TREE` on same path | `EXACT` on descendant | `TREE` on ancestor |
| --- | --- | --- | --- | --- |
| **`EXACT` (`E`)** | Conflict | Conflict | Allowed | Conflict |
| **`TREE` (`T`)** | Conflict | Conflict | Conflict | Conflict |

- **`EXACT`**: Protects one concrete path (file, directory name, or not-yet-created path). Does not protect descendants.
- **`TREE`**: Logically protects a path and its entire subtree while storing a single provider token for the root.
- **Path normalization**: Lock paths must be absolute and canonical (no relative paths, repeated `/`, `.` / `..`, or NUL bytes; trailing `/` stripped except at `/`).

### Lock Providers

| Provider | Scope & Storage | Notes & Boundaries |
| --- | --- | --- |
| `filesystem` *(default)* | Parent sidecar `.exact.ovlock.<name>.<hash>` | Dual-reads legacy `.path.ovlock` for compatibility; parent sidecar survives recursive target deletion until formal release. Do not mix incompatible protocol versions on the same backend. |
| `sqlite` | Local SQLite DB | Coordinates multiple processes on the **same host's local disk only** (EFS/NFS/SMB unsupported). |
| `postgres` | Shared PostgreSQL primary | Uses path-hierarchical transactional advisory locks per `service_name` + path scope (`global`, `_system`, `account:{account}`, `default`): Exact locks share ancestors and exclusively lock their own path, Tree locks exclusively lock their subtree node, so only genuinely overlapping paths serialize (a Tree lock blocks ancestors/descendants but not unrelated branches in the same account). Hot paths run as single-statement PL/pgSQL functions over a connection pool; rejects `TREE` locks at `/` or `/local` and cross-scope batches; uses the primary's clock, is independent of Redis/cache, and does not move business files or QueueFS into PostgreSQL. |
| `cache` | Redis HASH + Lua scripts | Keys scoped by `{service_name}` cluster hash tag (`global`, `_system`, `account:{account}`). Rejects `TREE` locks at `/` or `/local` and cross-scope batches. |
| `memory` | In-process only | Suitable for single-process testing only. |

**Independent coordination domains**: `filesystem`, `sqlite`, `postgres`, and `cache` never inspect each other's tokens. Before switching providers, stop all writers and queue consumers sharing the storage, switch configuration, then restart. See [Server Configuration](../reference/config/server.md) and [Storage & Cache](../operate/storage/storage-and-cache.md).

### Lease Lifecycle & Loss Detection

- **Heartbeat & expiry**: Active leases refresh every `lock_expire / 3` (default `lock_expire_secs = 30.0`, not a cap on operation duration). Unrefreshed tokens older than `lock_expire` are reclaimed as stale on later acquisitions.
- **Authorization revocation**: A missing token or owner mismatch (`TokenLost`) immediately invalidates every local lease sharing that token path, including pending handoffs. Transport errors preserve authorization only up to `0.8 × lock_expire` (`24s` default) since the token's last confirmation (`ConfirmationDeadlineExceeded`). Release/downgrade errors revoke via `ReleaseFailed`.
- **Cleanup & boundary**: Invalidated leases cannot authorize subsequent writes, renewals, or handoffs, and are forgotten locally after `2 × lock_expire` (`60s` default) if provider cleanup cannot reach the backend. Invalidation stops future operations once detected; it does not abort an in-flight write that already passed authorization or enforce storage-side fencing.

## Consistency Order for Core Operations

| Operation | Lock Strategy | Ordering & Failure Semantics |
| --- | --- | --- |
| `rm(uri)` | `TREE` for directories; `EXACT` for files | **Delete VectorDB index first, then FS file.** If index deletion fails, source remains intact; if FS deletion fails, retry safely completes cleanup. `rm` also attempts vector cleanup even if the FS target is already missing. |
| `mv(old, new)` | `TREE` on both subtrees (dir) or `EXACT` on both paths (file) | Copy to destination → strip copied lock files if dir → update VectorDB URIs → delete source. On vector update failure, attempts destination cleanup (inspect partial state before retrying). |
| `add_resource` | Lifecycle `TREE` lock on `final_uri` | Builds `R/N/F/V` snapshot under lock, applies `ContextUpdatePlan` content changes synchronously, cleans parse artifacts, enqueues index/`SemanticMsg`, and **hands off the lock** to semantic processing (`rm` gets `ResourceBusyError` until done). Automatic `_1`/`_2` naming tries non-existing candidates without waiting. |
| Derived sidecars (`.abstract.md`, `.overview.md`) | `coalesce_version` + brief `EXACT` lock on sidecar writeback | Concurrent writes to sibling files hold separate `EXACT` locks without blocking each other. Stale background directory refreshes drop their output via `coalesce_version`; only the latest version writes back under a brief `EXACT` lock. |
| `session.commit()` | `EXACT` lock on session root (Phase 1 only) | Phase 1 splits messages, writes archive, enqueues `SessionCommitMsg`, updates live messages, and releases the lock. Phase 2 runs LLM summarization and memory extraction outside the lock and resumes via the persistent queue after restarts (retried LLM text is not guaranteed identical). |

### Lock Handoff Recovery

Background consumers (`AddResource`, `Reindex`, `ContentWrite`, `Semantic`) adopt live leases or reacquire full logical coverage under the original owner (`adopt_or_reacquire`) after a restart or provider switch. When blocked by `HandoffRecoveryBlocked`, each delivery chain retries up to 8 times with exponential backoff `min(0.5 × 2^retry, 30)` seconds before marking the task `FAILED` and incrementing `openviking_pathlock_recovery_blocked_total{queue, outcome}` (see [Monitoring](../operate/observability/monitoring.md)).

## Queue State & Completion Semantics

QueueFS tracks messages through an explicit acknowledgement lifecycle:

```text
enqueue → pending → dequeue → processing → ack → removed
```

### Authoritative Completion Condition

Queue occupancy is never a single scalar. QueueFS owns and atomically reports two gauges via `/status` (SQLite database snapshot, Redis Lua `ZCARD`, or in-memory `processing` set):

| Gauge | Meaning |
| --- | --- |
| `pending` | Messages not yet dequeued (including messages temporarily blocked by scheduling keys) |
| `processing` | Messages dequeued and awaiting ACK |
| `unacked` | `pending + processing` |

A queue is complete **only when**:

```text
pending == 0 && processing == 0
```

Combining `/size` (`pending`) with a process-local in-progress counter is racy across threads and processes and is never used for completion. Cumulative counters (`processed`, `requeue_count`, `error_count`) describe outcomes, not queue occupancy.

> **Queue empty ≠ operation succeeded**: `unacked == 0` means no messages are currently pending or in flight; it does not prove every task succeeded. Always inspect the returned `task_id` (`completed`, `failed`, or `cancelled`) via the [System & Ops API](../reference/api/system-and-ops.md).

Unacknowledged messages from handler exceptions, ACK failures, or worker crashes stay incomplete and re-enter `pending` through `/retry` or startup recovery.

### Grouped Scheduling (`/enqueue_ext`)

A single queue can mix three mutually exclusive scheduling modes per message (strict FIFO is not promised):

| Scheduling Key | Behavior Within One Queue | Typical Use |
| --- | --- | --- |
| *(none)* | Ordinary independent delivery | General background tasks |
| `serial_key` | At most one message per key in `processing` at a time; next message waits for final ACK | `ExternalTask` serialization per account, task type, and provider key (compile messages enqueued before `serial_key` support lack same-target serialization; drain them before upgrading) |
| `group_key` | Multiple messages per key may run concurrently, all pinned to one consumer instance until the last in-flight ACK | `SessionCommit` per account/user sharing the streaming-memory batcher |

Backend boundaries:

- **Redis / Cache**: Enforces `serial_key` and `group_key` across backend instances sharing `service_name` and queue path; uses heartbeats for exit recovery. Upgrades with incompatible Redis layouts require draining shared queues and upgrading producers and consumers together.
- **SQLite**: Supports a single consumer process (`serial_key` enforces in-process serialization; `group_key` is preserved as metadata; startup replays unacked messages).
- **Memory**: Supports both keys in-process only; all queued state is lost on process exit.

## Crash Recovery Summary

| Failure Point | Protection Mechanism | Recovery Timing |
| --- | --- | --- |
| Crash while holding a path lock | Token expiry (`lock_expire_secs`) + stale detection | Next lock acquisition on same path/scope |
| Crash during `add_resource` semantic phase | Persistent `SemanticQueue` + `adopt_or_reacquire` lock recovery | Worker restart |
| Crash during `session.commit` Phase 2 | Persistent `SessionCommit` queue resumes from saved archive | Server/worker restart |
| Crash after enqueue, before worker dequeue | Durable QueueFS backend (SQLite / Redis / Postgres) | Worker restart |
| Orphan vector index entry | `rm` attempts vector cleanup even if FS file is already absent | On `rm` request |

For snapshot-specific concurrency and restore locking rules, see [Snapshots Guide](../features/snapshots.md).

## Related Documents

- [Architecture & Storage](architecture.md) — Dual-layer RAGFS and vector storage
- [Context Extraction](extraction.md) — Two-phase session commit, extraction queues, and memory extraction
- [Storage & Cache](../operate/storage/storage-and-cache.md) — PostgreSQL/Redis pathlock and QueueFS setup
- [Monitoring](../operate/observability/monitoring.md) — Recovery counters and Prometheus alert setup
