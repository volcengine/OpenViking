---
description: Choose a deployment path, check prerequisites, and self-host OpenViking with Python, systemd, Docker, Helm, or split server roles.
---

# Self-Hosted Deployment

If you already have a service URL and API key, start with [CLI Setup](../../getting-started/cli.md) or [Web Studio](../../getting-started/studio.md). This guide is for operators deploying and running OpenViking Server.

## Choose a Deployment Path

| Goal | Option | Start Here |
| --- | --- | --- |
| Local trial | Python / CLI | [Quickstart](../../getting-started/quickstart.md) |
| Managed cloud | [Volcengine OpenViking](https://www.volcengine.com/product/openviking-service?utm_source=opensource_docs&utm_medium=referral&utm_campaign=guides_00-overview) / [BytePlus](cloud-providers.md#byteplus) | [Quickstart](../../getting-started/quickstart.md#set-up-the-service) → [CLI Setup](../../getting-started/cli.md) |
| Self-hosted team server | Python, systemd, Docker, or open-source Helm | This page → [Authentication](../security/authentication.md) → [Encryption & Proxy](../security/encryption-and-proxy.md) |
| Enterprise private delivery | Kubernetes + Operator + `ovadmin` | [Enterprise Private Deployment](private-deployment.md) |

## Pre-Deployment Checklist

| Area | Verify Before Going Live |
| --- | --- |
| **Models & dimensions** | Dense embedding output matches `embedding.dense.dimension` and vector backend; verify `api_base` (`/v1` vs `/api/v3`) from the server network; changing embedding models requires reindexing |
| **Storage & capacity** | Persistent workspace path, disk headroom (sources + vectors + snapshots), and [backup drills](../storage/backup-and-restore.md) |
| **Auth & TLS** | Non-loopback binds require `api_key`/`oidc`/`ldap`/`trusted` behind an HTTPS reverse proxy |

## Python and systemd

```bash
openviking-server init       # Interactive ~/.openviking/ov.conf wizard
openviking-server doctor     # Validate config, model reachability, and auth
openviking-server            # Start server (default 127.0.0.1:1933)
```

Key flags: `--config`, `--host`, `--port`, `--roles` (`api,queue_worker,scheduler`), `--workers`. Minimal non-loopback snippet (keep `vlm`/`embedding`; see [Server Configuration](../../reference/config/server.md)):

```json
{
  "server": { "host": "0.0.0.0", "port": 1933, "root_api_key": "your-secret-root-key", "cors_origins": ["*"] },
  "storage": { "workspace": "./data", "agfs": { "backend": "local" }, "vectordb": { "backend": "local" } }
}
```

Linux **systemd** (`/etc/systemd/system/openviking.service`, set executable path and ensure user owns config + workspace):

```ini
[Unit]
Description=OpenViking HTTP Server
After=network.target

[Service]
Type=simple
User=openviking
WorkingDirectory=/var/lib/openviking
ExecStart=/path/to/bin/openviking-server
Restart=always
RestartSec=5
Environment="OPENVIKING_CONFIG_FILE=/etc/openviking/ov.conf"

[Install]
WantedBy=multi-user.target
```

Enable with `sudo systemctl daemon-reload && sudo systemctl enable --now openviking.service`.

## Docker, Compose, PaaS, and Helm

Official image: `ghcr.io/volcengine/openviking:latest` (Mainland China mirror: `openviking-cn-beijing.cr.volces.com/volcengine/openviking:latest`). Working directory is `/app/.openviking`, so one mount persists `ov.conf` and `./data`:

```bash
docker run -d --name openviking -p 1933:1933 \
  -v ~/.openviking:/app/.openviking --restart unless-stopped \
  ghcr.io/volcengine/openviking:latest
```

- **Defaults**: starts HTTP Server + Web Studio (`/studio`, `0.0.0.0:1933`, **auth required**) and VikingBot; add `-e OPENVIKING_WITH_BOT=0` for server-only (in `api_key` mode, configure a User/Admin key for VikingBot, never a Root key).
- **No host volumes (PaaS / [Railway](https://railway.com/deploy/openviking))**: pass `-e OPENVIKING_CONF_CONTENT="$(cat ov.conf)"` on first start, or run `docker exec -it openviking openviking-server init` while the entrypoint waits.
- **Docker Compose**: run `docker compose up -d` from repo root (API `1933`, Studio `/studio`, Context API `/context/v1`).
- **Open-source Helm chart** (see [Helm README](https://github.com/volcengine/OpenViking/blob/main/deploy/helm/README.md)):

```bash
helm install openviking ./deploy/helm/openviking \
  --set-string config.server.root_api_key="YOUR_ROOT_API_KEY" \
  --set-string config.embedding.dense.api_key="YOUR_API_KEY" \
  --set-string config.vlm.api_key="YOUR_API_KEY"
```

## Split Server Roles and Multi-Instance Deployment

Split workloads with `--roles` across `api` (HTTP/MCP/Studio), `queue_worker` (async queues), and `scheduler` (Watch/Compile/idle-commit/cleanup):

```bash
openviking-server --config ov.conf --roles api
openviking-server --config ov.conf --roles queue_worker --workers 2
openviking-server --config ov.conf --roles scheduler
```

| Scenario | Requirement |
| --- | --- |
| **OAuth / embedded Gateway** | Run all roles in one process so account/user deletions clean up state completely |
| **Skill Compile (VikingBot)** | Co-locate `api` + `queue_worker`, or point both to a shared `compile_api.base_url` |
| **Local vector backends (`local`/`cuvs`)** | Exclusive `.openviking.lock` on workspace — **single-replica only** (unsafe on NAS) |
| **Multi-replica deployment** | Use a shared vector backend (`volcengine`/`vikingdb`/`pgvector`/`http`), set `server.temp_upload.default_mode: "shared"`, use `agfs.backend: "local_to_nas"` on NAS mounts, and isolate per-replica `queuefs`/`usage_audit` SQLite paths or switch to [PostgreSQL QueueFS / PathLock](../storage/storage-and-cache.md) |

## Health Checks and Verification

| Endpoint | Auth | Purpose |
| --- | --- | --- |
| `GET /health` | No | Kubernetes `livenessProbe` (does not check model credentials) |
| `GET /ready` | No | Kubernetes `readinessProbe` (checks AGFS, VectorDB, APIKeyManager, Embedding, Ollama) |

```bash
curl http://localhost:1933/health && curl http://localhost:1933/ready
curl http://localhost:1933/api/v1/fs/ls?uri=viking:// -H "X-API-Key: your-user-key"
```

## Related Documentation

- [Server Configuration](../../reference/config/server.md) · [Authentication](../security/authentication.md) · [Encryption & Public Access](../security/encryption-and-proxy.md)
- [Vector Backends](../storage/vector-backends.md) · [Storage, Cache, and Queues](../storage/storage-and-cache.md) · [Monitoring](../observability/monitoring.md) · [Upgrade Guide](upgrade.md)
