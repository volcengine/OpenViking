# Metrics

OpenViking exposes a machine-oriented, low-cardinality metrics system for Prometheus scraping, OTLP push export, dashboards, and alerting. For server configuration (`server.observability`) and operational troubleshooting, see [Observability & Diagnostics](../guides/05-observability.md); for Prometheus and Grafana setup, see [Using Prometheus and Grafana](../guides/11-grafana-prometheus.md).

## Overview

| Capability | Best For | Output Format | Typical Usage |
| --- | --- | --- | --- |
| `/metrics` | Online monitoring, alerting, trend aggregation (low-cardinality, low-cost) | Prometheus exposition text | Prometheus scraping, Grafana dashboards |
| `/api/v1/observer/*` | Human inspection of point-in-time component snapshots | JSON / status tables | Debugging, health checks |
| `/api/v1/stats/*` | Analytics-oriented statistics unconstrained by scrape cardinality | JSON | Memory health, staleness, session extraction |

## Metrics Architecture

OpenViking's metrics pipeline has four layers:

```text
Business logic / HTTP requests / background tasks
  -> DataSource (event emission / state reads)
  -> Collector (semantic routing + labels + valid=1/0 fallback)
  -> MetricRegistry (metric names, label contracts, account-dimension rules)
  -> Exporter (Prometheus text at /metrics, or OTLP HTTP/gRPC)
```

- **DataSource**: supplies inputs either as **events** emitted on hot paths (retrieval completion, model calls, ingestion stages) or **state reads** sampled before export (queues, locks, probes).
- **Collector**: maps inputs to metric names, attaches labels, and exposes refresh failures via `valid=1/0`.
- **MetricRegistry**: enforces OpenViking metric names, label contracts, and `account_id` cardinality rules. Event counts and durations are accumulated by the OpenTelemetry SDK; cumulative values from RAGFS and state collectors enter as snapshots without being replayed.
- **Exporter**: `/metrics` uses the official Prometheus Python client; OTLP HTTP/gRPC uses the official OpenTelemetry exporters with existing `endpoint`, `headers`, `tls`, and `export_interval_ms` settings.

## Labels, Cardinality, and Histograms

### Common labels

| Label | Meaning | Example |
| --- | --- | --- |
| `account_id` | Tenant dimension (allowlisted families only) | `test-account`, `__unknown__`, `__overflow__` |
| `route` | HTTP route template | `/api/v1/search/find` |
| `method` | HTTP method | `GET`, `POST` |
| `status` | Request or stage status | `200`, `ok`, `error` |
| `operation` | Structured operation name | `search.find`, `resources.add_resource` |
| `context_type` | Retrieval context type | `resource` |
| `provider` | Model or external service provider | `volcengine` |
| `model_name` | Model name | `doubao-seed-1-8-251228` |
| `stage` | Stage label (scoped to its metric family) | Resource: `parse_artifact`; tokens: `embed_query` |
| `valid` | Sample freshness (`1` fresh, `0` stale/fallback) | `1`, `0` |

**Cardinality rules:**

- `account_id` is enabled by default only on controlled allowlisted metric families (an empty allowlist yields `__unknown__`; active tenants beyond `max_active_accounts` fall into `__overflow__`).
- Never place high-cardinality values (`user_id`, `session_id`, `resource_uri`) in metric labels.
- `metric_allowlist` supports only trailing `*` prefix wildcards (for example `openviking_rerank_*`); standalone `*`, mid-string wildcards, globs, and regexes are not supported.
- `stage` semantics depend on the family: `openviking_resource_stage_*` uses ingestion stages (`parse_artifact`, `target_resolve`, `content_commit`), while `openviking_operation_tokens_total` uses token attribution stages (`embed_query`, `rerank`, `vlm`).

### Duration distributions and `bucket_schema`

Python and RAGFS delegate duration aggregation to their OpenTelemetry SDKs with a shared 1/2/5 scale per decade up to `5,000,000s` (~58 days; Python starts at `0.01s`, RAGFS at `0.0001s`; larger observations land in `+Inf`). Boundaries are not timeouts — do not filter slow operations with `< 10` or fixed axis caps.

Prometheus `_bucket`, `_count`, `_sum` series and OTLP histograms automatically attach `bucket_schema` derived from actual bucket boundaries (collectors cannot set it). **Always keep `bucket_schema` when aggregating percentiles or means** so rolling upgrades cannot mix incompatible bucket layouts (legacy series without it form a separate group):

```promql
histogram_quantile(0.99,
  sum by (le, bucket_schema, operation) (
    rate(openviking_operation_duration_seconds_bucket[5m])
  )
)
```

Use `0.95` for P95, and `rate(_sum) / rate(_count)` grouped by `(operation, bucket_schema)` only when count > 0 (leave empty intervals as gaps, not zero). Percentiles are bucket-interpolated estimates. Plan capacity for 30 Prometheus series per Python duration histogram label set and 36 per RAGFS label set.

## Key Metric Families

A series appears only when its feature is enabled, the relevant event occurs, and collection succeeds; an absent series does not necessarily mean zero.

### Requests and Operations

| Metric Family | Type | Common Labels | Meaning |
| --- | --- | --- | --- |
| `openviking_http_requests_total` | Counter | `account_id, method, route, status` | Total HTTP requests |
| `openviking_http_request_duration_seconds` | Histogram | `account_id, method, route, status` | HTTP latency distribution |
| `openviking_http_inflight_requests` | Gauge | `account_id, route` | Current inflight requests (in-process approximation) |
| `openviking_operation_requests_total` | Counter | `account_id, operation, status` | Total structured operations |
| `openviking_operation_duration_seconds` | Histogram | `account_id, operation, status` | Structured operation duration distribution |

### Retrieval and Resource Processing

| Metric Family | Type | Common Labels | Meaning |
| --- | --- | --- | --- |
| `openviking_retrieval_requests_total` | Counter | `account_id, context_type` | Retrieval request count |
| `openviking_retrieval_results_total` | Counter | `account_id, context_type` | Total retrieved results |
| `openviking_retrieval_latency_seconds` | Histogram | `account_id, context_type` | Retrieval latency distribution |
| `openviking_retrieval_zero_result_total` | Counter | `account_id, context_type` | Retrieval zero-result count |
| `openviking_retrieval_rerank_used_total` | Counter | `account_id` | Retrievals that used rerank |
| `openviking_retrieval_rerank_fallback_total` | Counter | `account_id` | Retrieval rerank fallback count |
| `openviking_resource_imports_total` | Counter | `account_id, pipeline, source_type` | Accepted resource import tasks (`pipeline="connector"`, `source_type="repository"` / `"document"`) |
| `openviking_resource_stage_total` | Counter | `account_id, stage, status` | Resource ingestion stage execution count |
| `openviking_resource_stage_duration_seconds` | Histogram | `account_id, stage, status` | Resource ingestion stage duration distribution |
| `openviking_resource_wait_duration_seconds` | Histogram | `account_id, operation` | Resource ingestion wait duration (for example queue wait) |
| `openviking_semantic_summary_degraded_total` | Counter | `account_id, summary_type, error_code` | Semantic summary fallback count by summary type and final error code |

Built-in resource ingestion `stage` values: `source_prepare`, `parse_artifact`, `target_resolve`, `update_plan`, `content_commit`, `derived_enqueue`, `semantic_queue_wait`, `semantic_execute`, `embedding_queue_wait`, `embedding_execute`. Legacy telemetry bridge keys (`request`, `process`, `parse`, `finalize`, `summarize`, `wait`, `watch`) are recognized for backwards compatibility but not emitted by the current builder (`persist` is not mapped).

### Vector, Memory, and Semantic

| Metric Family | Type | Common Labels | Meaning |
| --- | --- | --- | --- |
| `openviking_vector_searches_total` | Counter | `operation` | Vector search count |
| `openviking_vector_scored_total` | Counter | `operation` | Total scored candidates |
| `openviking_vector_passed_total` | Counter | `operation` | Total passed candidates |
| `openviking_vector_returned_total` | Counter | `operation` | Total returned candidates |
| `openviking_vector_scanned_total` | Counter | `operation` | Total scanned candidates |
| `openviking_memory_extracted_total` | Counter | `operation, memory_type` | Extracted memory items split by memory schema type |
| `openviking_semantic_nodes_total` | Counter | `status` | Total semantic nodes |

### Model Calls, Tokens, and AIMD Concurrency

| Metric Family | Type | Common Labels | Meaning |
| --- | --- | --- | --- |
| `openviking_model_calls_total` | Counter | `model_type, provider, model_name` | Unified model call count |
| `openviking_model_tokens_total` | Counter | `model_type, provider, model_name, token_type` | Unified model token count |
| `openviking_model_aimd_window` | Gauge | `model_name, model_type, provider, resource` | Active AIMD concurrency window limit for offline model queues (`model_type` is `vlm` or `embedding`), refreshed before each admitted attempt including AIMD retries with matching series cleanup |
| `openviking_vlm_calls_total` | Counter | `account_id, provider, model_name` | VLM provider call count |
| `openviking_vlm_tokens_input_total` | Counter | `account_id, provider, model_name` | VLM input tokens |
| `openviking_vlm_tokens_output_total` | Counter | `account_id, provider, model_name` | VLM output tokens |
| `openviking_vlm_tokens_total` | Counter | `account_id, provider, model_name` | VLM total tokens |
| `openviking_vlm_ingestion_tokens_total` | Counter | `account_id, source_type` | VLM tokens during ingestion (`repository` / `document`) |
| `openviking_vlm_call_duration_seconds` | Histogram | `account_id, provider, model_name` | VLM call duration distribution |
| `openviking_embedding_requests_total` | Counter | `account_id, status` | Embedding business request count |
| `openviking_embedding_latency_seconds` | Histogram | `account_id, status` | Embedding business request latency |
| `openviking_embedding_errors_total` | Counter | `account_id, error_code` | Embedding error count |
| `openviking_embedding_calls_total` | Counter | `account_id, provider, model_name` | Embedding provider call count (per-call) |
| `openviking_embedding_call_duration_seconds` | Histogram | `account_id, provider, model_name` | Embedding provider call duration (per-call) |
| `openviking_embedding_tokens_input_total` | Counter | `account_id, provider, model_name` | Embedding input tokens (per-call aggregate) |
| `openviking_embedding_tokens_output_total` | Counter | `account_id, provider, model_name` | Embedding output tokens (may be absent if always 0) |
| `openviking_embedding_tokens_total` | Counter | `account_id, provider, model_name` | Embedding total tokens (per-call aggregate) |
| `openviking_embedding_ingestion_tokens_total` | Counter | `account_id, source_type` | Embedding tokens during ingestion (`repository` / `document`) |
| `openviking_rerank_calls_total` | Counter | `account_id, provider, model_name` | Rerank provider call count (per-call) |
| `openviking_rerank_call_duration_seconds` | Histogram | `account_id, provider, model_name` | Rerank provider call duration (per-call) |
| `openviking_rerank_tokens_input_total` | Counter | `account_id, provider, model_name` | Rerank input tokens (per-call aggregate) |
| `openviking_rerank_tokens_output_total` | Counter | `account_id, provider, model_name` | Rerank output tokens (may be absent if always 0) |
| `openviking_rerank_tokens_total` | Counter | `account_id, provider, model_name` | Rerank total tokens (per-call aggregate) |
| `openviking_operation_tokens_total` | Counter | `account_id, operation, stage, token_type` | Operation token attribution (aggregate totals via `sum(...)` in TSDB; no `token_type="all/total"` label) |

`openviking_model_*` provides a unified cross-model view, whereas `openviking_vlm_*` and `openviking_embedding_*` target workload-specific dashboards. `*_requests_*` measures business requests; `*_calls_*`, call duration, and token families measure per-provider calls.

### Queues, Executors, and Locks

| Metric Family | Type | Common Labels | Meaning |
| --- | --- | --- | --- |
| `openviking_queue_processed_total` | Counter | `queue` | Total processed items per queue |
| `openviking_queue_errors_total` | Counter | `queue` | Total error count per queue |
| `openviking_queue_pending` | Gauge | `queue` | Pending queue items |
| `openviking_queue_in_progress` | Gauge | `queue` | In-progress queue items |
| `openviking_queue_process_duration_seconds` | Histogram | `queue, outcome, error_code` | Handler execution time after dequeue (`error_code` populated on `failed` / `exception`, empty otherwise) |
| `openviking_queue_end_to_end_duration_seconds` | Histogram | `queue, outcome` | Enqueue-to-completion latency including wait time |
| `openviking_executor_max_workers` | Gauge | `pool, process_role, worker` | Max workers in asyncio default executor |
| `openviking_executor_threads` | Gauge | `pool, process_role, worker` | Threads created by asyncio default executor |
| `openviking_executor_active_tasks` | Gauge | `pool, process_role, worker` | Default executor tasks currently running |
| `openviking_executor_pending_tasks` | Gauge | `pool, process_role, worker` | Default executor tasks waiting to run |
| `openviking_executor_submitted_total` | Counter | `pool, process_role, worker` | Total tasks submitted to default executor |
| `openviking_executor_completed_total` | Counter | `pool, process_role, worker` | Finished default executor tasks (including failed) |
| `openviking_executor_failed_total` | Counter | `pool, process_role, worker` | Default executor callables that raised exceptions |
| `openviking_lock_active` | Gauge | none | Current published lock leases |
| `openviking_lock_waiting` | Gauge | none | Requests waiting for locks |
| `openviking_lock_stale` | Gauge | none | Cumulative stale lock tokens removed |
| `openviking_lock_conflicts_total` | Counter | none | Observed lock conflicts |
| `openviking_lock_stale_leases_released_total` | Counter | none | Stale leases released |
| `openviking_lock_descendant_scans_total` | Counter | none | Completed descendant scans |
| `openviking_lock_descendant_scan_duration_seconds_total` | Counter | none | Cumulative descendant scan duration |
| `openviking_lock_descendant_scan_duration_seconds` | Histogram | `bucket_schema` | Completed descendant scan duration distribution |
| `openviking_lock_redis_acquire_duration_seconds` | Histogram | `kind, result, bucket_schema` | Redis script round trip incl. decode (`kind`: `tree`/`exact`; `result`: `ok`, `conflict`, `invalid_token`, `invalid_request`, `invalid_response`, `error`) |
| `openviking_lock_redis_slow_acquisitions_total` | Counter | none | Redis acquisition round trips exceeding 10ms (incl. failures) |

- Queue `outcome` is `success`, `failed` (settled failure that can be ACKed), `requeued`, `cancelled`, or `exception` (raised; left unacknowledged).
- Executor metrics cover `loop.run_in_executor(None, ...)` and `asyncio.to_thread(...)` only (excluding custom executors and Rust/RAGFS threads); `failed_total` counts raised exceptions even if caught by callers.
- Redis acquisition metrics cover returned script calls (excluding local validation, manager conflict waiting, and pre-response cancellations); scope/owner/service stay in slow logs.

### RAGFS

RAGFS reads filesystem, cache, multi-backend, and lock snapshots via one native `metrics()` call and replaces Registry values directly (durations sampled in integer nanoseconds and exported as fractional seconds, for example `123 ns = 0.000000123s`).

| Metric Family | Type | Common Labels | Meaning |
| --- | --- | --- | --- |
| `openviking_ragfs_operation_results_total` | Counter | `plugin, operation, status` | Successful and failed operations (`exists=false` is `success`; `replace` uses `rename`) |
| `openviking_ragfs_operation_duration_seconds` | Histogram | `plugin, operation` | Operation duration distribution (Rust OTel SDK; emitted once observed) |
| `openviking_ragfs_cache_requests_total` | Counter | `kind, result` | Query cache hits and misses (`kind="query"`) |
| `openviking_ragfs_cache_backend_fallbacks_total` | Counter | none | Backend loads after cache misses |
| `openviking_ragfs_cache_operations_total` | Counter | `operation` | Cache get/put/delete attempts |
| `openviking_ragfs_cache_invalidations_total` | Counter | none | Completed invalidations |
| `openviking_ragfs_cache_errors_total` | Counter | none | Provider or cache-data errors |
| `openviking_ragfs_cache_operation_duration_seconds_total` | Counter | `operation` | Cumulative get/put/delete duration |
| `openviking_ragfs_multiwrite_background_tasks` | Gauge | none | Active flush runtime (`0` or `1` per mount) |
| `openviking_ragfs_multiwrite_pending_events` | Gauge | none | Events queued, executing, or awaiting retry |
| `openviking_ragfs_multiwrite_errors_total` | Counter | `worker` | Final failures for `flush`, `checkpoint`, `catch_up`, or `gc` |
| `openviking_ragfs_multiwrite_backend_lag_events` | Gauge | `backend, partition` | Sum of `tail - synced_seq` across accounts |
| `openviking_ragfs_multiwrite_protocol_version` | Gauge | `version` | Mount count for closed label `v2` |
| `openviking_ragfs_multiwrite_protocol_status` | Gauge | `status` | Mount count for closed labels `migrating` and `stable` |

These metrics have no `mount` or `account_id` label; cache and multi-backend families appear only when enabled. Python `get_stats()` retains microsecond fields. Any unreadable/invalid protocol, account, or segment manifest rejects the whole snapshot rather than publishing partial zero lag.

### Tasks, Cache, and Sessions

| Metric Family | Type | Common Labels | Meaning |
| --- | --- | --- | --- |
| `openviking_task_pending` | Gauge | `task_type` | Pending tasks in TaskTracker snapshot |
| `openviking_task_running` | Gauge | `task_type` | Running tasks in TaskTracker snapshot |
| `openviking_task_completed` | Gauge | `task_type` | Completed tasks in TaskTracker snapshot |
| `openviking_task_failed` | Gauge | `task_type` | Failed tasks in TaskTracker snapshot |
| `openviking_task_cancelling` | Gauge | `task_type` | Tasks being cancelled in TaskTracker snapshot |
| `openviking_task_cancelled` | Gauge | `task_type` | Cancelled tasks in TaskTracker snapshot |
| `openviking_task_end_to_end_duration_seconds` | Histogram | `task_type, status` | End-to-end duration for terminal tasks (`completed`, `failed`, `cancelled`) |
| `openviking_task_error_events_total` | Counter | `task_type, error_code` | Failed terminal task count by normalized error code |
| `openviking_cache_hits_total` / `openviking_cache_misses_total` | Counter | `level` | Cache hit and miss counts |
| `openviking_session_lifecycle_total` | Counter | `account_id, action, status` | Session lifecycle event count |
| `openviking_session_archive_total` | Counter | `account_id, status` | Session archive count |

### Feedback (VikingBot Snapshot Gauges)

Feedback metrics recompute aggregate snapshots from persisted VikingBot session files at scrape time. All are **Gauges** (even `_total` names) — query current values directly rather than wrapping in `rate()`.

| Metric Family | Type | Common Labels | Meaning |
| --- | --- | --- | --- |
| `openviking_feedback_sessions_scanned_total` | Gauge | `valid` | Bot sessions scanned for current snapshot |
| `openviking_feedback_responses_total` | Gauge | `valid` | Total persisted assistant responses (incl. legacy) |
| `openviking_feedback_tracked_responses_total` | Gauge | `valid` | Responses under feedback contract (`metadata.feedback_events` / `response_outcomes`; rate denominator) |
| `openviking_feedback_responses_with_feedback_total` | Gauge | `valid` | Responses with at least one explicit feedback event |
| `openviking_feedback_events_total` | Gauge | `valid` | Explicit feedback event count |
| `openviking_feedback_thumb_up_total` / `openviking_feedback_thumb_down_total` | Gauge | `valid` | Thumb-up and thumb-down event counts |
| `openviking_feedback_positive_outcomes_total` / `openviking_feedback_negative_outcomes_total` | Gauge | `valid` | Responses classified as positive / negative feedback outcomes |
| `openviking_feedback_reasked_outcomes_total` / `openviking_feedback_resolved_outcomes_total` | Gauge | `valid` | Responses classified as reasked / resolved outcomes |
| `openviking_feedback_follow_up_without_feedback_outcomes_total` | Gauge | `valid` | Responses followed up without explicit feedback |
| `openviking_feedback_coverage` | Gauge | `valid` | Fraction of tracked responses with explicit feedback |
| `openviking_feedback_thumbs_up_rate` / `openviking_feedback_thumbs_down_rate` | Gauge | `valid` | Thumbs-up / thumbs-down share of feedback events |
| `openviking_feedback_positive_feedback_rate` / `openviking_feedback_negative_feedback_rate` | Gauge | `valid` | Positive / negative feedback outcome rates over tracked responses |
| `openviking_feedback_reask_rate` / `openviking_feedback_one_turn_resolution_rate` | Gauge | `valid` | Reask and one-turn resolution rates over tracked responses |
| `openviking_feedback_channel_*` | Gauge | `channel, valid` | Per-channel variants of volume, outcomes, coverage, thumb rates, and one-turn resolution |

```promql
# Overall & per-channel snapshot gauges (filter valid="1")
openviking_feedback_coverage{valid="1"}
openviking_feedback_thumbs_down_rate{valid="1"}
openviking_feedback_one_turn_resolution_rate{valid="1"}
openviking_feedback_channel_coverage{valid="1"}
openviking_feedback_channel_one_turn_resolution_rate{valid="1"}

# Alert on persistent stale / fallback snapshots
max by (job) (openviking_feedback_events_total{valid="0"})
```

### Probes, Health, Encryption, and Observer Aggregates

| Metric Family | Type | Common Labels | Meaning |
| --- | --- | --- | --- |
| `openviking_service_readiness` / `openviking_api_key_manager_readiness` | Gauge | may include `valid` | Main service and API key manager readiness |
| `openviking_storage_readiness` / `openviking_async_system_readiness` / `openviking_retrieval_backend_readiness` | Gauge | `probe, valid` | Storage (`agfs`), async system, and retrieval backend probes |
| `openviking_model_provider_readiness` | Gauge | `provider, valid` | Whether VLM client builds from config (no remote request, quota, or credential check) |
| `openviking_encryption_component_health` / `openviking_encryption_root_key_ready` | Gauge | `valid` | Encryption component health and root key readiness |
| `openviking_encryption_kms_provider_ready` | Gauge | `provider, valid` | KMS provider readiness |
| `openviking_encryption_operations_total` / `openviking_encryption_duration_seconds` | Counter / Histogram | `account_id, operation, status` | Python encrypt/decrypt count and duration |
| `openviking_encryption_bytes_total` / `openviking_encryption_payload_size_bytes` | Counter / Histogram | `account_id, operation` | Python encrypt/decrypt bytes and payload size |
| `openviking_encryption_auth_failed_total` | Counter | `account_id, status` | Encryption auth failures |
| `openviking_encryption_key_derivation_total` / `openviking_encryption_key_derivation_duration_seconds` | Counter / Histogram | `account_id, status` | Key derivation count and duration |
| `openviking_encryption_key_load_duration_seconds` | Histogram | `account_id, status, provider` | Key load duration |
| `openviking_encryption_key_cache_hits_total` / `openviking_encryption_key_cache_misses_total` | Counter | `account_id, provider` | Key cache hits and misses |
| `openviking_encryption_key_version_usage_total` | Counter | `account_id, key_version` | Key version usage count |
| `openviking_component_health` / `openviking_component_errors` | Gauge | `component, valid` | Component health/error state (`queue`, `models`, `lock`, `retrieval`, `vikingdb`, `filesystem`) |
| `openviking_observer_components_total` / `openviking_observer_components_unhealthy` / `openviking_observer_components_with_errors` | Gauge | `valid` | Observer component total, unhealthy, and with-errors counts |
| `openviking_vikingdb_collection_health` / `openviking_vikingdb_collection_vectors` | Gauge | `collection, valid` | Collection health and current vector count |
| `openviking_model_usage_available` | Gauge | `model_type, valid` | Whether usage stats are available (`vlm`, `embedding`, `rerank`) |

- Python encryption metrics do not cover all encrypted RAGFS file I/O; evaluate file throughput alongside RAGFS metrics.
- Global vector and retrieval probes require Cluster VectorDB; model-provider probe requires Cluster VLM.

## Tenant Dimension Configuration

Control `account_id` cardinality under `server.observability.metrics.account_dimension` in `ov.conf`:

```json
{
  "server": {
    "observability": {
      "metrics": {
        "enabled": true,
        "account_dimension": {
          "enabled": true,
          "max_active_accounts": 100,
          "metric_allowlist": [
            "openviking_http_requests_total",
            "openviking_http_request_duration_seconds",
            "openviking_http_inflight_requests",
            "openviking_operation_requests_total",
            "openviking_operation_duration_seconds",
            "openviking_vlm_calls_total",
            "openviking_vlm_call_duration_seconds",
            "openviking_rerank_*"
          ]
        }
      }
    }
  }
}
```

For full `server.observability` and OTLP exporter settings (`protocol`, `tls`, `endpoint`, `export_interval_ms`, `headers`), see [Observability & Diagnostics](../guides/05-observability.md).

## Related Documentation

- [Observability & Diagnostics](../guides/05-observability.md) - `server.observability` config, OTLP exporters, traces, and health probes
- [Using Prometheus and Grafana to View OpenViking Metrics](../guides/11-grafana-prometheus.md) - Prometheus scraping and Grafana dashboards
- [Metrics API](../api/09-metrics.md) - `/metrics` endpoint behavior
- [Architecture Overview](./01-architecture.md) - overall OpenViking architecture
- [Multi-Tenant](./11-multi-tenant.md) - `account/user/peer` isolation model
- [Data Encryption](./10-encryption.md) - storage-layer encryption and isolation
- [VikingBot Feedback Observability Design](https://github.com/volcengine/OpenViking/blob/main/bot/docs/zh/design/vikingbot-feedback-observability-design.md) - feedback observability design background (Chinese)
