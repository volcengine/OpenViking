---
description: API reference for health checks, system status, background tasks, runtime observer, and Prometheus metrics.
---

# System, Tasks & Observability API

HTTP and SDK reference for liveness/readiness probes, system status, consistency checks, background tasks, component observers, and Prometheus metrics. See [HTTP API & SDK Conventions](overview.md) for authentication, SDK initialization, and the standard response envelope.

## Endpoint Summary

| Method | Path | Auth | Purpose |
|--------|------|------|---------|
| GET | `/health` | Optional | Liveness probe, version, auth mode, optional identity |
| GET | `/ready` | None | Readiness probe for orchestrators (`200` ready / `503` not ready) |
| GET | `/api/v1/system/status` | Required | Initialization state and authenticated `user` ID |
| POST | `/api/v1/system/consistency` | Required | Verify filesystem/vector-index consistency for a URI subtree |
| POST | `/api/v1/system/wait` | Required | Wait for processing queues or account work to drain |
| GET | `/api/v1/tasks/{task_id}` | Required | Get background task state and optional execution events |
| POST | `/api/v1/tasks/{task_id}/cancel` | Required | Cooperatively cancel a background task |
| GET | `/api/v1/tasks` | Required | List background tasks with filters or cursor pagination |
| GET | `/api/v1/observer/queue` | Required | Embedding and semantic queue metrics |
| GET | `/api/v1/observer/vikingdb` | Required | Vector database status and pure-dense score scale |
| GET | `/api/v1/observer/models` | Required | Account VLM/embedding configuration and token usage |
| GET | `/api/v1/observer/lock` | Required | Distributed lock metrics |
| GET | `/api/v1/observer/retrieval` | Required | Diagnostic query counts, scores, rerank usage, and latency |
| GET | `/api/v1/observer/filesystem` | Required | Filesystem operation metrics |
| GET | `/api/v1/observer/system` | Required | Aggregate health and snapshots across all 6 components |
| GET | `/metrics` | None | Prometheus exposition text (`200` / `404`) |

## System Status

### Health, Readiness & Identity (`GET /health`, `GET /ready`, `GET /api/v1/system/status`)

- **`GET /health`**: Unauthenticated liveness probe returning `status`, `healthy`, `version`, and `auth_mode`. Supplied credentials trigger identity resolution (`account_id`, `user_id`, `role`; invalid credentials fail). In `trusted` mode, sending `X-OpenViking-Account` + `X-OpenViking-User` requires the matching root API key (even on localhost), and `root_api_key_required` is `true`. Any JSON endpoint accepts middleware query `?profile=1` (`1`/`true`/`yes`/`on`) when `server.profile_enabled = true` in `ov.conf`, appending `profile` (`string[]` of `pstats` lines) to that response only.
- **`GET /ready`**: Unauthenticated Kubernetes probe returning `200` when all configured checks pass (`503` otherwise). Checks `agfs` (`{"status":"ok","checks":{"filesystem":"ok"}}`), `vectordb`, `api_key_manager`, `embedding` (startup initialization only, no upstream request), and `ollama` (if configured).
- **`GET /api/v1/system/status`**: Returns `{"initialized": true, "user": "<caller user_id>"}`. Public SDK `get_status()` / `getStatus()` / `GetStatus()` call `/api/v1/observer/system` instead; use HTTP here.

**HTTP API**

```bash
curl "http://localhost:1933/health?profile=1"
curl http://localhost:1933/ready
curl http://localhost:1933/api/v1/system/status -H "X-API-Key: your-key"
```

**Python SDK**

```python
healthy = client.health()
```

**TypeScript SDK**

```typescript
const healthy = await client.health();
```

**Go SDK**

```go
healthy, err := client.Health(ctx)
```

```json
{
  "status": "ready",
  "checks": {
    "agfs": {"status": "ok", "checks": {"filesystem": "ok"}},
    "vectordb": "ok",
    "api_key_manager": "ok",
    "embedding": "ok",
    "ollama": "not_configured"
  }
}
```

### Consistency & Queue Drain (`POST /api/v1/system/consistency`, `POST /api/v1/system/wait`)

| Endpoint | Body Field | Type | Required | Default | Description |
|----------|------------|------|----------|---------|-------------|
| `POST /api/v1/system/consistency` | `uri` | string | Yes | — | Viking URI subtree to verify; returns summary counts plus up to 20 `missing_records` (`missing_records_truncated`) |
| `POST /api/v1/system/wait` | `scope` | string | No | `"runtime"` | `"account"` waits for the account's unfinished non-`Inline` work; `"runtime"` drains queues globally (`timeout` is deprecated and ignored) |

> `POST /api/v1/system/wait` is not scoped to your last request; always inspect each queue's `error_count` and `errors`, or poll `task_id` for a specific import/commit.

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/system/consistency \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources/my-project"}'

curl -X POST http://localhost:1933/api/v1/system/wait \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"scope":"account"}'
```

**Python SDK**

```python
report = client.check_consistency(uri="viking://resources/my-project")
queues = client.wait_processed()
```

**TypeScript SDK**

```typescript
const report = await client.checkConsistency("viking://resources/my-project");
const queues = await client.waitProcessed();
```

**Go SDK**

```go
report, err := client.CheckConsistency(ctx, "viking://resources/my-project")
queues, err := client.WaitProcessed(ctx)
```

```json
{
  "status": "ok",
  "result": {
    "ok": false,
    "expected_count": 3,
    "missing_record_count": 1,
    "missing_records_truncated": false,
    "missing_records": [{"uri": "viking://resources/my-project/README.md", "path": "README.md", "level": 2, "key": "README.md#level=2"}]
  }
}
```

## Background Tasks

Async APIs return an AGFS-persisted `task_id`. Non-terminal states: `pending`, `running`, `cancelling`; terminal states: `completed`, `failed`, `cancelled`. Stopping polling does not cancel a task.

### Inspect & Cancel (`GET /api/v1/tasks/{task_id}`, `POST /api/v1/tasks/{task_id}/cancel`)

- **`GET /api/v1/tasks/{task_id}`**: Optional HTTP query `include_events=true` appends `result.execution_events` (`items`, `dropped_count`, `started_mid_task`), retaining up to 64 events / 32 KiB per task (`seq`, `recorded_at`, `kind`, `status`, `stage`, `operation`, `error`; kinds: `created`, `status_changed`, `stage_changed`, `error_recorded`, `waiting_for_descendants`; legacy tasks return `null`). `stage` is nullable (e.g. Git imports report `queued`, `fetching`, `parsing`, `finalizing`, `processing_queue`). Completed `session_commit` results include per-commit `memories_extracted` and cumulative `token_usage` (all-zero counters indicate unavailable session metadata statistics, not zero usage).
- **`POST /api/v1/tasks/{task_id}/cancel`**: Cooperative cancellation for `add_resource`, `add_skill`, `compile`, `session_commit`, `admin_reindex`, and `snapshot_restore_reindex`. Immediately settles pending/`Inline` work and blocks new QueueFS messages without rolling back completed writes; returns `cancelling` while remote queue work settles (workers poll every 30s) or `cancelled` immediately if idle. Idempotent on `cancelling`/`cancelled`. Owner-only: `403 PERMISSION_DENIED` for `ROOT`, `404 NOT_FOUND` if missing/other user, `412 FAILED_PRECONDITION` if unsupported or terminal.

**HTTP API**

```bash
curl "http://localhost:1933/api/v1/tasks/uuid-xxx?include_events=true" -H "X-API-Key: your-key"
curl -X POST http://localhost:1933/api/v1/tasks/uuid-xxx/cancel -H "X-API-Key: your-key"
```

**Python SDK**

```python
while True:
    task = client.get_task(task_id)
    if task is None or task["status"] in {"completed", "failed", "cancelled"}:
        break
    time.sleep(2)
cancelled = client.cancel_task(task_id="uuid-xxx")
```

**TypeScript SDK**

```typescript
const task = await client.getTask("uuid-xxx");
const cancelled = await client.cancelTask("uuid-xxx");
```

**Go SDK**

```go
task, err := client.GetTask(ctx, "uuid-xxx")
cancelled, err := client.CancelTask(ctx, "uuid-xxx")
```

```json
{
  "status": "ok",
  "result": {"task_id": "uuid-xxx", "task_type": "add_resource", "status": "running", "resource_id": "viking://resources/guide", "stage": "processing_queue"}
}
```

### List Tasks (`GET /api/v1/tasks`)

Default mode returns an array in `result`. With `pagination=cursor`, `result` is `{"items": [...], "has_more": bool, "next_cursor": string|null}` (keep identical filters and identity when passing `cursor`).

| Query Param | Type | Default | Description |
|-------------|------|---------|-------------|
| `task_type` | string | — | Filter by task type (e.g. `session_commit`) |
| `status` | string | — | `pending`, `running`, `cancelling`, `completed`, `failed`, or `cancelled` |
| `resource_id` | string | — | Filter by target URI or session ID |
| `include_internal` | boolean | `false` | Include internal Connector (`add_resource`) and Compile (`ensure_directory_index`) tasks |
| `limit` | integer | `50` | Max records per page (`1`–`200`) |
| `pagination` / `cursor` / `q` | string | — | HTTP-only: `pagination=cursor` enables cursor mode; `cursor` continues page; `q` filters `task_id` and Compile `skill`/`to`/`from` (case-insensitive) |

**HTTP API**

```bash
curl "http://localhost:1933/api/v1/tasks?task_type=session_commit&status=running&limit=20" -H "X-API-Key: your-key"
```

**Python SDK**

```python
tasks = client.list_tasks(task_type="session_commit", status="running", limit=20)
```

**TypeScript SDK**

```typescript
const tasks = await client.listTasks();
```

**Go SDK**

```go
tasks, err := client.ListTasks(ctx, &openviking.ListTasksOptions{TaskType: "session_commit", Status: "running", Limit: 20})
```

```json
{
  "status": "ok",
  "result": [{"task_id": "uuid-xxx", "task_type": "session_commit", "status": "running", "resource_id": "a1b2c3d4", "stage": null, "error": null}]
}
```

## Runtime Observer

Point-in-time component snapshots. Every endpoint accepts `format=table` (default string) or `format=json` (structured object). Endpoints with `scope` accept `runtime` (default) or `account` (invalid values rejected). Python `client.observer.*` attributes are properties (no `()`); each access issues a request.

| Endpoint | Query Params | Python Property | TS / Go SDK | Notes |
|----------|--------------|-----------------|-------------|-------|
| `GET /api/v1/observer/queue` | `format`, `scope` | `client.observer.queue` | `queueStatus()` / `QueueStatus` | Account `pending`/`in_progress` count non-`Inline` work across account users; cumulative stats are in-memory |
| `GET /api/v1/observer/vikingdb` | `format` | `client.observer.vikingdb` | `vikingDBStatus()` / `VikingDBStatus` | `format=json` exposes `distance_metric` and `pure_dense_score_scale` |
| `GET /api/v1/observer/models` | `format` | `client.observer.models` | `modelsStatus()` / `ModelsStatus` | Resolves account model config; does not probe upstream reachability |
| `GET /api/v1/observer/lock` | `format`, `scope` | HTTP only | HTTP only | Distributed lock metrics; account stats are in-memory |
| `GET /api/v1/observer/retrieval` | `format`, `scope` | HTTP only | HTTP only | Diagnostic query metrics; empty results remain healthy |
| `GET /api/v1/observer/filesystem` | `format` | HTTP only | HTTP only | Filesystem operation metrics |
| `GET /api/v1/observer/system` | `format`, `scope` | `client.observer.system` | `getStatus()` / `GetStatus` | Aggregates all 6 components; under `scope=account`, `filesystem` is returned but excluded from health/error aggregation |

For `/api/v1/observer/vikingdb?format=json`, local backends report `pure_dense_score_scale` as `cosine_affine_0_1` (`clamp((cosine_similarity + 1) / 2, 0, 1)`), `inner_product`, or `one_minus_squared_l2`; other backends report `backend_defined` (`distance_metric: null` when unavailable). Applies only to pure-dense scores prior to sparse fusion, time decay, or reranking.

**HTTP API**

```bash
curl "http://localhost:1933/api/v1/observer/vikingdb?format=json" -H "X-API-Key: your-key"
curl "http://localhost:1933/api/v1/observer/system?scope=account" -H "X-API-Key: your-key"
```

**Python SDK**

```python
vdb = client.observer.vikingdb
sys_status = client.observer.system
```

**TypeScript SDK**

```typescript
const [q, vdb, models, sys] = await Promise.all([
  client.queueStatus(), client.vikingDBStatus(), client.modelsStatus(), client.getStatus(),
]);
```

**Go SDK**

```go
sys, err := client.GetStatus(ctx)
```

```json
{
  "status": "ok",
  "result": {
    "name": "vikingdb", "is_healthy": true, "has_errors": false,
    "status": {"backend": "local", "collection": "context", "index": "default", "dimension": 1024, "vector_count": 55, "distance_metric": "cosine", "pure_dense_score_scale": "cosine_affine_0_1"}
  }
}
```

## Prometheus Metrics (`GET /metrics`)

Exports process-level runtime and scrape-time VikingBot feedback metrics. Unauthenticated at OpenViking Server (configure proxy credentials on the scraper if protected). Does **not** use the standard JSON envelope.

- **200 OK** (`Content-Type: text/plain; version=0.0.4; charset=utf-8`): Prometheus exposition text.
- **404 Not Found** (`text/plain`): `Prometheus metrics are disabled.` when disabled.

**HTTP API**

```bash
curl http://localhost:1933/metrics
```

```text
# HELP openviking_http_requests_total Total number of HTTP requests
# TYPE openviking_http_requests_total counter
openviking_http_requests_total{method="GET",route="/api/v1/system/status",status="200"} 12
# HELP openviking_http_inflight_requests Number of inflight HTTP requests
# TYPE openviking_http_inflight_requests gauge
openviking_http_inflight_requests{route="/api/v1/system/status"} 0
```

## Related Documentation

- [HTTP API & SDK Conventions](overview.md)
- [Monitoring & Observability](../../operate/observability/monitoring.md)
- [CLI Command Reference](../cli/ov.md)
