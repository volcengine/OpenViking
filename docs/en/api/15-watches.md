# Resource Watches

The Watch API manages periodic resource checks, pausing, resuming, and manual triggers.

## API Reference

### Watch Management

List, inspect, update, and trigger watch tasks created via [`add_resource`](02-resources.md#add-resource) with `watch_interval > 0`. Use REST (`/api/v1/watches`) or `ov task watch` for the full set of operations. MCP provides `list_watches` and `cancel_watch` for listing and removal.

#### 1. API Implementation Overview

Locate a task by `task_id`, or use `to_uri` when exactly one accessible task matches. Connector Watches can share a target with any Watch; URI lookup then returns `409 Conflict` when multiple accessible Watches match and requires a `task_id`. If both keys are supplied, they must identify the same task or the request returns `400`.

For Connector Watches, `to` is the import destination and may be a shared parent directory.
Connector Watches do not participate in target exclusivity; only two native Watches
with the same target in one account conflict.
Registration, manual triggers, and periodic runs do not acquire a data-directory lock
on `to`, and running Connector Watches do not block `mkdir`, `rm`, `mv`, or `cp`.
Each Watch still permits only one run at a time. File operations retain their own
PathLocks. Public `mkdir` still checks native Watch running occupancy: when the
creation path equals, contains, or lies under a running native Watch's target, it
waits and reports busy on timeout. The Watch coordination paths for `rm`, `mv`,
and `cp` also retain native Watch running protection. This protection continues
while a native Watch is paused or deleted until its current run settles. Removing or moving
an import directory does not cancel a running Connector; it may continue writing
to the destination submitted for that run.

**Operations**:
- **List** (`GET /api/v1/watches`) — returns `{tasks, total}`; pass `?active_only=true` to filter, `?limit=100` for pagination, or `?to_uri=...` for a single-task lookup
- **Show** (`GET /api/v1/watches/{task_id}`) — inspect one task; optional `?to_uri=` performs a cross-key sanity check
- **Update** (`PATCH /api/v1/watches/{task_id}` or `PATCH /api/v1/watches?to_uri=...`) — partial update of `watch_interval`, `is_active`, `reason`, `instruction`. `is_active` is independent of `watch_interval`: change `is_active` to pause/resume without losing the configured cadence.
- **Delete** (`DELETE /api/v1/watches/{task_id}` or `DELETE /api/v1/watches?to_uri=...`)
- **Trigger** (`POST /api/v1/watches/{task_id}/trigger` or `POST /api/v1/watches/trigger?to_uri=...`) — fire-and-forget refresh; returns immediately while the underlying re-ingest runs in the background

**Code Entry Points**:
- `openviking/server/routers/watches.py` — REST router for `/api/v1/watches`
- `crates/ov_cli/src/commands/watch.rs` — `ov task watch` CLI subcommand group
- `openviking/server/mcp_endpoint.py` — MCP `list_watches` / `cancel_watch` tools and the `watch_interval` / `to` parameters on `add_resource`
- `openviking/resource/watch_manager.py:WatchManager` — task persistence and scheduling primitives

#### 2. Interface and Parameter Description

For every single-task endpoint the path `{task_id}` can be replaced with a `?to_uri=` query argument. The CLI `<key>` argument is auto-classified: any value starting with `viking://` routes to the by-URI path, anything else is treated as a task ID (other URI schemes such as `http://` are rejected locally to avoid silent 404s).

**`GET /watches` pagination**

| Parameter | Type | Description |
|-----------|------|-------------|
| limit | integer | Page size, 1–200. Enables pagination when supplied. |
| cursor | string | Copy `next_cursor` from the previous response; defaults to a page size of 100 when `limit` is omitted. |
| active_only | boolean | Defaults to false; keep the same value on subsequent pages. |

Paged responses contain `{tasks, total, has_more, next_cursor}`. `total` counts all
currently visible matching Watches, not just this page; `next_cursor` is `null`
on the last page. Ordering is `created_at DESC, task_id DESC`. Cursors work across
MySQL nodes sharing the same service and table, and must retain the same caller
identity and filter. Invalid cursors or combining pagination with `to_uri`
return `400`. Without `limit` and `cursor`, the existing unpaged response is preserved.

Each page is a live read. Newer Watches inserted after the first page are visible
on a fresh traversal; deleting the cursor's Watch does not invalidate the next
page. MySQL applies a keyset predicate and `LIMIT`, projecting public fields
without loading credentials or checkpoints into the application. The File store
scans its existing memory cache with bounded page selection and does not reread
the snapshot. Exact totals still require counting matching rows.

**`PATCH /watches` body** (all fields optional; at least one is required)

| Field | Type | Description |
|-------|------|-------------|
| watch_interval | float | New cadence in minutes. Must be `> 0`; use `is_active=false` to pause without losing the cadence. |
| is_active | bool | Toggle activation without losing the cadence (pause / resume). |
| reason | string | Update the recorded reason for the watch. |
| instruction | string | Update semantic processing instruction. |

Automatic scheduling reads current parameters and reserves each selected Watch
before returning from due selection; native Watches also hold their target lock
during reservation. Edits after reservation
apply to the next run. Pausing prevents future automatic selection; a selected or running job
continues, and manual triggering remains available while paused.

The managed Connector control plane may also submit a separate `credential_state` notification, without combining it with the fields above. It contains the reference owner fields `account_id`, `resource_id`, `user_id`, `ov_user_id`, `ov_account_id`, `type`, `platform`, a positive storage `version`, and boolean `authorized`. The kernel verifies the private watch reference and ignores stale or duplicate notifications. Revocation records a credential pause; reauthorization resumes only watches with that marker. Explicit manual pause/resume clears the marker. Execution history is preserved. The watermark and marker stay in private watch storage; historical paused watches without a marker retain their state.

Unrecognized fields are rejected with HTTP `400` and `INVALID_ARGUMENT` (`extra="forbid"` on the request model). Fields left unset preserve their current values.

#### 3. Usage Examples

**HTTP API**

```bash
# List active watch tasks (drop ?active_only to include paused ones)
curl -s "http://localhost:1933/api/v1/watches?active_only=true" \
  -H "X-API-Key: your-key"

# First page; pass its next_cursor to continue with the same filter
curl -s "http://localhost:1933/api/v1/watches?active_only=true&limit=100" \
  -H "X-API-Key: your-key"
curl -sG "http://localhost:1933/api/v1/watches" \
  -H "X-API-Key: your-key" \
  --data-urlencode "active_only=true" --data-urlencode "limit=100" \
  --data-urlencode "cursor=<next_cursor>"

# Pause a watch without losing its cadence
curl -X PATCH "http://localhost:1933/api/v1/watches/<task_id>" \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d '{"is_active": false}'

# Trigger an immediate refresh (fire-and-forget; returns before the re-ingest finishes)
curl -X POST "http://localhost:1933/api/v1/watches/<task_id>/trigger" \
  -H "X-API-Key: your-key"

# Resolve by URI instead of task ID
curl -X DELETE "http://localhost:1933/api/v1/watches?to_uri=viking://resources/guide.md" \
  -H "X-API-Key: your-key"
```

**Python SDK**

The following uses `SyncHTTPClient`; await each call with `AsyncHTTPClient`.

```python
watches = client.list_watches(active_only=True)
client.update_watch(to_uri="viking://resources/guide.md", is_active=False)
client.trigger_watch(to_uri="viking://resources/guide.md")
client.delete_watch(to_uri="viking://resources/guide.md")
```

**TypeScript SDK**

```typescript
const watches = await client.listWatches({ activeOnly: true });
await client.updateWatch(
  { toUri: "viking://resources/guide.md" },
  { isActive: false },
);
await client.triggerWatch({ toUri: "viking://resources/guide.md" });
await client.deleteWatch({ toUri: "viking://resources/guide.md" });
```

**Go SDK**

```go
watches, err := client.ListWatches(ctx, &openviking.ListWatchesOptions{
    ActiveOnly: true,
})
updated, err := client.UpdateWatch(ctx, openviking.UpdateWatchOptions{
    ToURI:    "viking://resources/guide.md",
    IsActive: openviking.Bool(false),
})
triggered, err := client.TriggerWatch(ctx, openviking.WatchRef{
    ToURI: "viking://resources/guide.md",
})
deleted, err := client.DeleteWatch(ctx, openviking.WatchRef{
    ToURI: "viking://resources/guide.md",
})
_, _, _, _ = watches, updated, triggered, deleted
```

**CLI**

The following examples use the `ov task watch` subcommands:

```bash
# List active watches (drop --active-only to include paused ones)
ov task watch ls --active-only

# Inspect a single watch (key may be either a viking:// URI or a task_id)
ov task watch show viking://resources/guide.md

# Pause / resume without losing the cadence
ov task watch pause viking://resources/guide.md
ov task watch resume viking://resources/guide.md

# Update the cadence (or any combination of --active / --reason / --instruction)
ov task watch update viking://resources/guide.md --interval 30

# Trigger an immediate fire-and-forget refresh
ov task watch trigger viking://resources/guide.md

# Remove a watch task entirely
ov task watch rm viking://resources/guide.md
```

**Response**

Listing tasks returns:

```json
{
  "status": "ok",
  "result": {
    "tasks": [
      {
        "task_id": "7f02e980-8df9-4f27-a570-4d8428cbed8a",
        "path": "https://example.com/guide.md",
        "source_type": "url",
        "to_uri": "viking://resources/guide.md",
        "parent_uri": "viking://resources",
        "reason": "keep documentation current",
        "instruction": "",
        "watch_interval": 30,
        "build_index": true,
        "summarize": false,
        "processor_kwargs": {},
        "created_at": "2026-07-24T10:00:00",
        "last_execution_time": null,
        "last_task_id": null,
        "last_status": null,
        "last_error": null,
        "next_execution_time": "2026-07-24T10:30:00",
        "is_active": true,
        "account_id": "default",
        "user_id": "default",
        "original_role": "user"
      }
    ],
    "total": 1
  }
}
```

`source_type` is optional provenance metadata. Explicit Connector `add_type` values take
precedence (for example, `tos` or `feishu_project`); native imports report `feishu`, `git`,
`url`, or `local`. Legacy or unclassified watches return `null`.

Before the first run, `last_task_id`, `last_status`, and `last_error` are `null`. After a run,
`last_task_id` points to the corresponding ingestion task (and can remain `null` for preflight
failures), while `last_status` is `completed`, `failed`, or `cancelled`. On failure,
`last_error` contains a credential-redacted error limited to 500 characters. Use
`ov task status <last_task_id>` for the ingestion task details.

Getting one task and a successful update return the same task object directly in `result`. Delete and trigger return:

```json
{
  "status": "ok",
  "result": {
    "task_id": "7f02e980-8df9-4f27-a570-4d8428cbed8a",
    "to_uri": "viking://resources/guide.md",
    "deleted": true
  }
}
```

```json
{
  "status": "ok",
  "result": {
    "task_id": "7f02e980-8df9-4f27-a570-4d8428cbed8a",
    "to_uri": "viking://resources/guide.md",
    "scheduled": true
  }
}
```

`scheduled=true` only confirms that background execution was scheduled. It does not mean
re-ingestion has completed; read the task again until `last_execution_time` changes, then inspect
`last_status` and `last_error`.

**MCP**

```text
list_watches()                                            # one line per task; URIs only, no task_ids surfaced
cancel_watch(to_uri="viking://resources/guide.md")        # idempotent removal by URI
```

Removing a Watch removes its schedule, not the imported resource. MCP exposes listing and removal. To create a Watch, use [`add_resource`](02-resources.md#add-resource) with `watch_interval`. Use the CLI or REST API to pause, resume, trigger, or change the cadence of an existing Watch. Re-importing does not update an existing Watch.

---

## Related Documentation

- [Resources](02-resources.md) - create resources with watch_interval
- [Background Tasks](17-tasks.md) - inspect background processing
