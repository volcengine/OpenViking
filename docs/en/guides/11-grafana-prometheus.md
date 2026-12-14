# Using Prometheus and Grafana to View OpenViking Metrics

Connect OpenViking's `/metrics` endpoint to Prometheus and Grafana:

```text
OpenViking -> /metrics -> Prometheus -> Grafana
```

**Prerequisites:** OpenViking Server installed, Docker with Compose available, and the server's listening port known. Examples below use port `30300` (OpenViking defaults to `1933`); align your scrape target with your actual port.

## 1. Enable and verify `/metrics`

Merge the minimal metrics block into `~/.openviking/ov.conf` and restart OpenViking Server:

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

Start (or restart) the server and verify that `openviking_*` series are exposed:

```bash
openviking-server doctor
openviking-server --port 30300
curl http://localhost:30300/metrics | head -n 10
```

Expected output includes lines such as:

```text
# HELP openviking_http_requests_total OpenViking metric.
# TYPE openviking_http_requests_total counter
openviking_http_requests_total{method="POST",route="/api/v1/search/find",status="200"} 12
```

If `/metrics` returns `Prometheus metrics are disabled.`, confirm `ov.conf` was saved and the server restarted.

## 2. Quickstart with Docker Compose

Run one of the two Compose setups from the repository root (both use host ports `30909` and `13000`, so pick only one):

| Setup | Compose & scrape files | Best for | Prometheus target / Grafana datasource |
| --- | --- | --- | --- |
| **General** | `examples/grafana/docker-compose.yml`, `prometheus.yml`, `grafana/provisioning/*` | OpenViking listening on `0.0.0.0` | `host.docker.internal:30300` / `http://prometheus:9090` |
| **Linux localhost** | `examples/grafana/docker-compose.localhost.yml`, `prometheus.localhost.yml`, `grafana/provisioning-localhost/*` | OpenViking staying bound to `127.0.0.1` on Linux | `127.0.0.1:30300` (host network) / `http://127.0.0.1:30909` |

```bash
# Approach A: General (OpenViking listens on 0.0.0.0)
docker compose -f examples/grafana/docker-compose.yml up -d

# Approach B: Linux localhost (keep OpenViking bound to 127.0.0.1)
docker compose -f examples/grafana/docker-compose.localhost.yml up -d
```

- **Endpoints**: Prometheus at `http://localhost:30909`, Grafana at `http://localhost:13000` (demo credentials `admin` / `admin`).
- **Auto-provisioning**: both setups configure the Prometheus datasource and load the OpenViking demo dashboard plus `OpenViking - Feedback Baseline` into Grafana's `OpenViking` folder.
- **Security note**: these are local demo setups with default `admin/admin` credentials, and the localhost variant still binds Prometheus to `0.0.0.0`. For local-only use, bind loopback (`--web.listen-address=127.0.0.1:30909`, `GF_SERVER_HTTP_ADDR=127.0.0.1`) or restrict network access. Keep dev-mode OpenViking bound to loopback; see [Authentication](04-authentication.md) before binding `0.0.0.0`.
- **Port overrides** (Linux localhost): if `30909` or `13000` is in use, update `--web.listen-address` and `GF_SERVER_HTTP_PORT` in `docker-compose.localhost.yml`, and update the URL in `examples/grafana/grafana/provisioning-localhost/datasources/prometheus.yml` to match.

Using an existing Prometheus and Grafana stack? Add the scrape job below to your Prometheus config, connect Prometheus as a Grafana datasource, and import the JSON dashboards manually.

## 3. Prometheus scrape configuration

`examples/grafana/prometheus.yml` (general Compose setup):

```yaml
global:
  scrape_interval: 15s

scrape_configs:
  - job_name: openviking
    metrics_path: /metrics
    static_configs:
      - targets: ["host.docker.internal:30300"]
```

`examples/grafana/prometheus.localhost.yml` (Linux localhost setup; switch `30300` to `1933` for the default port):

```yaml
global:
  scrape_interval: 15s

scrape_configs:
  - job_name: openviking
    metrics_path: /metrics
    static_configs:
      - targets: ["127.0.0.1:30300"]
```

- Use `host.docker.internal:<port>` when Prometheus runs in a container and OpenViking runs on the host (or the host's LAN IP if `host.docker.internal` is unavailable on Linux).
- Use `localhost:<port>` when both run on the host.

After editing the target, restart Prometheus (or stop the stack with `down` when finished):

```bash
docker compose -f examples/grafana/docker-compose.yml restart prometheus
# or for Linux localhost:
docker compose -f examples/grafana/docker-compose.localhost.yml restart prometheus
```

## 4. Built-in dashboards and verification

The repository provides ready-to-import Grafana dashboards under `examples/grafana/`:

- `examples/grafana/openviking_demo_dashboard.json`: overview of HTTP (`openviking_http_*`), operations (`openviking_operation_*`), queues (`openviking_queue_*`), readiness probes (`openviking_*_readiness`), and models.
- `examples/grafana/openviking_feedback_baseline_dashboard.json`: `OpenViking - Feedback Baseline` for `openviking_feedback_*` and `openviking_feedback_channel_*` gauges (auto-loaded by Compose).
- `examples/grafana/openviking_token_demo_dashboard.json`: token analytics dashboard (requires installing the `tim012432-calendarheatmap-panel` Grafana plugin first).

![OpenViking Grafana Demo Dashboard](/grafana-demo-dashboard.png)

**Manual import (if not using Compose auto-provisioning):**

1. Open Grafana → **Dashboards** → **New** / **Import**.
2. Upload the dashboard JSON file.
3. Select your Prometheus datasource and click **Import**.

**Recommended triage order:** check readiness/probe panels first, then HTTP and operation error/latency trends, then queue backlog, and finally filter by `account_id`, `route`, or `status`.

**End-to-end verification checklist:**

1. `curl http://localhost:30300/metrics` returns `openviking_*` text.
2. In Prometheus (`http://localhost:30909`), `openviking_http_requests_total` or `openviking_service_readiness` returns series.
3. In Grafana (`http://localhost:13000`), the `Prometheus` datasource passes **Save & test**.
4. Running `rate(openviking_http_requests_total[5m])` in **Explore** plots data.
5. Dashboards in the `OpenViking` folder render panels with live data.

## 5. Starter PromQL queries

Test these queries in Grafana **Explore**:

```promql
# Requests per second
rate(openviking_http_requests_total[5m])

# Request volume by route and HTTP status
sum by (route, status) (rate(openviking_http_requests_total[5m]))

# P95 HTTP latency (always preserve bucket_schema!)
histogram_quantile(0.95,
  sum by (le, route, bucket_schema) (
    rate(openviking_http_request_duration_seconds_bucket[5m])
  )
)

# Queue backlog
openviking_queue_pending

# Model calls/s and operation tokens/s
rate(openviking_model_calls_total[5m])
rate(openviking_operation_tokens_total[5m])

# Discover all active OpenViking metric series
{__name__=~"openviking_.*"}
```

`rate()` requires multiple samples within the selected window. Feedback snapshot gauges (even those ending in `_total`) must be queried as current values rather than wrapped in `rate()`; see [Metrics](../concepts/12-metrics.md).

## FAQ

### `/metrics` works, but Prometheus shows no data

Verify `targets` in `prometheus.yml`, restart Prometheus after edits, and inspect container scrape errors:

```bash
docker compose -f examples/grafana/docker-compose.yml logs prometheus
```

If container-to-host networking fails on Linux, replace `host.docker.internal` with the host IP or switch to `docker-compose.localhost.yml`.

### Host port conflict (`9090` / `3000` / `30909` / `13000`)

Keep container ports `9090` (Prometheus) and `3000` (Grafana) unchanged and remap only the host port (for example `-p 30909:9090` / `-p 13000:3000`, or adjust the host-network flags in `docker-compose.localhost.yml`).

### Grafana shows no OpenViking metrics or empty panels

1. Confirm Grafana points to the right Prometheus datasource and Prometheus itself has `openviking_*` series.
2. Check **Dashboards** → `OpenViking` folder to verify auto-provisioning loaded the dashboards.
3. Widen the time range and check dashboard filters; empty individual panels usually mean the corresponding feature has not produced samples yet. Confirm basic PromQL works in **Explore** first.

## Related Documentation

- [Observability & Diagnostics](05-observability.md) - health probes, `server.observability`, JSONL reporting, and offline traces
- [Metrics](../concepts/12-metrics.md) - 4-layer architecture, labels, `bucket_schema`, and full metric catalog
- [Metrics API](../api/09-metrics.md) - `/metrics` endpoint reference
- [Deployment](03-deployment.md) - server deployment guide
- [Quick Start](../getting-started/02-quickstart.md) - getting started with OpenViking
