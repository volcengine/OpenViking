---
description: 选择部署路径、核对部署前检查单，并通过 Python、systemd、Docker、Helm 或拆分服务角色自建 OpenViking。
---

# 自建服务部署

如果你已拿到服务地址和 API Key，直接前往 [CLI 入门](../../getting-started/cli.md)、[Web Studio](../../getting-started/studio.md) 或 [Agent 集成概览](../../agents/overview.md)。本页面向需要选择服务方式或负责部署运维 OpenViking 服务端的人员。

## 选择部署路径

| 部署目标 | 部署方式 | 下一步 |
| --- | --- | --- |
| 本地体验 | 本机 Python 或 CLI | [快速开始](../../getting-started/quickstart.md) |
| 云托管服务 | [BytePlus](cloud-providers.md) 或[火山引擎托管 OpenViking](https://www.volcengine.com/product/openviking-service?utm_source=opensource_docs&utm_medium=referral&utm_campaign=guides_00-overview) | [开通云服务](../../getting-started/quickstart.md#开通或启动服务) → [CLI 入门](../../getting-started/cli.md)（通过 `ov health` 验证连接） |
| 自建共享服务 | Python、systemd、Docker 或开源 Helm Chart | 继续阅读本页，随后完成[身份认证](../security/authentication.md)与[加密与公网访问](../security/encryption-and-proxy.md) |
| 企业私有化交付 | Kubernetes、Operator 与 `ovadmin` | [企业私有化部署](private-deployment.md) |

[火山引擎托管 OpenViking](https://www.volcengine.com/product/openviking-service?utm_source=opensource_docs&utm_medium=referral&utm_campaign=guides_00-overview) 是火山引擎基于开源 OpenViking 内核提供的公有云托管服务，面向 AI Agent 提供结构化、可追溯的上下文数据库。你只需开通服务并获取 API Key，即可连接 CLI 或接入 Agent，无需自行部署服务端或配置模型。套餐、额度与可用区域见[官方服务说明](https://docs.volcengine.com/docs/84313/2374478)（BytePlus 与云上模型开通见[云服务接入](cloud-providers.md)）。

## 部署前检查单

准备任何自建环境前，先确认以下五项决策：

| 项目 | 部署前应明确的内容 | 参考 |
| --- | --- | --- |
| 工作负载 | 文档规模、向量维度、并发量、导入频率与保留周期 | [监控与排障](../observability/monitoring.md) |
| 模型服务 | 模型提供方、模型名、API Base、密钥、输出维度、限流、超时及运行网络连通性 | [服务端配置](../../reference/config/server.md) |
| 存储 | 持久化 workspace 路径、容量、权限、备份目标与恢复流程 | [架构设计](../../concepts/architecture.md)、[备份与恢复](../storage/backup-and-restore.md) |
| 网络与身份 | 客户端入口、TLS、DNS、反向代理、Root 与业务用户 API Key | [身份认证](../security/authentication.md)、[加密与公网访问](../security/encryption-and-proxy.md) |
| 运维分工 | 告警接收、升级变更、凭据轮换与故障恢复负责人 | [监控与排障](../observability/monitoring.md)、[升级与迁移](upgrade.md) |

### 模型接入检查

- Embedding 模型必须返回固定维度的稠密向量。核对模型实际输出、`embedding.dense.dimension` 和向量库维度完全一致。
- 确认 `api_base` 是否包含 `/v1` 或 `/api/v3`。文本与多模态 Embedding 的路径和请求体可能不同，不能仅凭“OpenAI 兼容”判断可用。
- VLM / LLM 负责内容理解、摘要和记忆提取。图片任务需验证图片输入，启用工具调用的 Agent 需验证 tool calls。
- 从实际服务端或 Pod 网络验证鉴权、DNS、TLS 证书与超时；本机能通不代表运行环境能通。
- 更换 Embedding 模型会改变向量语义（即使维度相同），切换存量数据集前必须规划索引重建。

容量规划应基于有代表性的数据样本与预期并发实测内存与磁盘占用，为原始文件、向量索引和快照预留空间；单次 `/health` 通过不能证明容量达标。

## 快速开始

先按[快速开始](../../getting-started/quickstart.md)安装服务端。Python 3.14 下使用火山方舟时，上游 SDK 可能打印 Pydantic V1 兼容性警告，可改用 Python 3.13 避免。

```bash
# 交互式创建或刷新 ~/.openviking/ov.conf
openviking-server init

# 启动前校验本地配置、模型连通性与鉴权状态
openviking-server doctor

# 启动服务（默认读取 ~/.openviking/ov.conf）
openviking-server

# 或指定自定义配置文件、地址和端口
openviking-server --config /path/to/ov.conf --host 127.0.0.1 --port 8000

# 在另一终端用 ov CLI 验证
ov health
```

### 常用命令行选项

| 选项 | 说明 | 默认值 |
| --- | --- | --- |
| `--config` | `ov.conf` 配置文件路径 | `~/.openviking/ov.conf` |
| `--host` | 监听地址 | `127.0.0.1` |
| `--port` | 监听端口 | `1933` |
| `--roles` | 启用的服务角色（`api`、`queue_worker`、`scheduler` 的逗号分隔组合） | 全部启用 |
| `--workers` | Worker 进程数（每个进程加载相同角色） | `1` |

### 最小服务端配置片段

将以下监听、鉴权与本地嵌入式存储配置合并到你的 `ov.conf`（需保留 VLM 与 Embedding 配置）。全量字段与环境变量覆盖见[服务端配置](../../reference/config/server.md)，客户端 `ovcli.conf` 见[客户端配置](../../reference/config/client.md)。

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

## 使用 Systemd 部署（Linux）

确认 `openviking-server` 可正常运行后，创建 `/etc/systemd/system/openviking.service` 以实现开机自启与异常重启：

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

启动前替换所有占位符：以服务用户执行 `command -v openviking-server` 确认可执行文件路径，创建工作目录，并确保该用户对 `/etc/openviking/ov.conf`、workspace 目录及本地加密密钥文件有读写权限。省略 `User=` 会导致服务以 `root` 运行。

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now openviking.service
sudo systemctl status openviking.service
sudo journalctl -u openviking.service -f
```

## Docker、Compose 与 PaaS

### Docker 运行

官方预构建镜像发布在 GitHub Container Registry（`ghcr.io/volcengine/openviking:latest`；国内镜像源：`openviking-cn-beijing.cr.volces.com/volcengine/openviking:latest`）。

容器运行目录为 `/app/.openviking`，默认 `storage.workspace`（`./data`）解析为 `/app/.openviking/data`，因此单个挂载卷即可持久化 `ov.conf`、`ovcli.conf` 与默认数据。若 workspace 设为其他绝对路径，需单独挂载。

```bash
docker run -d \
  --name openviking \
  -p 1933:1933 \
  -v ~/.openviking:/app/.openviking \
  --restart unless-stopped \
  ghcr.io/volcengine/openviking:latest
```

容器默认行为要点：

- 同时启动 OpenViking HTTP 服务 + Web Studio（`/studio`，监听 `0.0.0.0:1933`）与 `vikingbot` gateway。
- 由于容器绑定 `0.0.0.0`，**必须**在 `ov.conf` 中设置 `server.root_api_key`（或其他显式 `auth_mode`，见[身份认证](../security/authentication.md)）；dev 模式禁止绑定非回环地址。如需覆盖监听地址，设置 `OPENVIKING_SERVER_HOST`。
- API Key 模式下，VikingBot 需要在 `bot.ov_server.api_key` 中配置合法的 User/Admin Key（不可把 `root_api_key` 当数据凭据，见 [VikingBot](../../agents/vikingbot.md)）。若仅运行 OpenViking Server，传入 `--without-bot` 或 `-e OPENVIKING_WITH_BOT=0`：

```bash
docker run -d \
  --name openviking \
  -e OPENVIKING_WITH_BOT=0 \
  -p 1933:1933 \
  -v ~/.openviking:/app/.openviking \
  --restart unless-stopped \
  ghcr.io/volcengine/openviking:latest
```

如需自行构建镜像，显式传入发布版本号：

```bash
docker build --build-arg OPENVIKING_VERSION=0.4.9 -t openviking:latest .
```

**从旧镜像（`/app/data`）升级：** 旧版镜像工作目录为 `/app`，`./data` 会落在默认挂载卷外的 `/app/data`。删除旧容器前，先停止容器并备份数据（`docker cp openviking:/app/data ./openviking-data-backup`），确认目标目录无冲突后再恢复到 `~/.openviking/data`。

### 无法挂载宿主机目录时

部分 PaaS 平台不支持 `docker -v`。当容器启动时找不到 `ov.conf`，entrypoint 不会崩溃退出，而是打印提示并等待配置文件出现，支持两种方式提供配置：

- **环境变量注入：** 通过 `OPENVIKING_CONF_CONTENT` 传入完整 JSON（写入 `OPENVIKING_CONFIG_FILE`，默认 `/app/.openviking/ov.conf`）：
  ```bash
  docker run -d \
    --name openviking \
    -p 1933:1933 \
    -e OPENVIKING_CONF_CONTENT="$(cat ~/.openviking/ov.conf)" \
    --restart unless-stopped \
    ghcr.io/volcengine/openviking:latest
  ```
- **交互式初始化：** 在容器等待期间执行 `docker exec -it openviking openviking-server init`，写完配置后 entrypoint 自动继续启动。

### 使用 Docker Compose

使用仓库根目录的 `docker-compose.yml`：

```bash
docker compose up -d
```

启动后可访问：
- API 服务：`http://localhost:1933`
- Web Studio：`http://localhost:1933/studio`
- 旧版 Caddy 入口：`http://localhost:1934`（全部转发至 `1933`）
- 内嵌 Gateway（启用时）：`http://localhost:1933/gateway/v1`（见[网关运维](../../agents/gateway/operations.md)）

### 部署到 Railway

[![Deploy on Railway](https://railway.com/button.svg)](https://railway.com/deploy/openviking)

Railway 模板拉取 `ghcr.io/volcengine/openviking:latest`（端口 `1933`，自动分配 HTTPS 域名），挂载持久卷到 `/app/.openviking`，并预置 OpenAI 配置（只需填写 `OPENAI_API_KEY`，`OPENVIKING_ROOT_API_KEY` 自动生成）。

1. 从 Railway **Variables** 复制 `OPENVIKING_ROOT_API_KEY`，打开 `https://<你的域名>/studio/settings` 保存。
2. 在 `https://<你的域名>/studio/users` 创建首个账号与用户，后续 Web Studio、`ov` CLI 和 SDK 均使用该用户的 API Key。
3. `OPENVIKING_CONF_CONTENT` 仅在首次启动且 `ov.conf` 不存在时生效；后续请通过 [Railway CLI](https://docs.railway.com/cli) 直接编辑持久卷中的 `ov.conf`。

上线前请核对 [Railway 计费规则](https://docs.railway.com/pricing)与[试用保留政策](https://docs.railway.com/pricing/free-trial)，由于服务默认公网可访问，请同步参阅[加密与公网访问](../security/encryption-and-proxy.md)。

## Kubernetes + Helm（开源版）

开源 Helm Chart 位于 `deploy/helm/openviking/`（与企业私有交付的 `ovadmin`/Operator 流程相互独立）。参数详见 [Helm README](https://github.com/volcengine/OpenViking/blob/main/deploy/helm/README.md)，火山引擎 TOS + VikingDB + 火山方舟云上部署示例见[云上部署示例指南](https://github.com/volcengine/OpenViking/blob/main/examples/cloud/GUIDE.md)。

```bash
helm install openviking ./deploy/helm/openviking \
  --set-string config.server.root_api_key="YOUR_ROOT_API_KEY" \
  --set-string config.embedding.dense.api_key="YOUR_API_KEY" \
  --set-string config.vlm.api_key="YOUR_API_KEY"
```

## 服务角色、启停生命周期与多实例部署

### 按角色拆分服务

`server.roles` 支持 `api`、`queue_worker`、`scheduler` 的任意非空组合（默认全部启用），可通过 `--roles` 覆盖：

```bash
openviking-server --config ov.conf --roles api
openviking-server --config ov.conf --roles queue_worker --workers 2
openviking-server --config ov.conf --roles scheduler
```

| 角色 | 职责 |
| --- | --- |
| `api` | 业务 HTTP 与 MCP 路由；按配置启用 Studio、OAuth、Gateway |
| `queue_worker` | 异步队列任务消费与到期清理 |
| `scheduler` | Watch、Compile、会话空闲检查、规则清理扫描与到期任务发布 |

角色组合约束：

- 所有节点均注册 `/health`、`/ready`、需鉴权的 `/api/v1/system/status`、`/api/v1/system/wait`、`/api/v1/system/consistency` 及按配置开启的 `/metrics`。其他路由、MCP 和 `--with-bot` 均要求包含 `api`。
- 启用 OAuth 或内嵌 Gateway（`gateway.enabled: true`）时，要求所有角色同进程运行，以保证账号与用户删除时状态清理完整。
- 使用内置 VikingBot 执行 Skill Compile 时，要求 `api` 与 `queue_worker` 同进程运行；拆分部署时，两侧均需配置 `compile_api.base_url` 指向共享 Compile Runtime。
- 包含 `scheduler` 且启用 Redis 过期调度时，父进程默认托管独立的到期发布进程（Expiry publisher）；设置 `expiry.publisher_separate_process=false` 可改为进程内运行。
- Scheduler 按模块独立协调，不设跨模块的单一全局 leader。

### 启停与嵌入式 Core 生命周期

启动时依次准备存储与账号能力、恢复挂起任务、再激活角色。收到 `SIGINT` / `SIGTERM` 后，先停止生产者、排空消费者和写入，再关闭依赖；若排空失败则保留依赖，退出脚本须等待清理完成。

嵌入式 Core 集成遵循 `initialize()` → 依赖装配 → `recover()` → `start_background()` 的启动顺序；`create_app(service=...)` 接收尚未启动的服务实例，底层存储由调用方自行管理。同一服务实例仅支持绑定一次宿主应用的生命周期（lifespan），且启动与关闭必须在同一个异步任务（task）内完成。

### 多实例部署注意事项

- **本地向量后端（`local`、`cuvs`）** 默认通过操作系统文件锁（`.openviking.lock`）独占 `storage.workspace`。退出后锁文件仍留在磁盘上，切勿手动删除运行中服务的锁文件。把本地向量库放到 NAS 上并不能实现多进程并发安全，`storage.skip_process_lock` 也只是关闭启动保护。从旧版 `.openviking.pid` 升级时，必须先停止所有旧进程。
- **远程向量后端（`http`、`volcengine`、`vikingdb`、`pgvector`）** 不申请 workspace 锁，支持多副本共享部署。
- **NAS 挂载卷上的 AGFS 存储**：当配合远程向量后端并将 AGFS 文件存放于本地挂载的 NAS 卷时，可将 `storage.agfs.backend` 设为 `"local_to_nas"`，其挂载方式与 `"local"` 相同，同时为 grep 启用并行目录遍历（见[服务端配置](../../reference/config/server.md)）。
- 多实例部署时，将 `server.temp_upload.default_mode` 设为 `"shared"`，使用共享向量后端（见[向量后端](../storage/vector-backends.md)），并为各实例的 QueueFS 和用量审计（`usage_audit`）指定本地独立 SQLite 路径（或改用 [PostgreSQL QueueFS](../storage/storage-and-cache.md) 及[服务端配置](../../reference/config/server.md)中的 PostgreSQL PathLock）：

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

## 健康检查与客户端验证

| 端点 | 认证 | 用途 |
| --- | --- | --- |
| `GET /health` | 否 | 存活探针；正常返回 `status: ok` 与 `healthy: true`，不验证模型凭据 |
| `GET /ready` | 否 | 就绪探针；检查 AGFS、VectorDB、APIKeyManager、Embedding、Ollama |

```bash
curl http://localhost:1933/health
curl http://localhost:1933/ready
```

Kubernetes 建议将 `/health` 用作 livenessProbe、`/ready` 用作 readinessProbe（各项检查详情见[系统与运维 API](../../reference/api/system-and-ops.md)）。

通过 `curl` 或 Python SDK（`pip install openviking-sdk`）验证业务访问：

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

## 相关文档

- [服务端配置](../../reference/config/server.md) 与 [客户端配置](../../reference/config/client.md)
- [身份认证](../security/authentication.md) 与 [加密与公网访问](../security/encryption-and-proxy.md)
- [向量后端](../storage/vector-backends.md) 与 [存储、缓存与队列](../storage/storage-and-cache.md)
- [监控与排障](../observability/monitoring.md) 与 [升级与迁移](upgrade.md)
