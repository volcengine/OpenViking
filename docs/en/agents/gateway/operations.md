---
description: Deploy OpenViking Gateway (embedded, Docker Compose, Helm, or standalone), scale with Redis, configure logging, and troubleshoot issues.
---

# OpenViking Gateway operations & troubleshooting

Operations guide covering deployment, reverse proxies, management keys, encryption, Redis scaling, logging, and troubleshooting. See [Gateway configuration](../../reference/config/gateway.md) for all fields and [Gateway API](../../reference/api/gateway.md) for endpoints.

## Requirements and deployment options {#deployment-options}

- **Prerequisites**: OpenViking Server must use `api_key` or local dev (`trusted` unsupported); standalone requires Server **0.4.16+** (**0.5.7+** for secret sealing). Redis needs `openviking[expiry]` (preinstalled in Docker image); optional `openviking[gateway-fast]`.

| Form | Best for | Startup | Default URL |
| --- | --- | --- | --- |
| **Embedded** | Self-hosted Server, single process | `gateway.enabled: true` in `ov.conf` | `http://127.0.0.1:1933/gateway` |
| **Standalone** | Existing or cloud OpenViking | `openviking-gateway init` → `openviking-gateway` | `http://127.0.0.1:1935/gateway` |

## Embedded deployment {#embedded-deployment}

### Enable in OpenViking Server {#enable-it-in-the-server}

Disabled by default; enable via any of three ways (stores data in `<storage.workspace>/gateway`):
1. **CLI wizard**: `openviking-server init` → enable same-port gateway and restart.
2. **Config**: add `{"gateway": {"enabled": true}}` to `ov.conf` and restart.
3. **Studio**: `root` clicks **OpenViking Gateway → Enable gateway** (requires single worker and writable `ov.conf`).

### Docker Compose and Docker {#docker-compose}

Set `OPENVIKING_GATEWAY_ENABLED=true` in `.env` (plus optional `OPENVIKING_GATEWAY_MANAGEMENT_KEY`, `OPENVIKING_PUBLIC_BASE_URL`) and run `docker compose up -d` (use `up -d`, not `restart`, after editing `.env`).

### Embedded Helm chart {#embedded-helm}

Keep `replicaCount: 1` in `deploy/helm/openviking` (encryption inherits `config.encryption`; see [Helm README](https://github.com/volcengine/OpenViking/blob/main/deploy/helm/README.md#openviking-gateway)):

```yaml
gateway:
  enabled: true
  existingSecret: ""  # optional Secret with key: management-key
config:
  gateway:
    public_url: https://ov.example.com
```

## Standalone deployment {#standalone-deployment}

### Initialize, configure, and startup checks {#standalone-init}

Run `openviking-gateway init` to create `~/.openviking/gateway.conf` (overridable via `OPENVIKING_GATEWAY_*`), start `openviking-gateway` (optional `--config`), then add upstreams in `/studio/`:

```json
{
  "openviking_url": "https://ov.example.com",
  "host": "127.0.0.1",
  "port": 1935
}
```

Standalone container (`--no-healthcheck` disables the 1933 server probe; probe `1935/health`):

```bash
docker run -d --no-healthcheck -p 1935:1935 \
  -v "$PWD/gateway.conf:/etc/openviking/gateway.conf:ro" \
  -v gateway-data:/app/.openviking \
  ghcr.io/volcengine/openviking:'<gateway-image-tag>' openviking-gateway
```

Startup checks: exits if Redis `PING` fails; rejects `trusted` auth; public binds probe OpenViking with backoff until `api_key` mode is confirmed (size K8s `startupProbe`); always set `OPENVIKING_GATEWAY_MANAGEMENT_KEY` when pointing at public cloud endpoints.

### Standalone Helm chart (`deploy/helm/openviking-gateway`) {#standalone-helm}

```bash
helm upgrade --install gateway ./deploy/helm/openviking-gateway \
  --set-string image.tag='<gateway-image-tag>' \
  --set-string config.openviking_url=https://ov.example.com
```

- **Storage**: 1 SQLite replica + PVC by default (switch **both kernel and management** to Redis before scaling).
- **Secrets**: `existingSecret` supports `management-key`, `redis-password`, and `root-key`; inject upstream keys via `$VAR` + `extraEnv`.
- **Network**: Service 80 → 1935 (no default Ingress); optional `networkPolicy.enabled`.

## Routing, reverse proxy, and public address {#reverse-proxy}

Forward the entire site to Server (1933) or standalone gateway (1935) with no path splitting, and set **`public_url`** (without `/gateway`):

```caddyfile
ov.example.com {
    reverse_proxy 127.0.0.1:1933 {
        flush_interval -1
    }
}
```

Four required proxy rules ([Encryption & public access](../../operate/security/encryption-and-proxy.md)): **disable response buffering** (15 s SSE keep-alives), **max body ≥ 256 MiB**, **read timeout ≥ 600 s**, and **strip query strings in access logs** for `/gateway/uploads` and `/gateway/downloads`.

## Keys, management key, and encryption {#keys-and-encryption}

### Gateway management key {#gateway-management-key}

Optional secret (≥ 32 chars, e.g. `openssl rand -base64 32`). When set, **only** requests carrying `X-OpenViking-Gateway-Management-Key` can edit upstreams and profiles (even `root`/admins). Configure via `init`, `management_key`, `OPENVIKING_GATEWAY_MANAGEMENT_KEY`, or Helm Secret; restart to apply (rotation never affects issued keys).

### Encryption {#encryption}

Reuses OpenViking's encryption engine for stored credentials and conversation state (embedded inherits `ov.conf`; standalone uses `encryption` in `gateway.conf`).

- Multi-replica requires mounting the **same** read-only `root-key` on every Pod (`local`: hex text `openssl rand -hex 32`; `volcengine_kms`: pre-generate ciphertext locally before loading into Secret; Vault needs no file mount).
- Enabling encryption is backward-compatible with plaintext; **disabling encryption or losing the root key makes encrypted data unreadable**.

## Scaling: SQLite vs Redis multi-replica {#scaling}

SQLite is single-host only; on Kubernetes keep `workers: 1` and scale Pods.

### Redis multi-replica setup and memory policy {#redis-multi-replica}

Set **both** `storage.kernel` and `storage.management` to `redis` with shared `key_prefix` and read-only root key:

```yaml
replicaCount: 2
existingSecret: gateway-credentials
config:
  storage:
    kernel: redis
    management: redis
    key_prefix: "ovgw:"
    redis:
      mode: standalone
      endpoints: ["redis://redis:6379"]
      password_env: OPENVIKING_GATEWAY_REDIS_PASSWORD
```

- **Resilience & overload**: supports `standalone`/`cluster` (`rediss://` for TLS); Redis outages return `503 store_unavailable` (`Retry-After: 1`, `X-OpenViking-Upstream-Attempted: 0`); cap concurrency with `max_inflight_requests` (`503 gateway_overloaded`); set `terminationGracePeriodSeconds` to `15 + max_stream + 30` (default 660 s); management updates sync within 2 s.
- **Dedicated Redis policy** (never share with `expiry_redis_host`): use `maxmemory-policy volatile-lru` and `appendonly yes` — **never `allkeys-*`** (evicts non-TTL keys and configs).

### Headless mode and host integration contract {#host-integration-contract}

For a headless per-key proxy behind a fronting service: `management_api: false`, `openviking_keys: true`, `tenancy: key`, `default_upstreams`, `request_log_sink: stdout`.

| Direction | Key headers | Behavior |
| --- | --- | --- |
| **Host → Gateway** | `Authorization: Bearer`, `X-OpenViking-Upstream-URL`, `X-OpenViking-Upstream-Key`, `X-OpenViking-Request-Id` | All `X-OpenViking-*` headers stripped before upstream |
| **Gateway → Host** | `X-OpenViking-Request-Id`, `X-OpenViking-Degraded`, `X-OpenViking-Error-Reason`, `X-OpenViking-Error-Origin`, `X-OpenViking-Upstream-Attempted` | Retry elsewhere **only** when `Upstream-Attempted: 0`; non-2xx without `Error-Reason` came from provider |

## Monitoring, log rotation, and status line {#monitoring}

Select metadata log output via `request_log_sink` (no Prometheus metrics):
- **`store` (default)**: powers Studio Overview and Requests tabs.
- **`stdout`**: one JSON line per request (no prompts/keys; bypasses Studio).
- **`file`**: async write to `request_log_path`, hourly rotation keeping 168 files (`requests.jsonl.YYYY-MM-DD_HH`, **single worker only**, include `$HOSTNAME` in K8s).

Enable `snapshot_interval_seconds: 60` for periodic status summaries. Alert on: `store_unavailable`, `upstream_timeout`/`unreachable`, `openviking.state != ok`, `rejected_overload`, `records_dropped`, `capture.failed`, and drops in **First-call cache hit rate**.

### Request measurements for a trusted host

A trusted host can send `X-OpenViking-Request-Metrics: 1` to receive URL-safe base64 JSON in the response header of the same name. This requires `trusted_host_headers`. Strip the incoming client header, set it at the host, then remove it before relaying the response. The gateway filters this header from upstream responses.

The trusted host can set `X-OpenViking-Metric-Attempt` to two random 32-character lowercase hex strings separated by a dot, identifying the ingress request and proxy attempt. Overwrite client values, match the returned `metric_attempt` and strip both internal headers on egress.

The response header and the recovery record use the same three values for `forwarded`.

- `true` means the gateway completed the primary request body write to the local transport or received an upstream response. Determine model execution success separately.
- `false` means the primary write never began, for example after a connection failure or a summary alone.
- `null` means a write began but could not be confirmed, for example after a first-write error. Count this as missing forwarding evidence and exclude it from forwarded requests and latency samples.

`main_send_us` records the start of the first primary send in Unix microseconds and is published only after confirmation. If an ambiguous write is followed by a successful retry, `forwarded` is `true` and the gateway omits both `main_send_us` and `added_ms`. Use the timestamp for ingress latency only with synchronized clocks, a matching attempt and a timestamp within the request. `added_ms` measures gateway preparation only. `summary_attempted` flags summary work and `summary_ms` includes network time. If a metric excludes inference only, omit samples with summary work until pure inference time is known. Treat absent recall and session fields as unknown.

To correlate sessions, supply the same random `OPENVIKING_GATEWAY_SESSION_HMAC_KEY` of at least 32 bytes to all replicas through a secure runtime environment. The gateway returns an HMAC as `session_key` and omits the raw session ID. When the key is absent or too short, both trusted response headers and recovery receipts omit `session_key`. If a session was identified, they can still report `session_source` as `header`, `new`, or `reply_match` to flag gaps in coverage. Rotation changes the correlation key.

For a trusted host requesting metrics with a valid attempt ID, the gateway logs `metric_attempt`, `forwarded`, `summary_attempted` and, when known, `main_send_us`. Host metrics include `upstream_status` only when a primary upstream response matches the final status. A 401 without provider evidence requires separate attribution. Validate the attempt ID and strip internal measurement headers from external responses.

### Recovering measurements after lost response headers

Recovery is off by default. Use it only behind a trusted host with `trusted_host_headers` enabled and a host that validates and deduplicates attempts. Install `openviking[expiry]` and inject `OPENVIKING_GATEWAY_METRIC_REDIS_URL` through a secret manager. Use the same logical Redis database as the host. Limit the gateway account to required connection commands and `SET` on `ov:metrics:gateway:fact:v1:*`. Session correlation requires a stable `OPENVIKING_GATEWAY_SESSION_HMAC_KEY` of at least 32 bytes.

The host strips external copies of the internal headers and supplies the metrics opt-in, a valid attempt ID and `X-OpenViking-Metric-Recovery`. The last header is a 64-character lowercase hex identifier bound to the tenant, request and attempt. The gateway cannot tell whether the host received its response. It queues a write at the end of every eligible request. The key appends the identifier to the prefix above. The JSON value contains `scope` and `metrics`, the allowlisted measurements encoded as in the response header. It excludes request bodies, credentials and raw session IDs.

Entries expire after 15 minutes with `SET NX EX 900`. Budget for peak requests per second times 900 keys. A full queue, exhausted write retries or a process crash can lose measurements. The host should validate both the scope and the attempt ID, preserve the actual client outcome and treat missing measurements as unknown.

## Upgrades and migration {#upgrades}

- **Order**: upgrade OpenViking Server before standalone gateways (requires ≥ `0.4.16`); upgrade all replicas before enabling `prices`, `currency`, or `failover`.
- **Storage & rollback**: SQLite → Redis starts an empty cache and requires recreating upstreams, profiles, and `ovgw_` keys; emergency stop by removing the proxy route or scaling to zero.
- **Legacy migration**: from v0.5/sidecar, back up `storage_path` + old encryption key, run `openviking-server init` → **Update gateway**, move clients to `/gateway`, keep the old key for first start, then **Test** upstreams.

## Troubleshooting {#troubleshooting}

Check three places first: Studio **Overview → OpenViking** card, **Requests** filtered to **Issues**, and server/gateway logs.

### Startup failures and Studio setup cards {#startup-and-studio}

| Symptom / Log | Cause & Fix |
| --- | --- |
| `management_key must resolve to at least 32 characters` | Key < 32 chars or `$VAR` not exported |
| `Gateway data is encrypted` / `holds data encrypted by ... 0.5` | Restore encryption config & root key (keep v0.5 key on first migration start) |
| `does not support trusted authentication` / probe failed | OpenViking must use `api_key` auth and be reachable, or bind standalone to `127.0.0.1` |
| Studio: **Gateway not enabled (404)** / **Invalid API key (401)** | Enable `gateway.enabled: true` and restart, or fix key / `openviking_url` |
| Read-only Upstreams/Profiles (`management_key_required`) | Click **Enter gateway management key** to unlock |

### Key issuance and client/upstream errors {#key-and-request-errors}

| Status / Reason | Fix |
| --- | --- |
| `user_key_unreadable` / `root_key_not_allowed` | Paste a non-root user API key manually |
| 401 `gateway_key_invalid` / `upstream_key_missing` | Reissue/fix gateway key; send `X-OpenViking-Upstream-Key` on passthrough upstreams |
| 403 `oauth_credential_unsupported` / `coding_plan_disabled` | Use an API key (Claude subscriptions rejected) or approve Coding Plan in Studio |
| 403 `model_not_allowed` / `upstream_url_not_allowed` / 404 `no_matching_upstream` | Verify allowed models, protocol, enabled upstreams, and `X-OpenViking-Upstream-URL` |
| 400 `peer_invalid` / `context_override_invalid` / 403 `context_override_not_allowed` | Fix header format or enable `client_overrides` |
| 503 `secret_seal_failed` / 502 `secret_unseal_failed` | See [Secret sealing](overview.md#sealing-errors) |
| 413 `body_too_large` / 426 | Check `max_body_bytes` (256 MiB) & proxy cap; 426 is Codex's normal WebSocket fallback |
| 503 `gateway_overloaded` / `store_unavailable` | Concurrency cap or Redis outage; retry per `Retry-After` |
| 504 `upstream_timeout` / 502 `upstream_unreachable` | Click **Test** on upstream or raise `upstream_timeout_seconds` |

### OpenViking issues, missing memory, and unsaved conversations {#memory-and-saving-issues}

| Symptom | Check |
| --- | --- |
| OpenViking unreachable / circuit open (`openviking_circuit_open`) | Model calls proceed without memory; tune `openviking_budget_seconds` or restore OpenViking |
| No memory recalled (`empty` / `disabled` / `budget` / `plugin_present`) | Normal for fresh users; verify recall toggle, budget (≥ 64 tokens), or native plugin bypass |
| Missing sessions or memories | Check **Saving** reason code; view **Sessions** as the key's user; wait for **Commit when idle for** (`openviking_auto_commit` needs `memory.session_auto_commit.enabled`) |

### Cache hit rate, compaction, file links, and degraded flags {#cache-compaction-and-degraded}

| Symptom | Check |
| --- | --- |
| Low first-call cache hit rate | Check `upstream_changed`, `ark_cache_parameters_changed`, dynamic timestamps in system prompts, or proxies stripping cache fields |
| Compaction failed (`compaction_failed`) | Configure real **Context window** on upstream; raise **Summary length** for `summary_incomplete`, lower for `still_over_threshold` (60 s backoff on failure) |
| File upload/download failed | Set reachable `public_url` and proxy `/gateway/uploads`, `/gateway/downloads` (or `mcp_file_links: direct`) |
| Other degraded flags | `memory_store_failure` (storage), `unsafe_json` (pass-through), `hidden_tool_loop_failed` (tool timeout/upstream logs) |

### Redis unavailable {#redis-unavailable}

Startup `PING` failures: check `endpoints`, TLS, password, and `openviking[expiry]`. Runtime outages return `503 store_unavailable` on auth/routing within `connect_timeout_ms + command_timeout_ms` (authenticated calls degrade to `memory_store_failure`; `/health` stays up).

## Next steps {#next-steps}

- [Gateway configuration reference](../../reference/config/gateway.md) · [Gateway Management API](../../reference/api/gateway.md) · [Manage in Studio](studio-management.md)
