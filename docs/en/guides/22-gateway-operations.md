---
description: Deploy OpenViking Gateway inside the server, with Docker Compose or Helm, or as a standalone process, then expose it, protect it and keep it running through upgrades.
---

# OpenViking Gateway deployment and operations

This guide covers deploying, exposing, securing, scaling, monitoring, and upgrading OpenViking Gateway. New to the gateway? Start with [OpenViking Gateway](15-gateway.md).

> **Note**: The gateway is in beta. Settings and APIs may change between releases — review the release notes before upgrading.

**Related gateway docs:** [Manage in Studio](../gateway/06-manage-in-studio.md) ([Upstreams](../gateway/07-upstreams.md), [Context profiles](../gateway/08-context-profiles.md), [Gateway keys](../gateway/09-gateway-keys.md), [Overview & logs](../gateway/10-overview-and-requests.md)) · [Connect clients](../gateway/03-connect-clients.md) · [Tools](../gateway/04-openviking-tools.md) & [Long conversations](../gateway/05-long-conversations.md) · [Security & data](../gateway/11-security-and-data.md) · [Troubleshooting](../gateway/12-troubleshooting.md) · [Configuration reference](../gateway/13-configuration.md).

## Requirements {#requirements}

| Requirement | Details |
| --- | --- |
| OpenViking authentication | `api_key` or local dev mode (`trusted` authentication is unsupported). |
| OpenViking version | Embedded ships with the server. Standalone requires OpenViking Server **0.4.16+**. |
| Installation | Included in the core `openviking` package. Optional `pip install "openviking[gateway-fast]"` adds a faster event loop/HTTP parser; Redis storage requires `pip install "openviking[expiry]"` (preinstalled in the official Docker image). |
| Sign-in & storage | Remote deployments require an OpenViking API key (users, account admins, and root can sign in to Studio; local dev mode uses `default/default`). Use local SQLite for one host, or shared Redis for multiple replicas. |
| Session auto-commit | Only needed with `openviking_auto_commit: true`: enable `memory.session_auto_commit.enabled: true` (`idle_enabled` on 0.4.x) on the OpenViking server for idle commits. By default the gateway commits on its own ([Save conversations](../gateway/08-context-profiles.md#save-conversations)). |

## Choose a deployment form {#deployment-options}

Both embedded and standalone forms serve identical model and management paths under `/gateway`.

| Form | Choose it when | How to enable | Client address |
| --- | --- | --- | --- |
| **Embedded** (Server, Compose, Helm) | You run OpenViking Server yourself; no second process or path-based proxy needed. | Enable `gateway.enabled` in `ov.conf` | `<server>/gateway` (default `http://127.0.0.1:1933/gateway`) |
| **Standalone** | You want to connect to an existing open-source or OpenViking Cloud server without editing its config. | `openviking-gateway init`, then `openviking-gateway` | `<gateway>/gateway` (default `http://127.0.0.1:1935/gateway`) |

## Enable it in the server {#enable-it-in-the-server}

The embedded gateway runs inside OpenViking Server on the same port and defaults to off (`gateway.enabled: false`). Enable it via any of three methods:

- **`openviking-server init`**: answer yes to enabling the gateway on the same port (or choose **Update gateway** on an existing config), then start/restart. For remote deployments, init also prompts for a [gateway management key](#gateway-management-key).
- **`ov.conf`**: merge `{"gateway": {"enabled": true}}` into `ov.conf` and restart.
- **Studio (`root` on API-key servers)**: open **OpenViking Gateway** → **Enable gateway** (optionally generates a management key). Auto-restart requires a single-worker server and writable `ov.conf`; read-only mounts (such as Helm ConfigMaps) or an explicit `OPENVIKING_GATEWAY_ENABLED=false` env var cannot be toggled from Studio.

**Storage & verification:** Embedded data defaults to `<storage.workspace>/gateway` unless `gateway.storage_path` (`OPENVIKING_GATEWAY_STORAGE_PATH`) is set. If databases already exist at the legacy `~/.openviking/gateway` path, the server keeps using it with a warning until moved or configured. Standalone still defaults to `~/.openviking/gateway`. Verify at `/studio/` → **OpenViking Gateway**. In local dev mode, usable server VLM credentials are imported as upstreams with a `default` profile (Coding Plan imports require confirmation; otherwise add an upstream in [Upstreams](../gateway/07-upstreams.md#add-an-upstream)). Root agents can also edit `ov.conf` via the [runtime configuration API](../api/08-admin.md#runtime-configuration) (embedded only).

## Docker Compose {#docker-compose}

In Docker Compose, the gateway runs inside the `openviking` service (no separate service or profile):

1. Set `OPENVIKING_GATEWAY_ENABLED=true` in `.env` (overrides `ov.conf`) or enable `gateway.enabled` in mounted `ov.conf`, and ensure `ov.conf` uses `api_key` auth (`0.0.0.0` inside the container).
2. Optionally set `OPENVIKING_GATEWAY_MANAGEMENT_KEY` and `OPENVIKING_PUBLIC_BASE_URL` in `.env` (`OPENVIKING_GATEWAY_ENCRYPTION_KEY` is read once for v0.5 migration only; see [Migration](#migration)).
3. Run `docker compose up -d` and open `/studio/` on port `1933` (check `docker compose logs openviking` on failure). After editing `ov.conf`, run `docker compose restart openviking`; after editing `.env`, run `docker compose up -d`.

The bundled Caddy forwards all paths to `openviking:1933` (port `1934` remains for compatibility; see [Public access](12-public-access.md)). Without Compose, pass `-e OPENVIKING_GATEWAY_ENABLED=true` to `docker run` on port `1933`. For a **standalone container**, set `host: "0.0.0.0"` and an `api_key`-authenticated `openviking_url` in `gateway.conf`, disable the server healthcheck on port `1933`, and probe `http://localhost:1935/health`:

```bash
docker run -d --no-healthcheck -p 1935:1935 \
  -v "$PWD/gateway.conf:/etc/openviking/gateway.conf:ro" \
  -v gateway-data:/app/.openviking \
  ghcr.io/volcengine/openviking:'<gateway-image-tag>' openviking-gateway
```

## Helm {#helm}

**Embedded (`deploy/helm/openviking`)**: keep `replicaCount: 1`. Data persists in `<persistence.mountPath>/gateway`, encryption inherits `config.encryption`, and Service/Ingress use the server port. Ingress must disable response buffering, allow bodies >= 256 MiB, and use >= 600s timeouts (see [chart README](https://github.com/volcengine/OpenViking/blob/main/deploy/helm/README.md#openviking-gateway)):

```yaml
gateway:
  enabled: true
  existingSecret: "" # optional Secret containing management-key
config:
  gateway:
    public_url: https://ov.example.com
```

**Standalone (`deploy/helm/openviking-gateway`)**: exposes Service port `80` → `1935` (`host`, `port`, `storage_path` are fixed by the chart; see [chart README](https://github.com/volcengine/OpenViking/blob/main/deploy/helm/README.md#standalone-openviking-gateway)):

```bash
helm upgrade --install gateway ./deploy/helm/openviking-gateway \
  --set-string image.tag='<gateway-image-tag>' \
  --set-string config.openviking_url=https://ov.example.com
```

- **Storage & defaults**: defaults to 1 SQLite replica with a PVC (`Recreate` strategy; PVCs retained on uninstall; `persistence.enabled: false` loses SQLite state on Pod replacement). Defaults: `response_ttl_seconds: 604800` (vs 30d gateway default), `session_ttl_seconds: 86400`, requests `500m`/`1Gi`, limits `2`/`4Gi`. Switch both storage providers to Redis before scaling ([Scaling](#scaling)).
- **Secrets & config**: `existingSecret` accepts `management-key` (`OPENVIKING_GATEWAY_MANAGEMENT_KEY`), `redis-password` (`OPENVIKING_GATEWAY_REDIS_PASSWORD`, referenced by `config.storage.redis.password_env`), and `root-key` (mounted read-only at `/etc/openviking-gateway/keys/root-key` for local/KMS encryption). Reference upstream/KMS secrets via `$VAR` + `extraEnv` (`secretKeyRef`); never store plaintext secrets in ConfigMaps. ConfigMap edits roll out via `checksum/config`; restart the Deployment manually after external Secret edits.
- **Networking**: no Ingress is created — route your proxy to the Service and keep `fullnameOverride`/`nameOverride`/release name stable. Supports `extraVolumes`/`extraVolumeMounts` (private CAs), `service.type: LoadBalancer` + `loadBalancerSourceRanges`, and `networkPolicy.enabled` (`networkPolicy.ingressFrom` on port `1935`; empty list denies all ingress — verify kubelet probes with your CNI).

## Standalone deployment {#standalone-deployment}

Standalone gateways ignore `ov.conf` and require no changes on the OpenViking server.

1. Run `openviking-gateway init` to probe the OpenViking URL, set listen host/port (default `127.0.0.1:1935`), and optionally create a [management key](#gateway-management-key). It writes `~/.openviking/gateway.conf` (owner-readable only):
   ```json
   {"openviking_url": "https://ov.example.com", "host": "127.0.0.1", "port": 1935}
   ```
2. Run `openviking-gateway` (executes [startup checks](#startup-checks) before listening).
3. Sign in at `<gateway>/studio/` with an OpenViking API key and add upstreams manually (standalone cannot read remote VLM config). Re-run `openviking-gateway init` anytime to update settings while keeping unchanged secrets.

### Where the settings come from {#standalone-config-sources}

The only CLI flag is `--config`. If `--config` or `OPENVIKING_GATEWAY_CONFIG_FILE` is set, the file must exist; otherwise the gateway reads the first existing file among `~/.openviking/gateway.conf` and `/etc/openviking/gateway.conf`. Environment variables override any field (for example `OPENVIKING_GATEWAY_OPENVIKING_URL` and `OPENVIKING_GATEWAY_HOST=0.0.0.0` allow fileless containers). Missing `openviking_url` exits immediately. See [Configuration reference](../gateway/13-configuration.md#configuration-reference).

### Startup checks {#startup-checks}

- **Redis**: when Redis is configured, startup `PING` must succeed (use `maxUnavailable: 0` on rollouts). Runtime Redis outages do not fail `/health`; auth/routing errors return JSON `503 store_unavailable` with `Retry-After: 1` and log one warning with the error type.
- **OpenViking auth mode**: `trusted` mode always refuses startup. Non-loopback binds require confirmed `api_key` mode — connection/5xx errors retry after 1, 2, 4, 8, 16, then every 30s (dev mode, unknown modes, or 404 exit immediately). Loopback binds (`127.0.0.1`, `::1`, `localhost`) probe once and allow starting while OpenViking is unreachable (still rejecting `trusted`). Use TLS or a private network across hosts.
- **Kubernetes probe budget**: HTTP does not bind until checks finish; size `startupProbe` (`periodSeconds × failureThreshold`, e.g. `2 × 150 = 300s`) to cover expected OpenViking outages.

### Connecting to the public OpenViking service {#public-openviking-service}

Connecting a standalone gateway to `https://api.vikingdb.cn-beijing.volces.com/openviking` without a management key logs `public_openviking_without_management_key` and warns in Studio that any OpenViking Cloud user can sign in and edit upstreams in their account. Set `OPENVIKING_GATEWAY_MANAGEMENT_KEY` and restart to restrict changes (this does not restrict sign-in or self-issued gateway keys).

## Routes {#routes}

| Path prefix | Purpose |
| --- | --- |
| `/gateway/v1/` | OpenAI-compatible model APIs and model list |
| `/gateway/api/v3/` | Ark-compatible clients |
| `/gateway/api/compatible/v1/` | Ark Anthropic-compatible clients |
| `/gateway/uploads` / `/gateway/downloads` | OpenViking tool uploads and downloads |
| `/gateway/admin/` | Authenticated management API |

Client base URLs (replace `http://127.0.0.1:1933` with your address; see [Connect clients](../gateway/03-connect-clients.md#connect-clients)):

| Client | Base URL |
| --- | --- |
| Claude Code & Anthropic SDKs | `http://127.0.0.1:1933/gateway` |
| OpenAI-compatible clients & SDKs (Codex, OpenCode, pi, Open WebUI) | `http://127.0.0.1:1933/gateway/v1` |
| Volcano Engine Ark & BytePlus ModelArk SDKs | `http://127.0.0.1:1933/gateway/api/v3` |

In embedded mode, `/health` remains the server's health endpoint. Standalone additionally serves `/` (redirects to `/studio/`) and `/health` (returns `service: "openviking-gateway"`, `auth_mode`, `openviking_url`, plus caller identity when carrying a valid OpenViking credential).

### Public address {#public-address}

Set `public_url` without `/gateway` (embedded: `gateway.public_url` in `ov.conf`, defaulting to `OPENVIKING_PUBLIC_BASE_URL` / `server.public_base_url`; standalone: `public_url` in `gateway.conf` or `OPENVIKING_GATEWAY_PUBLIC_URL`) and restart. It builds Studio's setup URLs (`<public_url>/gateway`, `<public_url>/gateway/v1`) and tool upload/download links (unless `mcp_file_links: direct`; see [Import files and skills](../gateway/04-openviking-tools.md#import-files-and-skills)). Omitting it falls back to the incoming request's scheme/host and triggers Studio warnings for reverse-proxy or loopback addresses.

## Reverse proxy and HTTPS {#reverse-proxy-and-https}

Forward the entire site to the server (embedded) or gateway (standalone) — no path-based split required:

```caddyfile
ov.example.com {
    reverse_proxy 127.0.0.1:1933 {
        flush_interval -1
    }
}
```

| Setting | Value | Why |
| --- | --- | --- |
| Response buffering | Off | Real-time streaming |
| Request body size | >= 256 MiB | Matches gateway default limit for uploads and full long-conversation history ([Side effects](../gateway/05-long-conversations.md#side-effects)) |
| Read timeout | >= 600s | Matches default upstream provider wait timeout |
| Access logs for `/gateway/uploads` & `/gateway/downloads` | Omit query strings | Query strings carry one-time tokens |

Keep standalone `keep_alive_seconds` (default `75`) above the load balancer's backend idle timeout. After headers are sent, idle SSE streams emit `: keep-alive` every 15s (including while tools run, at event boundaries only, disabled for compressed upstream streams; does not extend provider/tool timeouts). Configure auth and [public address](#public-address) before exposing publicly ([Public access](12-public-access.md)).

## Keys and credentials {#keys-and-credentials}

| Key | Purpose | Where used |
| --- | --- | --- |
| OpenViking API key | Studio sign-in; sets account/user identity for memory | `X-API-Key` or `Authorization: Bearer` on management requests |
| Gateway key (`ovgw_…`) | Client auth binding user, context profile, and upstreams ([Gateway keys](../gateway/09-gateway-keys.md#gateway-keys)) | Client API key field |
| Gateway management key (optional, `ovgm_…`) | Restricts editing upstreams and context profiles | `gateway.management_key`; `X-OpenViking-Gateway-Management-Key` header |
| Upstream API key | Calls model providers ([Credentials](../gateway/07-upstreams.md#credentials)) | Upstream editor |

### Gateway management key {#gateway-management-key}

Unset by default (any signed-in user can edit their account's upstreams and profiles). Once set, only requests carrying it can modify upstreams or profiles — including account admins and root — while sign-in and self-issued gateway keys stay open (see [Who can change what](../gateway/06-manage-in-studio.md#who-can-change-what) and [access matrix](../api/25-gateway.md#credentials-and-account-scope)).

**Treat as a deployment secret:** on its own with `account_id`, it can CRUD upstreams and profiles in any account (cannot read memory/logs or issue gateway keys). Configure via `openviking-server init`, `openviking-gateway init`, Studio's **Enable gateway** checkbox, manual >= 32-char value (`openssl rand -base64 32`) in `management_key` or `OPENVIKING_GATEWAY_MANAGEMENT_KEY` (overrides file; no CLI flag), or Compose/Helm Secrets. Changing/removing requires a restart and does not affect issued keys or existing resources.

#### Lost the management key {#lost-the-management-key}

Check sources in precedence order: (1) `OPENVIKING_GATEWAY_MANAGEMENT_KEY` (`.env` in Compose; `management-key` in Helm Secret), (2) `gateway.management_key` in `ov.conf` (root can also inspect via Studio **Settings** → **Server configuration** → **File editor**) or `management_key` in `gateway.conf` (resolving `$VAR`). To replace: generate a >= 32-char key (`openssl rand -base64 32`), update the active source (unset an env var rather than setting it empty), restart (`docker compose up -d` for `.env`), and enter the new key in Studio.

## Encryption {#encryption}

The gateway encrypts stored credentials and conversation state using OpenViking's encryption engine ([Encryption guide](08-encryption.md)); when off, data is stored in plain text. Embedded inherits `ov.conf`'s `encryption` section; standalone adds an identical `encryption` block in `gateway.conf`:

```json
{
  "openviking_url": "https://ov.example.com",
  "encryption": {"enabled": true, "provider": "local", "local": {"key_file": "~/.openviking/master.key"}}
}
```

For multi-replica deployments, mount one identical root key read-only on every replica. For `provider: local`, generate **hex text** (not raw bytes):

```bash
umask 077 && openssl rand -hex 32 > gateway-root-key
kubectl create secret generic gateway-credentials --from-file=root-key=gateway-root-key
```

For `provider: volcengine_kms`, `root-key` is the **KMS ciphertext file**: start the gateway once against a protected writable local `key_file` with KMS env credentials, stop it, and copy the generated ciphertext file into the Secret's `root-key` (missing keys cannot be generated on read-only mounts). Vault stores its root key in Vault without a file mount. Turning encryption on is safe for existing plaintext; turning it off, changing keys, or losing the root key makes encrypted data unreadable. v0.5 data converts automatically on first start ([Migration](#migration)).

## Scaling {#scaling}

SQLite is single-host only (never share across hosts or between embedded and standalone). Standalone supports `workers: 1–64`; in Kubernetes use `workers: 1` and scale Pods. For multiple standalone replicas, set **both** `storage.kernel` and `storage.management` to `redis` with shared `storage.redis`, `storage.key_prefix`, and read-only encryption root key (Helm rejects multi-replica SQLite):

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

- **Headless per-key mode**: add `management_api: false`, `openviking_keys: true`, `tenancy: key`, `default_upstreams`, and `request_log_sink: stdout` ([OpenViking keys](../gateway/09-gateway-keys.md#openviking-keys), [Default upstreams](../gateway/07-upstreams.md#deployment-default-upstreams)). Without the management API, OpenViking user deletions rely on [retention](../gateway/11-security-and-data.md#retention).
- **Redis behavior & rollouts**: `mode: standalone` (single endpoint/proxy) or `mode: cluster` (db 0); use `rediss://` and never embed passwords in URLs. `pool_size` bounds inflight commands; each command (including wait) times out within `connect_timeout_ms + command_timeout_ms` (`command_timeout_ms` default `5000`, must be > 0). Total Redis outages return `503 store_unavailable` + `Retry-After: 1` + `X-OpenViking-Upstream-Attempted: 0`; unsaved turns retry on the next finished turn. Use `RollingUpdate` (`maxUnavailable: 0`, `maxSurge: 1`), a PDB (`maxUnavailable: 1`), and node `affinity`. Management updates/revocations propagate across replicas within **2 seconds**.
- **Overload protection**: `max_inflight_requests` (default `0`, unlimited) caps concurrent model requests per process (excluding `.../models`; streams hold a slot until finished). Excess requests immediately receive `503 gateway_overloaded` + `Retry-After: 1` + `X-OpenViking-Upstream-Attempted: 0` before touching Redis or OpenViking. Tune using [status line](#status-line) `inflight_requests` and `rejected_overload`.
- **Probes & graceful shutdown**: `/health` is local-only (300s startup probe; runtime OpenViking outages do not unready Pods). Shutdown budget is `15s preStop + longest inflight request` (including up to 30s post-reply turn save; idle commits run via a once-per-minute sweep across replicas, so shutdown runs none). Because `upstream_timeout_seconds` only limits silent waits, rely on proxy idle timeouts for stalled clients. Chart default `terminationGracePeriodSeconds: 660` covers 645s after preStop; set `15 + N + 30` for max N-second requests.

### Host integration contract {#host-integration-contract}

A fronting service before a headless gateway forwards requests with these headers (replacing any client-supplied values for the three optional host headers; the gateway strips all `X-OpenViking-*`, client credentials, and hop-by-hop headers before calling providers, and strips `X-OpenViking-*` from provider responses):

| Request header | Value |
| --- | --- |
| `X-API-Key` or `Authorization: Bearer` | Client's OpenViking API key, passed through unchanged |
| `X-OpenViking-Upstream-URL` | Chosen endpoint; must match a `default_upstreams` `base_url` (else `403`, nothing sent; see [Upstream URL header](../gateway/07-upstreams.md#upstream-url-header)) |
| `X-OpenViking-Upstream-Key` | Provider API key for `auth_mode: passthrough` upstreams |
| `X-OpenViking-Request-Id` | Optional host ID (`[A-Za-z0-9._:/-]{1,128}`) used as `request_id`; invalid values are replaced with `request_id_rejected: true` |
| `X-OpenViking-Resource-Id` | Optional host ID (`[A-Za-z0-9._:-]{1,128}`), recorded as `resource_id` only when `trusted_host_headers: true` |
| `X-OpenViking-Request-Source` | Optional caller type (`[a-z0-9_-]{1,32}`), recorded as `request_source` only when `trusted_host_headers: true` |
| Other headers | Client headers such as `X-OpenViking-Session` and `X-OpenViking-Context`, passed through |

Response headers returned to the host on model routes (non-2xx without `X-OpenViking-Error-Reason` is a relayed provider error; retry elsewhere **only** when `X-OpenViking-Upstream-Attempted: 0`; OpenViking backend calls receive the same ID in `X-Request-ID`):

| Response header | When | Value |
| --- | --- | --- |
| `X-OpenViking-Request-Id` | Every response (success, relayed error, gateway error, stream) | Gateway `request_id` |
| `X-OpenViking-Error-Reason` | Gateway-produced status/body only | Reason from [Model route errors](../api/25-gateway.md#model-route-errors) |
| `X-OpenViking-Error-Origin` | Same | `gateway`, `openviking`, or `upstream` |
| `X-OpenViking-Upstream-Attempted` | Same | `1` if any provider call started (incl. compaction summary); else `0` |
| `X-OpenViking-Degraded` | Degraded before response headers sent | Comma-joined codes, e.g. `revocation_check_unavailable,recall_failed` |
| `Retry-After` | `store_unavailable` and `gateway_overloaded` | `1` |

## Redis memory policy {#redis-memory-policy}

Run a dedicated Redis instance for the gateway — do **not** share it with OpenViking's `expiry_redis_host` timer store:

```conf
maxmemory 2gb
maxmemory-policy volatile-lru
appendonly yes
appendfsync everysec
```

- Use **`volatile-lru`** so only TTL-bearing cache data (conversation state, replay, capture docs, OpenViking key records — see [Redis conversation state](../gateway/11-security-and-data.md#redis-conversation-state)) is evicted. **Never use `allkeys-*`**: it can evict persistent keys, upstreams, and profiles, or resurrect deleted state. `noeviction` works but fails writes (dropping memory enhancement) when full.
- Monitor `evicted_keys` and memory usage (the gateway does not check Redis settings). In Redis Cluster, all capture documents reside on one shard (storing session ID, last saved message, and user-message peer hashes — never conversation text).
- Enable AOF so restarts preserve management data, state, and deletions (allow extra copy-on-write memory for rewrites/snapshots; `everysec` and async failover may lose ~1s of recent writes). **Redis 7.2 ACL note**: keep command permissions on a disabled `default` user (for example `user default off ~* &* +@all`), otherwise AOF transaction replay fails with `NOPERM`.

## Monitoring and routine checks {#monitoring}

The gateway does not export Prometheus metrics. Choose a request log sink:

- **`store` (default)**: viewable in Studio [Overview and Requests](../gateway/10-overview-and-requests.md#overview) or `/gateway/admin/overview` & `/gateway/admin/logs` (`log_retention_days` applies here). Requests refused before key verification are not stored — track those 401/402/403 codes via proxy access logs.
- **`stdout`** (`request_log_sink: "stdout"` or `OPENVIKING_GATEWAY_REQUEST_LOG_SINK=stdout`): flushes one JSON line per model request (including failures) with top-level `time`, `account`, `user_id`, `kind`, `status`, `input_tokens`, `cached_tokens`, `error_reason`, `error_origin` (no credentials, prompts, or replies). Required for observability when `management_api: false`; Studio shows no new records while active.
- **`file`** (`request_log_sink: "file"` + `request_log_path`): async background writer (10,000-line queue; overflow increments `records_dropped`), hourly UTC rotation (`request_log_rotation_interval_hours: 1`, `request_log_backup_count: 168`, suffix `.YYYY-MM-DD_HH`; delete legacy `.1`–`.4` after upgrading from size rotation). Exclude hidden `.<name>.lock` from collectors. Requires **1 worker** (`workers: 1` standalone / single server worker); scale via replicas and isolate files per Pod with `$HOSTNAME.jsonl`:
  ```yaml
  config:
    request_log_sink: file
    request_log_path: /var/log/openviking-gateway/$HOSTNAME.jsonl
  extraVolumes:
    - name: gateway-logs
      hostPath:
        path: /var/log/openviking-gateway
        type: DirectoryOrCreate
  extraVolumeMounts:
    - name: gateway-logs
      mountPath: /var/log/openviking-gateway
  ```
- **Application logs & alerts**: standalone app logs (and Uvicorn) use UTC text format (`ts`, `level`, `logger`, `pid`, `request_id`, `trace_id`, quoted message) on stderr or rotating `log_path`. Alert on `capture_status: "failed"` (group by `capture_reason`), `openviking_http_429`, Redis memory/evictions, `error_reason`/`error_origin` ([Log records](../api/25-gateway.md#log-records)), ERROR `gateway finished turn save failed` / `gateway history save before compaction failed` (with `error_code`), INFO `gateway session commit failed` (inspect `error_code` e.g. `openviking_http_429`/`openviking_unavailable`), and `internal_error` summaries in app logs.

### Status line {#status-line}

Set `snapshot_interval_seconds` (e.g. `60`) to emit one interval status JSON line per process (routed to `stdout`/`file` sink, or INFO logger `openviking_gateway.snapshot` / stderr under `store`; carries no account/user/session/model/request IDs; counters and `inflight_*` are summable across processes; fields in [Status line](../api/25-gateway.md#status-line)). Key alerts:

- `errors.store_unavailable` or `store_errors` > 0: SQLite/Redis failure.
- `errors.upstream_timeout`, `upstream_unreachable`, or `upstream_disconnected` rising: provider issues.
- `openviking.state != "ok"` or `degradations.recall_failed` rising: OpenViking unresponsive.
- `inflight_requests` near capacity, high `inflight_streams`, or `rejected_overload` > 0: hitting `max_inflight_requests`.
- `records_dropped` or `records_failed` > 0: request logs being lost.
- `capture.failed` > 0 (especially with `capture.delivered == 0`): finished turns failing to save to OpenViking.

### Routine checks {#day-to-day-operations}

- **Liveness**: `/health` (server's in embedded, gateway's in standalone).
- **First-call cache hit rate**: check Studio Overview ([meaning](../gateway/10-overview-and-requests.md#overview)) or compute from `kind: "user"` stdout records per account/window: `sum(first_upstream_cached_tokens) / sum(first_upstream_input_tokens)` (falling back to top-level `cached_tokens`/`input_tokens`, missing = 0). Drops: see [Troubleshooting](../gateway/12-troubleshooting.md#the-first-call-cache-hit-rate-dropped).
- **Single request**: expand in Studio Requests or query stdout by `account`, `user_id`, `request_id` (`capture_status`, `capture_reason`, `openviking_session`; see [Requests](../gateway/10-overview-and-requests.md#requests)).
- **Public address & backups**: confirm `public_url` matches client address ([Public address](#public-address)) and back up SQLite/Redis plus encryption root key ([Backups](../gateway/11-security-and-data.md#backups)).

## Upgrades {#upgrades}

- Review release notes first; incompatible storage halts startup with `Unsupported gateway schema` ([Troubleshooting](../gateway/12-troubleshooting.md#the-gateway-does-not-start)).
- Standalone requires OpenViking Server >= `min_server_version` (`0.4.16`; older servers fail key issuance/saving with `openviking_version_mismatch` or `openviking_http_<status>`). Upgrade OpenViking before standalone gateways.
- Before enabling `openviking_auto_commit: true`, enable `memory.session_auto_commit.enabled: true` (`idle_enabled` on 0.4.x) on OpenViking ([Save conversations](../gateway/08-context-profiles.md#save-conversations)).
- Removed settings `capture_concurrency` and `capture_delivery_records` are ignored with a startup warning (`Ignoring removed gateway settings`); delete them from `ov.conf`/`gateway.conf`.
- Moving SQLite → Redis starts fresh (re-create issued `ovgw_` keys, upstreams, and profiles; no migration command). Redis keys include layout version `<storage.key_prefix>v1:`; rollbacks within the same layout read existing state, while future layout changes start fresh.
- **Emergency stop**: remove the proxy route or scale replicas to zero (clients can revert base URLs to providers without gateway memory). Only `helm rollback` to a build compatible with current config fields and Redis layout.

## Migration from earlier releases {#migration}

Moving from an earlier sidecar or standalone release to the embedded gateway:

1. **Back up & stop**: back up `storage_path` (both DBs and `encryption.key` if present) and stop the old gateway/sidecar.
2. **Clean old config**: remove `host`, `port`, `workers`, `url`, `openviking_url`, `admin_token_env`, `encryption_key_env`, `capture_concurrency`, and `capture_delivery_records` from `ov.conf`'s `gateway` block (`openviking-server init` → **Update gateway** cleans them). To stay standalone, move settings into `gateway.conf` without the `gateway` wrapper/`enabled`; removed CLI flags (`--openviking-url`, `--host`, `--port`, `--workers`, `--storage-path`) now live in `gateway.conf` or env vars.
3. **Fix `public_url`**: set to the server's public URL (without `/gateway`) or remove it — old quickstarts used `http://127.0.0.1:1935`.
4. **Update client URLs & infra**: every URL now lives under `/gateway` ([New addresses](#new-addresses)); remove old `1935` Services/Ingress, Compose `gateway` service/profile, and Helm sidecar fields (`gateway.workers`, `gateway.port`, `gateway.resources`).
5. **Convert v0.5 encrypted data**: enable OpenViking encryption *before* first start if data should remain encrypted. Supply the old key via `OPENVIKING_GATEWAY_ENCRYPTION_KEY` or `storage_path/encryption.key` (`encryption_key_env` is ignored; in Helm keep `encryption-key` in `gateway.existingSecret` or pass via standalone `extraEnv` for the upgrade release only). Missing keys refuse startup; remove the old key after first successful start.
6. **Management key**: `OPENVIKING_GATEWAY_ADMIN_TOKEN` is **not** used as `management_key`; configure [Gateway management key](#gateway-management-key) explicitly if needed.
7. **Verify upstreams**: first start rewrites stored Base URLs once ([How stored upstream addresses change](#upstream-address-rewrite)); click **Test** on each upstream in Studio.
8. **Logs & revocation**: request logs add a user column (older records appear only in admin/root views); revoking a key no longer deletes user data.

### New addresses {#new-addresses}

| What | Before | After (replace `host`) |
| --- | --- | --- |
| OpenAI-compatible clients | `http://host:1935/v1` | `http://host:1933/gateway/v1` |
| Claude Code `ANTHROPIC_BASE_URL` | `http://host:1935` | `http://host:1933/gateway` |
| Volcano Engine Ark / BytePlus ModelArk SDKs | Old gateway address | `http://host:1933/gateway/api/v3` |
| Management API scripts | `/api/v1/admin/gateway/...` | `/gateway/admin/...` |

Standalone keeps default port `1935` with the same `/gateway` paths.

### How stored upstream addresses change {#upstream-address-rewrite}

| Upstream | Stored Base URL | After first start |
| --- | --- | --- |
| Ark / ModelArk (Chat Completions or Responses) | Bare domain | Appends `/api/v3` |
| Other Chat Completions or Responses | Does not end in a version segment (`/v1`, `/v4`, etc.) | Appends `/v1` (e.g. `https://api.deepseek.com` → `.../v1`, `https://openrouter.ai/api` → `.../api/v1`, or `/litellm`) |
| Ark / ModelArk (Anthropic) | Bare domain | Appends `/api/compatible` |
| Anthropic | Ends in `/v1` | Removes `/v1` |
| Any | Already ends in a version segment (e.g. `https://open.bigmodel.cn/api/paas/v4`) | Unchanged (now works directly without appending `/v1`) |

New/edited upstreams follow [How the Base URL is joined](../gateway/07-upstreams.md#base-url); Anthropic Base URLs ending in `/v1` are rejected.

## Next steps {#next-steps}

- [Manage OpenViking Gateway in Studio](../gateway/06-manage-in-studio.md) - add upstreams, context profiles, and gateway keys
- [Security and data](../gateway/11-security-and-data.md) - storage scope, access controls, retention, and backups
- [Troubleshoot OpenViking Gateway](../gateway/12-troubleshooting.md) - startup errors, setup cards, and failed requests
