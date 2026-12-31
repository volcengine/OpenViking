---
description: 选择部署路径、核对部署前检查单，并通过 Python、systemd、Docker、Helm 或拆分服务角色自建 OpenViking。
---

# 自建服务部署

已有服务地址与 API Key 的用户请直接前往 [CLI 入门](../../getting-started/cli.md) 或 [Web Studio](../../getting-started/studio.md)。本页面向负责自建和运维 OpenViking 服务端的人员。

## 选择部署路径

| 部署目标 | 推荐方式 | 入口 |
| --- | --- | --- |
| 本机体验 | Python / CLI | [快速开始](../../getting-started/quickstart.md) |
| 云托管服务 | [火山引擎托管 OpenViking](https://www.volcengine.com/product/openviking-service?utm_source=opensource_docs&utm_medium=referral&utm_campaign=guides_00-overview) / [BytePlus](cloud-providers.md#byteplus) | [开通云服务](../../getting-started/quickstart.md#开通或启动服务) → [CLI 入门](../../getting-started/cli.md) |
| 自建共享服务 | Python / systemd / Docker / 开源 Helm | 本页 → [身份认证](../security/authentication.md) → [加密与反代](../security/encryption-and-proxy.md) |
| 企业私有化 | Kubernetes + Operator + `ovadmin` | [企业私有化部署](private-deployment.md) |

## 部署前检查单

| 检查项 | 核对要点 |
| --- | --- |
| **模型连通与维度** | Embedding 实际输出维度须与 `embedding.dense.dimension` 及向量库一致；确认 `api_base` 路径（`/v1` 或 `/api/v3`）并从实际运行网络验证连通性；更换 Embedding 模型须重建索引 |
| **持久化与容量** | 规划 workspace 持久化路径、磁盘容量（原始文件 + 向量 + 快照）与[备份流程](../storage/backup-and-restore.md) |
| **认证与公网安全** | 非回环绑定须开启 `api_key`/`oidc`/`ldap`/`trusted`，前置 HTTPS 反向代理 |

## Python 与 systemd 部署

```bash
openviking-server init       # 交互式生成 ~/.openviking/ov.conf
openviking-server doctor     # 校验配置、模型连通性与鉴权
openviking-server            # 启动服务（默认 127.0.0.1:1933）
```

常用参数：`--config`、`--host`、`--port`、`--roles`（`api,queue_worker,scheduler`）、`--workers`。最小非回环配置片段（保留已有 `vlm` / `embedding`，完整字段见[服务端配置](../../reference/config/server.md)）：

```json
{
  "server": { "host": "0.0.0.0", "port": 1933, "root_api_key": "your-secret-root-key", "cors_origins": ["*"] },
  "storage": { "workspace": "./data", "agfs": { "backend": "local" }, "vectordb": { "backend": "local" } }
}
```

Linux **systemd**（`/etc/systemd/system/openviking.service`，替换可执行路径并确保 `openviking` 用户拥有配置与 workspace 权限）：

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

执行 `sudo systemctl daemon-reload && sudo systemctl enable --now openviking.service`。

## Docker、Compose、PaaS 与 Helm

官方镜像：`ghcr.io/volcengine/openviking:latest`（国内源：`openviking-cn-beijing.cr.volces.com/volcengine/openviking:latest`）。容器工作目录为 `/app/.openviking`，单卷挂载即可持久化配置与默认 `./data`：

```bash
docker run -d --name openviking -p 1933:1933 \
  -v ~/.openviking:/app/.openviking --restart unless-stopped \
  ghcr.io/volcengine/openviking:latest
```

- **默认组件**：容器同时启动 Server + Web Studio（`/studio`，绑定 `0.0.0.0:1933`，**必须配置认证**）与 VikingBot；仅跑 Server 加 `-e OPENVIKING_WITH_BOT=0`（API Key 模式下 VikingBot 须配 User/Admin Key，不可用 Root Key）。
- **无宿主机挂载（PaaS / [Railway](https://railway.com/deploy/openviking)）**：可通过 `-e OPENVIKING_CONF_CONTENT="$(cat ov.conf)"` 注入初始配置，或在容器等待期间执行 `docker exec -it openviking openviking-server init`。
- **Docker Compose**：仓库根目录运行 `docker compose up -d`（API `1933`、Studio `/studio`、上下文 API `/context/v1`）。
- **开源 Helm Chart**（详见 [Helm README](https://github.com/volcengine/OpenViking/blob/main/deploy/helm/README.md)）：

```bash
helm install openviking ./deploy/helm/openviking \
  --set-string config.server.root_api_key="YOUR_ROOT_API_KEY" \
  --set-string config.embedding.dense.api_key="YOUR_API_KEY" \
  --set-string config.vlm.api_key="YOUR_API_KEY"
```

## 服务角色拆分与多实例部署

`--roles` 支持按需拆分 `api`（HTTP/MCP/Studio）、`queue_worker`（异步队列消费）和 `scheduler`（Watch/Compile/空闲提交/清理扫描）：

```bash
openviking-server --config ov.conf --roles api
openviking-server --config ov.conf --roles queue_worker --workers 2
openviking-server --config ov.conf --roles scheduler
```

| 场景 | 关键约束 |
| --- | --- |
| **OAuth / 嵌入 Gateway** | 要求全部角色同进程运行，以保证删账号/用户时状态清理完整 |
| **Skill Compile（VikingBot）** | 要求 `api` + `queue_worker` 同进程，或两侧配置共享 `compile_api.base_url` |
| **本地向量后端（`local`/`cuvs`）** | 通过 `.openviking.lock` 独占 workspace，**不支持多副本**（放 NAS 也不安全） |
| **多副本共享部署** | 须使用远程向量后端（`volcengine`/`vikingdb`/`pgvector`/`http`），设 `server.temp_upload.default_mode: "shared"`；AGFS 放 NAS 设 `backend: "local_to_nas"`；各实例配独立本地 SQLite `queuefs`/`usage_audit` 路径或改用 [PostgreSQL QueueFS / PathLock](../storage/storage-and-cache.md) |

## 健康检查与验证

| 端点 | 认证 | 用途 |
| --- | --- | --- |
| `GET /health` | 否 | K8s `livenessProbe`（存活检查，不验模型凭据） |
| `GET /ready` | 否 | K8s `readinessProbe`（检查 AGFS、VectorDB、APIKeyManager、Embedding、Ollama） |

```bash
curl http://localhost:1933/health && curl http://localhost:1933/ready
curl http://localhost:1933/api/v1/fs/ls?uri=viking:// -H "X-API-Key: your-user-key"
```

## 相关文档

- [服务端配置](../../reference/config/server.md) · [身份认证](../security/authentication.md) · [加密与公网访问](../security/encryption-and-proxy.md)
- [向量后端](../storage/vector-backends.md) · [存储、缓存与队列](../storage/storage-and-cache.md) · [监控与排障](../observability/monitoring.md) · [升级与迁移](upgrade.md)
