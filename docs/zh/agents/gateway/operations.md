---
description: 部署 OpenViking 网关（嵌入 Server、Docker Compose、Helm 或独立部署），配置 Redis 多副本扩展、日志轮转与观测，以及排障速查。
---

# OpenViking 网关运维与排障

本指南面向网关运维人员，覆盖部署、反向代理、管理密钥与加密、Redis 多副本扩展、日志观测、升级迁移与故障排查。完整配置字段与环境变量见[网关配置参考](../../reference/config/gateway.md)，管理接口契约见[网关管理 API](../../reference/api/gateway.md)。

> **注意**：OpenViking 网关目前处于 Beta 阶段，升级前请阅读发布说明。

## 环境要求与部署方式 {#deployment-options}

- **认证方式**：OpenViking Server 须使用 `api_key` 或本地 dev 模式（不支持 `trusted` 模式）。
- **版本与依赖**：嵌入形态随 Server 发布；独立形态要求 OpenViking Server **0.4.16+**（密钥封存需 **0.5.7+**）。可选安装 `openviking[gateway-fast]` 获得更快事件循环与 HTTP 解析器；使用 Redis 需安装 `openviking[expiry]`（官方镜像已预装）。
- **存储后端**：单机默认本地 SQLite；多副本必须使用共享 Redis。

| 形态 | 适用场景 | 启动方式 | 客户端地址 |
| --- | --- | --- | --- |
| **嵌入 Server**（Server、Compose、`deploy/helm/openviking`） | 自建 OpenViking Server，无需第二个进程和路径分流反向代理。 | 在 `ov.conf` 开启 `gateway.enabled: true` | `<server>/gateway`（默认 `http://127.0.0.1:1933/gateway`） |
| **独立运行**（`openviking-gateway`、`deploy/helm/openviking-gateway`） | 对接已有 OpenViking 或 OpenViking Cloud 服务，不改动服务端配置。 | 先 `openviking-gateway init`，再 `openviking-gateway` | `<gateway>/gateway`（默认 `http://127.0.0.1:1935/gateway`） |

## 嵌入部署 {#embedded-deployment}

### 在 OpenViking Server 中启用 {#enable-it-in-the-server}

默认关闭（`gateway.enabled: false`），可通过以下任一方式开启：
1. **CLI 向导**：运行 `openviking-server init`（已有配置选 **Update gateway**），在开启同端口网关处选 yes。
2. **配置文件**：合并进 `ov.conf` 后重启服务：
   ```json
   {
     "gateway": {
       "enabled": true
     }
   }
   ```
3. **Studio（API Key 模式下由 `root` 操作）**：打开 **OpenViking 网关** → **开启网关**（可同时生成管理密钥）。自动重启需要单 worker 且 `ov.conf` 可写（只读 Helm ConfigMap 或显式设置 `OPENVIKING_GATEWAY_ENABLED=false` 时无法从 Studio 切换）。

嵌入部署数据默认存于 `<storage.workspace>/gateway`（若该目录尚无数据库而旧目录 `~/.openviking/gateway` 存在数据库，则沿用旧目录并输出告警）。

### Docker Compose {#docker-compose}

Docker Compose 下网关运行在 `openviking` 服务内：
1. 在 `.env` 设置 `OPENVIKING_GATEWAY_ENABLED=true`（优先级高于 `ov.conf`），并确保挂载的 `ov.conf` 使用 `api_key` 认证。
2. 按需在 `.env` 配置 `OPENVIKING_GATEWAY_MANAGEMENT_KEY` 与 `OPENVIKING_PUBLIC_BASE_URL`。
3. 执行 `docker compose up -d`（修改 `.env` 必须用 `docker compose up -d` 而非 `restart`；修改 `ov.conf` 用 `docker compose restart openviking`）。

### 嵌入 Helm Chart {#embedded-helm}

在 `deploy/helm/openviking` 中保持 `replicaCount: 1` 并启用网关（数据存在 `<persistence.mountPath>/gateway`，加密继承 `config.encryption`）：

```yaml
gateway:
  enabled: true
  existingSecret: ""  # 可选 Secret，字段：management-key
config:
  gateway:
    public_url: https://ov.example.com
```

NGINX 注解和 Secret 创建命令见 [Helm Chart README](https://github.com/volcengine/OpenViking/blob/main/deploy/helm/README.md#openviking-gateway)。

## 独立部署 {#standalone-deployment}

### 初始化、配置与启动检查 {#standalone-init}

1. 运行 `openviking-gateway init`，依次配置 `openviking_url`、监听地址（默认 `127.0.0.1:1935`）及可选管理密钥，写入 `~/.openviking/gateway.conf`：
   ```json
   {
     "openviking_url": "https://ov.example.com",
     "host": "127.0.0.1",
     "port": 1935
   }
   ```
2. 运行 `openviking-gateway`（唯一命令行参数 `--config`）。配置按 `--config` / `OPENVIKING_GATEWAY_CONFIG_FILE` → `~/.openviking/gateway.conf` → `/etc/openviking/gateway.conf` 顺序加载，`OPENVIKING_GATEWAY_*` 环境变量可覆盖任意字段。
3. 访问网关 `/studio/`，使用 OpenViking API Key 登录并手动添加上游（独立网关无法导入远端 VLM 配置）。

**独立容器运行（`docker run`）**（通过 `--no-healthcheck` 关闭镜像自带的 1933 Server 探针，改用 `http://localhost:1935/health`）：

```bash
docker run -d --no-healthcheck -p 1935:1935 \
  -v "$PWD/gateway.conf:/etc/openviking/gateway.conf:ro" \
  -v gateway-data:/app/.openviking \
  ghcr.io/volcengine/openviking:'<gateway-image-tag>' openviking-gateway
```

**启动检查**：
- 选择 Redis 后端时，启动 `PING` 必须成功，否则退出。
- OpenViking 使用 `trusted` 模式时始终拒绝启动。
- 绑定非回环地址时，启动会持续探测 OpenViking 直到确认 `api_key` 模式，遇到连接/5xx 错误按 1、2、4、8、16、30 秒退避重试且此时不监听端口（Kubernetes 请留足 `startupProbe` 预算，如 `periodSeconds: 2` × `failureThreshold: 150` = 300 秒）。回环地址仅探测一次，OpenViking 暂不可达也可启动。
- 连接公共 OpenViking Cloud 服务（`https://api.vikingdb.cn-beijing.volces.com/openviking`）且未设管理密钥时，会告警 `public_openviking_without_management_key` 并允许所有商业版用户编辑其账号上游；自用/团队部署请设置 `OPENVIKING_GATEWAY_MANAGEMENT_KEY`。

### 独立 Helm Chart（`deploy/helm/openviking-gateway`） {#standalone-helm}

`deploy/helm/openviking-gateway` 独立部署 `openviking-gateway`，创建 80 → 1935 Service（固定 `host`/`port`/`storage_path`，默认 `response_ttl_seconds: 604800`，Pod 请求 500m CPU / 1Gi 内存、上限 2 CPU / 4Gi）：

```bash
helm upgrade --install gateway ./deploy/helm/openviking-gateway \
  --set-string image.tag='<gateway-image-tag>' \
  --set-string config.openviking_url=https://ov.example.com
```

- **默认存储**：单副本 SQLite + PVC（`Recreate` 策略，卸载保留 PVC，需集群有默认 StorageClass 或配置 `persistence.existingClaim`）。扩容前必须将 **kernel 和 management 两套存储后端**都切到 Redis。
- **Secret 管理**：`existingSecret` 支持 `management-key`（`OPENVIKING_GATEWAY_MANAGEMENT_KEY`）、`redis-password`（`OPENVIKING_GATEWAY_REDIS_PASSWORD`）与 `root-key`（只读挂载于 `/etc/openviking-gateway/keys/root-key`）。上游 API Key 和 KMS AK/SK 在 `config` 中写 `$VAR` 并通过 `extraEnv` + `secretKeyRef` 注入，切勿明文写入 ConfigMap。更新外部 Secret 后需重启 Deployment。
- **网络与暴露**：Chart 不默认创建 Ingress，请将代理指向其 Service（或设置 `service.type: LoadBalancer` + `loadBalancerSourceRanges`）。可选 `networkPolicy.enabled` 将 1935 入站限定至 `networkPolicy.ingressFrom`；私有 CA 证书通过 `extraVolumes`/`extraVolumeMounts` 挂载。

## 路由、反向代理与对外地址 {#reverse-proxy}

网关所有路径均位于 `/gateway` 下（`/gateway/v1/`、`/gateway/api/v3/`、`/gateway/api/compatible/v1/`、`/gateway/uploads`、`/gateway/downloads`、`/gateway/admin/`）。独立网关另提供根路径 `/`（跳转 `/studio/`）和 `/health`（本地存活检查；嵌入形态共用 Server `/health`）。

共享或反向代理部署务必配置 **`public_url`**（不含 `/gateway`；嵌入形态默认沿用 `OPENVIKING_PUBLIC_BASE_URL` / `server.public_base_url`），确保 Studio 接入示例和工具上传/下载链接指向客户端可达的 HTTPS 地址。

将整个站点转发至 Server（1933）或独立网关（1935），无需按路径分流。Caddy 示例：

```caddyfile
ov.example.com {
    reverse_proxy 127.0.0.1:1933 {
        flush_interval -1
    }
}
```

反向代理必须满足（见[加密与公网访问](../../operate/security/encryption-and-proxy.md)）：
- **关闭响应缓冲**：保证流式实时输出（响应头发出后空闲流每 15 秒发送 `: keep-alive` SSE 注释）。
- **请求体上限** ≥ 256 MiB（对齐 `max_body_bytes`，承载长对话历史与文件上传）。
- **读取超时** ≥ 600 秒（对齐默认 `upstream_timeout_seconds`；独立网关 `keep_alive_seconds` 默认 75，应大于负载均衡后端空闲超时）。
- **访问日志脱敏**：对 `/gateway/uploads` 和 `/gateway/downloads` 不记录查询字符串（含一次性令牌）。

## 密钥、管理密钥与加密 {#keys-and-encryption}

网关涉及四类密钥：**OpenViking API Key**（Studio 登录与用户记忆身份）、**网关密钥**（`ovgw_…`，客户端凭据）、**上游 API Key**（模型服务商凭据）以及可选的**网关管理密钥**（`ovgm_…`）。

### 网关管理密钥 {#gateway-management-key}

未设置时（默认），账号内所有登录用户都可修改上游和上下文配置；设置后（至少 32 字符，如 `openssl rand -base64 32`），**仅**携带 `X-OpenViking-Gateway-Management-Key` 的请求可修改上游和配置（含 `root` 和管理员）。管理密钥可脱离 OpenViking API Key 配合 `account_id` 操作任意账号的上游和配置，须按部署级机密凭据保管。

可通过 `openviking-server init`、`openviking-gateway init`、Studio **开启网关**、配置文件 `management_key`、`OPENVIKING_GATEWAY_MANAGEMENT_KEY`（覆盖文件）或 Helm `existingSecret`（`management-key`）设置；无命令行参数，变更需重启。

**忘记管理密钥？** 按优先级排查 `OPENVIKING_GATEWAY_MANAGEMENT_KEY`（`.env` / Helm Secret）、`ov.conf` 的 `gateway.management_key`（嵌入部署 `root` 可在 Studio **设置 → 服务端配置 → 文件编辑**查看）或 `gateway.conf` 的 `management_key`。轮换时生成 32+ 字符新值替换并重启（Compose 改 `.env` 用 `docker compose up -d`），已签发密钥和上游不受影响。

### 加密 {#encryption}

网关复用 OpenViking 加密引擎保护凭据与对话状态（见[加密与公网访问](../../operate/security/encryption-and-proxy.md)）：嵌入形态继承 `ov.conf` 的 `encryption` 段；独立形态在 `gateway.conf` 配置相同结构：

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

多副本部署须在每个副本只读挂载**同一份** `root-key` Secret：
- **`local` 提供方**：生成**十六进制文本**（非原始字节）：
  ```bash
  umask 077
  openssl rand -hex 32 > gateway-root-key
  kubectl create secret generic gateway-credentials --from-file=root-key=gateway-root-key
  ```
- **`volcengine_kms`**：先在本地可写目录启动一次网关生成 KMS 密文文件，停机后将该文件写入 Secret 的 `root-key`（只读挂载下无法首次生成）。Vault 模式密钥托管于 Vault，无需挂载文件。

**开启加密**安全平滑（原有明文仍可读，新写入加密）；**关闭加密**或丢失/更换根密钥会导致既有密文无法读取。

## 扩展：SQLite 与 Redis 多副本 {#scaling}

SQLite 仅限单机单部署（严禁跨主机或嵌入/独立混用）。独立进程支持 `workers: 1–64`，Kubernetes 中建议 `workers: 1` 并扩展 Pod 副本。

### Redis 多副本配置与内存策略 {#redis-multi-replica}

独立多副本必须将 **`storage.kernel` 和 `storage.management` 均设为 `redis`**，共用 `storage.redis`、`storage.key_prefix` 和只读加密根密钥（任一端用 SQLite 时 Helm Chart 拒绝 `replicaCount > 1`）：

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

- **连通与高可用**：`mode: standalone`（单端点/托管代理）或 `cluster`（db 0）；TLS 用 `rediss://` 且勿在 URL 内嵌密码。单条命令上限为 `connect_timeout_ms + command_timeout_ms`（`command_timeout_ms` 默认 `5000`）。Redis 不可用期间，鉴权/路由阶段返回 `503 store_unavailable`（带 `Retry-After: 1` 与 `X-OpenViking-Upstream-Attempted: 0`）。滚动发布用 `RollingUpdate`（`maxUnavailable: 0`、`maxSurge: 1`）并配 PDB（`maxUnavailable: 1`）；管理变更与密钥吊销在副本间最多 **2 秒**同步。
- **过载保护与优雅停机**：设置 `max_inflight_requests`（`0` 表示不限），超限时立即返回 `503 gateway_overloaded`（`X-OpenViking-Upstream-Attempted: 0`）。`terminationGracePeriodSeconds` 设为 `15 + N + 30`（默认 `660` 对应 600 秒请求：15 秒 preStop + 最长流 + 30 秒保存）；待执行的空闲提交持久化在 Redis 中，由存活副本 1–2 分钟内接手。
- **专用 Redis 内存策略**（切勿与 OpenViking 的 `expiry_redis_host` 共用）：
  ```conf
  maxmemory 2gb
  maxmemory-policy volatile-lru
  appendonly yes
  appendfsync everysec
  ```
  切勿使用 `allkeys-*`（会驱逐无 TTL 的密钥、上游和配置）。Redis 7.2 禁用 `default` 用户时须保留命令权限（`user default off ~* &* +@all`），以免 AOF 回放报 `NOPERM`。持续监控 `evicted_keys`。

### 无管理面模式与前置服务集成约定 {#host-integration-contract}

在前置服务后部署无管理面、按密钥隔离的网关时，配置 `management_api: false`、`openviking_keys: true`、`tenancy: key`、`default_upstreams` 与 `request_log_sink: stdout`：

| 方向 | 请求/响应头 | 约定 |
| --- | --- | --- |
| **前置服务 → 网关** | `X-API-Key` / `Authorization: Bearer`、`X-OpenViking-Upstream-URL`、`X-OpenViking-Upstream-Key`（透传模式）、可选 `X-OpenViking-Request-Id`，以及 `X-OpenViking-Resource-Id` / `X-OpenViking-Request-Source`（需 `trusted_host_headers: true`，前置服务须覆盖客户端值） | 转发给上游前剥离全部 `X-OpenViking-*` 头。 |
| **网关 → 前置服务** | `X-OpenViking-Request-Id`（所有响应）、`X-OpenViking-Degraded`（逗号拼接异常码）；网关自身产生的错误另带 `X-OpenViking-Error-Reason`、`X-OpenViking-Error-Origin`（`gateway`/`openviking`/`upstream`）、`X-OpenViking-Upstream-Attempted`（`0` 或 `1`）、`Retry-After: 1` | 不带 `X-OpenViking-Error-Reason` 的非 2xx 错误来自服务商原样转发。**仅**当 `X-OpenViking-Upstream-Attempted: 0` 时可安全重试或路由至其他节点。 |

## 观测、日志轮转与状态行 {#monitoring}

网关不导出 Prometheus 指标，通过 `request_log_sink` 选择日志输出：
- **`store`（默认）**：写入存储，供 Studio **概览**/**请求日志**与 `/gateway/admin/overview`、`/gateway/admin/logs` 查询。
- **`stdout`**：每个模型请求（含失败）立即刷新输出一行 JSON（顶层含 `time`、`account`、`user_id`、`kind`、`status`、`input_tokens`、`cached_tokens`、`error_reason`、`capture_status`），不含正文与凭据；Studio 不再收到新记录。
- **`file`**：后台线程异步写入 `request_log_path`（队列 10,000 行，满则丢弃并计入 `records_dropped`），每 `request_log_rotation_interval_hours`（默认 `1`）小时轮转，保留 `request_log_backup_count`（默认 `168`）个 UTC 时间戳文件（如 `requests.jsonl.2026-01-31_13`，采集规则须排除 `.<文件名>.lock`）。仅支持**单 worker**（`workers: 1`）；Kubernetes 中挂载卷并设 `request_log_path: /var/log/openviking-gateway/$HOSTNAME.jsonl`，严禁多副本共用文件。

独立网关应用日志（stderr 或轮转 `log_path`）使用统一 UTC 文本格式（`ts`、`level`、`logger`、`pid`、`request_id`、`trace_id`、消息）。对 ERROR `gateway finished turn save failed` / `gateway history save before compaction failed` 以及 INFO `gateway session commit failed` / `could not commit` 配置告警。

**状态行（`snapshot_interval_seconds`，如 `60`）**：按进程周期输出区间汇总（不含用户/会话/模型 ID），随 `stdout`/`file` 输出（`store` 模式下走 `openviking_gateway.snapshot` logger）。建议告警项：
- `errors.store_unavailable` 或 `store_errors` > 0
- `errors.upstream_timeout` / `upstream_unreachable` / `upstream_disconnected` 上升
- `openviking.state != ok` 或 `degradations.recall_failed` 上升
- `inflight_requests` 逼近容量或 `rejected_overload` > 0
- `records_dropped` / `records_failed` > 0，或 `capture.failed` > 0

**例行检查**：探测 `/health`；关注**首次调用缓存命中率**（从 stdout 计算：同一账号与窗口内筛选 `kind: "user"`，求 `sum(first_upstream_cached_tokens) / sum(first_upstream_input_tokens)`，缺省回退至 `cached_tokens`/`input_tokens`）；核对 `public_url` 与备份（见[备份与恢复](overview.md#retention-and-backups)）。

## 升级与迁移 {#upgrades}

- **升级顺序**：独立网关与 OpenViking Server 分开升级时，先升级 OpenViking（独立网关要求 `min_server_version`，默认 `0.4.16`）。启用 `prices`、`currency` 或 `failover` 前须先完成所有网关副本升级。
- **存储切换与回滚**：SQLite 切到 Redis 后对话缓存从空开始，需重建上游、配置与 `ovgw_` 密钥。Redis 键带布局版本（`<key_prefix>v1:`）。紧急止损可移除代理路由或将 Deployment 缩容为 0，客户端临时改回直连服务商。
- **从 v0.5 / sidecar 迁移**：
  1. 备份 `storage_path`（含 `encryption.key`）并停止旧进程或 sidecar。
  2. 清理 `ov.conf` → `gateway` 下已废弃字段（`host`、`port`、`workers`、`url`、`openviking_url`、`admin_token_env`、`encryption_key_env`、`capture_concurrency`、`capture_delivery_records`，或用 `openviking-server init` → **Update gateway** 自动清理）。
  3. 修正 `public_url`（移除旧 `:1935` 或末尾 `/gateway`）并将客户端地址更新至 `/gateway` 路径（`:1933/gateway/v1`、`:1933/gateway`、`:1933/gateway/api/v3`、`/gateway/admin/...`）。
  4. 首次启动会自动转换 v0.5 加密数据：保留 `OPENVIKING_GATEWAY_ENCRYPTION_KEY` 或 `encryption.key`（并提前开启 OpenViking 加密以保持密文），启动成功后即可删除旧密钥。
  5. 用显式 `management_key` 替代废弃的 `OPENVIKING_GATEWAY_ADMIN_TOKEN`，并在自动改写上游 Base URL 后逐个**测试**上游。

## 排障速查 {#troubleshooting}

排查问题优先看三处：Studio **概览 → OpenViking** 卡片、筛选为**异常**的**请求日志**，以及 Server/网关日志。

### 启动失败与 Studio 设置卡片 {#startup-and-studio}

| 现象 / 日志 / 卡片 | 原因与处理 |
| --- | --- |
| `holds data encrypted by OpenViking Gateway 0.5` | 迁移缺少 v0.5 旧密钥；首次启动提供 `OPENVIKING_GATEWAY_ENCRYPTION_KEY` 或 `encryption.key`。 |
| `management_key must resolve to at least 32 characters` | 管理密钥不足 32 字符，或 `$VAR` 引用的环境变量未导出。 |
| `Gateway data is encrypted` / `Unsupported gateway schema` | 恢复原 `encryption` 配置与根密钥；版本不兼容时更换空的 `storage_path`。 |
| `A publicly bound OpenViking Gateway requires a successful synchronous probe` / `does not support trusted authentication` | 确保 OpenViking 可达且为 `api_key` 模式（`server.auth_mode`），或将独立网关绑定至 `127.0.0.1`。 |
| Studio 卡片：**这台 OpenViking 没有开启网关**（`404`） | 开启 `gateway.enabled: true` 并重启（或由 `root` 点**开启网关**）。 |
| Studio 卡片：**OpenViking API Key 无效**（`401`） / **网关连不上 OpenViking** | 在**连接设置**更新密钥，或检查独立网关的 `openviking_url`。 |
| **上游** / **上下文配置**只读（`management_key_required`） | 点击**输入网关管理密钥**解锁；忘记密钥见[网关管理密钥](#gateway-management-key)。 |

### 签发密钥与客户端/上游错误 {#key-and-request-errors}

- **签发密钥失败**：`user_key_unreadable` → 手动粘贴目标用户的 API Key（服务端仅存哈希）；`root_key_not_allowed` / `user_required` → 选择或粘贴非 root 用户密钥；`other_account` / `forbidden` → 密钥属于其他账号或用户；`openviking_version_mismatch` → 升级 OpenViking Server 至 ≥ `min_server_version`（0.4.16）。
- **网关模型路由错误**（响应体 `{"reason", "detail", "request_id"}`）：

| 状态码与原因 | 原因与处理 |
| --- | --- |
| 401 `gateway_key_invalid` / `openviking_key_invalid` | 密钥缺失、已吊销、填错或因轮换被删除；重新签发或使用当前 OpenViking 密钥。 |
| 401 `upstream_key_missing` | 透传上游缺少 `X-OpenViking-Upstream-Key`，或网关保管上游未填密钥（如改过 Base URL）。 |
| 402 `openviking_not_ordered` / 403 `openviking_forbidden` | 账号未开通 OpenViking 对应服务或权限不足，请求被 OpenViking 拒绝。 |
| 403 `oauth_credential_unsupported` / `coding_plan_disabled` | 发送了 Claude 订阅令牌（须用 API Key）或未放行的 Coding Plan 上游。 |
| 403 `model_not_allowed` / 400 `model_missing` / 415 `compressed_body_unsupported` | 密钥限定了模型；须发送未压缩 JSON 且写明允许的模型名。 |
| 403 `upstream_url_not_allowed` / 404 `no_matching_upstream` / `upstream_endpoint_mismatch` | 检查 `X-OpenViking-Upstream-URL`、已启用上游、协议、模型/别名以及完整地址开关。 |
| 400 `peer_invalid` / 400 `context_override_invalid` / 403 `context_override_not_allowed` | 修正 `X-OpenViking-Actor-Peer` 格式或 `X-OpenViking-Context` 字段及配置开关。 |
| 503 `secret_seal_failed` / 400 `secret_seal_invalid_request` / 502 `secret_unseal_failed` | 见[密钥封存异常拦截（Fail-Closed）](overview.md#sealing-errors)。 |
| 413 `body_too_large` / 426 | 超过 `max_body_bytes`（默认 256 MiB）或反向代理上限；426 是 Codex 探测 WebSocket 后自动回退 HTTP 的正常现象。 |
| 503 `gateway_overloaded` / `store_unavailable` | 达到 `max_inflight_requests` 或存储异常（`X-OpenViking-Upstream-Attempted: 0`）；按 `Retry-After` 重试。 |
| 504 `upstream_timeout` / 502 `upstream_unreachable` / `upstream_disconnected` | 服务商慢、不可达或提前断连；检查服务商状态、在上游点**测试**，或调大 `upstream_timeout_seconds`。 |

- **上游返回 HTTP 4xx/5xx**：原样透传服务商错误（若开启[故障转移](studio-management.md#routing)且在首字节前满足条件则先转移）。在上游点**测试**核对密钥、模型名、额度或上下文限制。

### OpenViking 异常、未补充记忆与对话未保存 {#memory-and-saving-issues}

- **OpenViking 异常**：OpenViking 不可达（`openviking_unavailable`、`openviking_timeout`、`openviking_http_<status>`）期间模型请求照常转发（不带记忆）。若 OpenViking 长时间卡住，可配置 `openviking_budget_seconds`（单请求总预算）与 `openviking_breaker_failures` / `openviking_breaker_seconds`（按账号熔断，默认 30 秒，标为 `openviking_circuit_open`）。
- **没有补充记忆**：展开请求详情查看**召回**：
  - `empty`：新用户或会话尚未提交提取，属正常。
  - `disabled` / `budget`：召回已关、消息少于 3 字符，或剩余窗口/消息预算不足 64 Token。
  - `recall_timeout` / `openviking_budget_exhausted` / `openviking_circuit_open`：调大配置**超时时间**/`openviking_budget_seconds` 或恢复 OpenViking。
  - `plugin_present`：客户端启用了 OpenViking 插件，网关正常退让（直通转发）。
- **OpenViking 中看不到对话或未提取记忆**：
  - 核对**保存**列（**已关闭** → 在配置开启并新开对话；**保存失败** → 查看 `capture_reason`，修复 OpenViking/密钥或非法的 `capture_memory_types`，下一轮结束会自动补齐）。
  - 会话归属网关密钥对应的 OpenViking 用户，须以该用户身份登录 Studio 查看**会话**页。
  - **有会话但无记忆**：等待**空闲提交时间**（默认 1,800 秒）与后台提取；查日志是否有 `could not commit`；若启用 `openviking_auto_commit: true`，确保服务端 `ov.conf` 已开启 `memory.session_auto_commit.enabled: true`。

### 缓存命中率、压缩、文件链接与降级标记 {#cache-compaction-and-degraded}

- **首次调用缓存命中率下降**：排查 `missing_injection_record`（存储丢失/过期，一次未命中后自愈）、`upstream_changed`（停用或故障转移）、`ark_cache_parameters_changed`（同对话修改模型/系统提示词/工具）、客户端系统提示词含动态时间戳、Anthropic 未设 `cache_control`，或中转服务过滤或丢弃了缓存用量字段。
- **长对话超出上下文限制**：在**上游 → 模型 → 上下文窗口**配置真实窗口（默认按 1,000,000 Token 估算），确保开启压缩，并按 `compaction_failed` 原因修复：`summary_incomplete`（调大**摘要长度上限**）、`summary_http_<status>`/`summary_unavailable`（查上游密钥/模型）、`summary_tool_call`/`summary_empty`、`cut_not_found`、`still_over_threshold`（调小摘要上限或核对窗口）、`backoff`（失败后 60 秒冷却）。
- **文件导入/下载失败**：配置客户端可达的 `public_url`（不含 `/gateway` 或旧 `:1935`）并反向代理 `/gateway/uploads` 与 `/gateway/downloads`（或改 `mcp_file_links: direct` + 服务端 `OPENVIKING_PUBLIC_BASE_URL`）；413 检查 `max_body_bytes`。
- **常见降级标记**：`memory_store_failure`/`prepare_timeout`（查磁盘/Redis/OpenViking）、`unsafe_json`（重复键或超大数原样转发）、`hidden_tool_history_unavailable`（Claude 对话中途工具不可用，恢复设置或新开对话）、`hidden_tool_loop_failed`/`hidden_reply_without_anchor`、`capture_parse_failure`（下一轮自动补写）、`revocation_check_unavailable`（校验密钥时 OpenViking 不可达）。

### Redis 不可用 {#redis-unavailable}

启动 `PING` 失败时，核对 `storage.redis.endpoints`、TLS 信任链、密码环境变量与 `openviking[expiry]`。运行时存储失败会在 `connect_timeout_ms + command_timeout_ms` 内使鉴权/路由请求返回 `503 store_unavailable`（`Retry-After: 1`、`X-OpenViking-Upstream-Attempted: 0`），已通过鉴权的请求降级为 `memory_store_failure`（注意：运行时 Redis 故障不会导致 `/health` 探针失败）。

## 下一步 {#next-steps}

- [网关配置参考](../../reference/config/gateway.md) 与 [网关管理 API](../../reference/api/gateway.md)。
- [在 Studio 中管理网关](studio-management.md) 与 [OpenViking 网关概览](overview.md)。
