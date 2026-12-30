---
description: 部署 OpenViking 上下文 API（嵌入 Server、Docker Compose、Helm 或独立部署），配置 Redis 多副本、观测日志与排障速查。
---

# OpenViking 上下文 API 运维与排障

面向运维人员，覆盖部署、反代、管理密钥与加密、Redis 多副本、观测与排障。完整字段见[网关配置参考](../../reference/config/gateway.md)，接口见[网关管理 API](../../reference/api/gateway.md)。

## 环境要求与部署方式 {#deployment-options}

- **认证与版本**：OpenViking 须为 `api_key` 或本地 dev（不支持 `trusted`）；独立形态要求 Server **0.4.16+**（密钥封存需 **0.5.7+**）；多副本 Redis 需 `openviking[expiry]`（镜像已预装），可选 `openviking[gateway-fast]`。

| 形态 | 适用场景 | 启动方式 | 默认地址 |
| --- | --- | --- | --- |
| **嵌入 Server** | 自建 Server，免额外进程 | `ov.conf` 设 `gateway.enabled: true` | `http://127.0.0.1:1933/context` |
| **独立运行** | 对接已有或云端 OpenViking | `openviking-gateway init` → `openviking-gateway` | `http://127.0.0.1:1935/context` |

## 嵌入部署 {#embedded-deployment}

### 在 OpenViking Server 中启用 {#enable-it-in-the-server}

默认关闭，任选一种开启（数据存 `<storage.workspace>/gateway`）：
1. **CLI 向导**：`openviking-server init` 开启同端口网关并重启。
2. **配置文件**：`ov.conf` 加 `{"gateway": {"enabled": true, "management_key": "<management-key>"}}` 并重启。
3. **Studio**：API Key 模式下 `root` 点 **上下文 API → 开启网关**（需单 worker 且 `ov.conf` 可写）。

API Key 模式下，向导和 Studio 会在没有[管理密钥](#gateway-management-key)时自动生成一把，仅展示一次。本地 dev 模式无需密钥。

### Docker Compose {#docker-compose}

在 `.env` 设 `OPENVIKING_GATEWAY_ENABLED=true` 和 `OPENVIKING_GATEWAY_MANAGEMENT_KEY`（按需加 `OPENVIKING_PUBLIC_BASE_URL`），执行 `docker compose up -d`（改 `.env` 须用 `up -d` 而非 `restart`）。

### 嵌入 Helm Chart {#embedded-helm}

`deploy/helm/openviking` 保持 `replicaCount: 1` 并启用（加密继承 `config.encryption`，详见 [Helm README](https://github.com/volcengine/OpenViking/blob/main/deploy/helm/README.md#openviking-context-api)）：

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

## 独立部署 {#standalone-deployment}

### 初始化、配置与启动检查 {#standalone-init}

运行 `openviking-gateway init` 写入 `~/.openviking/gateway.conf`（`OPENVIKING_GATEWAY_*` 环境变量可覆盖任意字段），再启动 `openviking-gateway`（支持 `--config`），随后登录 `/studio/` 手动添加上游：

```json
{
  "openviking_url": "https://ov.example.com",
  "host": "127.0.0.1",
  "port": 1935,
  "management_key": "<management-key>"
}
```

容器运行（`--no-healthcheck` 关闭 1933 探针，改探 `1935/health`）：

```bash
docker run -d --no-healthcheck -p 1935:1935 \
  -v "$PWD/gateway.conf:/etc/openviking/gateway.conf:ro" \
  -v gateway-data:/app/.openviking \
  ghcr.io/volcengine/openviking:'<gateway-image-tag>' openviking-gateway
```

启动检查：Redis `PING` 失败直接退出；拒绝 `trusted` 认证；绑定公网地址时会退避探测 OpenViking 至确认 `api_key` 模式才开端口（K8s 留足 `startupProbe`）。

### 独立 Helm Chart（`deploy/helm/openviking-gateway`） {#standalone-helm}

```bash
kubectl create secret generic gateway-credentials \
  --from-literal=management-key="$(openssl rand -base64 32)"
helm upgrade --install gateway ./deploy/helm/openviking-gateway \
  --set-string image.tag='<gateway-image-tag>' \
  --set-string existingSecret=gateway-credentials \
  --set-string config.openviking_url=https://ov.example.com
```

- **存储**：默认单副本 SQLite + PVC（扩容前须将 **kernel 与 management 均切 Redis**）。
- **Secret**：`existingSecret` 支持 `management-key`、`redis-password`、`root-key`；上游密钥在 `config` 写 `$VAR` 经 `extraEnv` 注入。
- **网络**：Service 80 → 1935（不自动建 Ingress），可选 `networkPolicy.enabled`。

## 路由、反向代理与对外地址 {#reverse-proxy}

将整站转发至 Server（1933）或独立网关（1935），无需路径分流，并配置 **`public_url`**（不含 `/context`）。按路径分流的反代须转发 `/context`，上传和下载链接固定使用该前缀：

```caddyfile
ov.example.com {
    reverse_proxy 127.0.0.1:1933 {
        flush_interval -1
    }
}
```

反代必须满足 4 条（见[加密与公网访问](../../operate/security/encryption-and-proxy.md)）：**关闭响应缓冲**（流式 15 秒心跳）、**请求体 ≥ 256 MiB**、**读取超时 ≥ 600 秒**、**对 `/context/uploads` 和 `/context/downloads` 剥离日志查询串**。

## 密钥、管理密钥与加密 {#keys-and-encryption}

### 网关管理密钥 {#gateway-management-key}

修改上游与上下文配置（含导入 OpenViking 模型配置）须在 `X-OpenViking-Gateway-Management-Key` 中携带这把部署级密钥，`root` 和管理员也不例外。**未设管理密钥时，上游与上下文配置对所有人只读**。唯一例外是本地 dev 模式的 OpenViking 服务，无需密钥。

- **设置方式**：通过 `init`、`management_key`、`OPENVIKING_GATEWAY_MANAGEMENT_KEY` 或 Helm Secret 设置，至少 32 字符（如 `openssl rand -base64 32`），重启生效。轮换不影响已签发密钥。
- **无需密钥**：模型请求、签发密钥、查看日志，以及 `management_api: false` 的部署。

### 加密 {#encryption}

复用 OpenViking 加密引擎保护存储中的凭据与对话状态：嵌入形态继承 `ov.conf` 的 `encryption`；独立形态在 `gateway.conf` 配置相同结构。

- 多副本须在所有 Pod 只读挂载**同一份** `root-key`（`local` 生成十六进制文本 `openssl rand -hex 32`；`volcengine_kms` 先本地生成密文文件再入 Secret；Vault 无需挂载）。
- 开启平滑兼容历史明文；**关闭加密或丢失根密钥会导致既有密文不可读**。

## 扩展：SQLite 与 Redis 多副本 {#scaling}

SQLite 仅限单机单部署；K8s 建议保持 `workers: 1` 扩 Pod 副本。

### Redis 多副本配置与内存策略 {#redis-multi-replica}

独立多副本必须将 `storage.kernel` 与 `storage.management` **均设为 `redis`** 并共用 `key_prefix` 与只读根密钥：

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

- **高可用与过载**：支持 `standalone`/`cluster`（TLS 用 `rediss://`）；Redis 异常返 `503 store_unavailable`（`Retry-After: 1`、`X-OpenViking-Upstream-Attempted: 0`）；配 `max_inflight_requests` 防过载（`503 gateway_overloaded`）；`terminationGracePeriodSeconds` 设 `15 + 最长流 + 30`（默认 660 秒）；配置变更 2 秒内跨副本同步。
- **专用 Redis 策略**（勿与 `expiry_redis_host` 共用）：设 `maxmemory-policy volatile-lru` 与 `appendonly yes`——**绝不能用 `allkeys-*`**（会驱逐无 TTL 的密钥与配置）。

### 无管理面模式与前置服务集成约定 {#host-integration-contract}

前置服务后按密钥隔离部署：`management_api: false`、`openviking_keys: true`、`tenancy: key`、`default_upstreams`、`request_log_sink: stdout`。

| 方向 | 关键请求/响应头 | 说明 |
| --- | --- | --- |
| **前置 → 网关** | `Authorization: Bearer`、`X-OpenViking-Upstream-URL`、`X-OpenViking-Upstream-Key`、`X-OpenViking-Request-Id`；开启 `trusted_host_headers: true` 时还有 `X-OpenViking-Resource-Id`、`X-OpenViking-Request-Source`、`X-OpenViking-Probe` | 转发上游前自动剥离全部 `X-OpenViking-*` |
| **网关 → 前置** | `X-OpenViking-Request-Id`、`X-OpenViking-Degraded`、`X-OpenViking-Error-Reason`、`X-OpenViking-Error-Origin`、`X-OpenViking-Upstream-Attempted`、`X-OpenViking-Upstream-Id`（作出响应的上游，百分号编码） | **仅** `Upstream-Attempted: 0` 可安全重试；无 `Error-Reason` 的非 2xx 来自服务商 |

开启 `trusted_host_headers: true` 后，`X-OpenViking-Resource-Id` 还用于隔离 OpenViking 熔断、工具列表与封存缓存，一个网关可服务多个 OpenViking；`X-OpenViking-Probe: true` 使请求成为普通模型调用，不添加也不保存任何内容。网关无法分辨这些请求头由谁设置：须用网络策略只放行前置服务，并由前置服务覆盖或删除客户端发来的同名请求头。

### 前置服务下发上游与配置 {#host-routing}

开启 `host_routing: true`（要求 `trusted_host_headers: true` 且 `management_api: false`）后，前置服务可随每个请求下发上游与配置字段，无需保存在网关：

| 请求头 | 值 |
| --- | --- |
| `X-OpenViking-Upstreams` | JSON 数组，最多 16 项、8,192 字节，每项为[上游字段](../../reference/config/gateway.md#upstream-settings)加唯一 `id`（`[A-Za-z0-9._:-]{1,128}`）与 `api_key`，`auth_mode` 仅限 `managed`。取代已保存的上游和默认上游，并忽略 `X-OpenViking-Upstream-URL` |
| `X-OpenViking-Profile` | JSON 对象，最多 2,048 字节，内容为[配置字段](../../reference/config/gateway.md#context-profile-settings)，替换请求所用配置的同名字段；允许时 `X-OpenViking-Context` 仍在其上生效 |

```text
X-OpenViking-Upstreams: [{"id":"svc-a.chat","protocol":"chat","base_url":"https://models.example.com/v1","api_key":"<provider-key>","models":["example-model"],"priority":1,"failover":true}]
X-OpenViking-Profile: {"max_tokens":3000,"client_overrides":false}
```

对话和已保存的 Responses 按 `id` 固定上游，同一上游须始终使用同一 `id`。请求头无效时返回 `400 host_upstreams_invalid` / `host_profile_invalid`，最多指出字段名。下发的密钥仅用于本次请求，绝不保存、记录或返回。使用前可调用[前置服务上游检查](../../reference/api/gateway.md#host-upstream-checks)测试上游。

> **警告**：网关直接采信这两个请求头，且 `/context/host/` 无需凭证。须用网络策略只放行前置服务；前置服务须删除客户端发来的这两个请求头，且不转发 `/context/host/` 及旧前缀的 `/gateway/host/`；地址由用户填写时须设置 `upstream_egress: public`。

### 上游地址限制 {#upstream-egress}

默认允许连接任意上游地址。`upstream_egress: public` 要求 HTTPS，并拒绝私有、回环、链路本地（含云元数据）与保留地址：保存上游、加载 `default_upstreams` 时检查，建立连接时再检查全部 DNS 解析结果（`upstream_address_blocked`）。可信服务商使用内网 DNS 时，将其完整域名加入 `upstream_egress_exempt_hosts`，如 `["ark.cn-beijing.volces.com"]`；列出的域名可解析到任意地址，因此只列 DNS 由你控制的域名。`openviking_url` 不受限制。

## 观测、日志轮转与状态行 {#monitoring}

通过 `request_log_sink` 选择元数据日志去向（不导出 Prometheus 指标）：
- **`store`（默认）**：供 Studio 概览与请求日志查询。
- **`stdout`**：每请求输出一行 JSON（无正文/凭据，不进 Studio）。
- **`file`**：异步写 `request_log_path`，默认每小时轮转、保留 168 份（`requests.jsonl.YYYY-MM-DD_HH`，**仅限单 worker**，K8s 路径含 `$HOSTNAME`）。

开启 `snapshot_interval_seconds: 60` 按周期输出状态行，建议告警：`store_unavailable`、`upstream_timeout`/`unreachable`、`openviking.state != ok`、`rejected_overload`、`records_dropped`、`capture.failed` 及**首次调用缓存命中率**骤降。

## 升级与迁移 {#upgrades}

- **顺序**：独立部署先升 OpenViking Server（≥ `0.4.16`）；启用 `prices`/`currency`/`failover` 前先升齐所有网关副本。
- **切换存储与止损**：SQLite 切 Redis 需重建上游、配置与 `ovgw_` 密钥；紧急止损可移除代理路由或缩容为 0。
- **旧版迁移**：从旧版 sidecar / 0.5 迁移先备份，执行 `openviking-server init` → **Update Context API** 清理废弃字段并切客户端至 `/context` 路径，首次启动保留旧加密密钥完成转换。

## 排障速查 {#troubleshooting}

优先看三处：Studio **概览 → OpenViking** 卡片、筛选**异常**的**请求日志**、Server/网关日志。调用方也可[在回复中取得诊断信息](connect-clients.md#response-diagnostics)。

### 启动失败与 Studio 设置卡片 {#startup-and-studio}

| 现象 / 日志 | 原因与处理 |
| --- | --- |
| `management_key must resolve to at least 32 characters` | 管理密钥不足 32 字符或 `$VAR` 未导出 |
| `Gateway data is encrypted` / `holds data encrypted by ... 0.5` | 恢复原加密配置与根密钥（0.5 迁移首次启动需带旧密钥） |
| `does not support trusted authentication` / 探测失败 | OpenViking 须为 `api_key` 模式且可达，或独立网关改绑 `127.0.0.1` |
| `host_routing requires trusted_host_headers: true and management_api: false` | 按要求设置这两项，或关闭 [`host_routing`](#host-routing) |
| Studio 提示**未开启网关（404）** / **密钥无效（401）** | 开 `gateway.enabled: true` 重启，或更新连接密钥 / `openviking_url` |
| 上游/配置只读（`management_key_required`） | 点**输入网关管理密钥**解锁 |
| 上游/配置只读（`management_key_not_configured`） | 设置[管理密钥](#gateway-management-key)并重启 |

### 签发密钥与客户端/上游错误 {#key-and-request-errors}

| 状态码 / 原因 | 处理 |
| --- | --- |
| `user_key_unreadable` / `root_key_not_allowed` | 手动粘贴非 `root` 用户密钥 |
| 401 `gateway_key_invalid` / `upstream_key_missing` | 重签或修正网关密钥；透传上游补 `X-OpenViking-Upstream-Key` |
| 403 `oauth_credential_unsupported` / `coding_plan_disabled` | 换 API Key（拒 Claude 订阅）或在 Studio 放行 Coding Plan |
| 403 `model_not_allowed` / `upstream_url_not_allowed` / 404 `no_matching_upstream` | 核对允许模型、协议、已启用上游与 `X-OpenViking-Upstream-URL` |
| 400 `peer_invalid` / `context_override_invalid` / 403 `context_override_not_allowed` | 核对请求头格式与配置 `client_overrides` 开关 |
| 400 `host_upstreams_invalid` / `host_profile_invalid` | 修正前置服务下发的请求头，见[前置服务下发上游与配置](#host-routing) |
| 403 `upstream_address_blocked` | 改用 HTTPS 公网地址，或豁免可信的内网 DNS 域名，见[上游地址限制](#upstream-egress) |
| 503 `secret_seal_failed` / 502 `secret_unseal_failed` | 见[密钥封存](overview.md#sealing-errors) |
| 413 `body_too_large` / 426 | 查 `max_body_bytes`（256 MiB）与反代上限；426 为 Codex 自动回退 HTTP 属正常 |
| 503 `gateway_overloaded` / `store_unavailable` | 达并发上限或 Redis 异常，按 `Retry-After` 重试 |
| 504 `upstream_timeout` / 502 `upstream_unreachable` | 在上游点**测试**或调大 `upstream_timeout_seconds` |

### OpenViking 异常、未补充记忆与对话未保存 {#memory-and-saving-issues}

| 现象 | 排查方向 |
| --- | --- |
| OpenViking 不可达 / 熔断（`openviking_circuit_open`） | 模型照常无记忆转发；调 `openviking_budget_seconds` 或恢复 OpenViking |
| 未补充记忆（`empty` / `disabled` / `budget` / `plugin_present`） | 新用户未提取属正常；查召回开关、预算（≥ 64 Token）或是否因原生插件自动退让 |
| 看不到会话或未提取记忆 | 查**保存**列原因码；以密钥所属用户看**会话**页；等待**空闲提交时间**（`openviking_auto_commit` 须服务端开 `memory.session_auto_commit.enabled`） |

### 缓存命中率、压缩、文件链接与降级标记 {#cache-compaction-and-degraded}

| 现象 | 排查方向 |
| --- | --- |
| 首次缓存命中率下降 | 查 `upstream_changed`、`ark_cache_parameters_changed`、系统提示词含动态时间戳或中转丢弃缓存字段 |
| 压缩失败（`compaction_failed`） | 在上游配真实**上下文窗口**；`summary_incomplete` 调大摘要上限，`still_over_threshold` 调小摘要上限，失败后冷却 60 秒 |
| 文件上传/下载失败 | 配可达 `public_url` 并反代 `/context/uploads`、`/context/downloads`（或改 `mcp_file_links: direct`） |
| 其他降级标记 | `memory_store_failure` 查存储、`unsafe_json` 原样透传、`hidden_tool_loop_failed` 查工具超时与上游日志 |

### Redis 不可用 {#redis-unavailable}

启动失败核对 `endpoints`、TLS、密码与 `openviking[expiry]`；运行时故障会在 `connect_timeout_ms + command_timeout_ms` 内对新鉴权返 `503 store_unavailable`（已鉴权请求降级为 `memory_store_failure`，`/health` 不因此失败）。

## 下一步 {#next-steps}

- [网关配置参考](../../reference/config/gateway.md) · [网关管理 API](../../reference/api/gateway.md) · [在 Studio 中管理网关](studio-management.md)
