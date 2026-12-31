---
description: Deploy OpenViking Context API (embedded, Docker Compose, Helm, or standalone), scale with Redis, configure logging, and troubleshoot issues.
---

# OpenViking Context API operations & troubleshooting

Operations guide covering deployment, reverse proxies, management keys, encryption, Redis scaling, logging, and troubleshooting. See [Gateway configuration](../../reference/config/gateway.md) for all fields and [Gateway API](../../reference/api/gateway.md) for endpoints.

## Requirements and deployment options {#deployment-options}

- **Prerequisites**: OpenViking Server must use `api_key` or local dev (`trusted` unsupported); standalone requires Server **0.4.16+** (**0.5.7+** for secret sealing). Redis needs `openviking[expiry]` (preinstalled in Docker image); optional `openviking[gateway-fast]`.

| Form | Best for | Startup | Default URL |
| --- | --- | --- | --- |
| **Embedded** | Self-hosted Server, single process | `gateway.enabled: true` in `ov.conf` | `http://127.0.0.1:1933/context` |
| **Standalone** | Existing or cloud OpenViking | `openviking-gateway init` → `openviking-gateway` | `http://127.0.0.1:1935/context` |

## Embedded deployment {#embedded-deployment}

### Enable in OpenViking Server {#enable-it-in-the-server}

Disabled by default; enable via any of three ways (stores data in `<storage.workspace>/gateway`):
1. **CLI wizard**: `openviking-server init` → enable same-port gateway and restart.
2. **Config**: add `{"gateway": {"enabled": true, "management_key": "<management-key>"}}` to `ov.conf` and restart.
3. **Studio**: `root` clicks **Context API → Enable gateway** (requires single worker and writable `ov.conf`).

With API keys, the wizard and Studio generate a [management key](#gateway-management-key) if there is none and show it once. A local dev-mode server needs no key.

### Docker Compose and Docker {#docker-compose}

Set `OPENVIKING_GATEWAY_ENABLED=true` and `OPENVIKING_GATEWAY_MANAGEMENT_KEY` in `.env` (plus optional `OPENVIKING_PUBLIC_BASE_URL`) and run `docker compose up -d` (use `up -d`, not `restart`, after editing `.env`).

### Embedded Helm chart {#embedded-helm}

Keep `replicaCount: 1` in `deploy/helm/openviking` (encryption inherits `config.encryption`; see [Helm README](https://github.com/volcengine/OpenViking/blob/main/deploy/helm/README.md#openviking-context-api)):

```bash
kubectl create secret generic openviking-gateway \
  --from-literal=management-key="$(openssl rand -base64 32)"
```

```yaml
gateway:
  enabled: true
  existingSecret: openviking-gateway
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
  "port": 1935,
  "management_key": "<management-key>"
}
```

Standalone container (`--no-healthcheck` disables the 1933 server probe; probe `1935/health`):

```bash
docker run -d --no-healthcheck -p 1935:1935 \
  -v "$PWD/gateway.conf:/etc/openviking/gateway.conf:ro" \
  -v gateway-data:/app/.openviking \
  ghcr.io/volcengine/openviking:'<gateway-image-tag>' openviking-gateway
```

Startup checks: exits if Redis `PING` fails; rejects `trusted` auth; public binds probe OpenViking with backoff until `api_key` mode is confirmed (size K8s `startupProbe`).

### Standalone Helm chart (`deploy/helm/openviking-gateway`) {#standalone-helm}

```bash
kubectl create secret generic gateway-credentials \
  --from-literal=management-key="$(openssl rand -base64 32)"
helm upgrade --install gateway ./deploy/helm/openviking-gateway \
  --set-string image.tag='<gateway-image-tag>' \
  --set-string existingSecret=gateway-credentials \
  --set-string config.openviking_url=https://ov.example.com
```

- **Storage**: 1 SQLite replica + PVC by default (switch **both kernel and management** to Redis before scaling).
- **Secrets**: `existingSecret` supports `management-key`, `redis-password`, and `root-key`; inject upstream keys via `$VAR` + `extraEnv`.
- **Network**: Service 80 → 1935 (no default Ingress); optional `networkPolicy.enabled`.

## Routing, reverse proxy, and public address {#reverse-proxy}

Forward the entire site to Server (1933) or standalone gateway (1935) with no path splitting, and set **`public_url`** (without `/context`). A proxy that routes by path must forward `/context`, which upload and download links always use:

```caddyfile
ov.example.com {
    reverse_proxy 127.0.0.1:1933 {
        flush_interval -1
    }
}
```

Four required proxy rules ([Encryption & public access](../../operate/security/encryption-and-proxy.md)): **disable response buffering** (15 s SSE keep-alives), **max body ≥ 256 MiB**, **read timeout ≥ 600 s**, and **strip query strings in access logs** for `/context/uploads` and `/context/downloads`.

## Keys, management key, and encryption {#keys-and-encryption}

### Gateway management key {#gateway-management-key}

Changing upstreams and context profiles, including importing OpenViking model settings, requires this deployment-wide key in `X-OpenViking-Gateway-Management-Key`, even for `root` and admins. **Without a key configured, upstreams and profiles are read-only for everyone.** The one exception is a local dev-mode OpenViking server, which needs no key.

- **Set it**: use at least 32 characters (e.g. `openssl rand -base64 32`) via `init`, `management_key`, `OPENVIKING_GATEWAY_MANAGEMENT_KEY`, or the Helm Secret, then restart. Rotation never affects issued keys.
- **Not needed for**: model requests, issuing keys, logs, and `management_api: false` deployments.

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
| **Host → Gateway** | `Authorization: Bearer`, `X-OpenViking-Upstream-URL`, `X-OpenViking-Upstream-Key`, `X-OpenViking-Request-Id`; with `trusted_host_headers: true` also `X-OpenViking-Resource-Id`, `X-OpenViking-Request-Source`, `X-OpenViking-Probe` | All `X-OpenViking-*` headers stripped before upstream |
| **Gateway → Host** | `X-OpenViking-Request-Id`, `X-OpenViking-Degraded`, `X-OpenViking-Error-Reason`, `X-OpenViking-Error-Origin`, `X-OpenViking-Upstream-Attempted`, `X-OpenViking-Upstream-Id` (the upstream that answered, percent-encoded) | Retry elsewhere **only** when `Upstream-Attempted: 0`; non-2xx without `Error-Reason` came from provider |

With `trusted_host_headers: true`, `X-OpenViking-Resource-Id` also separates OpenViking circuits, tool lists, and seal caches, so several OpenViking servers can sit behind one gateway, and `X-OpenViking-Probe: true` makes a request a plain model call that adds and saves nothing. The gateway cannot tell who set these headers: admit only the host by network policy, and have the host overwrite or remove the client's copies.

### Upstreams and profile from the host {#host-routing}

With `host_routing: true` (requires `trusted_host_headers: true` and `management_api: false`), the host sends upstreams and profile fields per request instead of saving them in the gateway:

| Header | Value |
| --- | --- |
| `X-OpenViking-Upstreams` | JSON array, ≤ 16 entries and 8,192 bytes, of [upstream fields](../../reference/config/gateway.md#upstream-settings) plus a unique `id` (`[A-Za-z0-9._:-]{1,128}`) and an `api_key`, with `auth_mode: managed` only. Replaces saved and default upstreams; `X-OpenViking-Upstream-URL` is ignored |
| `X-OpenViking-Profile` | JSON object, ≤ 2,048 bytes, of [profile fields](../../reference/config/gateway.md#context-profile-settings) that replace those of the request's profile; `X-OpenViking-Context` still applies on top when allowed |

```text
X-OpenViking-Upstreams: [{"id":"svc-a.chat","protocol":"chat","base_url":"https://models.example.com/v1","api_key":"<provider-key>","models":["example-model"],"priority":1,"failover":true}]
X-OpenViking-Profile: {"max_tokens":3000,"client_overrides":false}
```

Conversations and stored Responses stick to an upstream by `id`, so keep each `id` stable. An invalid header returns `400 host_upstreams_invalid` / `host_profile_invalid`, naming at most the field. A delivered key serves only its own request and is never stored, logged, or returned. [Host upstream checks](../../reference/api/gateway.md#host-upstream-checks) test an upstream before use.

> **Warning**: the gateway trusts these headers and serves `/context/host/` without a credential. Admit only the host by network policy; have the host remove a client's copies of both headers and never forward `/context/host/` or the old prefix's `/gateway/host/`; and set `upstream_egress: public` when users enter the addresses.

### Upstream addresses {#upstream-egress}

By default the gateway connects to any upstream address. `upstream_egress: public` requires HTTPS and refuses private, loopback, link-local (cloud metadata), and reserved addresses: on saving, on loading `default_upstreams`, and against every DNS answer on connecting (`upstream_address_blocked`). If a trusted provider uses private DNS, list its exact hostname in `upstream_egress_exempt_hosts`, e.g. `["ark.cn-beijing.volces.com"]`; a listed name may resolve to any address, so list only names whose DNS you control. `openviking_url` is never restricted.

## Monitoring, log rotation, and status line {#monitoring}

Select metadata log output via `request_log_sink` (no Prometheus metrics):
- **`store` (default)**: powers Studio Overview and Requests tabs.
- **`stdout`**: one JSON line per request (no prompts/keys; bypasses Studio).
- **`file`**: async write to `request_log_path`, hourly rotation keeping 168 files (`requests.jsonl.YYYY-MM-DD_HH`, **single worker only**, include `$HOSTNAME` in K8s).

Enable `snapshot_interval_seconds: 60` for periodic status summaries. Alert on: `store_unavailable`, `upstream_timeout`/`unreachable`, `openviking.state != ok`, `rejected_overload`, `records_dropped`, `capture.failed`, and drops in **First-call cache hit rate**.

## Upgrades and migration {#upgrades}

- **Order**: upgrade OpenViking Server before standalone gateways (requires ≥ `0.4.16`); upgrade all replicas before enabling `prices`, `currency`, or `failover`.
- **Storage & rollback**: SQLite → Redis starts an empty cache and requires recreating upstreams, profiles, and `ovgw_` keys; emergency stop by removing the proxy route or scaling to zero.
- **Legacy migration**: from v0.5/sidecar, back up `storage_path` + old encryption key, run `openviking-server init` → **Update Context API**, move clients to `/context`, keep the old key for first start, then **Test** upstreams.

## Troubleshooting {#troubleshooting}

Check three places first: Studio **Overview → OpenViking** card, **Requests** filtered to **Issues**, and server/gateway logs. A caller can also get [diagnostics in the reply](connect-clients.md#response-diagnostics).

### Startup failures and Studio setup cards {#startup-and-studio}

| Symptom / Log | Cause & Fix |
| --- | --- |
| `management_key must resolve to at least 32 characters` | Key < 32 chars or `$VAR` not exported |
| `Gateway data is encrypted` / `holds data encrypted by ... 0.5` | Restore encryption config & root key (keep v0.5 key on first migration start) |
| `does not support trusted authentication` / probe failed | OpenViking must use `api_key` auth and be reachable, or bind standalone to `127.0.0.1` |
| `host_routing requires trusted_host_headers: true and management_api: false` | Set both, or turn [`host_routing`](#host-routing) off |
| Studio: **Gateway not enabled (404)** / **Invalid API key (401)** | Enable `gateway.enabled: true` and restart, or fix key / `openviking_url` |
| Read-only Upstreams/Profiles (`management_key_required`) | Click **Enter gateway management key** to unlock |
| Read-only Upstreams/Profiles (`management_key_not_configured`) | Set a [management key](#gateway-management-key) and restart |

### Key issuance and client/upstream errors {#key-and-request-errors}

| Status / Reason | Fix |
| --- | --- |
| `user_key_unreadable` / `root_key_not_allowed` | Paste a non-root user API key manually |
| 401 `gateway_key_invalid` / `upstream_key_missing` | Reissue/fix gateway key; send `X-OpenViking-Upstream-Key` on passthrough upstreams |
| 403 `oauth_credential_unsupported` / `coding_plan_disabled` | Use an API key (Claude subscriptions rejected) or approve Coding Plan in Studio |
| 403 `model_not_allowed` / `upstream_url_not_allowed` / 404 `no_matching_upstream` | Verify allowed models, protocol, enabled upstreams, and `X-OpenViking-Upstream-URL` |
| 400 `peer_invalid` / `context_override_invalid` / 403 `context_override_not_allowed` | Fix header format or enable `client_overrides` |
| 400 `host_upstreams_invalid` / `host_profile_invalid` | Fix the header the host sends; see [Upstreams and profile from the host](#host-routing) |
| 403 `upstream_address_blocked` | Use HTTPS and a public address, or exempt a trusted private-DNS host; see [Upstream addresses](#upstream-egress) |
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
| File upload/download failed | Set reachable `public_url` and proxy `/context/uploads`, `/context/downloads` (or `mcp_file_links: direct`) |
| Other degraded flags | `memory_store_failure` (storage), `unsafe_json` (pass-through), `hidden_tool_loop_failed` (tool timeout/upstream logs) |

### Redis unavailable {#redis-unavailable}

Startup `PING` failures: check `endpoints`, TLS, password, and `openviking[expiry]`. Runtime outages return `503 store_unavailable` on auth/routing within `connect_timeout_ms + command_timeout_ms` (authenticated calls degrade to `memory_store_failure`; `/health` stays up).

## Next steps {#next-steps}

- [Gateway configuration reference](../../reference/config/gateway.md) · [Gateway Management API](../../reference/api/gateway.md) · [Manage in Studio](studio-management.md)
