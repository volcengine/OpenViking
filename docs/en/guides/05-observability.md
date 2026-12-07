# Observability & Diagnostics

Choose an entry point based on the question you need to answer: service readiness, stored data, a single request, or a trend over time.

## Choose the right entry point

| Entry point | Best for | Typical use case |
| --- | --- | --- |
| `/health`, `/ready`, `observer/*` | service health, queue backlog, VikingDB and VLM status | deployment validation, on-call checks |
| `ov tui` | `viking://` trees, directory summaries, file content, vector records, image preview for supported image files | development debugging, verifying that data actually landed |
| `Web Studio` (`/studio`) | same-origin web UI on the OV server: Home shows token / retrieval / context-commit trends; Resources browses URIs; Retrieval runs find; Request Logs shows audit | interactive investigation without typing every command |
| `telemetry` | per-request duration, token usage, vector retrieval, ingestion stages | debugging one specific slow or unexpected call |
| `/metrics` | request trends, error rates, latency distribution, queue and probe state | Prometheus scraping, Grafana dashboards, alert rules |

## Service health and component status

### Health check

`/health` provides a simple liveness check and does not require authentication. The following response is an excerpt. Use `/ready` for readiness checks. Model observer health alone does not verify provider credentials or request success; see [System Status](../api/07-system.md).

```bash
curl http://localhost:1933/health
```

```json
{"status": "ok", "healthy": true}
```

### Overall system status

**Python HTTP SDK (`SyncHTTPClient`)**

```python
status = client.get_status()
print(f"Healthy: {status['is_healthy']}")
print(f"Errors: {status['errors']}")
```

**HTTP API**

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
      "queue": {"name": "queue", "is_healthy": true, "has_errors": false, "status": "..."},
      "vikingdb": {"name": "vikingdb", "is_healthy": true, "has_errors": false, "status": "..."},
      "models": {"name": "models", "is_healthy": true, "has_errors": false, "status": "..."},
      "lock": {"name": "lock", "is_healthy": true, "has_errors": false, "status": "..."},
      "retrieval": {"name": "retrieval", "is_healthy": true, "has_errors": false, "status": "..."},
      "filesystem": {"name": "filesystem", "is_healthy": true, "has_errors": false, "status": "..."}
    }
  }
}
```

### Component status

| Endpoint | Component | Description |
| --- | --- | --- |
| `GET /api/v1/observer/queue` | Queue | Processing queue status |
| `GET /api/v1/observer/vikingdb` | VikingDB | Vector database status |
| `GET /api/v1/observer/models` | Models | VLM, embedding, and rerank model status |
| `GET /api/v1/observer/lock` | Lock | Lock and transaction status |
| `GET /api/v1/observer/retrieval` | Retrieval | Retrieval counts and latency; not a relevance evaluation |
| `GET /api/v1/observer/filesystem` | Filesystem | Filesystem operation metrics |

For example:

```bash
curl http://localhost:1933/api/v1/observer/queue \
  -H "X-API-Key: your-key"
```

### Quick health check

**Python HTTP SDK (`SyncHTTPClient`)**

```python
if client.is_healthy():
    print("System OK")
```

**HTTP API**

```bash
curl http://localhost:1933/api/v1/debug/health \
  -H "X-API-Key: your-key"
```

```json
{"status": "ok", "result": {"healthy": true}}
```

### Response time

`X-Process-Time` reports seconds from request entry to response-header emission. For streamed responses, it does not include the time needed to send the full body:

```bash
curl -v http://localhost:1933/api/v1/fs/ls?uri=viking:// \
  -H "X-API-Key: your-key" 2>&1 | grep -i X-Process-Time
# < X-Process-Time: 0.0023
```

This layer answers "is the service up, blocked, or unhealthy?" If you want to inspect what happened inside one request, move on to telemetry.

## Use `ov tui` for data-plane inspection

The `ov` CLI includes a dedicated TUI file explorer:

```bash
ov tui /
```

You can also start from a specific scope:

```bash
ov tui viking://resources
```

Prerequisites:

- OpenViking Server is running
- `ovcli.conf` is configured
- the current `X-API-Key` can read the target tenant data

This TUI is useful for two kinds of inspection:

- checking what actually exists under `viking://resources` and `viking://user`
  (sessions live under `viking://user/{user_id}/sessions`)
- checking whether vector records for a URI were actually written, and how many there are

Common keys:

- `q`: quit
- `Tab`: switch focus between the tree and content panels
- `j` / `k`: move up and down
- `.`: expand or collapse a directory
- `g` / `G`: jump to the top or bottom
- `v`: toggle vector-record view
- `n`: load the next page in vector-record view
- `c`: count total vector records for the current URI

A typical debugging flow is:

1. Run `ov tui viking://resources` and locate the target document or directory.
2. Confirm the right-side panel shows `abstract`, `overview`, or file content (supported image files — `png`, `jpg`, `jpeg`, `gif`, `bmp`, `webp`, `tiff`, `tif` — are rendered inline as a preview).
3. Press `v` to inspect vector records for that URI.
4. Press `c` to get the total count, and `n` to keep paging if needed.

TUI is primarily for data-plane inspection. It helps answer "did the resource really land?" and "were vectors really written?" but it does not directly show token totals or per-stage request timing.

## Use Web Studio for web-based investigation

The OV server serves the Web Studio frontend at `/studio` on its own port — no separate process to start.

```text
http://127.0.0.1:1933/studio
```

On first use, open the Connection dialog in the top right and set your `X-API-Key`. The base URL defaults to the current same origin (the URL you loaded `/studio` from).

The most useful pages for observability are:

- `Home` (`/studio`): today's token usage, retrieval counts, context-commit trends, agent access summary — backed by the `/api/v1/console/*` BFF
- `Request Logs` (`/studio/request-logs`): audit logs filterable by account / user / agent / route, backed by `/api/v1/console/audit`
- `Resources` (`/studio/resources`): browse URIs, view directories and files, upload resources
- `Retrieval` (`/studio/retrieval`): run find / search / grep requests and inspect results
- `Sessions` (`/studio/sessions`): browse session history, inspect message and memory commit flow

Write operations (`Add Resource`, `Add Memory`, tenant/user administration) are gated by the API key currently signed in — there's no separate `--write-enabled` switch.

From an observability standpoint, Studio reads dashboard summaries, token series, context commits, and audit logs through `/api/v1/console/*`. To inspect `telemetry.summary` for operations such as `find`, `add-resource`, and `session commit`, read the complete HTTP response as shown in [Operation Telemetry](07-operation-telemetry.md).

Studio is best for interactive click-through debugging. If you need to feed observability data into your own logs or automation, prefer the HTTP API or SDK and request telemetry explicitly.

## Request-level telemetry

The public request-tracing feature in OpenViking is called `operation telemetry`. It attaches a structured summary to a response so you can inspect things like:

- total duration
- LLM and embedding token usage
- vector search counts, scan volume, and returned results
- resource-ingestion stages
- memory extraction stats for `session.commit`

The most common way to request it is to pass:

```json
{"telemetry": true}
```

For example:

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

For the full field reference, supported operations, and more examples, see:

- [Operation Telemetry Reference](07-operation-telemetry.md)

## Generate a local trace and submit it for troubleshooting

If `telemetry.summary` in the response is not enough to diagnose a problem, you can ask OpenViking to write OpenTelemetry traces to a local JSONL file. The user submits the JSONL file and the problematic `trace_id` to an administrator/support engineer, and the administrator uploads it to the troubleshooting environment for analysis. This is useful for offline customer environments, environments that cannot directly reach an OTLP backend, or cases where support needs the exact reproduction trace.

### 1. Enable local trace output

On the machine running OpenViking Server, edit `~/.openviking/ov.conf` (or the config file passed with `--config`) and add or adjust:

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

Restart OpenViking Server after editing the config. The default local trace file is:

```text
~/.openviking/logs/traces.jsonl
```

When the file reaches `local_rotation_mb`, it rotates like this:

```text
~/.openviking/logs/traces.jsonl.2
~/.openviking/logs/traces.jsonl.1
~/.openviking/logs/traces.jsonl
```

### 2. Reproduce the issue and confirm that traces were written

After restarting the server, run the operation that reproduces the issue, such as `find`, resource ingestion, `session commit`, or an agent call. When the operation finishes, wait a few seconds, or gracefully stop the server so the batch exporter can flush, then check the file:

```bash
ls -lh ~/.openviking/logs/traces.jsonl*
tail -n 3 ~/.openviking/logs/traces.jsonl
```

If no file is created or the file is empty, check:

- the server was restarted and loaded the updated `ov.conf`
- `server.observability.traces.enabled` is `true`
- `server.observability.traces.protocol` is `"local"`
- the process can write to `~/.openviking/logs`

### 3. Submit the trace file to an administrator

This step is normally split between the **user who submits the evidence** and the **administrator/support engineer who uploads and investigates it**:

1. The user does not need to upload directly to the troubleshooting backend. Submit the local JSONL file to the administrator/support engineer.
2. If you already know the problematic `trace_id`, submit it together with the JSONL file.
3. If you do not know the exact `trace_id`, provide the reproduction time window, steps, and related request/error logs so the administrator can locate it in the file.

Submit the current file and rotated files when available:

```text
~/.openviking/logs/traces.jsonl
~/.openviking/logs/traces.jsonl.1
~/.openviking/logs/traces.jsonl.2
```

You can also package them first:

```bash
cd ~/.openviking/logs
tar czf /tmp/openviking-traces.tgz traces.jsonl*
```

Include the following for the administrator/support engineer:

- the `traces.jsonl*` files, or the packaged `openviking-traces.tgz`
- the problematic `trace_id`, if known
- the time window and steps used to reproduce the issue
- OpenViking version/commit, startup command, and relevant config with secrets removed
- related error logs or request IDs, if available

#### Administrator upload reference

From the repository root on a machine with the OpenViking source checkout and access to the remote OTLP troubleshooting environment, the administrator runs:

```bash
python tests/upload_offline_trace.py \
  --file /path/to/traces.jsonl
```

The upload tool reads the current environment's `ov.conf` as the **upload target configuration**, so that config must use a remote OTLP trace exporter, for example:

```json
{
  "server": {
    "observability": {
      "traces": {
        "enabled": true,
        "protocol": "grpc",
        "tls": {
          "insecure": true
        },
        "endpoint": "otel-collector:4317",
        "service_name": "openviking-server",
        "headers": {}
      }
    }
  }
}
```

If the current `ov.conf` is not the upload target config, prepare a separate upload config and pass it with `--config`:

```bash
python tests/upload_offline_trace.py \
  --file /path/to/traces.jsonl \
  --config /path/to/upload-ov.conf
```

By default, rotated files are uploaded from old to new, for example `traces.jsonl.2`, `traces.jsonl.1`, and `traces.jsonl`. To upload only the current file:

```bash
python tests/upload_offline_trace.py \
  --file /path/to/traces.jsonl \
  --no-include-rotated
```

After a successful upload, the tool prints the uploaded trace IDs. The administrator can continue troubleshooting with the `trace_id` submitted by the user or with the reproduction time window:

```text
Uploaded:
  batches: 12
  spans: 345
  trace_ids: 3
    0123456789abcdef0123456789abcdef
    ...
```

## Use `/metrics` for time-series observability

`/metrics` is OpenViking's time-series metrics endpoint for the Prometheus scraping model. It is well suited for questions like:

- Has HTTP traffic increased abnormally over the last few minutes?
- Is the error rate for a route or operation continuing to rise?
- Is latency distribution getting worse?
- Is queue backlog starting to build up?
- Have key dependencies, probes, or model providers become unhealthy?

Compared with `observer/*`, `/metrics` is better for **trends, aggregation, and alerting**. `observer/*` is better for inspecting the current point-in-time state by hand.

Compared with `telemetry`, `/metrics` focuses on **aggregated time series**, while `telemetry` focuses on **what happened inside one specific request**.

### Enable metrics quickly

`/metrics` is disabled by default. When the metrics subsystem is not enabled, the endpoint returns `404` with the message `Prometheus metrics are disabled.`.

You do not need the full configuration to get started. Enabling the master switch under the `server` section is enough.

**Minimal config (recommended)**

Add the following to `~/.openviking/ov.conf` (or the path passed via `--config`):

```json
{
  "server": {
    "observability": {
      "metrics": {
        "enabled": true
      }
    }
  }
}
```

Restart OpenViking Server after editing the config.

### Observability config hierarchy

OpenViking groups signal-level observability configuration under `server.observability`:

- `server.observability.metrics`: metrics subsystem and exporters
- `server.observability.traces`: trace export configuration
- `server.observability.logs`: log export configuration
- `server.observability.dump_body`: attaches HTTP request/response bodies (filtered by content-type, truncated by bytes) as attributes on the active trace span so they can be inspected in trace UIs. Off by default — bodies may contain secrets and high-cardinality content
- `server.observability.usage_audit`: per-request usage/cost audit log, stored in SQLite. `sqlite_path` overrides the database location (use a per-instance local path for multi-instance deployments); `timezone` controls timestamp localization. Enabled by default

Example:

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

Notes:

- `headers` forwards custom OTLP request headers or gRPC metadata to the exporter.
- This is useful when an OTLP backend requires extra auth headers for direct ingestion.
- The `headers` shape is the same across `traces`, `logs`, and `metrics.exporters.otel`.
- When `protocol="grpc"`, `headers` are sent as gRPC metadata and keys should be lowercase, for example `x-byteapm-appkey`; this restriction does not apply to `protocol="http"`.

For full fields, supported ranges, and more examples, see:

- [Metrics](../concepts/12-metrics.md)

### Access `/metrics` directly

When enabled, `/metrics` is an unauthenticated scrape endpoint:

```bash
curl http://localhost:1933/metrics
```

If your deployment protects `/metrics` at the gateway, reverse proxy, or service discovery layer, attach auth according to the deployment environment.

### Prometheus scrape example

The most common setup is to let Prometheus scrape it on a schedule:

```yaml
scrape_configs:
  - job_name: openviking
    metrics_path: /metrics
    static_configs:
      - targets: ["localhost:1933"]
```

### Import and view the dashboard in Grafana

Once Prometheus is successfully scraping `/metrics`, the next common step is to import the OpenViking demo dashboard into Grafana.

**Step 1: Confirm that Prometheus is already scraping `/metrics`**

Before importing the dashboard, make sure the Prometheus data source can already query OpenViking metrics. The quickest checks are:

- run `openviking_http_requests_total` in the Prometheus UI
- or run `openviking_service_readiness`
- if either query returns time series, scraping works; each dashboard panel still needs its own metric samples and matching filters

If there is no data yet, go back to the Prometheus scrape configuration above and verify `targets`, `metrics_path`, and network connectivity first.

**Step 2: Import the official demo dashboard into Grafana**

The OpenViking repository already includes ready-to-import dashboard JSON:

- [openviking_demo_dashboard.json](https://github.com/volcengine/OpenViking/blob/main/examples/grafana/openviking_demo_dashboard.json)
- [openviking_token_demo_dashboard.json](https://github.com/volcengine/OpenViking/blob/main/examples/grafana/openviking_token_demo_dashboard.json) (Note: this dashboard depends on the `tim012432-calendarheatmap-panel` Grafana plugin. Install it before importing to ensure panels render correctly.)

You can import it with the following steps:

1. Sign in to Grafana.
2. Open `Dashboards` from the left-side menu.
3. Click `New` or `Import` in the top-right corner.
4. Upload the JSON file, or paste the contents of the linked file.
5. Select Prometheus as the data source on the import screen.
6. Click `Import` to finish.

If the dashboard imports but panels are empty, the first two things to verify are:

- whether Grafana is bound to the correct Prometheus data source
- whether Prometheus is actually scraping `openviking_*` metrics

**Step 3: What to look at after the dashboard opens**

After import, the most useful panels usually come from these metric families:

- `openviking_http_*`: HTTP request volume, latency, and inflight requests
- `openviking_operation_*`: structured operation success rates and latency
- `openviking_queue_*`: queue throughput, backlog, and in-progress work
- `openviking_*_readiness`: dependency and probe health state

A beginner-friendly viewing order is:

1. Start with readiness and health panels to confirm that the system and dependencies are generally healthy.
2. Move to HTTP and operation panels to see whether traffic, error rates, or latency have changed.
3. Then inspect queue panels to determine whether async work is backing up.
4. Finally, narrow the scope with labels such as `account_id`, `route`, and `status`.

**Step 4: What the final result looks like**

After a successful import, you should see a dashboard centered on OpenViking requests, queues, probes, model calls, and overall system state. For a visual reference, see:

- [grafana-demo-dashboard.png](/grafana-demo-dashboard.png)

This screenshot helps you quickly verify whether the imported layout looks correct. If the dashboard structure matches but some panels are empty, it usually means the corresponding metrics have not produced samples yet, or the filters do not match the current traffic.

### Understanding common labels

The most common labels you will use while investigating dashboards are:

- `account_id`: tenant dimension label. It is only enabled on controlled allowlisted metric families. Unidentified requests fall into `__unknown__`, and values beyond the active-tenant budget fall into `__overflow__`
- `route`: HTTP route template, for example `/api/v1/search/find`
- `status`: request or stage status, such as `200`, `ok`, or `error`
- `valid`: whether the sample came from a successful refresh; `valid="0"` usually indicates a fallback or stale sample

### When to use `/metrics` vs. other entry points

- To check whether the service is healthy and which component is currently unhealthy, start with `/health` and `observer/*`
- To verify whether resources really landed and vectors were actually written, use `ov tui`
- To inspect why one specific request was slow, where tokens went, or which stage blocked resource processing, use `telemetry`
- To inspect whether request volume, error rates, or latency are degrading over time, use `/metrics`

## Optional event reporting

Enable `server.observability.reporting.enabled` and
`server.observability.reporting.telemetry.enabled` in `ov.conf`.
Set `reporting.file_log.path` for local JSONL output. A non-empty
`reporting.kafka` selects Kafka as the sole output, including when `file_log`
is also configured. With `kafka` omitted or set to `{}`, the exporter uses the
configured file output. If both outputs are missing, the exporter logs a
configuration error and stays off. For Kafka output, install
`openviking[reporting]` and specify the broker, topic, and required authentication
settings. Reporting is disabled by default.

The exporter uses an in-memory queue. `telemetry.queue_capacity` must be a positive
integer (default `1024`). Space and member changes enter the same queue as other
events. The file worker handles JSONL writes and rotation in the background.
The Kafka worker submits a batch to the producer before waiting for individual
acknowledgments. It retries failures to enqueue a send with the producer and
counts failed or timed-out acknowledgments as delivery failures. Full queues,
write failures, and process termination can lose events. Business requests can
continue. The exporter records failed and dropped event counts and surfaces known
delivery failures on flush and shutdown. Allow a graceful shutdown to drain the
queue before stopping the process. Use this exporter for best-effort analytics.

For `space_change` and `membership_change`, `change_type=deleted` marks the first
recorded deletion. Background cleanup and its retries reuse this deletion state,
so the event is generated once. A VLM call that returns a result without usage
still reports `call_count=1` and leaves the unknown token fields as `null`.
Sum known usage values and keep the aggregate `null` when all values are unknown.
New files in the `resources` and `agent` scopes record the creating user as
`first_contributor_user_id`.

Deployments may set `account_id`, `resource_id` and `region` in `reporting.telemetry.deployment`.
`OV_METRICS_ACCOUNT_ID`, `OV_RESOURCE_ID` and `OV_REGION` remain fallback values.
Original space and member identities remain in `ov_account_id` and `ov_user_id`.
Set `OV_MODEL_COST_BEARER` to `customer` or `ov`
only when the deployment knows who owns its model credentials. Otherwise the
owner stays `unknown`. For mixed credentials, trusted provisioning should set
`cost_bearer` (`ov`, `customer`, or `unknown`) on each VLM or embedding credential.
The selected credential's metadata follows successful and failed calls, including
failover candidates. An explicit `unknown` remains unknown; endpoint rules or a
deployment default cannot relabel it. Only legacy calls without credential metadata
use precise `telemetry.model_cost_bearers` rules and then the deployment default;
conflicting rules stay `unknown`. Events exclude document content, prompts and API keys.

Shared memory batches derive reporting ownership from the current input requests,
not the long-lived timer's inherited request context. A model call shared by several
commits is exported once with `source_task_ids` listing the known input Tasks;
`task_id` and `request_id` are empty when there is no single confirmed owner. Do
not fan out that call or charge its full token usage to every listed Task. File
changes recover their trusted operation source when it is unambiguous; a write
that actually combines multiple Tasks uses the same multi-source representation.
Space/member identity still comes from the batch's request context. Incremental
resource re-imports also emit a deletion event after each planned deletion succeeds.

When ROOT provisions or rotates account model credentials through the configuration API,
`cost_bearer` is persisted with each credential and reaches the selected VLM or embedding
client. Model sections remain ROOT-only; account admins and members cannot set billing
ownership through the configuration API.

Example Kafka reporting section in `ov.conf`:

```json
{
  "server": {
    "observability": {
      "reporting": {
        "enabled": true,
        "kafka": {
          "bootstrap_servers": "broker.example:9092",
          "topic": "metric-log",
          "security_protocol": "PLAINTEXT"
        },
        "telemetry": {
          "enabled": true,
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

For local output, replace the `kafka` object in the example with this `file_log` object:

```json
{
  "file_log": {
    "path": "/var/log/metric_logs/metric.log",
    "directory_mode": "0700",
    "file_mode": "0600",
    "rotation_interval_hours": 1,
    "backup_count": 168
  }
}
```

Each line contains one JSON event. Point your log collector at the active file and
its rotated copies. Restart OpenViking after updating the reporting configuration.

On POSIX systems, new log directories, including missing intermediate directories,
default to `0700`, and log files default to `0600`. File permissions are restricted
at creation, including after rotation or another worker reopening the active file.
Reopening an existing active log also restricts its permissions. The reporter does
not change the process-wide umask; the deployment's umask can further restrict new
directory permissions.

The default permits the service user and appropriately privileged collectors to
read events. For a collector running as a separate user, provision a dedicated log
group and directory shared with the service, then explicitly set `directory_mode`
to `"0750"` and `file_mode` to `"0640"`. Set the directory's setgid bit so newly
rotated files inherit that group. Files only allow `0600` or `0640`; directories
only allow `0700` or `0750`, preventing access by other local users. Existing parent
directories are not chmod-ed automatically, to avoid changing shared directories.
When upgrading, check existing directories and historical rotated files separately.
On Windows, configure the deployment's ACLs to restrict access.

## Related Documentation

- [Deployment](03-deployment.md) - server setup
- [Authentication](04-authentication.md) - API key setup
- [Operation Telemetry Reference](07-operation-telemetry.md) - request-level structured tracing
- [System API](../api/07-system.md) - system and observer API reference
- [Metrics](../concepts/12-metrics.md) - time-series metrics and configuration
