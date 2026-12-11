---
description: Deploy OpenViking Gateway (embedded, Docker Compose, Helm, or standalone), scale with Redis, configure monitoring and log rotation, and troubleshoot issues.
---

# OpenViking Gateway operations & troubleshooting

This guide covers deploying, securing, scaling, monitoring, upgrading, and troubleshooting OpenViking Gateway. For full field schemas and environment variables, see [Gateway configuration](../../reference/config/gateway.md); for HTTP management endpoints, see [Gateway API](../../reference/api/gateway.md).

> **Note**: OpenViking Gateway is in beta. Review release notes before upgrading.

## Requirements and deployment options {#deployment-options}

- **Authentication**: OpenViking Server must use `api_key` or local dev mode (`trusted` mode is unsupported).
- **Versions & extras**: embedded gateway ships with the server; standalone requires OpenViking Server **0.4.16+** (`0.5.7+` for secret sealing). Install optional `openviking[gateway-fast]` for a faster event loop/HTTP parser, and `openviking[expiry]` for Redis storage (preinstalled in the official Docker image).
- **Storage**: local SQLite for single-host deployments; shared Redis for multi-replica deployments.

| Form | Best for | How to start | Client URL |
| --- | --- | --- | --- |
| **Embedded** (Server, Compose, `deploy/helm/openviking`) | Self-hosted OpenViking Server; no second process or path-based routing. | Enable `gateway.enabled: true` in `ov.conf` | `<server>/gateway` (default `http://127.0.0.1:1933/gateway`) |
| **Standalone** (`openviking-gateway`, `deploy/helm/openviking-gateway`) | Connecting to an existing OpenViking or OpenViking Cloud service without editing its config. | `openviking-gateway init`, then `openviking-gateway` | `<gateway>/gateway` (default `http://127.0.0.1:1935/gateway`) |

## Embedded deployment {#embedded-deployment}

### Enable in OpenViking Server {#enable-it-in-the-server}

Turn on the embedded gateway (`gateway.enabled`, default `false`) in one of three ways:
1. **CLI wizard**: run `openviking-server init` (or **Update gateway** on an existing config) and answer yes to enabling the gateway on the same port.
2. **Config file**: merge into `ov.conf` and restart:
   ```json
   {
     "gateway": {
       "enabled": true
     }
   }
   ```
3. **Studio (`root` on API-key servers)**: open **OpenViking Gateway** → **Enable gateway** (optionally generates a management key). Auto-restart requires a single-worker server and writable `ov.conf` (read-only Helm ConfigMaps or an explicit `OPENVIKING_GATEWAY_ENABLED=false` env var cannot be toggled from Studio).

Embedded data defaults to `<storage.workspace>/gateway` (falling back with a warning to `~/.openviking/gateway` if databases already exist there).

### Docker Compose and Docker {#docker-compose}

In Docker Compose, the gateway runs inside the `openviking` service:
1. Set `OPENVIKING_GATEWAY_ENABLED=true` in `.env` (overrides `ov.conf`) and ensure mounted `ov.conf` uses `api_key` authentication.
2. Optionally set `OPENVIKING_GATEWAY_MANAGEMENT_KEY` and `OPENVIKING_PUBLIC_BASE_URL` in `.env`.
3. Run `docker compose up -d` (note: editing `.env` requires `docker compose up -d`, not `restart`; editing `ov.conf` uses `docker compose restart openviking`).

Standalone container with `docker run` (`--no-healthcheck` disables the image's port 1933 server probe; probe `http://localhost:1935/health` instead):

```bash
docker run -d --no-healthcheck -p 1935:1935 \
  -v "$PWD/gateway.conf:/etc/openviking/gateway.conf:ro" \
  -v gateway-data:/app/.openviking \
  ghcr.io/volcengine/openviking:'<gateway-image-tag>' openviking-gateway
```

### Embedded Helm chart {#embedded-helm}

In `deploy/helm/openviking`, keep `replicaCount: 1` and enable the gateway (data persists under `<persistence.mountPath>/gateway`, encryption inherits `config.encryption`):

```yaml
gateway:
  enabled: true
  existingSecret: ""  # optional Secret with entry: management-key
config:
  gateway:
    public_url: https://ov.example.com
```

See the [Helm chart README](https://github.com/volcengine/OpenViking/blob/main/deploy/helm/README.md#openviking-gateway) for NGINX annotations and Secret commands.

## Standalone deployment {#standalone-deployment}

### Initialize, configure, and startup checks {#standalone-init}

1. Run `openviking-gateway init` to configure `openviking_url`, listen address (default `127.0.0.1:1935`), and an optional management key, writing `~/.openviking/gateway.conf`:
   ```json
   {
     "openviking_url": "https://ov.example.com",
     "host": "127.0.0.1",
     "port": 1935
   }
   ```
2. Run `openviking-gateway` (only CLI flag: `--config`). Config discovery checks `--config` / `OPENVIKING_GATEWAY_CONFIG_FILE`, then `~/.openviking/gateway.conf`, then `/etc/openviking/gateway.conf`; `OPENVIKING_GATEWAY_*` env vars override any field.
3. Open `/studio/` on the gateway port, sign in with an OpenViking API key, and add upstreams manually (standalone cannot import remote VLM settings).

**Startup checks**:
- When Redis is configured, startup `PING` must succeed or the process exits.
- Trusted authentication on OpenViking is always rejected.
- On non-loopback bind addresses, startup probes OpenViking until `api_key` mode is confirmed, retrying connection/5xx errors at 1, 2, 4, 8, 16, then 30 s intervals before opening the HTTP port (size Kubernetes `startupProbe`, e.g., `periodSeconds: 2` × `failureThreshold: 150` = 300 s). Loopback binds probe once and start even if OpenViking is temporarily down.
- Connecting to the public OpenViking Cloud endpoint (`https://api.vikingdb.cn-beijing.volces.com/openviking`) without a management key logs `public_openviking_without_management_key` and allows any OpenViking Cloud user to edit their account's upstreams; set `OPENVIKING_GATEWAY_MANAGEMENT_KEY` for private/team instances.

### Standalone Helm chart (`deploy/helm/openviking-gateway`) {#standalone-helm}

`deploy/helm/openviking-gateway` deploys `openviking-gateway` with a Service on port 80 forwarding to container port 1935 (it fixes `host`, `port`, and `storage_path`, defaults `response_ttl_seconds: 604800`, and requests 500m CPU / 1Gi RAM with 2 CPU / 4Gi limits):

```bash
helm upgrade --install gateway ./deploy/helm/openviking-gateway \
  --set-string image.tag='<gateway-image-tag>' \
  --set-string config.openviking_url=https://ov.example.com
```

- **Default storage**: 1 SQLite replica with a PVC (`Recreate` strategy; PVCs retained on uninstall; requires a StorageClass or `persistence.existingClaim`). Switch **both** storage providers to Redis before scaling replicas.
- **Secrets**: `existingSecret` supports `management-key` (`OPENVIKING_GATEWAY_MANAGEMENT_KEY`), `redis-password` (`OPENVIKING_GATEWAY_REDIS_PASSWORD`), and `root-key` (mounted read-only at `/etc/openviking-gateway/keys/root-key`). Inject upstream API keys or KMS AK/SK via `$VAR` in `config` + `extraEnv` with `secretKeyRef` — never plaintext in a ConfigMap. Restart the Deployment after rotating an external Secret.
- **Ingress & network**: the chart does not create an Ingress; route your proxy to its Service (or use `service.type: LoadBalancer` + `loadBalancerSourceRanges`). Optional `networkPolicy.enabled` restricts port 1935 ingress to `networkPolicy.ingressFrom`. Use `extraVolumes`/`extraVolumeMounts` for private CA bundles.

## Routing, reverse proxy, and public address {#reverse-proxy}

Every gateway route lives under `/gateway` (`/gateway/v1/`, `/gateway/api/v3/`, `/gateway/api/compatible/v1/`, `/gateway/uploads`, `/gateway/downloads`, `/gateway/admin/`). Standalone gateways additionally serve `/` (redirects to `/studio/`) and `/health` (local liveness check; embedded uses OpenViking Server's `/health`).

Set **`public_url`** (without `/gateway`; embedded falls back to `OPENVIKING_PUBLIC_BASE_URL` / `server.public_base_url`) on every shared or proxied deployment so Studio's **Connect** snippets and tool upload/download links point at a client-reachable HTTPS address.

Forward the entire site to the server (1933) or standalone gateway (1935) — no path splitting needed. Example Caddyfile:

```caddyfile
ov.example.com {
    reverse_proxy 127.0.0.1:1933 {
        flush_interval -1
    }
}
```

Required reverse proxy settings (see [Encryption & public access](../../operate/security/encryption-and-proxy.md)):
- **Response buffering**: Off (real-time streaming; idle streams emit `: keep-alive` SSE comments every 15 s after response headers).
- **Max request body**: ≥ 256 MiB (matches `max_body_bytes` for long histories and uploads).
- **Read timeout**: ≥ 600 s (matches default `upstream_timeout_seconds`; standalone `keep_alive_seconds`, default 75, must exceed LB backend idle timeout).
- **Access logs**: strip query strings on `/gateway/uploads` and `/gateway/downloads` (they carry one-time tokens).

## Keys, management key, and encryption {#keys-and-encryption}

Four keys exist: **OpenViking API key** (Studio login & user memory identity), **Gateway key** (`ovgw_…`, client API key), **Upstream API key** (model provider credential), and optional **Gateway management key** (`ovgm_…`).

### Gateway management key {#gateway-management-key}

When unset (default), any signed-in user in an account can modify its upstreams and context profiles. When set (≥ 32 chars, e.g. `openssl rand -base64 32`), **only** requests carrying `X-OpenViking-Gateway-Management-Key` can change upstreams and profiles (even `root` and admins must unlock). The management key also works standalone with `account_id` across accounts, so treat it as a deployment secret.

Configure via `openviking-server init`, `openviking-gateway init`, Studio's **Enable gateway**, `management_key` in config, `OPENVIKING_GATEWAY_MANAGEMENT_KEY` (overrides config), or Helm `existingSecret` (`management-key`). There is no CLI flag; changes require a restart.

**Lost the management key?** Check `OPENVIKING_GATEWAY_MANAGEMENT_KEY` (`.env` / Helm Secret) first, then `gateway.management_key` in `ov.conf` (root can inspect in Studio **Settings → Server configuration → File editor**) or `management_key` in `gateway.conf`. To rotate, generate a new 32+ char key, update the source, restart (or `docker compose up -d` for `.env`), and unlock Studio again; issued keys and upstreams stay intact.

### Encryption {#encryption}

Gateway encrypts stored credentials and conversation state using OpenViking's encryption engine (see [Encryption & public access](../../operate/security/encryption-and-proxy.md)): embedded inherits `ov.conf`'s `encryption` block; standalone configures the same `encryption` block in `gateway.conf`:

```json
{
  "openviking_url": "https://ov.example.com",
  "encryption": {
    "enabled": true,
    "provider": "local",
    "local": {
      "key_file": "~/.openviking/master.key"
    }
  }
}
```

For multi-replica deployments, mount the **same** read-only `root-key` Secret on every replica:
- **`local` provider**: generate **hex text** (not raw bytes):
  ```bash
  umask 077
  openssl rand -hex 32 > gateway-root-key
  kubectl create secret generic gateway-credentials --from-file=root-key=gateway-root-key
  ```
- **`volcengine_kms`**: start the gateway once against a local writable directory so it generates the KMS ciphertext file, stop it, and load that file as `root-key` in the Secret (read-only mounts fail if generation is needed). Vault stores its root key in Vault and needs no file mount.

Turning encryption **on** is safe (existing plaintext stays readable, new writes encrypt). Turning it **off** or losing/changing the root key makes encrypted data unreadable.

## Scaling: SQLite vs Redis multi-replica {#scaling}

SQLite is for one deployment on one host (never share across hosts or between embedded and standalone). Standalone supports `workers: 1–64`, but in Kubernetes keep `workers: 1` and scale Pods.

### Redis multi-replica setup and memory policy {#redis-multi-replica}

To run multiple standalone replicas, set **both** `storage.kernel` and `storage.management` to `redis` with one shared `storage.redis`, `storage.key_prefix`, and read-only encryption root key (`deploy/helm/openviking-gateway` rejects `replicaCount > 1` with SQLite):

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
  encryption:
    enabled: true
    provider: local
```

- **Redis connectivity & resilience**: `mode: standalone` (single endpoint/proxy) or `cluster` (db 0); use `rediss://` for TLS without embedded credentials. Each command is bounded by `connect_timeout_ms + command_timeout_ms` (`command_timeout_ms` default `5000`). During a Redis outage, auth/routing returns `503 store_unavailable` with `Retry-After: 1` and `X-OpenViking-Upstream-Attempted: 0`. Use `RollingUpdate` (`maxUnavailable: 0`, `maxSurge: 1`) and a PDB (`maxUnavailable: 1`); management updates and key revocations propagate across replicas within **2 seconds**.
- **Overload protection & graceful shutdown**: set `max_inflight_requests` (`0` = unlimited) to fast-fail excess requests with `503 gateway_overloaded` (`X-OpenViking-Upstream-Attempted: 0`). Size `terminationGracePeriodSeconds` to `15 + N + 30` (default `660` for 600 s requests: 15 s preStop + longest stream + 30 s save). Pending idle commits are stored in Redis and picked up by surviving replicas within 1–2 minutes.
- **Dedicated Redis memory policy** (never share with OpenViking's `expiry_redis_host`):
  ```conf
  maxmemory 2gb
  maxmemory-policy volatile-lru
  appendonly yes
  appendfsync everysec
  ```
  Never use `allkeys-*` (it evicts non-TTL management keys, profiles, and upstreams). On Redis 7.2, keep command permissions on a disabled `default` user (`user default off ~* &* +@all`) so AOF replay succeeds without `NOPERM`. Monitor `evicted_keys`.

### Headless mode and host integration contract {#host-integration-contract}

For a headless per-key gateway behind a fronting service, configure `management_api: false`, `openviking_keys: true`, `tenancy: key`, `default_upstreams`, and `request_log_sink: stdout`:

| Direction | Headers | Behavior |
| --- | --- | --- |
| **Host → Gateway** | `X-API-Key` / `Authorization: Bearer`, `X-OpenViking-Upstream-URL`, `X-OpenViking-Upstream-Key` (passthrough), optional `X-OpenViking-Request-Id`, plus `X-OpenViking-Resource-Id` & `X-OpenViking-Request-Source` (require `trusted_host_headers: true`; host must overwrite client values) | All `X-OpenViking-*` headers are stripped before upstream forwarding. |
| **Gateway → Host** | `X-OpenViking-Request-Id` (every response), `X-OpenViking-Degraded` (comma-joined issue codes), and on gateway-generated errors: `X-OpenViking-Error-Reason`, `X-OpenViking-Error-Origin` (`gateway`/`openviking`/`upstream`), `X-OpenViking-Upstream-Attempted` (`0` or `1`), `Retry-After: 1` | A non-2xx response without `X-OpenViking-Error-Reason` came directly from the provider. Retry elsewhere **only** when `X-OpenViking-Upstream-Attempted: 0`. |

## Monitoring, log rotation, and status line {#monitoring}

The gateway does not export Prometheus metrics. Choose a `request_log_sink`:
- **`store` (default)**: powers Studio **Overview** / **Requests** and `/gateway/admin/overview` + `/gateway/admin/logs`.
- **`stdout`**: writes one immediately flushed JSON line per request (including failed requests, top-level `time`, `account`, `user_id`, `kind`, `status`, `input_tokens`, `cached_tokens`, `error_reason`, `capture_status`) with no prompts/credentials. Studio request views receive no new records.
- **`file`**: writes the same JSON lines asynchronously (10,000-line queue; overflow increments `records_dropped`) to `request_log_path`. Rotates every `request_log_rotation_interval_hours` (default `1`) keeping `request_log_backup_count` UTC-stamped files (default `168`, e.g., `requests.jsonl.2026-01-31_13`; exclude `.<name>.lock` from collectors). Requires a **single worker** (`workers: 1`); in Kubernetes, mount a log volume and set `request_log_path: /var/log/openviking-gateway/$HOSTNAME.jsonl` so replicas never share a file.

Standalone application logs (stderr or rotating `log_path`) emit UTC structured text (`ts`, `level`, `logger`, `pid`, `request_id`, `trace_id`, message). Alert on ERROR `gateway finished turn save failed` / `gateway history save before compaction failed`, and INFO `gateway session commit failed` / `could not commit`.

**Status line (`snapshot_interval_seconds`, e.g. `60`)**: emits per-process interval counters (no user/session/model IDs) to the active sink (or `openviking_gateway.snapshot` logger for `store`). Alert on:
- `errors.store_unavailable` or `store_errors` > 0
- `errors.upstream_timeout` / `upstream_unreachable` / `upstream_disconnected` rising
- `openviking.state != ok` or `degradations.recall_failed` rising
- `inflight_requests` near capacity or `rejected_overload` > 0
- `records_dropped` / `records_failed` > 0, or `capture.failed` > 0

**Routine checks**: probe `/health`; track **First-call cache hit rate** (from stdout: for `kind: "user"` within an account/window, `sum(first_upstream_cached_tokens) / sum(first_upstream_input_tokens)`, falling back to `cached_tokens`/`input_tokens`); verify `public_url` and backups ([Backups](overview.md#retention-and-backups)).

## Upgrades and migration {#upgrades}

- **Order**: when upgrading standalone gateway separately from OpenViking Server, upgrade OpenViking first (standalone requires `min_server_version`, default `0.4.16`). When enabling `prices`, `currency`, or `failover`, upgrade all gateway replicas before saving those fields.
- **Storage transitions**: switching SQLite → Redis starts a fresh conversation cache and requires recreating upstreams, profiles, and `ovgw_` keys. Redis keys include layout version (`<key_prefix>v1:`). For emergency stop, remove the proxy route or scale to zero so clients can temporarily point back at their provider.
- **Migrating from v0.5 / sidecar**:
  1. Back up `storage_path` (including `encryption.key`) and stop the old sidecar/process.
  2. Remove deprecated fields (`host`, `port`, `workers`, `url`, `openviking_url`, `admin_token_env`, `encryption_key_env`, `capture_concurrency`, `capture_delivery_records`) from `ov.conf` → `gateway` (or run `openviking-server init` → **Update gateway**).
  3. Update `public_url` (remove old `:1935` or trailing `/gateway`) and update clients to `/gateway` paths (`:1933/gateway/v1`, `:1933/gateway`, `:1933/gateway/api/v3`, `/gateway/admin/...`).
  4. For one-time decryption of v0.5 data, keep `OPENVIKING_GATEWAY_ENCRYPTION_KEY` or `encryption.key` present for the first start (with OpenViking encryption enabled beforehand if you want data re-encrypted), then remove it after startup succeeds.
  5. Replace `OPENVIKING_GATEWAY_ADMIN_TOKEN` with explicit `management_key` if needed, and **Test** upstreams after automatic Base URL normalization.

## Troubleshooting {#troubleshooting}

Check three places first: Studio **Overview → OpenViking** card, **Requests** filtered to **Issues**, and server/gateway logs.

### Startup failures and Studio setup cards {#startup-and-studio}

| Symptom / Log / Card | Cause and fix |
| --- | --- |
| `holds data encrypted by OpenViking Gateway 0.5` | Missing v0.5 key during migration. Supply `OPENVIKING_GATEWAY_ENCRYPTION_KEY` or `encryption.key` for the first start. |
| `management_key must resolve to at least 32 characters` | Set a 32+ char management key (or check that a `$VAR` reference is exported). |
| `Gateway data is encrypted` / `Unsupported gateway schema` | Restore the original `encryption` config + root key, or start with a fresh empty `storage_path` on incompatible schema versions. |
| `A publicly bound OpenViking Gateway requires a successful synchronous probe` / `does not support trusted authentication` | Ensure OpenViking Server is reachable and using `api_key` auth (`server.auth_mode`), or bind standalone to `127.0.0.1`. |
| Studio card: **The gateway is not enabled** (`404`) | Enable `gateway.enabled: true` and restart (or click **Enable gateway** as `root`). |
| Studio card: **Invalid API key** (`401`) / **Cannot reach OpenViking** | Update your OpenViking API key under **Connection Settings**, or fix `openviking_url` on standalone. |
| **Upstreams** / **Profiles** are read-only (`management_key_required`) | Click **Enter gateway management key**; see [Lost the management key](#gateway-management-key). |

### Issuing keys and client/upstream errors {#key-and-request-errors}

- **Issuing a key fails**: `user_key_unreadable` → paste the user's API key (server hashes keys); `root_key_not_allowed` / `user_required` → select/paste a non-root user key; `other_account` / `forbidden` → key belongs to a different account or user; `openviking_version_mismatch` → upgrade OpenViking Server to ≥ `min_server_version` (0.4.16).
- **Gateway model route errors** (`{"reason", "detail", "request_id"}`):

| Status & Reason | Cause and fix |
| --- | --- |
| 401 `gateway_key_invalid` / `openviking_key_invalid` | Missing, revoked, wrong, or rotated key. Reissue the gateway key or use the current OpenViking key. |
| 401 `upstream_key_missing` | Missing `X-OpenViking-Upstream-Key` (passthrough) or unset upstream API key (e.g., after Base URL edit). |
| 402 `openviking_not_ordered` / 403 `openviking_forbidden` | OpenViking rejected account order or permissions. |
| 403 `oauth_credential_unsupported` / `coding_plan_disabled` | Claude subscription token (use API key) or unapproved Coding Plan upstream. |
| 403 `model_not_allowed` / 400 `model_missing` / 415 `compressed_body_unsupported` | Key restricts models; include the allowed model name in an uncompressed JSON body. |
| 403 `upstream_url_not_allowed` / 404 `no_matching_upstream` / `upstream_endpoint_mismatch` | Check `X-OpenViking-Upstream-URL`, enabled upstreams, protocol, models/aliases, and exact-endpoint setting. |
| 400 `peer_invalid` / 400 `context_override_invalid` / 403 `context_override_not_allowed` | Fix `X-OpenViking-Actor-Peer` syntax or `X-OpenViking-Context` fields/profile toggle. |
| 503 `secret_seal_failed` / 400 `secret_seal_invalid_request` / 502 `secret_unseal_failed` | See [Fail-closed sealing errors](overview.md#sealing-errors). |
| 413 `body_too_large` / 426 | Exceeded `max_body_bytes` (default 256 MiB) or proxy limit; 426 is expected when Codex probes WebSocket before HTTP fallback. |
| 503 `gateway_overloaded` / `store_unavailable` | Hit `max_inflight_requests` or state store failed (`X-OpenViking-Upstream-Attempted: 0`); retry after `Retry-After`. |
| 504 `upstream_timeout` / 502 `upstream_unreachable` / `upstream_disconnected` | Provider slow, unreachable, or closed early. Check provider status, Base URL (**Test**), or raise `upstream_timeout_seconds`. |

- **Upstream returned HTTP 4xx/5xx**: relayed unchanged from the provider (unless eligible [failover](studio-management.md#routing) switched upstreams before response bytes began). Run **Test** on the upstream to check credentials, model ID, quota, or context limits.

### OpenViking degraded, missing memory, and unsaved turns {#memory-and-saving-issues}

- **OpenViking degraded**: requests still reach providers without memory while OpenViking is unreachable (`openviking_unavailable`, `openviking_timeout`, `openviking_http_<status>`). To cap tail latency when OpenViking hangs, configure `openviking_budget_seconds` (per-request deadline) and `openviking_breaker_failures` / `openviking_breaker_seconds` (per-account circuit breaker, default 30 s, flagging `openviking_circuit_open`).
- **No memory added**: check **Recall** in expanded request details:
  - `empty`: normal until sessions commit and extract memories.
  - `disabled` / `budget`: recall off, message < 3 chars, or < 64 tokens left in window/message budget.
  - `recall_timeout` / `openviking_budget_exhausted` / `openviking_circuit_open`: raise profile **Time limit** / `openviking_budget_seconds` or restore OpenViking.
  - `plugin_present`: expected when an OpenViking plugin is active on the client.
- **Conversations missing or no memories extracted**:
  - Check **Saving** column (**Off** → enable in profile for new chats; **Failed** → inspect `capture_reason`, fix OpenViking/key/bad `capture_memory_types`, and next finished turn backfills).
  - Sessions are owned by the gateway key's OpenViking user — sign in as that user on Studio's **Sessions** page.
  - **Sessions exist, no memories**: wait for **Commit when idle for** (default 1,800 s) + background extraction; check gateway logs for `could not commit`; if using `openviking_auto_commit: true`, ensure `memory.session_auto_commit.enabled: true` is on in `ov.conf`.

### Cache hit rate, compaction, file links, and degraded flags {#cache-compaction-and-degraded}

- **First-call cache hit rate dropped**: check for `missing_injection_record` (storage lost/expired — recovers after 1 miss), `upstream_changed` (upstream disabled or failover), `ark_cache_parameters_changed` (client altered model/system/tools mid-chat), dynamic text in client system prompt (e.g., timestamps), missing Anthropic `cache_control`, or a relay stripping cache usage fields.
- **Long conversations hit context limit**: set the real model window under **Upstreams → Models → Context windows** (default fallback is 1,000,000 tokens), ensure compaction is enabled, and check `compaction_failed` reasons: `summary_incomplete` (raise **Summary length**), `summary_http_<status>` / `summary_unavailable` (check upstream key/model), `summary_tool_call` / `summary_empty`, `cut_not_found`, `still_over_threshold` (lower **Summary length** or verify window), `backoff` (60 s cooldown after prior failure).
- **File imports/downloads fail**: set client-reachable `public_url` (without `/gateway` or old `:1935`) and forward `/gateway/uploads` + `/gateway/downloads` (or set `mcp_file_links: direct` + server `OPENVIKING_PUBLIC_BASE_URL`); check `max_body_bytes` on 413.
- **Degraded request flags**: `memory_store_failure` / `prepare_timeout` (check disk/Redis/OpenViking), `unsafe_json` (duplicate keys/unsafe numbers forwarded raw), `hidden_tool_history_unavailable` (tool availability changed mid-Claude chat — restore setting or start new chat), `hidden_tool_loop_failed` / `hidden_reply_without_anchor`, `capture_parse_failure` (next turn saves it), `revocation_check_unavailable` (OpenViking unreachable during key check).

### Redis unavailable {#redis-unavailable}

If startup fails at Redis `PING`, verify `storage.redis.endpoints`, TLS trust, password env var, and `openviking[expiry]`. During runtime failures, auth/routing requests return `503 store_unavailable` (`Retry-After: 1`, `X-OpenViking-Upstream-Attempted: 0`) within `connect_timeout_ms + command_timeout_ms`, and post-auth requests degrade to `memory_store_failure` (note: `/health` stays healthy during runtime Redis outages).

## Next steps {#next-steps}

- [Gateway configuration reference](../../reference/config/gateway.md) and [Gateway API](../../reference/api/gateway.md).
- [Manage in Studio](studio-management.md) and [OpenViking Gateway overview](overview.md).
