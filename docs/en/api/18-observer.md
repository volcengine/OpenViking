# Runtime Observability

The Observer API reports immediate status for queues, the vector database, models, locks, retrieval, and the file system.

## Observer API

The queue, lock, retrieval, and system HTTP endpoints are scoped automatically by caller role: `ROOT` inspects runtime-wide status, while non-`ROOT` callers automatically inspect the authenticated account. Account queue `pending` and `in_progress` count pending and running non-Inline Work across all account users, including work not yet fetched. Work completion removes it from these counts even if ACK fails; runtime counts still come from QueueFS. Account queue cumulative counters, lock statistics, and retrieval statistics use local memory. Model and vector observers already use account providers. For non-`ROOT` callers, system health/errors aggregate the five account components; filesystem remains in the response but is excluded from health/errors. Response fields, formats, resets, and metrics exports remain unchanged.

Python examples below use `SyncHTTPClient`. Observer accessors are properties returning dictionaries: use `client.observer.queue`, without parentheses. Each access makes a request; keep the result when reading several fields.

### observer.queue

#### 1. API Implementation Overview

Get queue system status (embedding and semantic processing queues). Shows pending, in-progress, completed, and error counts for each queue.

**Code Entry Points**:
- `openviking/server/routers/observer.py:observer_queue` - HTTP route
- `openviking/service/debug_service.py:ObserverService.queue` - Core implementation
- `openviking/storage/observers/queue_observer.py` - Queue observer

#### 2. Interface and Parameters

No parameters.

#### 3. Usage Examples

**HTTP API**

```
GET /api/v1/observer/queue
```

```bash
curl -X GET http://localhost:1933/api/v1/observer/queue \
  -H "X-API-Key: your-key"
```

**Python SDK**

```python
status = client.observer.queue
print(status["is_healthy"])
print(status["status"])
```

**TypeScript SDK**

```typescript
console.log(await client.queueStatus());
```

**Go SDK**

```go
status, err := client.QueueStatus(ctx)
if err != nil {
    return err
}
fmt.Println(status["is_healthy"])
```

**CLI**

```bash
ov observer queue
```

**Response Example**

```json
{
  "status": "ok",
  "result": {
    "name": "queue",
    "is_healthy": true,
    "has_errors": false,
    "status": "Queue                 Pending  In Progress  Processed  Errors  Total\nEmbedding             0        0            10         0       10\nSemantic              0        0            10         0       10\nTOTAL                 0        0            20         0       20"
  }
}
```

---

### observer.vikingdb

#### 1. API Implementation Overview

Get VikingDB status. The structured representation also reports the effective vector metric and pure-dense score scale when the backend can determine them from the loaded index.

**Code Entry Points**:
- `openviking/server/routers/observer.py:observer_vikingdb` - HTTP route
- `openviking/service/debug_service.py:ObserverService.account_vikingdb` - Core implementation
- `crates/ov_cli/src/commands/observer.rs` - CLI command

#### 2. Interface and Parameters

| Parameter | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `format` | string | No | `table` | `table` returns the existing human-readable status; `json` returns structured runtime details. |

#### 3. Usage Examples

**HTTP API**

```
GET /api/v1/observer/vikingdb?format=json
```

```bash
curl -X GET 'http://localhost:1933/api/v1/observer/vikingdb?format=json' \
  -H "X-API-Key: your-key"
```

**Python SDK**

```python
status = client.observer.vikingdb
print(status["is_healthy"])
print(status["status"])
```

**TypeScript SDK**

```typescript
console.log(await client.vikingDBStatus());
```

**Go SDK**

```go
status, err := client.VikingDBStatus(ctx)
if err != nil {
    return err
}
fmt.Println(status["is_healthy"])
```

**CLI**

```bash
ov observer vikingdb
```

**Response Example**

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

For the local backend, `pure_dense_score_scale` is `cosine_affine_0_1`, `inner_product`, or `one_minus_squared_l2` for cosine, IP, or L2 respectively. Other backends report `backend_defined`; `distance_metric` is `null` when their loaded metadata does not expose it.

The field describes only a pure-dense vector score. Sparse fusion, time decay, reranking, and other retrieval stages can produce a different final `score` scale. Since v0.4.22, local pure-dense cosine uses `clamp((cosine_similarity + 1) / 2, 0, 1)`, including for existing indexes.

---

### observer.models

#### 1. API Implementation Overview

Get the current account’s VLM and embedding configuration and token-usage information. `is_healthy` is true when the observer resolves that account’s model information without an error; it does not probe every provider. Use `/ready` for the embedding connectivity probe and inspect actual request errors for other models.

**Code Entry Points**:
- `openviking/server/routers/observer.py:observer_models` - HTTP route
- `openviking/service/debug_service.py:ObserverService.models` - Core implementation
- `openviking/storage/observers/models_observer.py` - Models observer
- `crates/ov_cli/src/commands/observer.rs` - CLI command

#### 2. Interface and Parameters

No parameters.

#### 3. Usage Examples

**HTTP API**

```
GET /api/v1/observer/models
```

```bash
curl -X GET http://localhost:1933/api/v1/observer/models \
  -H "X-API-Key: your-key"
```

**Python SDK**

```python
status = client.observer.models
print(status["is_healthy"])
print(status["status"])
```

**TypeScript SDK**

```typescript
console.log(await client.modelsStatus());
```

**Go SDK**

```go
status, err := client.ModelsStatus(ctx)
if err != nil {
    return err
}
fmt.Println(status["is_healthy"])
```

**CLI**

```bash
ov observer models
```

**Response Example**

```json
{
  "status": "ok",
  "result": {
    "name": "models",
    "is_healthy": true,
    "has_errors": false,
    "status": "Account: default\nEmbedding dimension: 1024\nNo model usage data available."
  }
}
```

---

### observer.lock

#### 1. API Implementation Overview

Get distributed lock system status.

**Code Entry Points**:
- `openviking/server/routers/observer.py:observer_lock` - HTTP route
- `openviking/service/debug_service.py:ObserverService.lock` - Core implementation
- `crates/ov_cli/src/commands/observer.rs` - CLI command

#### 2. Interface and Parameters

No parameters.

#### 3. Usage Examples

**HTTP API**

```
GET /api/v1/observer/lock
```

```bash
curl -X GET http://localhost:1933/api/v1/observer/lock \
  -H "X-API-Key: your-key"
```

The public SDKs and CLI do not currently expose a lock-specific observer method. Use the HTTP API for this component; `ov observer system` includes it in the aggregate status.

**Response Example**

```json
{
  "status": "ok",
  "result": {
    "name": "lock",
    "is_healthy": true,
    "has_errors": false,
    "status": "..."
  }
}
```

---

### observer.retrieval

#### 1. API Implementation Overview

Get recorded query counts, result counts, scores, rerank use, and latency. These are diagnostic statistics, not a relevance evaluation. Empty results are valid and do not make the component unhealthy.

**Code Entry Points**:
- `openviking/server/routers/observer.py:observer_retrieval` - HTTP route
- `openviking/service/debug_service.py:ObserverService.retrieval` - Core implementation
- `openviking/storage/observers/retrieval_observer.py` - Retrieval observer
- `crates/ov_cli/src/commands/observer.rs` - CLI command

#### 2. Interface and Parameters

No parameters.

#### 3. Usage Examples

**HTTP API**

```
GET /api/v1/observer/retrieval
```

```bash
curl -X GET http://localhost:1933/api/v1/observer/retrieval \
  -H "X-API-Key: your-key"
```

**CLI**

```bash
ov observer retrieval
```

**Response Example**

```json
{
  "status": "ok",
  "result": {
    "name": "retrieval",
    "is_healthy": true,
    "has_errors": false,
    "status": "..."
  }
}
```

---

### observer.filesystem

#### 1. API Implementation Overview

Get filesystem operation metrics.

**Code Entry Points**:
- `openviking/server/routers/observer.py:observer_filesystem` - HTTP route
- `openviking/service/debug_service.py:ObserverService.filesystem` - Core implementation
- `openviking/storage/observers/filesystem_observer.py` - Filesystem observer
- `crates/ov_cli/src/commands/observer.rs` - CLI command

#### 2. Interface and Parameters

No parameters.

#### 3. Usage Examples

**HTTP API**

```
GET /api/v1/observer/filesystem
```

```bash
curl -X GET http://localhost:1933/api/v1/observer/filesystem \
  -H "X-API-Key: your-key"
```

**CLI**

```bash
ov observer filesystem
```

**Response Example**

```json
{
  "status": "ok",
  "result": {
    "name": "filesystem",
    "is_healthy": true,
    "has_errors": false,
    "status": "..."
  }
}
```

---

### observer.system

#### 1. API Implementation Overview

Get overall system status, including all components (queue, vikingdb, models, lock, retrieval, filesystem).

**Code Entry Points**:
- `openviking/server/routers/observer.py:observer_system` - HTTP route
- `openviking/service/debug_service.py:ObserverService.system` - Core implementation
- `crates/ov_cli/src/commands/observer.rs` - CLI command

#### 2. Interface and Parameters

No parameters.

#### 3. Usage Examples

**HTTP API**

```
GET /api/v1/observer/system
```

```bash
curl -X GET http://localhost:1933/api/v1/observer/system \
  -H "X-API-Key: your-key"
```

**Python SDK**

```python
status = client.observer.system
print(status["is_healthy"])
print(status["components"])
```

**TypeScript SDK**

```typescript
console.log(await client.getStatus());
```

**Go SDK**

```go
status, err := client.GetStatus(ctx)
if err != nil {
    return err
}
fmt.Println(status["is_healthy"])
```

**CLI**

```bash
ov observer system
```

**Response Example**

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
        "status": "..."
      },
      "vikingdb": {
        "name": "vikingdb",
        "is_healthy": true,
        "has_errors": false,
        "status": "..."
      },
      "models": {
        "name": "models",
        "is_healthy": true,
        "has_errors": false,
        "status": "..."
      },
      "lock": {
        "name": "lock",
        "is_healthy": true,
        "has_errors": false,
        "status": "..."
      },
      "retrieval": {
        "name": "retrieval",
        "is_healthy": true,
        "has_errors": false,
        "status": "..."
      },
      "filesystem": {
        "name": "filesystem",
        "is_healthy": true,
        "has_errors": false,
        "status": "..."
      }
    }
  }
}
```

### observer.ttl

#### 1. API overview

Returns read-only directory TTL status: whether TTL is enabled, the writer/reader role, scheduler registration and this process's registration queues, plus per-account cluster/account policies, backfill progress and the size and expiry distribution of the three directory indexes (`user_events`, `peer_events`, `sessions`). The snapshot returns counts and time ranges only; it never returns directory URIs or reset-intent tokens, and never mutates indexes, backfill state or maintenance scheduling.

Only `ROOT` and `ADMIN` may read it, and `ADMIN` callers are scoped to their own account. A deployment without TTL returns `enabled: false` and is reported as healthy.

**Code entrypoints**:
- `openviking/server/routers/observer.py:observer_ttl` - HTTP route
- `openviking/service/debug_service.py:ObserverService.get_ttl_status_async` - component status wrapper
- `openviking/ttl/runtime.py:DirectoryTTL.observe` - read-only snapshot
- `crates/ov_cli/src/commands/observer.rs` - CLI command

#### 2. Endpoint and parameters

| Parameter | Type | Required | Default | Description |
| --- | --- | --- | --- | --- |
| `account_id` | string | No | none | `ROOT` only; omit to report every enumerable account. `ADMIN` is always scoped to its own account. |
| `format` | string | No | `table` | `table` returns the readable status; `json` returns the structured snapshot. |

#### 3. Usage examples

**HTTP API**

```
GET /api/v1/observer/ttl?format=json
```

```bash
curl -X GET 'http://localhost:1933/api/v1/observer/ttl?format=json' \
  -H "X-API-Key: your-key"
```

**CLI**

```bash
ov observer ttl
ov observer ttl --output json
```

**Response example**

```json
{
  "status": "ok",
  "result": {
    "name": "ttl",
    "is_healthy": true,
    "has_errors": false,
    "status": {
      "enabled": true,
      "writer": true,
      "resource_id_hash": "b8cc5e5f",
      "scheduler_registered": true,
      "reporting_started": true,
      "maintenance_started": true,
      "closed": false,
      "scheduled_account_count": 1,
      "pending_initial_account_count": 0,
      "recycle_queued_account_count": 0,
      "registration_retry_depth": 0,
      "registration_dropped_total": 0,
      "next_recycle_after_ms": 1797319191456,
      "scan_limit": 1000,
      "accounts": [
        {
          "account_id": "acme",
          "error": null,
          "policies": {
            "cluster": {"sessions": 30, "user_events": 60},
            "account": {}
          },
          "initial": {
            "done": true,
            "pending": false,
            "discover": false,
            "checkpoint": true,
            "roots_count": 2,
            "reset_required_count": 0
          },
          "indexes": {
            "user_events": {
              "count": 120, "scanned": 120, "truncated": false,
              "oldest_base_ms": 1761955200000, "newest_base_ms": 1796774400000,
              "expired": 3, "due_7d": 5, "due_30d": 40, "due_90d": 72, "later": 0,
              "policy_disabled": 0, "unclassified": 0
            },
            "peer_events": {
              "count": 0, "scanned": 0, "truncated": false,
              "oldest_base_ms": null, "newest_base_ms": null,
              "expired": 0, "due_7d": 0, "due_30d": 0, "due_90d": 0, "later": 0,
              "policy_disabled": 0, "unclassified": 0
            },
            "sessions": {
              "count": 18, "scanned": 18, "truncated": false,
              "oldest_base_ms": 1793949591456, "newest_base_ms": 1797319191456,
              "expired": 1, "due_7d": 0, "due_30d": 17, "due_90d": 0, "later": 0,
              "policy_disabled": 0, "unclassified": 0
            }
          }
        }
      ]
    }
  }
}
```

Expiry buckets are computed from each indexed directory's effective policy: `expired` is already due, `due_7d` / `due_30d` / `due_90d` are due within 7 / 30 / 90 days, `later` is later, `policy_disabled` has no enabled policy, and `unclassified` could not be recognized or its policy could not be read. One index walk reads at most `scan_limit` members (a strict bound); `truncated` is `true` when more members remain.

---

## Related Documentation

- [Metrics](09-metrics.md) - Prometheus scraping
- [System Status](07-system.md) - health and consistency checks
