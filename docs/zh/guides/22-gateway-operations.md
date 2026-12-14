---
description: 把 OpenViking 网关嵌入 Server、用 Docker Compose 或 Helm 部署，或者作为独立进程运行；再对外暴露、做好保护，并在升级中保持稳定运行。
---

# OpenViking 网关部署与运维

本指南面向将 OpenViking 网关作为服务部署与运维的人员，涵盖部署形态、反向代理、权限与加密、扩展、监控和升级迁移。初次接触网关请先阅读 [OpenViking 网关](15-gateway.md)。

> **注意**：网关目前处于 Beta 阶段，设置和接口可能随版本调整，升级前请先阅读发布说明。

**相关网关文档：** [在 Studio 中管理](../gateway/06-manage-in-studio.md)（[上游](../gateway/07-upstreams.md)、[上下文配置](../gateway/08-context-profiles.md)、[网关密钥](../gateway/09-gateway-keys.md)、[概览与请求日志](../gateway/10-overview-and-requests.md)）· [接入客户端](../gateway/03-connect-clients.md) · [OpenViking 工具](../gateway/04-openviking-tools.md)与[长对话](../gateway/05-long-conversations.md) · [安全与数据](../gateway/11-security-and-data.md) · [排障](../gateway/12-troubleshooting.md) · [配置参考](../gateway/13-configuration.md)。

## 环境要求 {#requirements}

| 条件 | 说明 |
| --- | --- |
| OpenViking 认证方式 | `api_key` 或本地 dev 模式（不支持 `trusted` 认证）。 |
| OpenViking 版本 | 嵌入部署与 Server 同版本发布；独立部署要求 OpenViking Server **0.4.16+**。 |
| 安装 | 已包含在核心 `openviking` 包中。可选 `pip install "openviking[gateway-fast]"` 提供更快的事件循环与 HTTP 解析器；Redis 存储需要 `pip install "openviking[expiry]"`（官方 Docker 镜像已内置）。 |
| 登录与存储 | 远程部署需要 OpenViking API Key（普通用户、账号管理员与 root 均可登录 Studio；本地 dev 模式固定使用 `default/default`）。单机用本地 SQLite，多副本用共享 Redis。 |
| 会话自动提交 | 仅配置 `openviking_auto_commit: true` 时需要：在 OpenViking 服务端开启 `memory.session_auto_commit.enabled: true`（0.4.x 为 `idle_enabled`）以支持空闲提交。默认由网关提交，无需此设置（见 [保存对话](../gateway/08-context-profiles.md#save-conversations)）。 |

## 选择部署方式 {#deployment-options}

嵌入与独立两种形态均在 `/gateway` 下提供相同的模型与管理路径。

| 方式 | 适用场景 | 开启方式 | 客户端地址 |
| --- | --- | --- | --- |
| **嵌入 Server**（Server、Compose、Helm） | 自建 OpenViking Server，无需第二个进程或按路径分流的反向代理。 | 在 `ov.conf` 中开启 `gateway.enabled` | `<server>/gateway`（默认 `http://127.0.0.1:1933/gateway`） |
| **独立运行** | 连接已有开源版或商业版 OpenViking 服务而不改动其配置。 | 先 `openviking-gateway init`，再 `openviking-gateway` | `<gateway>/gateway`（默认 `http://127.0.0.1:1935/gateway`） |

## 在 Server 中启用 {#enable-it-in-the-server}

嵌入网关与 OpenViking Server 共用端口，默认关闭（`gateway.enabled: false`），可通过以下任一方式开启：

- **`openviking-server init`**：在启用同端口网关处回答 yes（已有配置选 **Update gateway**）后启动或重启。远程部署会一并询问是否设置 [网关管理密钥](#gateway-management-key)。
- **`ov.conf`**：将 `{"gateway": {"enabled": true}}` 合并进 `ov.conf` 并重启。
- **Studio（使用 API Key 的服务端，root 账号）**：在 **OpenViking 网关**页点**开启网关**（可一并生成管理密钥）。自动重启需要单 worker 且 `ov.conf` 可写；只读挂载（如 Helm ConfigMap）或显式设置 `OPENVIKING_GATEWAY_ENABLED=false` 时无法通过 Studio 切换。

**数据位置与验证：** 嵌入网关默认存储于 `<storage.workspace>/gateway`（可用 `gateway.storage_path` 或 `OPENVIKING_GATEWAY_STORAGE_PATH` 覆盖）。若该目录无库而旧默认目录 `~/.openviking/gateway` 有库，服务端会继续使用旧目录并打印告警，迁移或显式指定路径即可消除。独立网关仍默认使用 `~/.openviking/gateway`。打开 `/studio/` → **OpenViking 网关**验证。本地 dev 模式会自动导入可用 VLM 凭据并创建 `default` 上下文配置（Coding Plan 上游需确认后使用；无可用凭据时手动在 [上游](../gateway/07-upstreams.md#add-an-upstream) 添加）。持有 root API Key 的 Agent 还可通过 [运行时配置接口](../api/08-admin.md#runtime-configuration) 修改 `ov.conf` 并重启（仅嵌入模式）。

## Docker Compose {#docker-compose}

Docker Compose 中网关运行在 `openviking` 服务内（无单独服务或 profile）：

1. 在 `.env` 中设置 `OPENVIKING_GATEWAY_ENABLED=true`（优先于 `ov.conf`）或在挂载的 `ov.conf` 中开启 `gateway.enabled`，并确保 `ov.conf` 使用 `api_key` 认证（容器内监听 `0.0.0.0`）。
2. 按需在 `.env` 设置 `OPENVIKING_GATEWAY_MANAGEMENT_KEY` 与 `OPENVIKING_PUBLIC_BASE_URL`（`OPENVIKING_GATEWAY_ENCRYPTION_KEY` 仅在 v0.5 数据迁移时读取一次，见 [迁移](#migration)）。
3. 执行 `docker compose up -d` 并打开 `1933` 端口的 `/studio/`（异常用 `docker compose logs openviking` 排查）。改 `ov.conf` 后执行 `docker compose restart openviking`；改 `.env` 后必须执行 `docker compose up -d`。

自带 Caddy 将所有路径转发到 `openviking:1933`（兼容端口 `1934` 保留，见 [公网访问](12-public-access.md)）。不用 Compose 时，在 `1933` 端口的 `docker run` 中加上 `-e OPENVIKING_GATEWAY_ENABLED=true`。运行**独立容器**时，在 `gateway.conf` 中设置 `host: "0.0.0.0"` 与启用 `api_key` 认证的 `openviking_url`，关闭 1933 端口自带探针并改探 `http://localhost:1935/health`：

```bash
docker run -d --no-healthcheck -p 1935:1935 \
  -v "$PWD/gateway.conf:/etc/openviking/gateway.conf:ro" \
  -v gateway-data:/app/.openviking \
  ghcr.io/volcengine/openviking:'<gateway-image-tag>' openviking-gateway
```

## Helm {#helm}

**嵌入 chart（`deploy/helm/openviking`）**：保持 `replicaCount: 1`，数据持久化于 `<persistence.mountPath>/gateway`，沿用 `config.encryption`，Service/Ingress 复用 Server 端口。Ingress 需关闭响应缓冲、允许 >= 256 MiB 请求体及 >= 600 秒超时（见 [chart README](https://github.com/volcengine/OpenViking/blob/main/deploy/helm/README.md#openviking-gateway)）：

```yaml
gateway:
  enabled: true
  existingSecret: "" # 可选 Secret，含 management-key 字段
config:
  gateway:
    public_url: https://ov.example.com
```

**独立 chart（`deploy/helm/openviking-gateway`）**：Service 暴露 `80` → `1935`（chart 固定 `host`、`port` 和 `storage_path`，见 [chart README](https://github.com/volcengine/OpenViking/blob/main/deploy/helm/README.md#standalone-openviking-gateway)）：

```bash
helm upgrade --install gateway ./deploy/helm/openviking-gateway \
  --set-string image.tag='<gateway-image-tag>' \
  --set-string config.openviking_url=https://ov.example.com
```

- **存储与默认值**：默认单副本 SQLite + PVC（`Recreate` 更新策略，卸载保留 PVC；`persistence.enabled: false` 在重建 Pod 时会丢失状态）。默认 `response_ttl_seconds: 604800`（网关默认 30 天）、`session_ttl_seconds: 86400`，资源请求 `500m`/`1Gi`、上限 `2`/`4Gi`。扩容前需将两个存储提供方都改为 Redis（见 [扩展](#scaling)）。
- **Secret 与配置**：`existingSecret` 支持 `management-key`（`OPENVIKING_GATEWAY_MANAGEMENT_KEY`）、`redis-password`（`OPENVIKING_GATEWAY_REDIS_PASSWORD`，对应 `config.storage.redis.password_env`）和 `root-key`（只读挂载到 `/etc/openviking-gateway/keys/root-key` 供 local/KMS 加密使用）。上游与 KMS 凭据在 `config` 中写 `$VAR` 并通过 `extraEnv` 的 `secretKeyRef` 注入，禁止写入明文 ConfigMap。ConfigMap 通过 `checksum/config` 自动滚动；修改外部 Secret 后需手动重启 Deployment。
- **网络**：不创建 Ingress，请将代理指向 Service 并保持 `fullnameOverride`/`nameOverride`/release 名称稳定。支持 `extraVolumes`/`extraVolumeMounts`（私有 CA）、`service.type: LoadBalancer` + `loadBalancerSourceRanges`，以及 `networkPolicy.enabled`（限制 1935 入站为 `networkPolicy.ingressFrom`，空列表拒绝全部入站，请在所用 CNI 上验证 kubelet 探针）。

## 独立部署 {#standalone-deployment}

独立网关不读取 `ov.conf`，无需修改现有 OpenViking 服务端配置。

1. 运行 `openviking-gateway init`，探测 OpenViking 地址、设置监听地址（默认 `127.0.0.1:1935`）及可选 [管理密钥](#gateway-management-key)，写入仅本人可读的 `~/.openviking/gateway.conf`：
   ```json
   {"openviking_url": "https://ov.example.com", "host": "127.0.0.1", "port": 1935}
   ```
2. 运行 `openviking-gateway`（先执行 [启动检查](#startup-checks) 再监听）。
3. 访问 `<gateway>/studio/` 用 OpenViking API Key 登录并手动添加上游（独立模式读不到远端 VLM 配置）。再次运行 `openviking-gateway init` 可修改配置并保留未改动的密钥。

### 设置从哪里来 {#standalone-config-sources}

命令行仅支持 `--config`。设置了 `--config` 或 `OPENVIKING_GATEWAY_CONFIG_FILE` 时文件必须存在；否则按顺序读取 `~/.openviking/gateway.conf` 与 `/etc/openviking/gateway.conf` 中第一个存在的文件。环境变量可覆盖任意字段（如设置 `OPENVIKING_GATEWAY_OPENVIKING_URL` 与 `OPENVIKING_GATEWAY_HOST=0.0.0.0` 即可无文件启动容器）。未提供 `openviking_url` 会直接退出。详见 [配置参考](../gateway/13-configuration.md#configuration-reference)。

### 启动检查 {#startup-checks}

- **Redis**：启用 Redis 时启动 `PING` 必须成功（滚动发布使用 `maxUnavailable: 0`）。运行时 Redis 故障不改变 `/health`；鉴权或路由失败返回 JSON `503 store_unavailable`、`Retry-After: 1` 并记一条含错误类型的告警。
- **OpenViking 认证模式**：始终拒绝 `trusted` 认证。非回环监听必须确认 OpenViking 使用 `api_key` 认证——连接失败或 HTTP 5xx 按 1、2、4、8、16、30 秒退避重试（上限 30 秒），dev 模式、未知模式或 404 立即退出。回环地址（`127.0.0.1`、`::1`、`localhost`）仅探测一次，不可达时允许启动（仍拒绝 `trusted`）。跨主机连接应使用 TLS 或私有网络。
- **Kubernetes 探针预算**：检查完成前 HTTP 端口尚未监听，请按预期 OpenViking 中断时长设置 `startupProbe`（`periodSeconds × failureThreshold`，例如 `2 × 150 = 300s`）。

### 连接公共 OpenViking 服务 {#public-openviking-service}

独立网关连接 `https://api.vikingdb.cn-beijing.volces.com/openviking` 且未设管理密钥时，启动会打印 `public_openviking_without_management_key` 告警，Studio 提示任何商业版用户均可登录并修改所在账号的上游。设置 `OPENVIKING_GATEWAY_MANAGEMENT_KEY` 并重启即可限制修改（不限制登录或自行签发网关密钥）。

## 路由 {#routes}

| 路径前缀 | 用途 |
| --- | --- |
| `/gateway/v1/` | OpenAI 兼容模型 API 与模型列表 |
| `/gateway/api/v3/` | 方舟兼容客户端 |
| `/gateway/api/compatible/v1/` | 方舟 Anthropic 兼容客户端 |
| `/gateway/uploads` / `/gateway/downloads` | OpenViking 工具上传与下载 |
| `/gateway/admin/` | 管理 API（需认证） |

客户端 Base URL（将 `http://127.0.0.1:1933` 替换为实际地址，详见 [接入客户端](../gateway/03-connect-clients.md#connect-clients)）：

| 客户端 | Base URL |
| --- | --- |
| Claude Code 与 Anthropic SDK | `http://127.0.0.1:1933/gateway` |
| OpenAI 兼容客户端与 SDK（Codex、OpenCode、pi、Open WebUI） | `http://127.0.0.1:1933/gateway/v1` |
| 火山方舟与 BytePlus 方舟 SDK | `http://127.0.0.1:1933/gateway/api/v3` |

嵌入部署下 `/health` 仍是 Server 自身健康检查。独立网关额外在根路径提供 `/`（跳转到 `/studio/`）和 `/health`（返回 `service: "openviking-gateway"`、`auth_mode`、`openviking_url`，带有效 OpenViking 凭据时还返回调用方身份）。

### 对外地址 {#public-address}

设置不带 `/gateway` 的 `public_url` 并重启（嵌入：`ov.conf` 的 `gateway.public_url`，默认回退到 `OPENVIKING_PUBLIC_BASE_URL` / `server.public_base_url`；独立：`gateway.conf` 的 `public_url` 或 `OPENVIKING_GATEWAY_PUBLIC_URL`）。它用于生成 Studio 接入指南（`<public_url>/gateway`、`<public_url>/gateway/v1`）以及工具上传下载链接（除非 `mcp_file_links: direct`，见 [导入文件和技能](../gateway/04-openviking-tools.md#import-files-and-skills)）。未配置时会回退使用请求到达的协议与主机，反代或回环地址下 Studio 会显示警告。

## 反向代理和 HTTPS {#reverse-proxy-and-https}

将整个站点转发到 Server（嵌入）或网关（独立），无需按路径拆分：

```caddyfile
ov.example.com {
    reverse_proxy 127.0.0.1:1933 {
        flush_interval -1
    }
}
```

| 设置 | 取值 | 原因 |
| --- | --- | --- |
| 响应缓冲 | 关闭 | 保证流式输出实时到达 |
| 请求体大小 | >= 256 MiB | 匹配网关上传及长对话完整历史的默认上限（见 [副作用](../gateway/05-long-conversations.md#side-effects)） |
| 读取超时 | >= 600 秒 | 匹配网关默认等待模型提供方的超时 |
| `/gateway/uploads` 与 `/gateway/downloads` 日志 | 不记录查询字符串 | 查询字符串包含一次性令牌 |

独立网关 `keep_alive_seconds`（默认 `75`）应大于负载均衡后端空闲超时。响应头发出后，空闲 SSE 流每 15 秒发送 `: keep-alive` 心跳（含执行工具期间；仅在完整事件边界发送，上游压缩流禁用，且不延长提供方或工具总超时）。对外暴露前先配好认证与 [对外地址](#public-address)（见 [公网访问](12-public-access.md)）。

## 密钥和凭据 {#keys-and-credentials}

| 密钥 | 用途 | 使用位置 |
| --- | --- | --- |
| OpenViking API Key | 登录 Studio，决定读写记忆的账号与用户身份 | 管理请求的 `X-API-Key` 或 `Authorization: Bearer` |
| 网关密钥（`ovgw_…`） | 客户端接入，绑定用户、上下文配置与上游（见 [网关密钥](../gateway/09-gateway-keys.md#gateway-keys)） | 客户端的 API Key 输入框 |
| 网关管理密钥（可选，`ovgm_…`） | 限制谁能修改上游和上下文配置 | `gateway.management_key`；请求头 `X-OpenViking-Gateway-Management-Key` |
| 上游 API Key | 调用模型提供方（见 [凭据](../gateway/07-upstreams.md#credentials)） | 上游编辑页 |

### 网关管理密钥 {#gateway-management-key}

默认不设置（账号内登录用户均可编辑本账号上游与上下文配置）。设置后，仅携带该密钥的请求可修改上游或上下文配置（含账号管理员和 root），登录与自行签发网关密钥不受限（见 [谁能修改什么](../gateway/06-manage-in-studio.md#who-can-change-what) 与 [权限矩阵](../api/25-gateway.md#credentials-and-account-scope)）。

**按部署密钥妥善保管：** 单独使用并带上 `account_id` 即可增删改查任意账号的上游与上下文配置（但不可读记忆/日志或签发网关密钥）。可通过 `openviking-server init`、`openviking-gateway init`、Studio **开启网关**复选框、手动生成 >= 32 字符值（`openssl rand -base64 32`）写入 `management_key` 或环境变量 `OPENVIKING_GATEWAY_MANAGEMENT_KEY`（优先于文件；不提供命令行参数），或通过 Compose/Helm Secret 配置。增删改需重启，不影响已签发密钥和既有配置。

#### 忘记网关管理密钥 {#lost-the-management-key}

按优先级查找：（1）环境变量 `OPENVIKING_GATEWAY_MANAGEMENT_KEY`（Compose 的 `.env`；Helm Secret 的 `management-key`），（2）`ov.conf` 的 `gateway.management_key`（嵌入模式 root 可在 Studio **设置** → **服务端配置** → **文件编辑**查看）或 `gateway.conf` 的 `management_key`（含 `$VAR` 引用）。无法找回时：用 `openssl rand -base64 32` 生成新值、更新对应来源（清除环境变量须删除而非设空）、重启（Compose 改 `.env` 须执行 `docker compose up -d`），并在 Studio 输入新密钥。

## 加密 {#encryption}

网关使用 OpenViking 自身加密引擎保护已存凭据和对话状态（见 [加密指南](08-encryption.md)）；关闭时以明文存储。嵌入模式沿用 `ov.conf` 的 `encryption` 段；独立模式在 `gateway.conf` 中添加相同结构的 `encryption` 块：

```json
{
  "openviking_url": "https://ov.example.com",
  "encryption": {"enabled": true, "provider": "local", "local": {"key_file": "~/.openviking/master.key"}}
}
```

多副本部署必须为每个副本只读挂载同一份根密钥。`provider: local` 必须生成**十六进制文本**（不要生成原始字节）：

```bash
umask 077 && openssl rand -hex 32 > gateway-root-key
kubectl create secret generic gateway-credentials --from-file=root-key=gateway-root-key
```

`provider: volcengine_kms` 的 `root-key` 是 **KMS 密文文件**：先在受保护的本地可写目录配置 `key_file` 与 KMS 环境变量启动一次网关，停止后将生成的密文文件放入 Secret 的 `root-key`（只读挂载下缺失文件会拒绝启动）。Vault 将根密钥保存在 Vault 内，不使用文件挂载。开启加密兼容既有明文；关闭加密、换密钥或丢失根密钥会导致已加密数据不可读。v0.5 数据在首次启动时自动转换（见 [迁移](#migration)）。

## 扩展 {#scaling}

SQLite 仅限单机单部署（不可跨主机或由嵌入/独立网关共用）。独立进程支持 `workers: 1–64`，Kubernetes 中建议 `workers: 1` 并通过增加 Pod 扩容。多副本独立网关必须将 **`storage.kernel` 与 `storage.management` 都设为 `redis`**，共享 `storage.redis`、`storage.key_prefix` 和只读加密根密钥（任一提供方为 SQLite 时 chart 会拒绝多副本）：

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

- **无管理面按密钥模式**：叠加 `management_api: false`、`openviking_keys: true`、`tenancy: key`、`default_upstreams` 和 `request_log_sink: stdout`（见 [直接使用 OpenViking API Key](../gateway/09-gateway-keys.md#openviking-keys)、[部署默认上游](../gateway/07-upstreams.md#deployment-default-upstreams)）。无管理 API 时，OpenViking 删除用户后网关数据按 [保留期限](../gateway/11-security-and-data.md#retention) 过期。
- **Redis 行为与滚动发布**：`mode: standalone`（单端点/托管代理）或 `mode: cluster`（库 0）；TLS 用 `rediss://`，端点 URL 中不要写密码。`pool_size` 限制单进程在途命令数；每条命令（含等待）最长耗时 `connect_timeout_ms + command_timeout_ms`（`command_timeout_ms` 默认 `5000`，须大于 0）。Redis 整体故障返回 `503 store_unavailable`、`Retry-After: 1`、`X-OpenViking-Upstream-Attempted: 0`；未保存轮次由下一结束轮次补写。使用 `RollingUpdate`（`maxUnavailable: 0`、`maxSurge: 1`）、`maxUnavailable: 1` 的 PDB 与节点 `affinity`。管理变更与吊销最多 **2 秒**同步到其他副本。
- **过载保护**：`max_inflight_requests`（默认 `0` 不限）限制单进程并发模型请求（不含 `.../models`，流式回复结束前一直占位）。超出立即返回 `503 gateway_overloaded`、`Retry-After: 1`、`X-OpenViking-Upstream-Attempted: 0`，不访问 Redis 或 OpenViking。结合 [状态行](#status-line) 的 `inflight_requests` 与 `rejected_overload` 压测调优。
- **探针与优雅停机**：`/health` 仅返回本地状态（300 秒启动探针；运行期 OpenViking 故障不摘流）。停机预算为 `15s preStop + 最长在途请求`（含回复后最多 30 秒保存本轮；空闲提交由各副本每分钟补扫，停机不等待）。`upstream_timeout_seconds` 仅限制静音等待，客户端停读依赖代理空闲超时断开。chart 默认 `terminationGracePeriodSeconds: 660`（preStop 后留 645 秒）；支持最长 N 秒请求时设为 `15 + N + 30`。

### 宿主集成约定 {#host-integration-contract}

无管理面网关前置服务转发客户端请求时需设置以下请求头（三个可选宿主头须覆盖客户端同名值；网关转发模型提供方前会剥离所有 `X-OpenViking-*`、客户端凭据和逐跳头，也会剥离提供方响应中的 `X-OpenViking-*`）：

| 请求头 | 取值 |
| --- | --- |
| `X-API-Key` 或 `Authorization: Bearer` | 客户端的 OpenViking API Key，原样透传 |
| `X-OpenViking-Upstream-URL` | 选中端点，须匹配某个 `default_upstreams` 的 `base_url`（否则 `403` 且不发出请求，见 [按请求指定上游](../gateway/07-upstreams.md#upstream-url-header)） |
| `X-OpenViking-Upstream-Key` | `auth_mode: passthrough` 上游的模型提供方 API Key |
| `X-OpenViking-Request-Id` | 可选宿主请求 ID（`[A-Za-z0-9._:/-]{1,128}`）用作 `request_id`；非法值替换为生成 ID 并标记 `request_id_rejected: true` |
| `X-OpenViking-Resource-Id` | 可选宿主 ID（`[A-Za-z0-9._:-]{1,128}`），仅 `trusted_host_headers: true` 时记为 `resource_id` |
| `X-OpenViking-Request-Source` | 可选调用方类型（`[a-z0-9_-]{1,32}`），仅 `trusted_host_headers: true` 时记为 `request_source` |
| 其他请求头 | 客户端自有请求头（如 `X-OpenViking-Session`、`X-OpenViking-Context`），原样透传 |

模型路由返回给宿主的响应头（无 `X-OpenViking-Error-Reason` 的非 2xx 为提供方原生错误；**仅**带 `X-OpenViking-Upstream-Attempted: 0` 时可重试到别处；网关调用 OpenViking 时以 `X-Request-ID` 传递同一 ID）：

| 响应头 | 何时出现 | 取值 |
| --- | --- | --- |
| `X-OpenViking-Request-Id` | 每个响应（成功、转发错误、网关错误、流式） | 网关 `request_id` |
| `X-OpenViking-Error-Reason` | 仅网关自身生成的状态码与响应体 | [模型路由错误](../api/25-gateway.md#model-route-errors) 中的原因 |
| `X-OpenViking-Error-Origin` | 同上 | `gateway`、`openviking` 或 `upstream` |
| `X-OpenViking-Upstream-Attempted` | 同上 | 已开始向提供方发起请求（含压缩摘要）为 `1`，否则为 `0` |
| `X-OpenViking-Degraded` | 发送响应头前已降级 | 逗号分隔异常码，如 `revocation_check_unavailable,recall_failed` |
| `Retry-After` | `store_unavailable` 与 `gateway_overloaded` | `1` |

## Redis 内存策略 {#redis-memory-policy}

为网关准备独立 Redis 实例，**不要**与 OpenViking 的 `expiry_redis_host` 定时器存储共用：

```conf
maxmemory 2gb
maxmemory-policy volatile-lru
appendonly yes
appendfsync everysec
```

- 使用 **`volatile-lru`**，仅驱逐带 TTL 的缓存数据（对话状态、replay、保存进度、OpenViking 密钥记录，影响见 [Redis 对话状态](../gateway/11-security-and-data.md#redis-conversation-state)）。**禁止使用 `allkeys-*`**：它会驱逐无 TTL 的签发密钥、上游和上下文配置，甚至让已删除对话重新出现。`noeviction` 可运行，但满内存后写入失败导致请求失去记忆增强。
- 监控 `evicted_keys` 与内存用量（网关不校验 Redis 配置）。Redis Cluster 中所有保存进度文档位于同一分片（只存会话 ID、最后保存消息及用户消息 peer hash，不含对话原文）。
- 开启 AOF 以在重启后保留管理数据、状态与删除记录（为重写/快照预留写时复制内存；`everysec` 与异步切换可能丢失约 1 秒写入）。**Redis 7.2 ACL 规则**：禁用的 `default` 用户也须保留命令权限（如 `user default off ~* &* +@all`），否则 AOF 回放事务时会因 `NOPERM` 失败。

## 观测与例行检查 {#monitoring}

网关不导出 Prometheus 指标。按需选择请求日志输出方式：

- **`store`（默认）**：写入存储，通过 Studio [概览与请求日志](../gateway/10-overview-and-requests.md#overview) 或 `/gateway/admin/overview`、`/gateway/admin/logs` 查看（受 `log_retention_days` 控制）。密钥校验前被拒的 401/402/403 不入库，请从代理访问日志统计。
- **`stdout`**（`request_log_sink: "stdout"` 或 `OPENVIKING_GATEWAY_REQUEST_LOG_SINK=stdout`）：每个模型请求（含失败）立即刷出一行 JSON，顶层含 `time`、`account`、`user_id`、`kind`、`status`、`input_tokens`、`cached_tokens`、`error_reason`、`error_origin`（不含凭据、提示词或回复）。`management_api: false` 时用于观测；开启后 Studio 不再收到新记录。
- **`file`**（`request_log_sink: "file"` + `request_log_path`）：后台线程异步写盘（10,000 行队列，满后丢弃计入 `records_dropped`），按 UTC 小时轮转（`request_log_rotation_interval_hours: 1`、`request_log_backup_count: 168`，后缀 `.YYYY-MM-DD_HH`；从按大小轮转升级后请手动清理旧 `.1`–`.4`）。采集规则需排除隐藏锁文件 `.<文件名>.lock`。仅支持**单 worker**（独立 `workers: 1` / 嵌入单 worker），扩容靠多副本并用 `$HOSTNAME.jsonl` 隔离单 Pod 日志：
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
- **应用日志与告警**：独立应用日志（含 Uvicorn）使用统一 UTC 文本格式（`ts`、`level`、`logger`、`pid`、`request_id`、`trace_id` 及引号消息）写到 stderr 或轮转 `log_path`。建议告警：`capture_status: "failed"`（按 `capture_reason` 分组）、`openviking_http_429`、Redis 内存/驱逐、`error_reason`/`error_origin`（见 [日志记录](../api/25-gateway.md#log-records)）、ERROR `gateway finished turn save failed` / `gateway history save before compaction failed`（含 `error_code`）、INFO `gateway session commit failed`（按 `error_code` 区分 `openviking_http_429`/`openviking_unavailable`）以及应用日志中的 `internal_error` 摘要。

### 状态行 {#status-line}

设置 `snapshot_interval_seconds`（如 `60`）后，每个网关进程按间隔输出一行状态 JSON（随 `stdout`/`file` 输出，或 `store` 下由 `openviking_gateway.snapshot` logger 输出到 INFO/stderr；不含账号、用户、会话、模型或请求 ID；区间计数与 `inflight_*` 可跨进程相加；字段见 [状态行](../api/25-gateway.md#status-line)）。重点告警：

- `errors.store_unavailable` 或 `store_errors` > 0：SQLite/Redis 异常。
- `errors.upstream_timeout`、`upstream_unreachable` 或 `upstream_disconnected` 上升：模型提供方变慢或不可达。
- `openviking.state != "ok"` 或 `degradations.recall_failed` 上升：OpenViking 无应答。
- `inflight_requests` 逼近上限、`inflight_streams` 偏高或 `rejected_overload` > 0：触及 `max_inflight_requests`。
- `records_dropped` 或 `records_failed` > 0：请求日志丢失。
- `capture.failed` > 0（尤其 `capture.delivered == 0` 时）：已完成轮次未能写入 OpenViking。

### 例行检查 {#day-to-day-operations}

- **进程存活**：`/health`（嵌入为 Server 探针，独立为网关探针）。
- **首次调用缓存命中率**：查看 Studio 概览（[含义](../gateway/10-overview-and-requests.md#overview)），或按账号与时间窗筛选 stdout `kind: "user"` 记录计算 `sum(first_upstream_cached_tokens) / sum(first_upstream_input_tokens)`（缺失字段回退到顶层 `cached_tokens`/`input_tokens`，缺省计 0）。明显下降见 [排障](../gateway/12-troubleshooting.md#the-first-call-cache-hit-rate-dropped)。
- **单个请求**：在 Studio 请求日志展开或按 `account`、`user_id`、`request_id` 检索 stdout（核对 `capture_status`、`capture_reason`、`openviking_session`，见 [请求日志](../gateway/10-overview-and-requests.md#requests)）。
- **对外地址与备份**：确认 `public_url` 与客户端访问地址一致（[对外地址](#public-address)），备份 SQLite/Redis 及加密根密钥（[备份与恢复](../gateway/11-security-and-data.md#backups)）。

## 升级 {#upgrades}

- 升级前阅读发布说明；不兼容存储格式会以 `Unsupported gateway schema` 中止启动（见 [网关无法启动](../gateway/12-troubleshooting.md#the-gateway-does-not-start)）。
- 独立网关要求 OpenViking Server 不低于 `min_server_version`（`0.4.16`，否则签发/保存报 `openviking_version_mismatch` 或 `openviking_http_<status>`）。分开升级时先升 OpenViking，再升网关。
- 开启 `openviking_auto_commit: true` 前，先在 OpenViking 开启 `memory.session_auto_commit.enabled: true`（0.4.x 为 `idle_enabled`，见 [保存对话](../gateway/08-context-profiles.md#save-conversations)）。
- 已删除字段 `capture_concurrency` 与 `capture_delivery_records` 会被忽略并打印 `Ignoring removed gateway settings` 告警，请从配置中移除。
- SQLite 迁至 Redis 从空开始（无迁移命令，需重建已签发 `ovgw_` 密钥、上游与上下文配置）。Redis 键含布局版本 `<storage.key_prefix>v1:`；同布局回滚可继续读现有状态，跨布局版本从空开始。
- **紧急停用**：摘除代理路由或将 Deployment 缩容到 0（客户端可把 Base URL 切回模型提供方，仅无网关记忆）。`helm rollback` 目标构建必须兼容当前配置字段与 Redis 布局。

## 从早期版本迁移 {#migration}

从早期 sidecar 或独立网关迁至嵌入网关的步骤：

1. **先备份并停旧服务**：备份 `storage_path`（两个库及 `encryption.key`），停止旧网关进程或 sidecar。
2. **清理旧字段**：从 `ov.conf` 的 `gateway` 段删除 `host`、`port`、`workers`、`url`、`openviking_url`、`admin_token_env`、`encryption_key_env`、`capture_concurrency` 与 `capture_delivery_records`（`openviking-server init` → **Update gateway** 可自动清理）。继续独立运行时移至 `gateway.conf`（去掉 `gateway` 外层与 `enabled`）；已移除的 `--openviking-url`、`--host`、`--port`、`--workers`、`--storage-path` 命令行参数改由文件或环境变量配置。
3. **修正 `public_url`**：改为 Server 对外地址（不带 `/gateway`）或删除——旧快速开始曾设为 `http://127.0.0.1:1935`。
4. **更新客户端地址与部署配置**：所有 URL 迁至 `/gateway`（[新地址](#new-addresses)）；清理旧 1935 Service/Ingress、Compose `gateway` 服务/profile 及 Helm sidecar 字段（`gateway.workers`、`gateway.port`、`gateway.resources`）。
5. **转换 v0.5 加密数据**：如需保持加密，务必在首次启动*前*开启 OpenViking 加密。通过 `OPENVIKING_GATEWAY_ENCRYPTION_KEY` 或 `storage_path/encryption.key` 提供旧密钥（`encryption_key_env` 已忽略；Helm 仅在升级版本保留 `gateway.existingSecret` 的 `encryption-key` 或独立 chart 的 `extraEnv`）。缺少旧密钥会拒绝启动；成功启动后即可删除旧密钥。
6. **管理密钥**：`OPENVIKING_GATEWAY_ADMIN_TOKEN` **不会**自动作为管理密钥，需要限制修改时请显式配置 [网关管理密钥](#gateway-management-key)。
7. **核对上游地址**：首次启动自动改写一次已存 Base URL（[已存上游地址的变化](#upstream-address-rewrite)），请在 Studio 上游页逐一点击**测试**确认。
8. **日志与吊销变化**：请求日志新增用户列（无用户的旧记录仅管理员与 root 可见）；吊销密钥不再删除用户数据。

### 新地址 {#new-addresses}

| 对象 | 迁移前 | 迁移后（替换 `host`） |
| --- | --- | --- |
| OpenAI 兼容客户端 | `http://host:1935/v1` | `http://host:1933/gateway/v1` |
| Claude Code 的 `ANTHROPIC_BASE_URL` | `http://host:1935` | `http://host:1933/gateway` |
| 火山方舟 / BytePlus 方舟 SDK | 旧网关地址 | `http://host:1933/gateway/api/v3` |
| 调用管理 API 的脚本 | `/api/v1/admin/gateway/...` | `/gateway/admin/...` |

独立网关仍默认监听 `1935` 端口，路径同样使用 `/gateway` 前缀。

### 已存上游地址的变化 {#upstream-address-rewrite}

| 上游 | 已存 Base URL | 首次启动后 |
| --- | --- | --- |
| 火山方舟 / BytePlus 方舟（Chat Completions 或 Responses） | 仅域名 | 补上 `/api/v3` |
| 其他 Chat Completions 或 Responses | 不以版本段（`/v1`、`/v4` 等）结尾 | 补上 `/v1`（如 `https://api.deepseek.com` → `.../v1`、`https://openrouter.ai/api` → `.../api/v1` 或 `/litellm`） |
| 火山方舟 / BytePlus 方舟（Anthropic） | 仅域名 | 补上 `/api/compatible` |
| Anthropic | 以 `/v1` 结尾 | 去掉 `/v1` |
| 任意上游 | 已以版本段结尾（如 `https://open.bigmodel.cn/api/paas/v4`） | 保持不变（不再误拼 `/v1`，直接可用） |

新建和修改的上游遵循 [Base URL 拼接规则](../gateway/07-upstreams.md#base-url)；以 `/v1` 结尾的 Anthropic Base URL 会被拒绝。

## 下一步 {#next-steps}

- [在 Studio 中管理 OpenViking 网关](../gateway/06-manage-in-studio.md) - 添加上游、上下文配置与网关密钥
- [安全与数据](../gateway/11-security-and-data.md) - 存储范围、访问控制、保留期与备份
- [OpenViking 网关排障](../gateway/12-troubleshooting.md) - 启动错误、设置卡片与失败请求排查
