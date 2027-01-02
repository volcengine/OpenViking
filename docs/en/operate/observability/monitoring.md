---
description: Monitor and diagnose OpenViking with health probes, observer APIs, ov tui, Web Studio, per-request operation telemetry, Prometheus/Grafana, OTLP, and offline traces.
---

# Monitoring and Diagnostics

Choose the right observability entry point based on whether you are checking live readiness, inspecting stored data, debugging a single request, or monitoring trends over time.

| Entry point | Best for | Typical use case |
| --- | --- | --- |
| `/health`, `/ready`, `/api/v1/observer/*` | Liveness, readiness, queue backlog, VikingDB/VLM/lock snapshots | Deployment checks, on-call triage |
| `ov tui` | `viking://` tree, L0/L1 summaries, files, vector records, image preview | Verifying ingestion and vector writes |
| Web Studio (`/studio`) | Usage dashboard, request audit logs, retrieval UI, session browser | Interactive investigation |
| Operation `telemetry` | Per-request latency, tokens, vector/cuVS routing, ingestion stages | Debugging a slow or unexpected call |
| `/metrics` + OTLP | Low-cardinality time series, alerting, Grafana dashboards | Production monitoring and capacity |
| `/api/v1/stats/*` | Analytics statistics (memory health, staleness, extraction) | Offline/periodic quality analysis |

## Health Probes, Observer APIs, `ov tui`, and Web Studio

### Health and Component Snapshots

- `GET /health` (unauthenticated): liveness check returning `{"status": "ok", "healthy": true}`.
- `GET /ready` (unauthenticated): readiness probe checking AGFS, VectorDB, APIKeyManager, Embedding, and Ollama.
- `GET /api/v1/debug/health` (authenticated) and `client.is_healthy()`: quick authenticated health check.
- `X-Process-Time` response header: server processing seconds until response headers flush (excludes streaming body transfer).
- `GET /api/v1/observer/system` (or `client.get_status()`): overall component health and errors. Individual snapshots are exposed at `/api/v1/observer/{queue,vikingdb,models,lock,retrieval,filesystem}` (see [System & Operations API](../../reference/api/system-and-ops.md)). Model observer health checks client state, not upstream credentials or quota.

### Data-Plane Inspection (`ov tui` and Web Studio)

Run `ov tui /` or `ov tui viking://resources` to browse `viking://` trees, inspect `.abstract.md` / `.overview.md` / file contents (including inline previews for `png`, `jpg`, `gif`, `bmp`, `webp`, `tiff`), and verify vector records (`Tab` switches panels, `.` expands/collapses, `v` toggles vector records, `c` counts vectors, `n` loads next page, `q` quits).

Open Web Studio at `http://127.0.0.1:1933/studio` (same origin as the server; sign in with your `X-API-Key` in **Connection & Identity**). Key pages: **Home** (`/studio`: tokens, retrievals, context commits via `/api/v1/console/*`), **Request Logs** (`/studio/request-logs`: filterable audit via `/api/v1/console/audit`), **Resources**, **Retrieval**, and **Sessions**.

## Request-Level Operation Telemetry

Operation telemetry is opt-in and attaches a structured `telemetry.id` + `telemetry.summary` to HTTP responses (`{"telemetry": true}` or `{"telemetry": {"summary": true}}`; summary-only, `{"events": true}` is unsupported).

```bash
curl -X POST http://localhost:1933/api/v1/search/find \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"query": "memory dedup", "limit": 5, "telemetry": true}'
```

For multipart uploads (`POST /api/v1/resources/temp_upload`), pass `-F "telemetry=true"` (optional `-F "upload_mode=shared"` for distributed temp uploads; Python clients can set `upload.mode: "shared"` in `ovcli.conf`, Rust CLI uses `OPENVIKING_UPLOAD_MODE=shared`).

Supported endpoints include `/api/v1/search/{find,search}`, `/api/v1/resources`, `/api/v1/resources/temp_upload`, `/api/v1/skills`, `/api/v1/skills/find`, `/api/v1/skills/{skill_name}`, `/api/v1/sessions*` (create, messages, batch, commit, config), and `/api/v1/content/{write,batch-write,set_tags,batch_set_tags}`. High-level Python SDK methods return only `result`; issue a direct HTTP request (for example via `httpx`) to read `payload["telemetry"]["summary"]`. Note that `session.commit` telemetry covers synchronous archiving/submission, not background memory extraction; resource imports with `wait=false` similarly continue in the background.

### Summary Groups

Always present: `summary.operation`, `summary.status`, `summary.duration_ms`. Optional groups appear only when produced (zero values are typically omitted except cuVS memory estimates):

| Group | Key fields |
| --- | --- |
| `summary.tokens` | `total`, `llm.{input,output,total}`, `embedding.total` |
| `summary.vector` | `searches`, `scored`, `passed`, `returned`, `scanned`, `scan_reason`; plus `vector.cuvs` (algorithm, dtype, `routes`, `filter_kinds`, `micro_batching_*`, `memory.{estimated_peak,free,usable}_bytes_*`, `timings_ms.<stage>.{sum,max}`) |
| `summary.search` | `target_abstract`, `intent_analysis`, `embed_query`, `vector_retrieval` (`duration_ms`), `typed_queries_count` |
| `summary.resource` | Stage timings (`source_execute`, `source_prepare`, `parse_artifact`, `target_resolve`, `update_plan.*`, `content_commit`, `derived_enqueue`, `semantic.{queue_wait,execute}`, `embedding.{queue_wait,execute}`) and `flags.{wait,build_index,summarize,watch_enabled}` |
| `summary.queue` | `semantic` & `embedding` `{processed,requeue_count,error_count}` (wait-mode imports) |
| `summary.semantic_nodes` | `total`, `done`, `pending`, `running` |
| `summary.memory` | `extracted`, `extract.duration_ms`, `candidates.{total,standard}`, `actions.{created,merged,deleted,skipped,failed}`, `actions_by_type`, `stages.*_ms` |
| `summary.errors` | `stage`, `error_code`, `message` |

## Metrics Architecture and Key Families

OpenViking collects metrics through a 4-layer pipeline (`DataSource` → `Collector` → `MetricRegistry` → `Exporter`), serving Prometheus exposition text on unauthenticated `GET /metrics` (disabled by default → `404`; protect at your reverse proxy) and optional OTLP push over gRPC or HTTP.

### Labels and Histogram `bucket_schema`

- **Common labels:** `account_id` (controlled by `account_dimension.metric_allowlist` with trailing `*` prefix wildcards only; fallback `__unknown__`, budget cap `__overflow__`), `route`, `method`, `status`, `operation`, `context_type`, `provider`, `model_name`, `stage`, and `valid` (`"1"` fresh vs `"0"` stale/fallback). Never attach high-cardinality fields (`user_id`, `session_id`, `resource_uri`) as metric labels.
- **Duration histograms:** Python starts at `0.01s` (30 series/label set) and RAGFS at `0.0001s` (36 series/label set) on a 1/2/5 scale through `5,000,000s`. Every histogram series carries `bucket_schema`—**always include `bucket_schema` in `sum by (...)`** when computing percentiles so rolling upgrades never mix incompatible bucket layouts:
  ```promql
  histogram_quantile(0.99,
    sum by (le, bucket_schema, operation) (
      rate(openviking_operation_duration_seconds_bucket[5m])
    )
  )
  ```

### Representative Metric Families

Series appear only when the corresponding subsystem is enabled and emits observations (absence does not guarantee zero):

| Subsystem | Key metric families | Notable labels & semantics |
| --- | --- | --- |
| HTTP & Operations | `openviking_http_requests_total`, `openviking_http_request_duration_seconds`, `openviking_http_inflight_requests`, `openviking_operation_requests_total`, `openviking_operation_duration_seconds` | `account_id, method, route, status, operation` |
| Retrieval & Ingestion | `openviking_retrieval_{requests,results,zero_result,rerank_used,rerank_fallback}_total`, `openviking_retrieval_latency_seconds`, `openviking_resource_imports_total`, `openviking_resource_stage_{total,duration_seconds}`, `openviking_resource_wait_duration_seconds` | Stages: `source_prepare`, `parse_artifact`, `target_resolve`, `update_plan`, `content_commit`, `derived_enqueue`, `semantic_{queue_wait,execute}`, `embedding_{queue_wait,execute}` |
| Vector, Memory & Semantic | `openviking_vector_{searches,scored,passed,returned,scanned}_total`, `openviking_memory_extracted_total`, `openviking_semantic_nodes_total` | `operation, memory_type, status` |
| Models & Tokens | `openviking_model_{calls,tokens}_total`, `openviking_model_aimd_window`, `openviking_{vlm,embedding,rerank}_{calls,tokens_input,tokens_output,tokens}_total`, `openviking_{vlm,embedding,rerank}_call_duration_seconds`, `openviking_{vlm,embedding}_ingestion_tokens_total`, `openviking_embedding_{requests,errors}_total`, `openviking_embedding_latency_seconds`, `openviking_operation_tokens_total` | `*_requests_*` = business requests; `*_calls_*` = provider calls; `aimd_window` tracks adaptive concurrency; aggregate `operation_tokens_total` across `token_type` in PromQL |
| Queues, Executor & Locks | `openviking_queue_{processed,errors}_total`, `openviking_queue_{pending,in_progress}`, `openviking_queue_{process,end_to_end}_duration_seconds`, `openviking_executor_{max_workers,threads,active_tasks,pending_tasks}`, `openviking_executor_{submitted,completed,failed}_total`, `openviking_lock_{active,waiting,stale}`, `openviking_lock_{conflicts,stale_leases_released,descendant_scans,redis_slow_acquisitions}_total`, `openviking_lock_{descendant_scan,redis_acquire}_duration_seconds` | Queue `outcome`: `success`, `failed`, `requeued`, `cancelled`, `exception`; Redis lock slow threshold > 10ms |
| RAGFS & Multi-Write | `openviking_ragfs_operation_{results_total,duration_seconds}`, `openviking_ragfs_cache_{requests,backend_fallbacks,operations,invalidations,errors}_total`, `openviking_ragfs_multiwrite_{background_tasks,pending_events,backend_lag_events,protocol_version,protocol_status}`, `openviking_ragfs_multiwrite_errors_total` | No `account_id`/`mount` labels; multi-write tracks `v2`, `migrating`/`stable`, and per-partition lag |
| Tasks, Cache & Sessions | `openviking_task_{pending,running,completed,failed,cancelling,cancelled}`, `openviking_cache_{hits,misses}_total`, `openviking_session_{lifecycle,archive}_total` | `task_type`, `level`, `account_id, action, status` |
| VikingBot Feedback | `openviking_feedback_{sessions_scanned,responses,tracked_responses,responses_with_feedback,events,thumb_up,thumb_down}_total`, `openviking_feedback_{coverage,thumbs_up_rate,thumbs_down_rate,positive_feedback_rate,negative_feedback_rate,reask_rate,one_turn_resolution_rate}`, `openviking_feedback_channel_*` | Scrape-time snapshot **gauges** (query current values, not `rate()`); alert on `valid="0"` |
| Probes & Encryption | `openviking_{service,api_key_manager,storage,model_provider,async_system,retrieval_backend}_readiness`, `openviking_component_{health,errors}`, `openviking_vikingdb_collection_{health,vectors}`, `openviking_encryption_{component_health,root_key_ready,kms_provider_ready}`, `openviking_encryption_{operations,bytes,auth_failed,key_derivation}_total` | `valid="1"` fresh vs `"0"` stale; `model_provider_readiness` checks client init only |

## Configuration (`server.observability`)

Restart `openviking-server` after modifying observability settings. When using OTLP gRPC (`protocol: "grpc"`), custom `headers` keys must be lowercase (for example `"x-byteapm-appkey"`).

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
            "openviking_operation_requests_total",
            "openviking_operation_duration_seconds",
            "openviking_vlm_calls_total",
            "openviking_rerank_*"
          ]
        },
        "exporters": {
          "prometheus": { "enabled": true },
          "otel": {
            "enabled": false,
            "protocol": "grpc",
            "tls": { "insecure": true },
            "endpoint": "otel-collector:4317",
            "service_name": "openviking-server",
            "export_interval_ms": 10000,
            "headers": {}
          }
        }
      },
      "traces": {
        "enabled": false,
        "protocol": "grpc",
        "tls": { "insecure": true },
        "endpoint": "otel-collector:4317",
        "service_name": "openviking-server",
        "capture_content": true,
        "headers": {}
      },
      "logs": {
        "enabled": false,
        "protocol": "grpc",
        "tls": { "insecure": true },
        "endpoint": "otel-collector:4317",
        "service_name": "openviking-server",
        "headers": {}
      },
      "dump_body": {
        "enabled": false,
        "max_bytes": 4096
      },
      "usage_audit": {
        "enabled": true,
        "sqlite_path": null,
        "timezone": "local"
      }
    }
  }
}
```

- `traces.capture_content`: set to `false` for content-free trace mode (exports span timings, status codes, numeric/boolean metrics, and allowlisted identifier strings only; drops events, links, status descriptions, free-form strings, and HTTP body dumps).
- `dump_body`: attaches truncated HTTP bodies to trace spans (off by default—may capture secrets).
- `usage_audit`: enabled by default for Studio analytics; set a per-instance local `sqlite_path` on multi-instance deployments.
- **Optional JSONL event reporting (`server.observability.reporting`):** Off by default. Enable `reporting.enabled: true` and `file_log.path` to emit structured JSONL events (space/membership changes, `cost_bearer`, `source_task_ids`, `first_contributor_user_id`; excludes prompts, content, and keys; default `telemetry.queue_capacity: 1024`; `reporting.telemetry.deployment.account_id` falls back to `OV_METRICS_ACCOUNT_ID`). On POSIX, new directories/files default to `0700`/`0600` (or `0750`/`0640` with a shared collector group and setgid directory). See [Server Configuration](../../reference/config/server.md).

## Prometheus and Grafana Setup

1. Enable `server.observability.metrics.enabled: true`, restart, and confirm `curl http://localhost:1933/metrics` returns `openviking_*` series.
2. Start the repository's ready-to-run Compose stack (Prometheus on `:30909`, Grafana on `:13000`, demo credentials `admin`/`admin`; restrict bindings to `127.0.0.1` for local use):
   ```bash
   # Option A: OpenViking listening on 0.0.0.0 (uses host.docker.internal)
   docker compose -f examples/grafana/docker-compose.yml up -d

   # Option B: Linux localhost (host network; keeps OpenViking on 127.0.0.1)
   docker compose -f examples/grafana/docker-compose.localhost.yml up -d
   ```
3. Update the scrape port in `examples/grafana/prometheus.yml` or `prometheus.localhost.yml` (the example defaults to `30300`; adjust to `1933` or your actual port) and run `docker compose -f ... restart prometheus`:
   ```yaml
   scrape_configs:
     - job_name: openviking
       metrics_path: /metrics
       static_configs:
         - targets: ["127.0.0.1:1933"]
   ```
4. The Compose stack auto-provisions the Prometheus data source and loads `examples/grafana/openviking_demo_dashboard.json` (reference layout: [grafana-demo-dashboard.png](/grafana-demo-dashboard.png)) plus `OpenViking - Feedback Baseline`. To also import `examples/grafana/openviking_token_demo_dashboard.json`, install the `tim012432-calendarheatmap-panel` Grafana plugin first.

Useful starter PromQL queries in Grafana Explore:

```promql
# Request rate by route and status
sum by (route, status) (rate(openviking_http_requests_total[5m]))

# P95 HTTP latency (keep bucket_schema!)
histogram_quantile(0.95, sum by (le, route, bucket_schema) (rate(openviking_http_request_duration_seconds_bucket[5m])))

# Queue backlog and model calls/s
openviking_queue_pending
rate(openviking_model_calls_total[5m])

# VikingBot feedback coverage (snapshot gauge, do not wrap in rate())
openviking_feedback_coverage{valid="1"}

# Discover all active OpenViking series
{__name__=~"openviking_.*"}
```

## Offline Local Traces and Troubleshooting

For air-gapped environments or support escalations where `telemetry.summary` is insufficient, write OpenTelemetry traces to a local rotating JSONL file:

```json
{
  "server": {
    "observability": {
      "traces": {
        "enabled": true,
        "protocol": "local",
        "service_name": "openviking-server",
        "local_path": "~/.openviking/logs/traces.jsonl",
        "local_rotation_mb": 40,
        "local_backup_count": 2
      }
    }
  }
}
```

Restart the server, reproduce the issue, wait a few seconds (or gracefully stop the server to flush batches), and package `~/.openviking/logs/traces.jsonl*` along with the `trace_id`, time window, reproduction steps, version, and redacted `ov.conf`. An administrator with OTLP access can upload the bundle from a source checkout:

```bash
python tests/upload_offline_trace.py \
  --file /path/to/traces.jsonl \
  --config /path/to/otlp-upload-ov.conf
```

(Pass `--no-include-rotated` to upload only the active file.)

### Common Monitoring Issues

| Symptom | Check & Fix |
| --- | --- |
| `/metrics` returns `404 Prometheus metrics are disabled.` | Set `server.observability.metrics.enabled: true` and restart server |
| Prometheus shows no data while `/metrics` works | Verify port/IP in `prometheus.yml` (replace `host.docker.internal` with host IP on Linux if needed) and check `docker compose logs prometheus` |
| Grafana panels stay empty after import | Confirm Prometheus data source selection, verify `{__name__=~"openviking_.*"}` in Explore, and trigger traffic for lazy-initialized series |
| Probe or feedback metrics show `valid="0"` | Collector failed to refresh and is serving a stale snapshot; check server logs and dependency connectivity |

## Related Documentation

- [System & Operations API](../../reference/api/system-and-ops.md) · [Server Configuration Reference](../../reference/config/server.md) · [FAQ](faq.md)
