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

**Trusted host observations**. Use `trusted_host_headers` only behind a host that replaces all external metrics headers. Provision the same stable `OPENVIKING_GATEWAY_SESSION_HMAC_KEY` of at least 32 bytes on all replicas. Without it, the session digest is omitted. Embedded gateways reuse the enabled server event reporter. For standalone deployments, export only the `dashboard_event` object from the file or stdout sink. Never forward entire management logs.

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
