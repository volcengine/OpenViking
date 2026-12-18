# Background Tasks

The Task API tracks asynchronous resource imports, session commits, reindexing, snapshot restores, and similar operations.

Submit an operation, save its `task_id`, and check status with separate requests. Receiving a task ID means the task was submitted; only `completed` means processing succeeded. `pending`, `running`, and `cancelling` are not terminal states. Stopping polling does not cancel the background task.

## API Reference

### get_task()

#### 1. API Implementation Introduction

Query background task status for APIs that return `task_id`, such as session commit, `add_resource`, and admin reindex.

**Task Statuses:**
- `pending`: Task waiting to execute
- `running`: Task in progress
- `cancelling`: Cancellation requested; waiting for running queue work to exit
- `completed`: Task successfully completed
- `failed`: Task failed
- `cancelled`: Task cancelled

Cancellation immediately settles pending work and Inline work, which has no queue
message to recover after its process exits. Inline work does not block the task's
cancelled state. A live remote process still polls cancellation for its local active
tasks and may take up to one polling interval (currently 30 seconds) to receive the
signal; coroutine cleanup can take longer. Completed business writes are not rolled back.

**Code Entries:**
- `openviking/server/routers/tasks.py:get_task()` - HTTP route

Task records are persisted in AGFS and can be queried after server restart, subject to task retention cleanup.

#### 2. Interface and Parameter Description

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| task_id | str | Yes | - | Task ID returned by a background API |
| include_events | bool | No | false | Include persisted execution events in the HTTP response |

#### 3. Usage Examples

**HTTP API**

```http
GET /api/v1/tasks/{task_id}
```

```bash
curl -X GET http://localhost:1933/api/v1/tasks/uuid-xxx \
  -H "X-API-Key: your-key"
```

**Python SDK**

```python
import time

from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

try:
    submitted = client.add_resource("https://example.com/guide.md")
    task_id = submitted["task_id"]
    print(f"Import task: {task_id}")
    while True:
        task = client.get_task(task_id)
        if task is None:
            raise RuntimeError(f"Task {task_id} is no longer available")
        if task["status"] == "completed":
            break
        if task["status"] in {"failed", "cancelled"}:
            raise RuntimeError(f"Import task {task_id}: {task['status']} ({task.get('error')})")
        time.sleep(2)
    print(task["result"])
finally:
    client.close()
```

**TypeScript SDK**

```typescript
console.log(await client.getTask("task-id"));
```

**Go SDK**

```go
task, err := client.GetTask(ctx, "uuid-xxx")
if err != nil {
    return err
}
if task != nil {
    fmt.Println(task["status"])
}
```

**CLI**

```bash
ov task status uuid-xxx
```

**Response Example (resource import in progress)**

```json
{
  "status": "ok",
  "result": {
    "task_id": "uuid-xxx",
    "task_type": "add_resource",
    "status": "running",
    "resource_id": "viking://resources/guide",
    "stage": "processing_queue"
  }
}
```

`stage` is nullable. Git repository resource import tasks may report `queued`, `fetching`, `parsing`, `finalizing`, or `processing_queue`; other task types may leave it as `null`. Live queue counters are intentionally not part of task status; use observer queue APIs for live counts, or read `result.queue_status` after completion.

**Recorded execution events (HTTP)**

Request `GET /api/v1/tasks/{task_id}?include_events=true` to also receive `result.execution_events`. The default detail response and task lists omit this field. Events use the same authorization and retention policy as the task record.

```json
{
  "items": [
    {
      "seq": 1,
      "recorded_at": "2026-09-09T01:00:00.123456+00:00",
      "kind": "created",
      "status": "pending",
      "stage": null,
      "operation": null,
      "error": null
    }
  ],
  "dropped_count": 0,
  "started_mid_task": false
}
```

| Kind | Recorded fact |
|------|---------------|
| `created` | TaskTracker created the task record |
| `status_changed` | TaskTracker accepted a new status, including cancellation and terminal states |
| `stage_changed` | An execution path reported a different stage while the task was active |
| `error_recorded` | TaskTracker accepted the task's first sanitized error |
| `waiting_for_descendants` | The wait path observed unfinished owned queue work, excluding its own work ID |

`recorded_at` is the UTC time TaskTracker recorded the event, not browser polling time or necessarily when an underlying exception occurred. Events and task state are written together before publication. `seq` orders events within this task even when timestamps coincide. `stage` is the last reported task stage; parallel work can report errors from other stages. `operation`, when present, identifies the reporting work item. Errors use the existing sanitization and length limit; this history is not the complete component log or Python traceback.

History retains at most 64 events and 32 KiB of serialized event data. Older entries are removed first, `dropped_count` counts removed entries, and retained sequence numbers are not reset. Events expire with the task. Legacy tasks return `execution_events: null`; if an active legacy task later emits an event, `started_mid_task` is true. No earlier events are reconstructed. An older server can omit the field even when requested. Studio explains these cases and retains task metadata, results and errors.

::: details Extending events and downgrade compatibility

To instrument another execution point, register its kind in `openviking/service/task/events.py`, add Studio translations, and call `await tracker.record_event(task_id, kind, account_id=..., user_id=..., operation=...)`. This internal API records a fact without changing status or stage; it accepts bounded operation identifiers, not arbitrary log payloads. Existing lifecycle methods automatically record their accepted transitions.

Persisted task files now contain `execution_events`. Rolling back requires a version that preserves unknown task fields (commit `a5166386` or later); older readers may reject these files. Rolling back also stops event reporting, so history for tasks active during a downgrade may be incomplete.

:::

**Response Example (completed)**

```json
{
  "status": "ok",
  "result": {
    "task_id": "uuid-xxx",
    "task_type": "session_commit",
    "status": "completed",
    "result": {
      "session_id": "a1b2c3d4",
      "archive_uri": "viking://user/alice/sessions/a1b2c3d4/history/archive_001",
      "memory_diff_uri": "viking://user/alice/sessions/a1b2c3d4/history/archive_001/memory_diff.json",
      "memories_extracted": {
        "profile": 1,
        "preferences": 2,
        "entities": 1,
        "cases": 1
      },
      "token_usage": {
        "llm": {
          "prompt_tokens": 5200,
          "completion_tokens": 1800,
          "total_tokens": 7000
        },
        "embedding": {
          "total_tokens": 1500
        },
        "total": {
          "total_tokens": 8500
        }
      }
    }
  }
}
```

`memories_extracted` in the completed task result reports per-category counts for this commit only. Sum its values when you want the total for this commit.

`token_usage` normally reports cumulative session usage after the statistics update. If Phase 2 cannot read valid session metadata after bounded retries for transient storage errors, extraction still completes without changing the session's `.meta.json`. The statistics failure is logged, and `token_usage` retains its full structure with every counter set to `0`; these zeros indicate unavailable statistics, not zero actual usage. That commit's cumulative token and memory counts are not backfilled automatically; its extraction results and telemetry remain available.

---

### emit_task()

#### 1. API Implementation Introduction

The Task management family provides a generic task-emission interface; the currently supported `task_type` is `directory_expire`, which creates a single-run directory cleanup task. A task always targets only the authenticated caller's own directory and accepts no target account or target user parameter. Outside dev mode, ROOT API keys and trusted-mode requests without a tenant identity cannot submit this task. `events` cleans the caller's event-memory calendar directories under `YYYY/MM/DD`, including those under the caller's own peers; only day directories strictly earlier than the cutoff date are deleted, while the cutoff day is retained as a whole so records from that day that have not reached the threshold are not removed early. `sessions` cleans whole caller-owned session directories, including archives under `history`; `all` expands to every currently available scope. `scope` defaults to `all`.

`older_than` accepts only a positive whole number of days (for example, `1d`). The cutoff is calculated and frozen when the task is submitted, so worker retries do not recalculate it. Tasks do not maintain a TTL index and do not rely on a built-in scheduler; callers trigger them through this endpoint or `ov task emit`. Execution is asynchronous, and the existing task query and cancellation APIs provide progress.

On completion, `result.scopes.<scope>` reports `scanned`, `deleted`, `skipped`, and `failed`, with at most 20 `errors` entries when failures occur. One failed directory or session does not stop the remaining cleanup.

**Code Entries:**
- `openviking/server/routers/tasks.py:emit_task()` - HTTP route
- `openviking/service/filesystem/service.py:FSService.emit_directory_expire()` - task creation and enqueue
- `openviking/service/filesystem/service.py:FSService.execute_directory_expire()` - cleanup execution
- `openviking/service/filesystem/directory_expire/processor.py:DirectoryTaskProcessor.on_dequeue()` - queue consumption and result reporting
- `crates/ov_cli/src/commands/task.rs:emit_directory_expire()` - CLI implementation

#### 2. Interface and Parameter Description

**Request body**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| task_type | str | Yes | - | Fixed to `directory_expire` |
| scope | str | No | `all` | Scope to clean: `events`, `sessions`, or `all` |
| older_than | str | Yes | - | Positive whole days in `Nd` format, for example `1d` |

**Response**: HTTP 202 with the task record; use `result.task_id` for later status queries or cancellation.

#### 3. Usage Examples

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/tasks/emit \
  -H "X-API-Key: your-key" \
  -H "Content-Type: application/json" \
  -d '{"task_type":"directory_expire","scope":"all","older_than":"1d"}'
```

**CLI**

```bash
ov task emit directory_expire --older_than 1d --scope all
ov task status <task_id>
```

`--scope` defaults to `all` when omitted. `--older_than` uses the underscore spelling because that is the command contract.

### cancel_task()

#### 1. API Implementation Introduction

Request cooperative cancellation of a background task. The operation immediately prevents the task from creating new QueueFS work and cancels its active in-process work; writes that already completed are not rolled back. If durable messages or in-process work remain, the operation first returns `cancelling`. The task becomes `cancelled` only after all owned work settles.

Repeated cancellation of a task in `cancelling` or `cancelled` is idempotent.

**Supported Task Types:**
- `add_resource`
- `add_skill`
- `compile`
- `session_commit`
- `admin_reindex`
- `snapshot_restore_reindex`
- `directory_expire`

**Code Entries:**
- `openviking/server/routers/tasks.py:cancel_task()` - HTTP route
- `openviking/service/task/tracker.py:TaskTracker.cancel()` - task lifecycle
- `crates/ov_cli/src/commands/task.rs:cancel()` - CLI command

#### 2. Interface and Parameter Description

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| task_id | str | Yes | - | Background task ID to cancel |

Only the current user who owns the task can cancel it. ROOT identities cannot cancel tasks.

#### 3. Usage Examples

**Python SDK**

```python
task = client.cancel_task(task_id="uuid-xxx")
print(task["status"])
```

**TypeScript SDK**

```typescript
const task = await client.cancelTask("uuid-xxx");
console.log(task.status);
```

**Go SDK**

```go
task, err := client.CancelTask(ctx, "uuid-xxx")
if err != nil {
    return err
}
fmt.Println(task["status"])
```

**HTTP API**

```http
POST /api/v1/tasks/{task_id}/cancel
```

```bash
curl -X POST http://localhost:1933/api/v1/tasks/uuid-xxx/cancel \
  -H "X-API-Key: your-key"
```

**CLI**

```bash
ov task cancel uuid-xxx
```

**Response Example**

```json
{
  "status": "ok",
  "result": {
    "task_id": "uuid-xxx",
    "task_type": "add_resource",
    "status": "cancelling",
    "resource_id": "viking://resources/guide",
    "stage": "processing_queue",
    "result": null,
    "error": null
  }
}
```

If the task has no remaining work, the response status can be `cancelled` immediately. Otherwise, continue polling with `get_task()` until the status becomes `cancelled`.

**Error Handling:**
- `NOT_FOUND` (404): the task does not exist, has expired, or belongs to another user
- `PERMISSION_DENIED` (403): a ROOT identity attempts to cancel a task
- `FAILED_PRECONDITION` (412): the task type does not support cancellation, or the task is already `completed`/`failed`

---

### list_tasks()

#### 1. API Implementation Introduction

List background tasks visible to the current caller, supporting filtering by type, status, resource.

**Code Entries:**
- `openviking/server/routers/tasks.py:list_tasks()` - HTTP route
- `sdk/python/openviking_sdk/client.py:AsyncHTTPClient.list_tasks()` - Python SDK

#### 2. Interface and Parameter Description

**Parameters**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| task_type | str | No | None | Filter by task type, for example `session_commit` |
| status | str | No | None | Filter by task status: `pending`, `running`, `cancelling`, `completed`, `failed`, `cancelled` |
| resource_id | str | No | None | Filter by task resource ID, for example a session ID |
| include_internal | bool | No | false | Include internal tasks for Connector imports and Compile directory indexing |
| limit | int | No | 50 | Maximum records per response, 1–200 |
| pagination | str | No | None | HTTP-only; `cursor` returns a paginated result object |
| cursor | str | No | None | HTTP-only; continuation token from `next_cursor`, used with `pagination=cursor` |
| q | str | No | None | HTTP-only, cursor mode; case-insensitive substring match on task ID and Compile request `skill`, `to`, and `from` |

With `pagination=cursor`, `result` contains `items`, `has_more`, and `next_cursor` instead of an array. Pass `next_cursor` unchanged on the next request and keep the same filters and identity. Without cursor mode, `q` and `cursor` do not affect the result.

By default, only user-visible tasks are returned. Pass `include_internal=true` to inspect internal `add_resource` tasks for Connector imports and `ensure_directory_index` tasks for Compile directory indexing.

#### 3. Usage Examples

**HTTP API**

```http
GET /api/v1/tasks?task_type=session_commit&status=running&limit=20
```

```bash
curl -X GET "http://localhost:1933/api/v1/tasks?task_type=session_commit&status=running&limit=20" \
  -H "X-API-Key: your-key"
```

**Python SDK**

```python
from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

tasks = client.list_tasks(
    task_type="session_commit",
    status="running",
    limit=20,
)
for task in tasks:
    print(task["task_id"], task["status"])
client.close()
```

**TypeScript SDK**

```typescript
console.log(await client.listTasks());
```

**Go SDK**

```go
tasks, err := client.ListTasks(ctx, &openviking.ListTasksOptions{
    TaskType: "session_commit",
    Status:   "running",
    Limit:    20,
})
if err != nil {
    return err
}
for _, task := range tasks {
    fmt.Println(task)
}
```

**CLI**

```bash
# List tasks
ov task list

# Filter by task type and status
ov task list --task-type session_commit --status running
```

**Response Example**

```json
{
  "status": "ok",
  "result": [
    {
      "task_id": "uuid-xxx",
      "task_type": "session_commit",
      "status": "running",
      "resource_id": "a1b2c3d4",
      "created_at": 1770000000.0,
      "updated_at": 1770000005.0,
      "result": null,
      "error": null,
      "stage": null
    }
  ]
}
```

---

## Related Documentation

- [Sessions](05-sessions.md) - session commit tasks
- [Resources](02-resources.md) - resource ingestion tasks
- [Content](12-content.md) - asynchronous reindex tasks
