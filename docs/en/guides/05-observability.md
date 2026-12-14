# Observability & Diagnostics

Choose an entry point based on the question you need to answer: service readiness, stored data, a single request, or a trend over time.

## Choose the right entry point

| Entry point | Best for | Typical use case |
| --- | --- | --- |
| `/health`, `/ready`, `observer/*` | Service health, queue backlog, VikingDB and VLM status | Deployment validation, on-call checks |
| `ov tui` | `viking://` trees, directory summaries, file content, vector records, image preview | Development debugging, verifying that data actually landed |
| `Web Studio` (`/studio`) | Same-origin web UI: Home trends, Resources browser, Retrieval search, Request Logs | Interactive investigation without typing commands |
| `telemetry` | Per-request duration, token usage, vector retrieval, ingestion stages | Debugging one specific slow or unexpected call |
| `/metrics` | Request trends, error rates, latency distribution, queue and probe state | Prometheus scraping, Grafana dashboards, alert rules |

## Service health and component status

### Health probes and quick check

`/health` provides an unauthenticated liveness check; use `/ready` for readiness checks. Model observer health alone does not verify provider credentials or request success — see [System API](../api/07-system.md).

```bash
curl http://localhost:1933/health
# {"status": "ok", "healthy": true}

curl http://localhost:1933/api/v1/debug/health \
  -H "X-API-Key: your-key"
# {"status": "ok", "result": {"healthy": true}}
```

In Python (`SyncHTTPClient`), use `client.is_healthy()` for a boolean check or `client.get_status()` for the full component report.

### Overall and per-component observer APIs

```bash
curl http://localhost:1933/api/v1/observer/system \
  -H "X-API-Key: your-key"
```

```json
{
  "status": "ok",
  "result": {
    "is_healthy": true,
    "errors": [],
    "components": {
      "queue": {"name": "queue", "is_healthy": true, "has_errors": false, "status": "ok"},
      "vikingdb": {"name": "vikingdb", "is_healthy": true, "has_errors": false, "status": "ok"},
      "models": {"name": "models", "is_healthy": true, "has_errors": false, "status": "ok"},
      "lock": {"name": "lock", "is_healthy": true, "has_errors": false, "status": "ok"},
      "retrieval": {"name": "retrieval", "is_healthy": true, "has_errors": false, "status": "ok"},
      "filesystem": {"name": "filesystem", "is_healthy": true, "has_errors": false, "status": "ok"}
    }
  }
}
```

| Endpoint | Component | Description |
| --- | --- | --- |
| `GET /api/v1/observer/queue` | Queue | Processing queue status |
| `GET /api/v1/observer/vikingdb` | VikingDB | Vector database status |
| `GET /api/v1/observer/models` | Models | VLM, embedding, and rerank model status |
| `GET /api/v1/observer/lock` | Lock | Lock and transaction status |
| `GET /api/v1/observer/retrieval` | Retrieval | Retrieval counts and latency (not a relevance evaluation) |
| `GET /api/v1/observer/filesystem` | Filesystem | Filesystem operation metrics |

### Response time header

`X-Process-Time` reports seconds from request entry to response-header emission (excluding full body streaming):

```bash
curl -v http://localhost:1933/api/v1/fs/ls?uri=viking:// \
  -H "X-API-Key: your-key" 2>&1 | grep -i X-Process-Time
# < X-Process-Time: 0.0023
```

## Use `ov tui` for data-plane inspection

The `ov` CLI includes a TUI file explorer (requires a running server, configured `ovcli.conf`, and an `X-API-Key` with read permission on the target tenant):

```bash
ov tui /
ov tui viking://resources
```

Use it to verify what landed under `viking://resources` and `viking://user` (sessions live under `viking://user/{user_id}/sessions`) and whether vector records were written.

| Key | Action |
| --- | --- |
| `q` | Quit |
| `Tab` | Switch focus between tree and content panels |
| `j` / `k` | Move down / up |
| `.` | Expand or collapse a directory |
| `g` / `G` | Jump to top or bottom |
| `v` | Toggle vector-record view |
| `n` / `c` | Next page / count total vector records for the current URI |

Typical flow: open `ov tui viking://resources`, check that `abstract`, `overview`, or file content renders on the right (supported images — `png`, `jpg`, `jpeg`, `gif`, `bmp`, `webp`, `tiff`, `tif` — preview inline), then press `v` and `c` (and `n` to page) to verify vector records.

## Use Web Studio for web-based investigation

OpenViking Server serves Web Studio at `/studio` on its own port (`http://127.0.0.1:1933/studio`) — no separate process needed. On first use, open **Connection** in the top right and set your `X-API-Key` (the base URL defaults to the same origin). Write operations (`Add Resource`, `Add Memory`, tenant/user management) are gated by the active API key with no separate `--write-enabled` switch.

| Page | Path | Observability use |
| --- | --- | --- |
| Home | `/studio` | Today's token usage, retrieval counts, context-commit trends, agent access summary (`/api/v1/console/*`) |
| Request Logs | `/studio/request-logs` | Audit logs filterable by account, user, agent, or route (`/api/v1/console/audit`) |
| Resources | `/studio/resources` | Browse URIs, inspect directories/files, upload resources |
| Retrieval | `/studio/retrieval` | Run `find` / `search` / `grep` and inspect results |
| Sessions | `/studio/sessions` | Browse session history, message flow, and memory commits |

To inspect per-request `telemetry.summary` for operations such as `find`, `add-resource`, or `session.commit`, read the HTTP response directly via API or SDK as described in [Operation Telemetry Reference](07-operation-telemetry.md).

## Request-level operation telemetry

Pass `"telemetry": true` in a request body to attach a structured summary covering total duration, LLM/embedding tokens, vector search counts/scan volume, resource-ingestion stages, and `session.commit` memory extraction stats:

```bash
curl -X POST http://localhost:1933/api/v1/search/find \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "query": "memory dedup",
    "limit": 5,
    "telemetry": true
  }'
```

For the full field reference and supported operations, see [Operation Telemetry Reference](07-operation-telemetry.md).

## Observability configuration (`server.observability`)

Signal-level observability settings live under `server.observability` in `~/.openviking/ov.conf` (or the `--config` path); restart OpenViking Server after edits:

- `metrics`: Prometheus `/metrics` and OTLP metrics export. Disabled by default (`/metrics` returns `404` with `Prometheus metrics are disabled.`). When enabled, `/metrics` is unauthenticated (`curl http://localhost:1933/metrics`); protect it at your gateway or reverse proxy if needed.
- `traces`: OpenTelemetry trace export (`grpc`, `http`, or `local` JSONL).
- `logs`: OpenTelemetry log export (`grpc` or `http`).
- `dump_body`: attaches filtered, byte-truncated HTTP request/response bodies to the active trace span. Off by default because bodies may contain secrets or high-cardinality content.
- `usage_audit`: per-request usage/cost audit log in SQLite (enabled by default). Set `sqlite_path` to a per-instance local path in multi-instance deployments; `timezone` controls timestamp localization.

```json
{
  "server": {
    "observability": {
      "metrics": {
        "enabled": true,
        "exporters": {
          "prometheus": {
            "enabled": true
          },
          "otel": {
            "enabled": true,
            "protocol": "grpc",
            "tls": {
              "insecure": true
            },
            "endpoint": "otel-collector:4317",
            "service_name": "openviking-server",
            "export_interval_ms": 10000,
            "headers": {}
          }
        }
      },
      "traces": {
        "enabled": true,
        "protocol": "grpc",
        "tls": {
          "insecure": true
        },
        "endpoint": "otel-collector:4317",
        "service_name": "openviking-server",
        "headers": {}
      },
      "logs": {
        "enabled": true,
        "protocol": "grpc",
        "tls": {
          "insecure": true
        },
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

- `headers` has the same shape across `traces`, `logs`, and `metrics.exporters.otel` for custom OTLP auth headers. With `protocol="grpc"`, keys are sent as gRPC metadata and must be lowercase (for example `x-byteapm-appkey`); `protocol="http"` has no such restriction.
- For the metrics architecture, labels, `bucket_schema`, and full `openviking_*` metric catalog, see [Metrics](../concepts/12-metrics.md).
- For Prometheus scraping, Docker Compose, and Grafana dashboards, see [Using Prometheus and Grafana to View OpenViking Metrics](11-grafana-prometheus.md).

## Optional JSONL event reporting

Enable local JSONL event reporting by setting `server.observability.reporting.enabled` to `true` and configuring `server.observability.reporting.file_log.path` in `ov.conf` (disabled by default; restart after changes). An invalid or unwritable path disables Dashboard reporting and logs an error.

```json
{
  "server": {
    "observability": {
      "reporting": {
        "enabled": true,
        "file_log": {
          "path": "/var/log/metric_logs/dashboard.jsonl"
        },
        "telemetry": {
          "queue_capacity": 1024,
          "deployment": {
            "account_id": "cloud-account",
            "resource_id": "library",
            "region": "cn-beijing"
          }
        }
      }
    }
  }
}
```

**Delivery and semantics**

- Events (including `space_change` and `membership_change`) are queued in memory (`reporting.telemetry.queue_capacity`, default `1024`) and written/rotated by a background thread. Failed writes and dropped events are counted without blocking business requests; allow graceful shutdown to drain the queue.
- Each line is one JSON event; point your log collector at the active file and rotated copies. Events exclude document content, prompts, and API keys.
- `space_change` and `membership_change` emit `change_type=deleted` once on the first recorded deletion (reused by background cleanup and retries). Incremental resource re-imports emit a deletion event after each planned deletion succeeds. New files in `resources` and `agent` scopes record `first_contributor_user_id`.
- A VLM call returning a result without usage still reports `call_count=1` with `null` for unknown token fields (known values are summed; aggregate stays `null` when all are unknown).
- **Deployment identity and billing ownership**: set `account_id`, `resource_id`, and `region` under `reporting.telemetry.deployment`; environment variables `OV_METRICS_ACCOUNT_ID`, `OV_RESOURCE_ID`, and `OV_REGION` act as fallbacks (for example, `OV_METRICS_ACCOUNT_ID` supplies `reporting.telemetry.deployment.account_id` when omitted). Original space and member identities stay in `ov_account_id` and `ov_user_id`. The selected VLM or embedding credential supplies `cost_bearer` (`ov`, `customer`, or `unknown`) on successful and failed calls, including failover candidates. ROOT persists `cost_bearer` when provisioning or rotating account model credentials through the configuration API; model sections remain ROOT-only.
- **Shared memory batches**: ownership comes from the current input requests rather than a timer's inherited request context. A model call shared by multiple commits is reported once with `source_task_ids` (empty `task_id`/`request_id` when there is no single confirmed owner) — do not fan it out or double-charge tokens across tasks. File changes recover their unambiguous operation source or use the same multi-source representation; space/member identity comes from the batch's request context.

**Permissions and rotation (`reporting.file_log`)**

- Optional rotation and mode settings live under `server.observability.reporting.file_log`.
- On POSIX systems, newly created directories (including missing intermediate directories) default to `0700` and log files default to `0600` (enforced on creation, rotation, and active-file reopen without altering the process umask; existing parent directories are not auto-chmod-ed).
- For a collector running as a separate user, create a shared log group and setgid directory, then set `directory_mode` to `"0750"` and `file_mode` to `"0640"`. Only `0600`/`0640` for files and `0700`/`0750` for directories are allowed. Check existing directories and historical rotated files separately on upgrade. On Windows, restrict access via deployment ACLs.

## Offline local traces

When `telemetry.summary` is not enough (for example, in offline environments without direct OTLP access), write OpenTelemetry traces to local JSONL files and send them to an administrator or support engineer.

### 1. Enable local trace files

Add the following to `~/.openviking/ov.conf` and restart OpenViking Server:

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

When `~/.openviking/logs/traces.jsonl` reaches `local_rotation_mb`, it rotates to `traces.jsonl.1`, `traces.jsonl.2`, and so on.

### 2. Reproduce, verify, and package

Run the failing operation, wait a few seconds (or gracefully stop the server so the batch exporter flushes), and check the output:

```bash
ls -lh ~/.openviking/logs/traces.jsonl*
tail -n 3 ~/.openviking/logs/traces.jsonl
```

If no file appears or it is empty, verify that the server restarted with the updated `ov.conf`, `enabled` is `true`, `protocol` is `"local"`, and `~/.openviking/logs` is writable.

Package the active and rotated files and send them with the `trace_id` (or reproduction time window and steps), OpenViking version/commit, sanitized config, and related error logs:

```bash
tar czf /tmp/openviking-traces.tgz -C ~/.openviking/logs traces.jsonl*
```

### 3. Administrator upload reference

From the OpenViking repository root on a machine with access to a remote OTLP backend, run the uploader against an `ov.conf` whose `server.observability.traces` uses a remote OTLP protocol (`grpc` or `http`):

```bash
# Uses current ov.conf, uploading rotated files oldest-to-newest by default
python tests/upload_offline_trace.py --file /path/to/traces.jsonl

# Specify a separate upload target config, or upload only the current file
python tests/upload_offline_trace.py \
  --file /path/to/traces.jsonl \
  --config /path/to/upload-ov.conf \
  --no-include-rotated
```

The command prints batch counts, span counts, and uploaded `trace_ids` for follow-up analysis in the trace backend.

## Related Documentation

- [Using Prometheus and Grafana to View OpenViking Metrics](11-grafana-prometheus.md) - Prometheus scraping and Grafana dashboard setup
- [Metrics](../concepts/12-metrics.md) - metrics architecture, labels, and full `openviking_*` catalog
- [Operation Telemetry Reference](07-operation-telemetry.md) - request-level structured tracing
- [System API](../api/07-system.md) - system and observer API reference
- [Deployment](03-deployment.md) - server setup
- [Authentication](04-authentication.md) - API key setup
