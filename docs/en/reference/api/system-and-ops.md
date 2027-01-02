---
description: HTTP API reference for health checks, system status, background tasks, runtime observer, and Prometheus metrics.
---

# System & Observability API

HTTP reference for liveness/readiness probes, system status, consistency checks, background tasks, component observers, and Prometheus metrics. See [HTTP API & SDK Conventions](overview.md) for authentication headers, SDK initialization, and the standard JSON envelope.

> **Request profiling**: When `server.profile_enabled = true` in `ov.conf`, any JSON endpoint accepts the middleware query `?profile=1` (`1`, `true`, `yes`, or `on`) and appends a `profile` (`string[]` of `pstats` lines) to that single response.

## System Status

### Health Check

`GET /health` · Auth: `Optional`

Basic liveness probe returning version, health status, and auth mode. Supplied credentials trigger identity resolution and return `account_id`, `user_id`, and `role` (invalid credentials fail with `401`). In `trusted` mode, sending both `X-OpenViking-Account` and `X-OpenViking-User` requires the matching root API key (including on localhost), and `root_api_key_required` is always `true`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `profile` | Query | string | No | `—` | Set `1`, `true`, `yes`, or `on` to append request-scoped `cProfile` output (requires `server.profile_enabled = true`) |

**Request**

```bash
curl "http://localhost:1933/health?profile=1"
```

**Response**

```json
{
  "status": "ok",
  "healthy": true,
  "version": "0.5.6",
  "auth_mode": "api_key"
}
```

**Response fields**: `status` (`"ok"`), `healthy` (`boolean`), `version` (`string`), `auth_mode` (`"dev"` / `"api_key"` / `"trusted"`), optional `root_api_key_required` (`true` in `trusted` mode), resolved identity (`account_id`, `user_id`, `role`), and optional `profile` (`string[]`). Does not wrap payload in `result`. Returns `401 UNAUTHENTICATED` when supplied credentials are invalid.
**SDK**: Python `client.health()` · TypeScript `client.health()` · Go `client.Health(ctx)`

### Readiness Probe

`GET /ready` · Auth: `None`

Kubernetes/orchestrator readiness probe checking `agfs`, `vectordb`, `api_key_manager`, `embedding` (startup initialization only; no upstream request), and `ollama` (when configured). Returns `200 OK` when all configured checks pass, or `503 Service Unavailable` while initializing or when any check fails.

**Parameters**: None.

**Request**

```bash
curl http://localhost:1933/ready
```

**Response**

```json
{
  "status": "ready",
  "checks": {
    "agfs": {
      "status": "ok",
      "checks": {
        "filesystem": "ok"
      }
    },
    "vectordb": "ok",
    "api_key_manager": "ok",
    "embedding": "ok",
    "ollama": "not_configured"
  }
}
```

**Response fields**: Does not use the standard `result` envelope. `status` is `"ready"` (`200`) or `"not_ready"` (`503`); during startup returns `503` with `{"status": "not_ready", "reason": "initializing"}`. Check values `"ok"`, `"not_configured"`, and `"not_supported"` pass readiness; `"unhealthy"`, `"not_initialized"`, `"unreachable"`, and `"error"` fail it.
**SDK**: HTTP only.

### Get System Status

`GET /api/v1/system/status` · Auth: `Any authenticated user`

Returns service initialization state and the authenticated caller's `user_id` (from API key or identity headers) so clients can resolve multi-tenant paths. Public SDK `get_status()` / `getStatus()` / `GetStatus()` call `/api/v1/observer/system` instead; use HTTP for this endpoint.

**Parameters**: None.

**Request**

```bash
curl http://localhost:1933/api/v1/system/status \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "initialized": true,
    "user": "alice"
  }
}
```

**Response fields**: `result.initialized` (`boolean`) and `result.user` (`string`, authenticated caller `user_id`).
**SDK**: HTTP only.

### Check Consistency

`POST /api/v1/system/consistency` · Auth: `Any authenticated user`

Verifies filesystem and vector-index consistency for a Viking URI subtree and returns summary counts plus up to 20 missing index records.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `uri` | Body | string | Yes | `—` | Viking URI subtree to check |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/system/consistency \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"uri": "viking://resources/my-project"}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "ok": false,
    "expected_count": 3,
    "missing_record_count": 1,
    "missing_records_truncated": false,
    "missing_records": [
      {
        "uri": "viking://resources/my-project/README.md",
        "path": "README.md",
        "level": 2,
        "key": "README.md#level=2"
      }
    ]
  }
}
```

**Response fields**: `result.ok` (`boolean`), `expected_count` (`integer`), `missing_record_count` (`integer`), `missing_records_truncated` (`boolean`, `true` when more than 20 records are missing), and `missing_records` (up to 20 items with `uri`, `path`, `level`, `key`).
**SDK**: Python `client.check_consistency(uri)` · TypeScript `client.checkConsistency(uri)` · Go `client.CheckConsistency(ctx, uri)`

### Wait for Processing

`POST /api/v1/system/wait` · Auth: `Any authenticated user`

Waits for background processing queues to drain. Scope is determined automatically by caller role: `ROOT` waits for runtime-wide queues and receives raw queue error messages; non-`ROOT` callers wait only for the authenticated account's unfinished non-`Inline` work and receive redacted `"Queue processing error"` messages. Not scoped to your last request—always check each queue's `error_count` and `errors`, or poll a specific `task_id` to track one import or commit.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `timeout` | Body | number | No | `null` | Deprecated and ignored; configure timeouts on the HTTP client |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/system/wait \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "Embedding": {
      "processed": 10,
      "requeue_count": 0,
      "error_count": 0,
      "errors": []
    },
    "Semantic": {
      "processed": 10,
      "requeue_count": 0,
      "error_count": 0,
      "errors": []
    }
  }
}
```

**Response fields**: Map keyed by queue name (`Embedding`, `Semantic`) with `processed`, `requeue_count`, `error_count`, and `errors` (`string[]`). Empty-body requests are accepted.
**SDK**: Python `client.wait_processed()` · TypeScript `client.waitProcessed()` · Go `client.WaitProcessed(ctx)`

## Background Tasks

Async APIs return a `task_id`. Task records survive restarts until retention cleanup removes them. Non-terminal statuses are `pending`, `running`, and `cancelling`; terminal statuses are `completed`, `failed`, and `cancelled`. Stopping polling does not cancel a task.

### Emit Task

`POST /api/v1/tasks/emit` · Auth: `USER / ADMIN` (non-dev tenant identity)

Creates a durable single-run `directory_expire` task for the authenticated caller (`scope="user"`, the default) or for active non-`GLOBAL` users registered in the caller's current account (`scope="account"`, `ADMIN` only; no arbitrary account or user ID parameter is accepted). Outside dev mode, ROOT API keys and trusted-mode requests without a tenant identity are rejected. `events` covers each target user's own and peers' event-memory calendar directories (`YYYY/MM/DD`); only whole day directories strictly earlier than the cutoff date are deleted, while the cutoff day is retained. `sessions` covers whole target-user session directories, including archives, on a best-effort basis without an outer session tree lock. `temp` covers each target user's `viking://buckets/temp/{user_id}` day buckets; expired whole-day directories are removed, while days still referenced by active OVPack tasks are retained. The default temp TTL is 2 days; `older_than` remains at least 1 day. A successful shared temp upload also triggers the caller's `temp` target at most once per user per UTC day via a marker under the user temp directory; the marker prevents repeated scans within the day. `memory_bucket` covers each target user's `viking://buckets/user/{user_id}/memory` day buckets (multimodal memory images); only whole-day directories strictly earlier than the cutoff date are removed, with no automatic expiry check and cleanup handled solely by this task. `all` expands to the implemented targets.

`older_than` accepts a positive whole number of days (for example `1d`); the cutoff is frozen at submission so retries do not recalculate it. Tasks do not maintain a TTL index or rely on a built-in scheduler. Completion reports `result.targets.<target>` with `scanned`, `deleted`, `skipped`, and `failed` (plus up to 20 `errors`); `scope="account"` also includes `result.users` (`scanned` and `failed`). Use the task query/cancel APIs for progress and cancellation. CLI: `ov task emit --task-type directory_expire --args '{"target":"all","older_than":"1d"}'` or `ov task emit --task-type directory_expire --args 'scope:account,older_than:30d'` (ADMIN).

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `task_type` | Body | string | Yes | — | Task type; currently `directory_expire` |
| `args` | Body | object | Yes | — | Task-specific arguments |

For `directory_expire`, `args` contains:

| Field | Type | Required | Default | Description |
|---|---|---|---|---|
| `scope` | string | No | `user` | Ownership scope: `user` (caller only) or `account` (active non-`GLOBAL` users in the current account, `ADMIN` only) |
| `target` | string | No | `all` | Target to clean: `events`, `sessions`, `temp`, `memory_bucket`, or `all` |
| `older_than` | string | Yes | — | Positive whole days in `Nd` format, for example `1d` |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/tasks/emit \
  -H "X-API-Key: your-key" \
  -H "Content-Type: application/json" \
  -d '{"task_type":"directory_expire","args":{"target":"all","older_than":"1d"}}'

# ADMIN: clean expired data for active non-GLOBAL users in the current account
curl -X POST http://localhost:1933/api/v1/tasks/emit \
  -H "X-API-Key: your-admin-key" \
  -H "Content-Type: application/json" \
  -d '{"task_type":"directory_expire","args":{"scope":"account","target":"all","older_than":"30d"}}'
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "task_id": "uuid-xxx",
    "task_type": "directory_expire",
    "status": "pending",
    "resource_id": "directory_task"
  }
}
```

**Response fields**: Returns HTTP `202` with a task record (`resource_id` is `directory_task:account` when `scope="account"`); use `result.task_id` for later status queries or cancellation. The completion result is described under Get Task. Unknown top-level fields and unknown fields inside `args` are rejected rather than ignored. Errors: `403 PERMISSION_DENIED` for ROOT outside dev mode, a trusted request without tenant identity, or a non-`ADMIN` caller requesting `scope="account"`; `409 CONFLICT` when an active cleanup task already exists for the same scope; `400 INVALID_ARGUMENT` for an unsupported `task_type` or invalid task arguments; validation errors for malformed/unknown fields use the standard validation response.

### Get Task

`GET /api/v1/tasks/{task_id}` · Auth: `Task owner / ROOT`

Returns a background task's status, nullable execution stage, result, error, and optional execution event log. Ordinary callers can read only their own tasks; `ROOT` can also inspect system tasks.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `task_id` | Path | string | Yes | `—` | Background task ID returned by an async API |
| `include_events` | Query | boolean | No | `false` | Append `result.execution_events` (up to 64 events / 32 KiB per task) |

**Request**

```bash
curl "http://localhost:1933/api/v1/tasks/uuid-xxx?include_events=true" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "task_id": "uuid-xxx",
    "task_type": "add_resource",
    "status": "running",
    "resource_id": "viking://resources/guide",
    "stage": "processing_queue",
    "created_at": 1770000000.0,
    "updated_at": 1770000005.0,
    "processing_seconds": 3.0,
    "result": null,
    "error": null,
    "execution_events": {
      "items": [
        {
          "seq": 1,
          "recorded_at": "2026-02-02T02:40:00.000000+00:00",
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
  }
}
```

**Response fields**: `status` (`pending` / `running` / `cancelling` / `completed` / `failed` / `cancelled`); nullable `stage` (for example Git imports report `queued`, `fetching`, `parsing`, `finalizing`, `processing_queue`). Completed `session_commit` results include per-commit `memories_extracted` and cumulative session `token_usage` (all-zero counters mean session metadata statistics were unavailable, not zero usage). `execution_events` (omitted unless `include_events=true`, `null` for legacy tasks) records `kind` values `created`, `status_changed`, `stage_changed`, `error_recorded`, and `waiting_for_descendants`. Returns `404 NOT_FOUND` when missing, expired, or owned by another user.

**Task timing in details and list entries**

- For a terminal task, elapsed time is `updated_at - created_at` in Unix seconds. For an active task, subtract `created_at` from the current time because `updated_at` only tracks the last update.
- `processing_seconds` covers the time from claiming work to finishing it, including I/O waits. Overlapping intervals count once. The final value is persisted. Treat `null` as unknown, for example before any worker claims the task.
- If two workers run from seconds 2 to 4 and 3 to 5 of a five-second task, processing takes three seconds. The other two seconds estimate scheduling and queue delays. Requeuing resets work item timing, so this difference can include earlier attempts.
- For the recorded completion time, use `include_events=true` on the detail request and read `recorded_at` on the terminal `status_changed` event, if available.

**SDK**: Python `client.get_task(task_id)` · TypeScript `client.getTask(taskId)` · Go `client.GetTask(ctx, taskID)`

### Cancel Task

`POST /api/v1/tasks/{task_id}/cancel` · Auth: `Task owner (ROOT denied)`

Requests cooperative cancellation for `add_resource`, `add_skill`, `compile`, `session_commit`, `admin_reindex`, `snapshot_restore_reindex`, or `directory_expire`. Immediately settles pending/`Inline` work and blocks new QueueFS messages without rolling back completed writes; idempotent on `cancelling` and `cancelled`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `task_id` | Path | string | Yes | `—` | Background task ID to cancel |

**Request**

```bash
curl -X POST http://localhost:1933/api/v1/tasks/uuid-xxx/cancel \
  -H "X-API-Key: your-key"
```

**Response**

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

**Response fields**: Returns `status: "cancelled"` immediately when no work remains, or `"cancelling"` while remote queue work settles (workers poll cancellation every 30s; continue polling `GET /api/v1/tasks/{task_id}`). Errors: `403 PERMISSION_DENIED` for `ROOT`, `404 NOT_FOUND` if missing/expired/other user, `412 FAILED_PRECONDITION` if unsupported task type or already `completed`/`failed`.
**SDK**: Python `client.cancel_task(task_id)` · TypeScript `client.cancelTask(taskId)` · Go `client.CancelTask(ctx, taskID)`

### List Tasks

`GET /api/v1/tasks` · Auth: `Any authenticated user`

Lists visible background tasks ordered newest-first, with optional filtering and cursor pagination.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `task_type` | Query | string | No | `null` | Filter by task type (e.g. `session_commit`, `add_resource`, `compile`) |
| `status` | Query | string | No | `null` | Filter by status (`pending`, `running`, `cancelling`, `completed`, `failed`, `cancelled`) |
| `resource_id` | Query | string | No | `null` | Filter by target URI or session ID |
| `include_internal` | Query | boolean | No | `false` | Include internal Connector (`add_resource`) and Compile (`compile_target_tag`) tasks |
| `limit` | Query | integer | No | `50` | Max tasks per page (`1`–`200`) |
| `pagination` | Query | string | No | `null` | HTTP-only; set `"cursor"` to return `{items, has_more, next_cursor}` instead of an array |
| `cursor` | Query | string | No | `null` | HTTP-only (≤ 2,048 chars); opaque `next_cursor` token from the previous page (keep filters and identity unchanged) |
| `q` | Query | string | No | `null` | HTTP-only (≤ 200 chars, cursor mode only); case-insensitive substring match on `task_id` and Compile `skill`/`to`/`from` |

**Request**

```bash
curl "http://localhost:1933/api/v1/tasks?task_type=session_commit&status=running&limit=20" \
  -H "X-API-Key: your-key"
```

**Response**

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
      "processing_seconds": 3.0,
      "stage": null,
      "result": null,
      "error": null
    }
  ]
}
```

**Response fields**: Default mode returns an array of task records in `result` (omitting `execution_events`). With `pagination=cursor`, `result` is `{"items": [...], "has_more": boolean, "next_cursor": string | null}`.
**SDK**: Python `client.list_tasks(task_type=..., status=..., resource_id=..., limit=...)` · TypeScript `client.listTasks(options)` · Go `client.ListTasks(ctx, opts)`

### Summarize task outcomes

`GET /api/v1/tasks/summary` · Authentication required. Uses the task list’s visibility rules and excludes internal tasks. Counts only completed and failed attempts with terminal timestamps in the trailing 24 hours, independently of list limits or grouping.

**Request parameters**:

| Parameter | Location | Type | Required | Default | Description |
| --- | --- | --- | --- | --- | --- |
| `task_type` | Query | string | No | — | Filter by task type |

```bash
curl -H "X-API-Key: $OPENVIKING_API_KEY" \
  "http://localhost:1933/api/v1/tasks/summary?task_type=session_commit"
```

The response contains the window bounds (`since`, `until`, Unix seconds), `window_seconds`, `completed`, `failed`, `total`, and `success_rate` as a percentage (or `null` if no eligible attempts).

```json
{"status":"ok","result":{"window_seconds":86400,"since":1760000000,"until":1760086400,"completed":8,"failed":2,"total":10,"success_rate":80}}
```

## Runtime Observer

Point-in-time component snapshots. Every endpoint supports `format=table` (default string) or `format=json` (structured object). Scope for `queue`, `lock`, `retrieval`, and `system` is determined automatically by caller role: `ROOT` inspects runtime-wide status, while non-`ROOT` callers automatically inspect the authenticated account. In Python, `client.observer.*` attributes are properties (no `()`) and issue one HTTP request per access.

### Observe Queues

`GET /api/v1/observer/queue` · Auth: `Any authenticated user`

Returns pending, in-progress, processed, requeued, and error counts for the embedding and semantic queues. For non-`ROOT` callers, `pending`/`in_progress` count unfinished non-`Inline` work across all users in the authenticated account; cumulative counters are in-memory per process.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `format` | Query | string | No | `"table"` | `"table"` (formatted string) or `"json"` (structured object) |

**Request**

```bash
curl "http://localhost:1933/api/v1/observer/queue?format=json" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "name": "queue",
    "is_healthy": true,
    "has_errors": false,
    "status": {
      "queues": [
        {
          "queue": "Embedding",
          "pending": 0,
          "in_progress": 0,
          "processed": 10,
          "requeued": 0,
          "errors": 0,
          "total": 10
        },
        {
          "queue": "Semantic",
          "pending": 0,
          "in_progress": 0,
          "processed": 10,
          "requeued": 0,
          "errors": 0,
          "total": 10
        }
      ],
      "total": {
        "pending": 0,
        "in_progress": 0,
        "processed": 20,
        "requeued": 0,
        "errors": 0,
        "total": 20
      }
    }
  }
}
```

**Response fields**: `result.name`, `is_healthy`, `has_errors`, and `status` (formatted table string when `format=table`, or structured queue metrics object when `format=json`).
**SDK**: Python `client.observer.queue` / `client.queue_status(format=...)` · TypeScript `client.queueStatus(format)` · Go `client.QueueStatus(ctx, options...)`

### Observe VikingDB

`GET /api/v1/observer/vikingdb` · Auth: `Any authenticated user`

Returns the authenticated account's vector database status, including vector count, dimension, distance metric, and pure-dense score scale when exposed by the loaded index.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `format` | Query | string | No | `"table"` | `"table"` or `"json"` |

**Request**

```bash
curl "http://localhost:1933/api/v1/observer/vikingdb?format=json" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "name": "vikingdb",
    "is_healthy": true,
    "has_errors": false,
    "status": {
      "backend": "local",
      "collection": "context",
      "index": "default",
      "dimension": 1024,
      "vector_count": 55,
      "distance_metric": "cosine",
      "pure_dense_score_scale": "cosine_affine_0_1"
    }
  }
}
```

**Response fields**: On the local backend, `pure_dense_score_scale` is `"cosine_affine_0_1"` (`clamp((cosine_similarity + 1) / 2, 0, 1)`), `"inner_product"`, or `"one_minus_squared_l2"`; other backends report `"backend_defined"` (`distance_metric` may be `null`). Applies only to pure-dense scores before sparse fusion, time decay, or reranking.
**SDK**: Python `client.observer.vikingdb` / `client.vikingdb_status(format=...)` · TypeScript `client.vikingDBStatus(format)` · Go `client.VikingDBStatus(ctx, options...)`

### Observe Models

`GET /api/v1/observer/models` · Auth: `Any authenticated user`

Returns the authenticated account's resolved VLM, embedding, and rerank model configuration and in-process token usage. `is_healthy` checks configuration resolution only and does not probe upstream providers.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `format` | Query | string | No | `"table"` | `"table"` or `"json"` |

**Request**

```bash
curl "http://localhost:1933/api/v1/observer/models?format=json" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "name": "models",
    "is_healthy": true,
    "has_errors": false,
    "status": {
      "vlm": [],
      "embedding": [],
      "rerank": []
    }
  }
}
```

**Response fields**: `status` holds `vlm`, `embedding`, and `rerank` lists under `format=json` (or a formatted usage summary table under `format=table`).
**SDK**: Python `client.observer.models` / `client.models_status(format=...)` · TypeScript `client.modelsStatus(format)` · Go `client.ModelsStatus(ctx, options...)`

### Observe Locks

`GET /api/v1/observer/lock` · Auth: `Any authenticated user`

Returns distributed path-lock metrics (`active_locks`, `waiting_locks`, `stale_locks_removed`, `conflict_count`). Account-scoped statistics are tracked in local process memory.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `format` | Query | string | No | `"table"` | `"table"` or `"json"` |

**Request**

```bash
curl "http://localhost:1933/api/v1/observer/lock?format=json" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "name": "lock",
    "is_healthy": true,
    "has_errors": false,
    "status": {
      "active_locks": 0,
      "waiting_locks": 0,
      "stale_locks_removed": 0,
      "conflict_count": 0
    }
  }
}
```

**Response fields**: `result.name` (`"lock"`), `is_healthy`, `has_errors`, and lock counters in `status`.
**SDK**: HTTP only.

### Observe Retrieval

`GET /api/v1/observer/retrieval` · Auth: `Any authenticated user`

Returns diagnostic retrieval metrics including query count, result count, score distribution, rerank usage, and latency. Empty search results are valid and keep `is_healthy: true`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `format` | Query | string | No | `"table"` | `"table"` or `"json"` |

**Request**

```bash
curl "http://localhost:1933/api/v1/observer/retrieval?format=json" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "name": "retrieval",
    "is_healthy": true,
    "has_errors": false,
    "status": {
      "total_queries": 12,
      "total_results": 36,
      "zero_result_queries": 1,
      "avg_score": 0.742,
      "rerank_used": 10,
      "rerank_fallback": 0,
      "avg_latency_ms": 48.5
    }
  }
}
```

**Response fields**: `result.name` (`"retrieval"`), `is_healthy`, `has_errors`, and diagnostic query counters in `status` (in-memory per process).
**SDK**: HTTP only.

### Observe Filesystem

`GET /api/v1/observer/filesystem` · Auth: `Any authenticated user`

Returns process-level AGFS/RAGFS mount and filesystem operation statistics.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `format` | Query | string | No | `"table"` | `"table"` or `"json"` |

**Request**

```bash
curl "http://localhost:1933/api/v1/observer/filesystem?format=json" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "name": "filesystem",
    "is_healthy": true,
    "has_errors": false,
    "status": {
      "mounts": []
    }
  }
}
```

**Response fields**: `result.name` (`"filesystem"`), `is_healthy`, `has_errors`, and mount operation statistics in `status`.
**SDK**: HTTP only.

### Observe System Aggregate

`GET /api/v1/observer/system` · Auth: `Any authenticated user`

Aggregates health, error summaries, and component snapshots across all 6 observers (`queue`, `vikingdb`, `models`, `lock`, `retrieval`, `filesystem`). For non-`ROOT` callers, `filesystem` remains in `components` but is excluded from top-level `is_healthy` and `errors`.

**Parameters**

| Parameter | In | Type | Required | Default | Description |
|---|---|---|---|---|---|
| `format` | Query | string | No | `"table"` | `"table"` or `"json"` applied to every component snapshot |

**Request**

```bash
curl "http://localhost:1933/api/v1/observer/system?format=json" \
  -H "X-API-Key: your-key"
```

**Response**

```json
{
  "status": "ok",
  "result": {
    "is_healthy": true,
    "errors": [],
    "components": {
      "queue": {
        "name": "queue",
        "is_healthy": true,
        "has_errors": false,
        "status": {
          "queues": []
        }
      },
      "vikingdb": {
        "name": "vikingdb",
        "is_healthy": true,
        "has_errors": false,
        "status": {
          "backend": "local",
          "vector_count": 55
        }
      },
      "models": {
        "name": "models",
        "is_healthy": true,
        "has_errors": false,
        "status": {
          "vlm": [],
          "embedding": [],
          "rerank": []
        }
      },
      "lock": {
        "name": "lock",
        "is_healthy": true,
        "has_errors": false,
        "status": {
          "active_locks": 0,
          "waiting_locks": 0,
          "stale_locks_removed": 0,
          "conflict_count": 0
        }
      },
      "retrieval": {
        "name": "retrieval",
        "is_healthy": true,
        "has_errors": false,
        "status": {
          "total_queries": 0
        }
      },
      "filesystem": {
        "name": "filesystem",
        "is_healthy": true,
        "has_errors": false,
        "status": {
          "mounts": []
        }
      }
    }
  }
}
```

**Response fields**: `result.is_healthy` (`boolean`), `result.errors` (`string[]`), and `result.components` (map of all 6 `ComponentStatus` objects).
**SDK**: Python `client.observer.system` / `client.get_status(format=...)` · TypeScript `client.getStatus(format)` · Go `client.GetStatus(ctx, options...)`

## Prometheus Metrics

### Scrape Prometheus Metrics

`GET /metrics` · Auth: `None`

Exports process-level runtime metrics and scrape-time VikingBot feedback metrics in Prometheus exposition format. Unauthenticated at OpenViking Server (if protected by a reverse proxy or gateway, configure credentials on the scraper). Does not use the standard JSON envelope.

**Parameters**: None.

**Request**

```bash
curl http://localhost:1933/metrics
```

**Response**

```text
# HELP openviking_http_requests_total Total number of HTTP requests
# TYPE openviking_http_requests_total counter
openviking_http_requests_total{method="GET",route="/api/v1/system/status",status="200"} 12
# HELP openviking_http_inflight_requests Number of inflight HTTP requests
# TYPE openviking_http_inflight_requests gauge
openviking_http_inflight_requests{route="/api/v1/system/status"} 0
```

**Response fields**: Returns `200 OK` with `Content-Type: text/plain; version=0.0.4; charset=utf-8` when Prometheus metrics are enabled, or `404 Not Found` (`text/plain`) with body `Prometheus metrics are disabled.` when disabled.
**SDK**: HTTP only.

## Related Documentation

- [HTTP API & SDK Conventions](overview.md)
- [Monitoring & Observability](../../operate/observability/monitoring.md)
- [CLI Command Reference](../cli/ov.md)
