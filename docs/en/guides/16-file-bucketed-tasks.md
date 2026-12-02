# Expiry-bucketed file TaskStore

`file_bucketed` is an opt-in Core TaskStore. Terminal records are grouped by their expiry date so GC can remove whole expired directories without reading every Task JSON. The default `file` provider, relational providers and Access Task GC retain their behavior.

```json
{"storage": {"task_store": {"provider": "file_bucketed", "params": {}}}}
```

Use a rebuilt RAGFS Python binding with the required atomic file methods. Missing capabilities fail initialization rather than silently falling back to uncoordinated writes.

## Storage and retention

Normal owners use `/local/{account_id}/_system/tasks_bucketed`; system tasks use `/local/_system/tasks_bucketed`:

```text
running/{user_id}/{task_id}.json
completed/{YYYYMMDD}/{user_id}/{task_id}.json
failed/{YYYYMMDD}/{user_id}/{task_id}.json
_gc/.control.json
```

Pending, running and cancelling records have no new execution deadline. First completion/cancellation retains a record for 24 hours; first failure retains it for 7 days. The first terminal time, retention class and expiry are fixed, including retries and supported post-terminal Skill cancellation.

Dates are UTC `YYYYMMDD`. A bucket before today's UTC date is logically expired: details return NOT_FOUND and lists exclude it, even if physical deletion has not happened. Day bucketing adds less than a day of logical retention. Physical deletion can be delayed by GC scheduling or failures.

The new provider never reads, migrates or garbage-collects the original `tasks` directory. Selecting another provider changes which records the Task APIs can see. Explicit whole-account deletion still removes that account's data according to the existing service contract.

## IDs and APIs

Automatically generated IDs remain 36-character UUIDs, using UUIDv8 with Unix milliseconds in the final 48 bits and 74 random bits. Explicit caller IDs are preserved. Timestamp decoding is only a lookup hint; failed hints fall back to the full retained date window.

Session commit and recovery preallocate the provider's Task ID through TaskTracker and reuse it in archive markers, queue messages and Task records. Existing providers such as `file` continue to generate UUIDv4; IDs already present in queue messages or explicitly supplied by callers remain unchanged.

Details first probe running, then deterministic paths in terminal date buckets. Lists still filter actual record fields and sort by `(created_at, task_id)`, not by expiry directory. Public responses, execution events, cancellation rules, wait and cursor formats retain the Core contract. ROOT retains the current-owner/system/known-task view rather than gaining a global filesystem scan.

| Endpoint or operation | Behavior |
| --- | --- |
| Create Task | Publish in running; generated IDs use UUIDv8 and caller IDs remain unchanged. |
| Progress, Work and events | Read current durable state and conditionally publish; active records remain in running. |
| Completion, failure and settled cancellation | Fix the first terminal time and retention class; commit the source, then archive with retries. |
| `GET /api/v1/tasks/{task_id}` | Probe running and terminal buckets; logical expiry returns `NOT_FOUND`. |
| `include_events=true` | Use the same lookup and expiry rules with the existing event response. |
| `GET /api/v1/tasks` | Merge and deduplicate visible sources and archives; filter record fields and sort by creation time and ID descending. |
| `pagination=cursor` | Keep cursor scope and ordering; exclude expired records from results. |
| `POST /api/v1/tasks/{task_id}/cancel` | Preserve cooperative cancellation and supported types; ROOT cannot cancel. |
| Wait | Preserve TaskTracker behavior and apply the same visibility rules on every read. |
| Explicit Task or owner deletion | Preserve active-task blockers and conditionally delete matching source and archive generations. |

## Recovery and cleanup

Commit a complete terminal source record before publishing its bucket destination and conditionally deleting the matching source version. Source commit is logical success; archive failures enter memory retries without changing the business result. Startup repairs terminal source records remaining in running and does not infer whether active records are alive.

Maintenance retains its 300-second cadence for archive retries and cache expiry. Each instance checks accounts for physical bucket GC on its first maintenance call, then no more frequently than once every 3600 seconds; intervening calls do not discover accounts or read/write GC leases. An independent file lease uses 60-second validity and 20-second renewal. Each account completes bucket GC at most once per successful UTC day. Only legal expiry-directory names are inspected; missing directories count as removed, other failures do not mark the day complete and retry on the next hourly sweep. Future sweeps relist all expired buckets, including recreated directories. Logical expiry still follows UTC dates without waiting for physical cleanup.

Before detaching a LocalFS date bucket, persist its deletion intent beside the bucket in its completed/failed parent. Release the namespace lock before physically deleting the detached tree. Each GC sweep recovers interrupted removals before listing dates; recovery errors or active cleanup prevent a successful daily mark. Recovery deletes only the detached tree and preserves a recreated live bucket. These records belong to directory removal, with no per-Task pending directory or index.

Task operations disable automatic OV PathLock and do not use a mount-root global lock for individual file reads or writes. Linux LocalFS uses independent OFD byte ranges keyed by filename to protect conditional writes and deletes of the same file. Other Tasks in that directory can update concurrently. Shared directory custody prevents ancestor moves or deletion during publication; ordinary resource deletion protects its own branch without blocking unrelated Tasks or GC renewal.

LocalFS keeps at most one internal zero-byte lock table per Task parent directory. Filename ranges do not store per-Task indexes or state, and bucket removal also removes its tables. Linux deployments require directory file locks and OFD range locking. Other Unix platforms retain parent-directory synchronization; same-directory Task concurrency is currently verified on Linux.

Recursive physical deletion still processes files and filesystem metadata. The original unbounded-running limitation after execution interruption is unchanged.

Validate initially in a fresh or empty Task/QueueFS namespace. Old and new provider workers must not consume the same unfinished queue messages. Verify cross-Pod atomic operations and lease behavior on the actual ByteNAS/ByteFUSE deployment before production use.
