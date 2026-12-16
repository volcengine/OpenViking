---
description: Choose a deployment path, complete pre-deployment checks, and run self-hosted OpenViking via Python, systemd, Docker, Helm, or composable server roles.
---

# Self-Hosted Deployment

If you already have a service URL and API key, skip directly to [CLI Setup](../../getting-started/cli.md), [Web Studio](../../getting-started/studio.md), or [Agent Integrations](../../agents/overview.md). This guide is for teams choosing a service option or deploying and operating self-hosted OpenViking.

## Choose a Deployment Path

| Goal | Deployment option | Next step |
| --- | --- | --- |
| Try locally | Local Python or CLI | [Quickstart](../../getting-started/quickstart.md) |
| Managed cloud service | [BytePlus](cloud-providers.md) or [Volcengine hosted OpenViking](https://www.volcengine.com/product/openviking-service?utm_source=opensource_docs&utm_medium=referral&utm_campaign=guides_00-overview) | [Quickstart](../../getting-started/quickstart.md#set-up-the-service) → [CLI Setup](../../getting-started/cli.md) (verify with `ov health`) |
| Self-hosted shared server | Python, systemd, Docker, or open-source Helm chart | Continue below, then configure [Authentication](../security/authentication.md) and [Encryption & Public Access](../security/encryption-and-proxy.md) |
| Enterprise private delivery | Kubernetes, Operators, and `ovadmin` | [Enterprise Private Deployment](private-deployment.md) |

[Volcengine hosted OpenViking](https://www.volcengine.com/product/openviking-service?utm_source=opensource_docs&utm_medium=referral&utm_campaign=guides_00-overview) is a public cloud managed service built on the open-source OpenViking kernel, providing a structured, traceable context database for AI agents. Activate the service and obtain an API key to connect the CLI or agents without deploying a server or configuring models yourself. See the [official Volcengine service documentation](https://docs.volcengine.com/docs/84313/2374478) for plans, quotas, and regions (and [Cloud Providers](cloud-providers.md) for BytePlus and cloud model setup).

## Pre-Deployment Checklist

Confirm these areas before provisioning a self-hosted environment:

| Area | Decide before deployment | Reference |
| --- | --- | --- |
| Workload | Document count and size, vector dimensions, concurrency, ingestion frequency, and retention | [Monitoring & Diagnostics](../observability/monitoring.md) |
| Models | Provider, model name, API base, credentials, output dimensions, rate limits, timeouts, and runtime network reachability | [Server Configuration](../../reference/config/server.md) |
| Storage | Persistent workspace path, capacity, permissions, backup target, and restore procedure | [Architecture](../../concepts/architecture.md), [Backup & Restore](../storage/backup-and-restore.md) |
| Network & identity | Client endpoint, TLS, DNS, reverse proxy, root and user API keys | [Authentication](../security/authentication.md), [Encryption & Public Access](../security/encryption-and-proxy.md) |
| Operations | Owners for alerts, upgrades, key rotation, and recovery | [Monitoring & Diagnostics](../observability/monitoring.md), [Upgrade Guide](upgrade.md) |

### Model Integration Checks

- Embedding models must return fixed-size dense vectors. Verify that actual model output, `embedding.dense.dimension`, and vector database dimensions match.
- Confirm whether `api_base` includes `/v1` or `/api/v3`. Text and multimodal embeddings may use different paths and payloads; "OpenAI-compatible" alone is not sufficient.
- VLM / LLM powers understanding, summaries, and memory extraction. Test image inputs for multimodal tasks and tool calls for agents that use tools.
- Verify authentication, DNS, TLS certificates, and timeouts from the actual server or Pod network rather than from a local laptop.
- Switching embedding models changes vector semantics even when dimensions match. Plan index rebuilding before migrating an existing corpus.

Measure memory and disk usage with a representative corpus and target concurrency. Budget storage for source files, vector indexes, and snapshots; a passing `/health` probe alone does not validate workload capacity.

## Quick Start

Install the server following the [Quickstart](../../getting-started/quickstart.md). When using Volcengine Ark on Python 3.14, the upstream SDK may emit Pydantic V1 warnings; Python 3.13 avoids those warnings.

```bash
# Create or update ~/.openviking/ov.conf interactively
openviking-server init

# Validate config, model access, and auth before starting
openviking-server doctor

# Start server (reads ~/.openviking/ov.conf by default)
openviking-server

# Or specify a custom config, host, and port
openviking-server --config /path/to/ov.conf --host 127.0.0.1 --port 8000

# Verify from another terminal with ov CLI
ov health
```

### Key CLI Options

| Option | Description | Default |
| --- | --- | --- |
| `--config` | Path to `ov.conf` | `~/.openviking/ov.conf` |
| `--host` | Bind address | `127.0.0.1` |
| `--port` | Listen port | `1933` |
| `--roles` | Comma-separated server roles (`api`, `queue_worker`, `scheduler`) | All three |
| `--workers` | Worker process count (each loads the same roles) | `1` |

### Minimal Server Configuration Excerpt

Merge this listener, auth, and embedded storage excerpt into your `ov.conf` alongside your VLM and embedding configuration. See [Server Configuration](../../reference/config/server.md) for all fields and environment overrides, and [Client Configuration](../../reference/config/client.md) for `ovcli.conf`.

```json
{
  "server": {
    "host": "0.0.0.0",
    "port": 1933,
    "root_api_key": "your-secret-root-key",
    "cors_origins": ["*"]
  },
  "storage": {
    "workspace": "./data",
    "agfs": { "backend": "local" },
    "vectordb": { "backend": "local" }
  }
}
```

## Deploying with Systemd (Linux)

After verifying `openviking-server` runs cleanly, configure a systemd unit at `/etc/systemd/system/openviking.service` for automatic restarts and boot startup:

```ini
[Unit]
Description=OpenViking HTTP Server
After=network.target

[Service]
Type=simple
User=openviking
Group=openviking
WorkingDirectory=/var/lib/openviking
ExecStart=/path/to/your/python/bin/openviking-server
Restart=always
RestartSec=5
Environment="OPENVIKING_CONFIG_FILE=/etc/openviking/ov.conf"

[Install]
WantedBy=multi-user.target
```

Replace all placeholders before enabling the unit. Run `command -v openviking-server` as the service user to confirm the executable path, create the working directory, and grant the service user permissions on `/etc/openviking/ov.conf`, the workspace directory, and any local encryption key file. Omitting `User=` runs the service as `root`.

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now openviking.service
sudo systemctl status openviking.service
sudo journalctl -u openviking.service -f
```

## Docker, Compose, and PaaS

### Docker Run

Pre-built images are published to GitHub Container Registry (`ghcr.io/volcengine/openviking:latest`; fallback mirror: `openviking-cn-beijing.cr.volces.com/volcengine/openviking:latest`).

The container working directory is `/app/.openviking`, so the default `storage.workspace` (`./data`) resolves to `/app/.openviking/data`. One volume mount persists `ov.conf`, `ovcli.conf`, and default workspace data. Mount separate volumes if `storage.workspace` uses another absolute path.

```bash
docker run -d \
  --name openviking \
  -p 1933:1933 \
  -v ~/.openviking:/app/.openviking \
  --restart unless-stopped \
  ghcr.io/volcengine/openviking:latest
```

Important container defaults:

- Starts OpenViking HTTP API + Web Studio (`/studio`) on `0.0.0.0:1933` and the `vikingbot` gateway.
- Because the container binds to `0.0.0.0`, you **must** configure `server.root_api_key` (or another explicit `auth_mode`; see [Authentication](../security/authentication.md)). Dev mode refuses to bind non-loopback addresses. Override the bind address with `OPENVIKING_SERVER_HOST` if needed.
- With API key auth enabled, VikingBot needs a valid User/Admin key in `bot.ov_server.api_key` (never use `root_api_key` for data access; see [VikingBot](../../agents/vikingbot.md)). To run OpenViking Server without VikingBot, pass `--without-bot` or `-e OPENVIKING_WITH_BOT=0`:

```bash
docker run -d \
  --name openviking \
  -e OPENVIKING_WITH_BOT=0 \
  -p 1933:1933 \
  -v ~/.openviking:/app/.openviking \
  --restart unless-stopped \
  ghcr.io/volcengine/openviking:latest
```

To build the image yourself, pass an explicit release version:

```bash
docker build --build-arg OPENVIKING_VERSION=0.4.9 -t openviking:latest .
```

**Upgrading from older images (`/app/data`):** older images started in `/app` and resolved `./data` to `/app/data`, outside the `/app/.openviking` mount. Before removing an old container, stop it, copy out its data (`docker cp openviking:/app/data ./openviking-data-backup`), and restore it into `~/.openviking/data` without overwriting existing data unintentionally.

### Platforms Without Volume Mounts

On PaaS environments without bind mounts, the container stays alive waiting for `ov.conf` instead of crashing. Provide configuration in either way:

- **Environment variable:** pass the JSON content through `OPENVIKING_CONF_CONTENT` (written to `OPENVIKING_CONFIG_FILE`, defaulting to `/app/.openviking/ov.conf`):
  ```bash
  docker run -d \
    --name openviking \
    -p 1933:1933 \
    -e OPENVIKING_CONF_CONTENT="$(cat ~/.openviking/ov.conf)" \
    --restart unless-stopped \
    ghcr.io/volcengine/openviking:latest
  ```
- **Interactive init:** run `docker exec -it openviking openviking-server init` while the container waits. Startup resumes automatically once `ov.conf` is written.

### Docker Compose

Use the root `docker-compose.yml`:

```bash
docker compose up -d
```

After startup:
- API service: `http://localhost:1933`
- Web Studio: `http://localhost:1933/studio`
- Legacy Caddy entry point: `http://localhost:1934` (proxies to `1933`)
- Embedded Gateway (when enabled): `http://localhost:1933/gateway/v1` (see [Gateway Operations](../../agents/gateway/operations.md))

### Railway

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/openviking)

The Railway template deploys `ghcr.io/volcengine/openviking:latest` on port `1933` with HTTPS, mounts a persistent volume at `/app/.openviking`, and preconfigures OpenAI defaults (`OPENAI_API_KEY` is the only required variable; `OPENVIKING_ROOT_API_KEY` is generated automatically).

1. Copy `OPENVIKING_ROOT_API_KEY` from Railway **Variables** and save it at `https://<your-domain>/studio/settings`.
2. Create your initial account and user at `https://<your-domain>/studio/users`, then use the generated User API Key for Web Studio, `ov` CLI, and SDKs.
3. `OPENVIKING_CONF_CONTENT` only applies on first boot when `ov.conf` does not exist. Edit the volume-backed `ov.conf` directly for later changes via [Railway CLI](https://docs.railway.com/cli).

Check [Railway pricing](https://docs.railway.com/pricing) and [trial retention rules](https://docs.railway.com/pricing/free-trial) before production use, and review [Encryption & Public Access](../security/encryption-and-proxy.md) since the Railway URL is publicly reachable.

## Kubernetes + Helm (Open-Source)

The open-source Helm chart lives at `deploy/helm/openviking/` (separate from the enterprise `ovadmin`/Operator delivery). See the [Helm README](https://github.com/volcengine/OpenViking/blob/main/deploy/helm/README.md) for chart values and the [Cloud Deployment Example](https://github.com/volcengine/OpenViking/blob/main/examples/cloud/GUIDE.md) for TOS + VikingDB + Ark setups.

```bash
helm install openviking ./deploy/helm/openviking \
  --set-string config.server.root_api_key="YOUR_ROOT_API_KEY" \
  --set-string config.embedding.dense.api_key="YOUR_API_KEY" \
  --set-string config.vlm.api_key="YOUR_API_KEY"
```

## Server Roles, Lifecycle, and Multi-Instance Deployment

### Composable Server Roles

`server.roles` accepts any non-empty combination of `api`, `queue_worker`, and `scheduler` (all three enabled by default). Override via `--roles`:

```bash
openviking-server --config ov.conf --roles api
openviking-server --config ov.conf --roles queue_worker --workers 2
openviking-server --config ov.conf --roles scheduler
```

| Role | Responsibilities |
| --- | --- |
| `api` | Business HTTP & MCP routes; Studio, OAuth, and Gateway when configured |
| `queue_worker` | Async queue task processing and expiry cleanup |
| `scheduler` | Watch, Compile, Session idle, and rule-cleanup scans; expiry publishing |

Operational constraints:

- Every node exposes `/health`, `/ready`, `/api/v1/system/status`, `/api/v1/system/wait`, `/api/v1/system/consistency`, and `/metrics` (when configured). All other routes, MCP, and `--with-bot` require `api`.
- OAuth and embedded Gateway (`gateway.enabled: true`) require all roles in the same process so Account/User deletion stays consistent.
- Skill Compile using built-in VikingBot requires `api` and `queue_worker` in the same process; when split, set `compile_api.base_url` on both to reach a shared Compile Runtime.
- With `scheduler` and Redis expiry enabled, the parent process manages a dedicated Expiry publisher unless `expiry.publisher_separate_process=false` runs it in-process.
- Schedulers coordinate per module without a single cluster-wide leader.

### Startup, Shutdown, and Embedded Core Lifecycle

Startup initializes storage and account services, recovers pending tasks, then activates configured roles. On `SIGINT` / `SIGTERM`, the server stops producers, drains active consumers and writes, then closes dependencies; if draining fails, dependencies are retained rather than dropped mid-flight. Shutdown scripts must wait for cleanup to complete.

Embedded Core integrations follow `initialize()` → dependency wiring → `recover()` → `start_background()`. `create_app(service=...)` accepts an inactive service whose storage is owned by the caller; each service supports a single lifespan entered and exited in the same task.

### Multi-Instance Storage Rules

- **Embedded vector backends (`local`, `cuvs`)** hold an exclusive OS file lock (`.openviking.lock`) on `storage.workspace`. The lock file stays on disk after exit—never delete a running server's lock file. Putting an embedded vector database on NAS does not make it safe for multi-process access, and `storage.skip_process_lock` only disables the startup guard without adding concurrency safety. When upgrading from older `.openviking.pid` versions, stop all old processes first.
- **Remote vector backends (`http`, `volcengine`, `vikingdb`, `pgvector`)** do not acquire the workspace lock and support multi-replica deployments.
- **NAS-backed AGFS volumes**: When storing AGFS files on a locally-mounted NAS volume (paired with a remote vector backend), set `storage.agfs.backend` to `"local_to_nas"` to mount the same local directory as `"local"` while enabling parallel directory walks for grep (see [Server Configuration](../../reference/config/server.md)).
- For multi-replica setups, set `server.temp_upload.default_mode` to `"shared"`, use a shared vector backend (see [Vector Backends](../storage/vector-backends.md)), and give each replica its own local SQLite path for QueueFS and usage audit (or use [PostgreSQL QueueFS](../storage/storage-and-cache.md) and PostgreSQL PathLock in [Server Configuration](../../reference/config/server.md)):

```json
{
  "server": {
    "temp_upload": {
      "default_mode": "shared"
    },
    "observability": {
      "usage_audit": {
        "sqlite_path": "/var/lib/openviking-local/usage_audit.sqlite3"
      }
    }
  },
  "storage": {
    "vectordb": {
      "backend": "http",
      "url": "http://vector-db:5000"
    },
    "agfs": {
      "queuefs": {
        "db_path": "/var/lib/openviking-local/queue.db"
      }
    }
  }
}
```

## Health Checks and Verification

| Endpoint | Auth | Purpose |
| --- | --- | --- |
| `GET /health` | None | Liveness probe; returns `status: ok` and `healthy: true` without calling model providers |
| `GET /ready` | None | Readiness probe; checks AGFS, VectorDB, APIKeyManager, Embedding, and Ollama |

```bash
curl http://localhost:1933/health
curl http://localhost:1933/ready
```

Use `/health` for Kubernetes liveness probes and `/ready` for readiness probes (details in [System & Operations API](../../reference/api/system-and-ops.md)).

Verify client connectivity with `ov`, curl, or the Python SDK (`pip install openviking-sdk`):

```bash
curl http://localhost:1933/api/v1/fs/ls?uri=viking:// \
  -H "X-API-Key: your-user-key"
```

```python
import openviking_sdk as ov

client = ov.SyncHTTPClient(url="http://localhost:1933", api_key="your-user-key")
client.initialize()
results = client.find(query="how to use openviking")
client.close()
```

## Related Documentation

- [Server Configuration](../../reference/config/server.md) and [Client Configuration](../../reference/config/client.md)
- [Authentication](../security/authentication.md) and [Encryption & Public Access](../security/encryption-and-proxy.md)
- [Vector Backends](../storage/vector-backends.md) and [Storage, Cache & Queue](../storage/storage-and-cache.md)
- [Monitoring & Diagnostics](../observability/monitoring.md) and [Upgrade Guide](upgrade.md)
