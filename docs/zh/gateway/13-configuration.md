---
description: 查询 OpenViking 网关的配置字段、环境变量、上下文配置设置和上游设置。
---

# OpenViking 网关配置参考

本页供修改 `ov.conf`、`gateway.conf` 或环境变量的运维人员查阅，也方便把 Studio 中的名称对应到管理 API 的字段名。每张表都列出名称、默认值和可选值；设置的作用和什么时候需要改，见各节链接的功能页面。

## 配置放在哪里 {#configuration-reference}

嵌入网关和独立网关的字段大部分相同，区别在于写在哪个文件里、用什么命令生成。只有一种部署形态使用的字段，在[网关字段](#gateway-fields)的“适用于”一列中标出。

| | 嵌入 | 独立 |
| --- | --- | --- |
| 文件 | `ov.conf` 的 `gateway` 段 | `gateway.conf` 的根层，没有 `gateway` 外层 |
| 生成命令 | `openviking-server init` | `openviking-gateway init` |
| 读取哪个文件 | Server 自己的 `ov.conf` | `--config` 或 `OPENVIKING_GATEWAY_CONFIG_FILE` 指定的文件，且文件必须存在；两者都没设置时，读取 `~/.openviking/gateway.conf` 和 `/etc/openviking/gateway.conf` 中第一个存在的文件 |
| host、port 和 workers | 跟随 Server | 由 `host`、`port`、`workers` 字段设置 |

`OPENVIKING_CONFIG_FILE` 只用来选择 Server 的配置，不会让独立网关读取它指向的文件。

## 网关字段 {#gateway-fields}

| 字段 | 适用于 | 默认值 | 可选值 | 含义 |
| --- | --- | --- | --- | --- |
| `enabled` | 嵌入 | `false` | | 在 Server 中开启网关 |
| `openviking_url` | 独立 | —（必填） | HTTP(S) URL | OpenViking Server 的地址 |
| `host` | 独立 | `127.0.0.1` | | 监听地址 |
| `port` | 独立 | `1935` | 1–65,535 | 监听端口 |
| `workers` | 独立 | `1` | 1–64 | worker 进程数 |
| `log_path` | 独立 | 空 | 文件路径 | 应用日志使用统一 UTC 文本格式写入这个轮转文件（256 MiB，保留四个旧文件），替代 stderr 输出；需要 `workers: 1`。见[观测](../guides/22-gateway-operations.md#monitoring) |
| `keep_alive_seconds` | 独立 | `75` | 大于 0 | 两次请求之间保留空闲 HTTP 连接的秒数；应大于负载均衡器的后端空闲超时 |
| `public_url` | 两者 | 空 | HTTP(S) URL，不带 `/gateway` | 客户端访问的对外地址，`/gateway` 由网关自己加。为空时，嵌入网关沿用 Server 的对外地址；两者都没有时，接入指南使用请求来源地址，MCP 文件上传和下载也不可用（`mcp_file_links` 为 `direct` 时除外）。见[对外地址](../guides/22-gateway-operations.md#public-address) |
| `mcp_file_links` | 两者 | `proxy` | `proxy`、`direct` | MCP 上传和下载工具返回的链接如何交给客户端。`proxy` 改写为 `public_url` 加 `/gateway/uploads` 或 `/gateway/downloads`，需要设置 `public_url`。`direct` 原样透传 OpenViking 的链接，需要 Server 的 `OPENVIKING_PUBLIC_BASE_URL`（或 `server.public_base_url`）是客户端能访问的地址 |
| `storage_path` | 两者 | `~/.openviking/gateway` | | 本地存储目录 |
| `storage` | 两者 | 两个后端均为 `sqlite` | 见[存储后端](#storage) | 分别选择后端，共用 Redis 连接配置 |
| `encryption` | 独立 | 不设置（明文） | 字段同 `ov.conf` 的 `encryption` 段 | 加密本地保存的数据，见[加密](../guides/22-gateway-operations.md#encryption)；嵌入网关沿用 Server 的设置 |
| `management_api` | 两者 | `true` | `true`、`false` | 注册网关管理路由；关闭时也移除独立网关的 OpenViking 管理代理和 Studio，模型路由和 `/health` 继续可用 |
| `management_key` | 两者 | 空 | 至少 32 个字符 | 可选的[网关管理密钥](../guides/22-gateway-operations.md#gateway-management-key) |
| `openviking_keys` | 两者 | `false` | `true`、`false` | 允许客户端用用户的 OpenViking API 密钥代替网关密钥，使用账号的默认上下文配置和全部已启用的上游，见[直接使用 OpenViking API 密钥](09-gateway-keys.md#openviking-keys) |
| `tenancy` | 两者 | `account` | `account`、`key` | 按账号或按密钥隔离 OpenViking 密钥请求；`key` 要求 `management_api: false` |
| `default_upstreams` | 两者 | `{}` | 稳定 ID 到[上游设置](#upstream-settings)的对象映射 | 账号没有存储上游时供 OpenViking 密钥使用，见[部署默认上游](07-upstreams.md#deployment-default-upstreams) |
| `default_profile` | 两者 | 内置上下文配置默认值 | [上下文配置设置](#context-profile-settings) | 账号没有 ID 为 `default` 的配置时使用，也是嵌入式 dev 模式初始化写入的配置 |
| `min_server_version` | 两者 | `0.4.16` | 版本号 | 独立网关要求的 OpenViking Server 最低版本 |
| `session_ttl_seconds` | 两者 | `86400`（1 天） | 3600 及以上 | 对话闲置多少秒后过期；也决定缓存的 OpenViking 密钥及其用户记录的固定寿命。过期后再继续的对话会丢失什么，见[保留期限](11-security-and-data.md#retention) |
| `response_ttl_seconds` | 两者 | `2592000`（30 天） | 60 及以上 | Responses 响应与上游的对应关系保留多少秒 |
| `request_log_sink` | 两者 | `store` | `store`, `stdout`, `file` | 将请求记录写入存储，或以每条一行 JSON 写到 stdout 并立即刷新，或由后台线程把同样的行写入 `request_log_path`；见[观测](../guides/22-gateway-operations.md#monitoring)。`file` 输出需要单个 worker 进程：独立网关设 `workers: 1`，嵌入式网关需要服务端只有一个 worker |
| `request_log_path` | 两者 | 空 | 文件路径 | `file` 输出写入的文件；使用 `file` 时必填 |
| `request_log_rotation_interval_hours` | 两者 | `1` | 1 及以上 | `file` 输出每隔这么多小时轮转一次文件，与服务端的[用量日志](../guides/01-configuration.md#usage-reporter)相同；旧文件以开始时的 UTC 小时命名，如 `requests.jsonl.2026-01-31_13`。父目录不存在时自动创建 |
| `request_log_backup_count` | 两者 | `168` | 0 及以上 | `file` 输出保留的旧文件数；`0` 表示全部保留 |
| `request_log_limit` | 两者 | `10000` | 1 及以上 | 概览读取的记录上限，也是 Redis 每个账号保留的请求日志条数；SQLite 写入不按此条数裁剪。每次读取概览都会扫描已加载记录。容量规划可先按 Redis 每 10,000 条约 10 MB 估计，实际大小取决于逐次调用元数据。不负责 stdout/file 日志的保留 |
| `snapshot_interval_seconds` | 两者 | `0` | 0 及以上 | 写一行本进程计数的[状态行](../guides/22-gateway-operations.md#status-line)的间隔秒数。`0` 表示不写 |
| `trusted_host_headers` | 两者 | `false` | `true`, `false` | 把网关前置服务发来的 `X-OpenViking-Resource-Id` 和 `X-OpenViking-Request-Source` 记为 `resource_id` 和 `request_source`，并采纳 `X-OpenViking-Probe`；资源 ID 还用来区分 OpenViking 熔断、工具列表和封存密钥的缓存；见[宿主集成约定](../guides/22-gateway-operations.md#host-integration-contract)。只有客户端无法直接访问网关时才打开，见[来自宿主的请求头](11-security-and-data.md#headers-from-a-host) |
| `host_routing` | 两者 | `false` | `true`, `false` | 从网关前置服务发来的 `X-OpenViking-Upstreams` 和 `X-OpenViking-Profile` 请求头取得每个请求的上游和上下文配置字段，并提供 `/gateway/host/upstreams/test` 和 `/gateway/host/upstreams/models`。要求 `trusted_host_headers: true` 和 `management_api: false`。见[宿主下发的上游和配置](../guides/22-gateway-operations.md#host-routing)和[对应的安全要求](11-security-and-data.md#host-routing) |
| `log_retention_days` | 两者 | `30` | 1 及以上 | 存储中的请求日志保留天数；stdout 和文件的保留期限由日志采集系统管理 |
| `max_body_bytes` | 两者 | `268435456`（256 MiB） | 1,024 及以上 | 请求和上传的大小上限，单位为字节 |
| `upstream_timeout_seconds` | 两者 | `600` | 大于 0 | 网关等待服务商的秒数：等回复开始（建立连接、发送请求、收到响应头），以及之后等回复的每一部分。持续有数据的回复不会被切断，无论持续多久。等待超时时，客户端收到 504 `upstream_timeout`；已经开始的流以一条错误事件结束 |
| `upstream_egress` | 两者 | `any` | `any`、`public` | `public` 要求使用 HTTPS。保存上游和加载默认上游时检查 IP 字面量，建立连接时检查 URL 和 DNS 解析结果。被拦截的模型请求返回 403 `upstream_address_blocked`。见[上游地址](11-security-and-data.md#upstream-egress) |
| `upstream_egress_exempt_hosts` | 两者 | `[]` | ASCII DNS 主机名数组，逐项精确匹配 | 在 `public` 模式下，这些主机名可以解析到非公网地址。匹配时忽略大小写和末尾的一个点，仅对列出的主机生效。IP 字面量、通配符、URL 和端口均无效。列出的主机名在所有端口上豁免，DNS 解析出的任何地址（包括回环和链路本地地址）都放行，因此只列出 DNS 由你控制的主机名。仍须使用 HTTPS 并校验证书。 |
| `prepare_timeout_seconds` | 两者 | `0` | 0 及以上 | 网关为请求补充记忆（查找会话、召回、画像、工具）最多花费的秒数，超过后不带记忆转发请求，并标记 `prepare_timeout`。压缩摘要请求的时间不计入。`0` 表示不限制 |
| `summary_timeout_seconds` | 两者 | `0` | 0 及以上 | 一次压缩摘要请求的总秒数，见[摘要怎么生成](05-long-conversations.md#how-the-summary-is-written)。`0` 表示使用 `upstream_timeout_seconds` |
| `openviking_budget_seconds` | 两者 | `0` | 0 及以上 | 每个请求一个从到达时开始计算的截止时间，覆盖密钥检查、召回、用户画像和工具列表；见[OpenViking 异常](12-troubleshooting.md#openviking-is-degraded)。`0` 表示各调用沿用自己的超时 |
| `openviking_breaker_failures` | 两者 | `0` | 0 及以上 | 某个账号（带可信 `X-OpenViking-Resource-Id` 时为某个资源）的 OpenViking 调用连续这么多次没有应答后，它的请求在 `openviking_breaker_seconds` 内跳过 OpenViking，之后由一次试探调用决定是否恢复。`0` 表示关闭 |
| `openviking_breaker_seconds` | 两者 | `30` | 大于 0 | 一个账号的 OpenViking 调用被跳过多久后进行试探调用 |
| `health_interval_seconds` | 两者 | `60` | 1 及以上 | 检查 OpenViking 状态的间隔秒数 |
| `openviking_auto_commit` | 两者 | `false` | `true`、`false` | 保存的对话不由网关提交，改由 OpenViking 的会话自动提交按上下文配置的[保存对话](#profile-saving)设置提交。空闲提交需要 OpenViking Server 开启 `memory.session_auto_commit.enabled`；`false` 时由网关提交，任何 Server 都适用。开启时，直接使用的 OpenViking 密钥的记录里不存密钥。见[保存对话](08-context-profiles.md#save-conversations) |
| `max_inflight_requests` | 两者 | `0` | 0 及以上 | 一个进程同时处理的模型请求数上限，超出的请求得到 HTTP 503 `gateway_overloaded`。`0` 表示不限制，见[扩展](../guides/22-gateway-operations.md#scaling) |
| `client_rules` | 两者 | `{}`（只用内置规则） | 见[客户端规则](#client-rules) | 在网关内置的辅助请求和客户端插入消息识别规则上增删条目 |

例如，独立网关的 `gateway.conf` 可以在尚未配置任何账号时路由 OpenViking 密钥：

```json
{
  "openviking_url": "http://openviking:1933",
  "openviking_keys": true,
  "default_upstreams": {
    "ark-chat": {
      "name": "Ark Chat",
      "protocol": "chat",
      "base_url": "https://ark.cn-beijing.volces.com/api/v3",
      "api_key": "$ARK_API_KEY",
      "models": ["your-model-id"]
    }
  },
  "default_profile": {"max_tokens": 2400}
}
```

## 存储后端 {#storage}

默认使用本地 SQLite，无需外部服务。`storage.kernel` 和 `storage.management` 分别选择 `sqlite` 或 `redis`；Redis 后端共用一个客户端及 `storage.redis` 连接配置。使用 Redis 时安装 `pip install "openviking[expiry]"`，官方镜像已经包含依赖。网关 CI 覆盖 Redis 单机和 Cluster；Sentinel 配置可以通过校验，但不在网关 CI 覆盖范围内。

```json
{
  "storage": {
    "kernel": "redis",
    "management": "redis",
    "key_prefix": "ovgw:",
    "redis": {
      "mode": "standalone",
      "endpoints": ["rediss://redis.example.com:6379"],
      "username": "gateway",
      "password_env": "OPENVIKING_GATEWAY_REDIS_PASSWORD",
      "pool_size": 32,
      "command_timeout_ms": 5000
    }
  },
  "session_ttl_seconds": 604800
}
```

`OPENVIKING_GATEWAY_STORAGE` 接受相同 `storage` 对象的 JSON。密码通过指定的环境变量注入，例如来自 Kubernetes Secret。`key_prefix` 默认为 `ovgw:`，不能包含 `{`、`}`、`*`、`?`、`[`、`]` 或 `\`；所有键都以该前缀加 `v1:` 开头。不同部署使用不同前缀。

`storage.redis` 复用 OpenViking 的 `RedisCacheConfig`：`mode`、`endpoints`、`username`、`password_env`、旧式 `password`、`db`、`pool_size`、`connect_timeout_ms`、`command_timeout_ms`、`default_ttl_seconds`、`tls_insecure_skip_verify`，以及 Sentinel 字段 `master_name`、`sentinel_username`、`sentinel_password_env`、`sentinel_password`。共享命令超时默认值为 5000 毫秒，必须大于零；`default_ttl_seconds` 不控制网关保留期限。URL 只包含协议、主机和端口，凭据和数据库使用专门字段。Cluster 使用 `mode: "cluster"`、多个种子地址和 `db: 0`。TLS 由 `rediss://` 协议决定；私有 CA 通过证书卷和指向证书的 `SSL_CERT_FILE` 配置（Helm 使用 `extraVolumes`、`extraVolumeMounts`）。

为网关单独准备 Redis 实例，使用 `volatile-lru` 驱逐策略并启用 AOF；`redis.conf` 设置和监控项见 [Redis 内存策略](../guides/22-gateway-operations.md#redis-memory-policy)。

替换密码和前缀后，运行以下命令创建 ACL 用户。Cluster 必须在**每个节点**分别执行，因为 ACL 不在节点之间同步：

```bash
redis-cli ACL SETUSER gateway reset on '>replace-with-secret' '~ovgw:*' \
  +@read +@write +@scripting +@connection +@transaction +ping +time +scan +unlink
```

Cluster 还需授予 `'+cluster|slots' '+cluster|shards'`。Lua 脚本需要 `+time`；CI 会验证这些权限及前缀隔离。应用命令遇到连接错误不会自动重试，因为失败的写入可能已经到达 Redis。

## 环境变量 {#environment-variables}

每个网关字段都能用环境变量设置，变量名是 `OPENVIKING_GATEWAY_` 加上大写的字段名，两种部署形态都适用：

```bash
OPENVIKING_GATEWAY_PUBLIC_URL=https://ov.example.com
OPENVIKING_GATEWAY_MANAGEMENT_KEY='<management-key>'
```

- **环境变量优先于配置文件。** 非空的环境变量覆盖文件中的值，值为空等于没有设置。
- 以 `tcp://` 或 `udp://` 开头的值会被忽略。这样，Kubernetes 为名为 `openviking-gateway` 的 Service 自动注入的变量（例如 `OPENVIKING_GATEWAY_PORT=tcp://…`）不会覆盖文件。
- 文件中的值也可以写成 `"$VAR"`，从环境变量中取值。
- `encryption` 块只能写在文件里。
- `client_rules`、`storage`、`default_upstreams` 和 `default_profile` 用 JSON 传整段配置，例如 `OPENVIKING_GATEWAY_CLIENT_RULES='{"auxiliary_patterns":{"add":["You are the Acme title writer"]}}'` 或 `OPENVIKING_GATEWAY_DEFAULT_PROFILE='{"max_tokens":2400}'`。
- 环境变量 `OPENVIKING_GATEWAY_UPSTREAM_EGRESS_EXEMPT_HOSTS` 接受 JSON 数组，例如 `["ark.cn-beijing.volces.com"]`。
- 容器通常不需要配置文件，用环境变量设置需要的字段即可。

## 校验 {#validation}

| 对象 | 规则 |
| --- | --- |
| `openviking_url` 和 `public_url` | 必须是 HTTP(S)，不能含凭证、查询参数或 fragment |
| 上游的 `base_url` | 规则不同，见[接口](07-upstreams.md#endpoint) |
| `management_key` | 解析 `$VAR` 引用后至少 32 个字符；`$VAR` 没能解析时校验失败 |
| `tenancy` | `key` 要求 `management_api: false`；`openviking_keys` 关闭时此字段不生效 |
| `host_routing` | 要求 `trusted_host_headers: true` 和 `management_api: false` |
| `client_rules` | 新增的模式必须是合法的 Python 正则表达式；新增的标签名以英文字母开头，只能包含英文字母、数字、`_`、`.`、`:` 和 `-` |
| 未知字段 | 校验失败 |
| 已删除的字段 | 忽略，启动时打印警告：`encryption_key_env`、`session_ttl_days`（已由 `session_ttl_seconds` 取代）、`capture_concurrency`、`capture_delivery_records`、`request_log_max_bytes`（`file` 输出改为按时间轮转），以及 `ov.conf` 中[迁移](../guides/22-gateway-operations.md#migration)列出的 v0.5 字段 |

## 客户端规则 {#client-rules}

网关靠固定文本区分[辅助请求](10-overview-and-requests.md#request-types)、客户端代用户插入的消息和真正的用户消息，这些文本列在内置的 [`client-rules.json`](https://github.com/volcengine/OpenViking/blob/main/openviking_gateway/client-rules.json) 里。如果某个客户端的标题、摘要请求在请求日志里显示为**新消息**，或者真实消息被当成了辅助请求，可以在 `client_rules` 里增删条目：

```json
{
  "gateway": {
    "enabled": true,
    "client_rules": {
      "auxiliary_patterns": {
        "add": ["You are the Acme title writer"],
        "remove": ["Create a short.{0,40}title"]
      },
      "noise_tags": { "add": ["acme-context"] }
    }
  }
}
```

在 `gateway.conf` 里，`client_rules` 直接写在根层级，不需要外面的 `gateway`。

| 列表 | 条目 | 命中后的效果 |
| --- | --- | --- |
| `auxiliary_patterns` | 正则表达式，不区分大小写 | 分别与 Messages 的 `system` 字段、Responses 的 `instructions`、最后一条用户消息，以及客户端附在最后一条工具结果后面的文本匹配，命中的请求算作**辅助请求**。Chat Completions `messages` 和 Responses `input` 里的 system、developer 消息不参与匹配，这类客户端要匹配用户消息里的文本。 |
| `noise_patterns` | 正则表达式，区分大小写 | 网关读取对话时忽略这些文本：不参与请求分类和记忆检索，也不写入保存的消息和工具结果，但仍原样发给模型。删完为空的用户消息不算新用户消息，请求按同一轮的延续处理。 |
| `noise_tags` | 标签名 | `<tag …>…</tag>` 块（不区分大小写），处理方式同 `noise_patterns`。 |
| `plugin_tags` | 标签名 | 系统提示词或客户端消息中出现代码之外的完整 `<tag>…</tag>` 块，表示客户端里运行着 OpenViking 记忆插件。该对话此后网关只做转发：不加记忆、不提供 OpenViking 工具、不保存（见[两者同时使用时](../guides/15-gateway.md#when-both-are-in-use)）。只添加插件自己写入的标签。 |

- **`add` 追加到内置列表，`remove` 从内置列表中去掉条目。** `remove` 的条目要和 `client-rules.json` 里的写法完全一致。没有匹配到任何条目的 `remove`（例如升级后内置条目改了写法）会被忽略，启动时打印警告。内置列表不能整体替换，这样后续版本新增的条目仍然生效。
- **只匹配客户端自己写的文本。** 用客户端自己提示词里的整句，不要用短语。用户消息一旦命中，这一整轮都算辅助请求，不检索也不保存；如果模式还能命中主对话的系统提示词，对话里的每个请求都会这样。噪声模式要锚定整条消息（JSON 里写作 `"\\A…\\Z"`），避免从真实消息里删掉文字。
- **修改在启动时生效。** 改完后重启 Server 或独立网关。

## 上下文配置的设置 {#context-profile-settings}

在 Studio 中：**上下文配置** → 打开一份配置。下面几张表按编辑器的分区排列，先写 Studio 中的名称，再写管理 API 中的名称（管理 API 把上下文配置称为 `policies`）。**名称**（`name`，默认 `Default`）是配置的显示名称；各分区的作用见[上下文配置](08-context-profiles.md#context-profiles)。**允许客户端覆盖设置**（`client_overrides`，默认 `true`）允许客户端用 `X-OpenViking-Context` 请求头为新对话修改其余所有设置，见[允许客户端覆盖设置](08-context-profiles.md#client-overrides)。它下方的两个开关同样不能用该请求头修改，见[密钥封存](#profile-seal-secrets)。

### 密钥封存 {#profile-seal-secrets}

作用见[网关中的密钥封存](14-seal-secrets.md)。

| Studio 名称 | API 名称 | 默认值 | 取值范围 | 含义 |
| --- | --- | --- | --- | --- |
| 封存密钥 | `seal_secrets` | `false` | | 已登记的凭据和用户新输入的 token 只以引用形式发给模型，客户端工具拿到真值。需要 OpenViking Server 0.5.7 或更高版本。无法封存的请求会被拒绝。`X-OpenViking-Context` 无法修改。 |
| 同时登记工具输出中的密钥 | `enroll_tool_secrets` | `false` | | 工具结果和附带内容块中的新 token 也会登记。只在打开 `seal_secrets` 时生效。`X-OpenViking-Context` 无法修改。 |

### 召回记忆 {#profile-recall}

作用见[召回记忆](08-context-profiles.md#recall-memory)。

| Studio 名称 | API 名称 | 默认值 | 取值范围 | 含义 |
| --- | --- | --- | --- | --- |
| 召回记忆 | `recall` | `true` | | 为每条新的用户消息检索记忆。 |
| 会话开头提供用户画像 | `profile` | `true` | | 新对话开始时提供画像，独立于召回。 |
| 会话开头提供 soul.md | `soul` | `true` | | 新对话开始时提供用户的 `memories/soul.md`，并告诉模型遵循它，独立于召回。全文提供，不占开头内容预算。 |
| 开头内容预算 | `profile_max_tokens` | `4000` | 0–32,000 | 画像和目录的独立预算；0 表示省略。目录需要提供 OpenViking 的 `read` 工具（`openviking_read`）。 |
| 显示召回摘要 | `show_recall` | `false` | | 在回复开头说明 OpenViking 补充了什么，或召回失败的原因。模型看不到。 |
| 检索范围 | `context_types` | `memory`、`resource`、`skill` | 开启召回时至少一个（仅 Studio 校验） | 检索哪些内容：记忆、资源、技能。 |
| 单条消息预算 | `max_tokens` | `1600` | 64–32,000 | 一条消息最多补充的 token 数。 |
| 单个上下文窗口预算 | `session_max_tokens` | `30000` | 0 及以上 | 一个上下文窗口内最多补充的 token 数，每次压缩后重新计算；0 表示关闭召回。 |
| 相关度阈值 | `score_threshold` | `0.35` | 0–1 | 接受的最低相关度分数。 |
| 超时时间 | `recall_timeout` | `2`（秒） | 大于 0，最多 30 | 检索最多等多久，超时后消息不带记忆继续发送。 |
| 检索文本长度 | `query_max_chars` | `8000` | 3–32,000 | 取消息的多少个字符作为检索文本。 |
| Peer 范围 | `recall_peer_scope` | `all` | `all`、`actor` | `all`：当前请求的 Peer 优先，其他 Peer 的记忆仍可能被召回。`actor`：召回和 OpenViking 工具只能查到、读到用户自己的记忆和当前请求的 Peer 的记忆，见[只召回当前 Peer](03-connect-clients.md#peer-scope)。 |
| 按分类限量 | `quotas` | `{}`（关闭） | 键：`events`、`entities`、`preferences`、`experiences`、`resources`、`skills`；设置时至少一项大于 0（仅 Studio 校验） | 每个分类最多取的条数；只检索大于 0 的分类。 |

管理 API 保存 `context_types` 和 `quotas` 的键时不做校验。`quotas` 里出现未知的键时，OpenViking 会拒绝检索请求，导致每次召回都失败。

### 保存对话 {#profile-saving}

作用见[保存对话](08-context-profiles.md#save-conversations)。

| Studio 名称 | API 名称 | 默认值 | 取值范围 | 含义 |
| --- | --- | --- | --- | --- |
| 保存对话 | `capture` | `true` | | 把完成的轮次保存到 OpenViking。 |
| 空闲提交时间 | `idle_seconds` | `1800`（秒） | 1 及以上 | 最后一轮结束后多久没有新的一轮结束，就提交剩下的全部消息。开启 `openviking_auto_commit` 时由 OpenViking 计时：低于 300 的值按 300 处理，超过 604,800（7 天）的值按 604,800 处理，并且需要 Server 开启 `memory.session_auto_commit.enabled`。 |
| 提交阈值 | `commit_tokens` | `100000` | 1 及以上 | 一轮结束时待提交的 token 数达到这个值就提交一次。开启 `openviking_auto_commit` 时由 OpenViking 检查，超过 1,000,000 的值按 1,000,000 处理。 |
| 保留最近消息 | `keep_recent_messages` | `10` | 0–1,000 | 按提交阈值提交时，会话中保留的消息数。 |
| （仅 API） | `capture_memory_types` | `null`（Server 0.5.0 及以上继承用户策略） | 记忆类型名称，例如 `preferences`、`events`；`[]` 表示不提取 | OpenViking 从保存的对话中提取哪些记忆类型。显式列表设置会话策略。 |

管理 API 保存 `capture_memory_types` 时不检查名称。网关为对话创建 OpenViking 会话时，OpenViking 会拒绝它不认识或已停用的记忆类型：对话的内容都不会保存，每个结束一轮的请求都显示保存失败，原因为 `openviking_http_400`。修正后的配置只对之后开始的对话生效。`cases` 和 `trajectories` 只随 `experiences` 一起提取：列出 `experiences` 时会同时加入这两种，不列出时这两种会被去掉，因此只列这两种时不提取任何记忆。

### 长对话 {#profile-long-conversations}

作用见[网关中的长对话](05-long-conversations.md#long-conversations)。

| Studio 名称 | API 名称 | 默认值 | 取值范围 | 含义 |
| --- | --- | --- | --- | --- |
| 压缩 | `compaction` | `true` | | 接近上下文窗口时，用摘要替换对话较早的部分。 |
| 压缩时机 | `compaction_threshold` | `0.9` | 0.5–0.98 | 上下文窗口用到多大比例时压缩。 |
| 摘要长度上限 | `summary_max_tokens` | `8000` | 1,000–32,000 | 一份摘要最多多少 token。 |
| 默认上下文窗口 | `context_window` | 未设置（按 1,000,000 计算） | 1,024 及以上 | 上游没有列出该模型时使用的窗口，见[设置模型的上下文窗口](05-long-conversations.md#context-window)。 |
| Agent 自管上下文窗口 | `agent_windows` | `false` | | 实验性。让模型自己开启新的上下文窗口；需要 OpenViking 工具。 |
| 软提醒时机 | `window_soft_ratio` | `0.7` | 0.3–0.95，须低于 `window_hard_ratio` | 窗口用到这个比例时，提醒模型尽快开启新窗口。 |
| 硬提醒时机 | `window_hard_ratio` | `0.85` | 0.4–0.97 | 窗口用到这个比例时，要求模型立即开启新窗口。 |

### OpenViking 工具 {#profile-tools}

作用见[选择工具](04-openviking-tools.md#choose-tools)和[上限](04-openviking-tools.md#limits)。

| Studio 名称 | API 名称 | 默认值 | 取值范围 | 含义 |
| --- | --- | --- | --- | --- |
| OpenViking 工具 | `gateway_tools` | `true` | | 为 Chat Completions、完整历史的 Responses 和 Anthropic Messages 提供 OpenViking 工具。 |
| 工具（未勾选的项） | `disabled_tools` | `[]`（不排除） | OpenViking 工具原名，不带 `openviking_` | 新对话不提供这些工具，其余可用工具都提供，包括以后新增的。 |
| —（仅 API） | `tools_read_only` | `false` | | 只提供 OpenViking 标为只读的工具（`readOnlyHint` 为真且不带 `destructiveHint`）。 |
| 显示工具调用 | `show_tool_calls` | `true` | | 每次 OpenViking 工具调用都在回复里加一行提示。 |
| 每次请求的工具轮数 | `tool_max_rounds` | `null`（不限） | 1 及以上 | 工具调用达到这个轮数后，拒绝继续调用 OpenViking 工具。 |
| 单次调用超时 | `tool_timeout_seconds` | `30`（秒） | 大于 0，最多 120 | 超时的调用向模型返回错误。 |
| 结果大小上限 | `tool_result_bytes` | `65536`（字节） | 1,024–1,048,576 | 超出部分在交给模型前截掉。 |
| 总时长 | `tool_total_seconds` | `null`（不限） | 大于 0 | 超过这个秒数模型仍在调用工具时，请求失败。 |
| Token 预算 | `tool_total_tokens` | `null`（不限） | 1,024 及以上 | 工具调用和结果在一次请求中最多增加的估算 token 数，用完后拒绝继续调用 OpenViking 工具。 |

API 请求省略 `disabled_tools` 时使用空列表，`gateway_tools` 开启时提供全部可用工具。

## 上游设置 {#upstream-settings}

在 Studio 中：**上游** → 打开一个上游。下面几张表按编辑器的四个分区排列；各字段的作用见[上游](07-upstreams.md#upstreams)。

### 接口 {#upstream-endpoint}

| Studio 名称 | API 名称 | 默认值 | 可选值 | 含义 |
| --- | --- | --- | --- | --- |
| 名称 | `name` | —（必填） | | 显示名称。 |
| 服务商 | `vendor` | `generic` | `generic`、`anthropic`、`openai`、`deepseek`、`ark`（火山方舟）、`byteplus`（BytePlus 方舟） | Studio 只提供服务商支持的协议，API 接受任意组合。 |
| 协议 | `protocol` | —（必填） | `anthropic`（Anthropic Messages）、`chat`（Chat Completions）、`responses`（Responses） | 这个上游使用的 API。 |
| Base URL | `base_url` | —（必填） | HTTP(S) URL | 服务商地址；默认地址见[什么是上游](07-upstreams.md#upstreams)，拼接规则见[接口](07-upstreams.md#endpoint)。 |
| 拼接协议接口路径 | `append_endpoint_path` | `true` | | 拼接所选协议的接口路径；关闭时把 `base_url` 直接作为完整请求地址。 |

### 凭证 {#upstream-credentials}

| Studio 名称 | API 名称 | 默认值 | 可选值 | 含义 |
| --- | --- | --- | --- | --- |
| API Key 由谁提供 | `auth_mode` | `managed` | `managed`（由网关保管 API Key）、`passthrough`（每个客户端自带 API Key） | 见[凭证](07-upstreams.md#credentials)。 |
| 密钥发送方式 | `key_header` | `authorization` | `authorization`（Bearer）、`api-key`、`x-api-key` | `base_url` 含 `{api_key}` 时不生效。 |
| API Key | `api_key` | 空 | | 只写，见[凭证](07-upstreams.md#credentials)。 |
| 额外请求头 | `headers` | `{}` | 请求头名称 → 取值 | 只写，见[凭证](07-upstreams.md#credentials)。 |
| 这是 Coding Plan 或订阅密钥 | `coding_plan` | `false` | | 除非另外允许，否则拒绝发往这个上游的请求。 |
| 允许通过网关使用这个套餐 | `allow_coding_plan` | `false` | | 允许使用被标记为 Coding Plan 的密钥。 |

### 模型 {#upstream-models}

| Studio 名称 | API 名称 | 默认值 | 可选值 | 含义 |
| --- | --- | --- | --- | --- |
| 模型 | `models` | `[]` | 模型名 | 提供的模型名；留空表示接受任何名称。 |
| —（仅 API） | `accept_unlisted` | `false` | | 没有上游列出所请求的模型时，也接受列表里没有的模型；见[路由](07-upstreams.md#routing)。 |
| 模型别名 | `aliases` | `{}` | 客户端使用的名称 → 发给上游的模型 | |
| 上下文窗口 | `context_windows` | `{}` | 模型 → token 数，每项至少 1,024 | 各模型的上下文窗口，见[设置模型的上下文窗口](05-long-conversations.md#context-window)。 |

### 价格 {#upstream-prices}

上游 API 和 `default_upstreams` 都接受这些字段。模型名查找、鉴权排除规则和升级顺序见[价格](07-upstreams.md#prices)。

| Studio 名称 | API 字段 | 默认值 | 接受值 | 含义 |
| --- | --- | --- | --- | --- |
| 价格 | `prices` | `{}` | 非空模型名 → 价格对象 | 单位均为每百万 token，读取日志时使用当前价格估算。 |
| 币种 | `currency` | `""` | 自由标签，最多 16 个字符 | 例如 `USD`、`CNY`，不同标签不换算、不相加。 |

每个价格对象必须填写 `input`、`output`。`cache_read`、`cache_write` 可选，默认 `null`，表示使用 `input`。所有填写的数值必须有限且不小于零，未知字段会被拒绝。例如，上游对象可以包含：

```json
{
  "prices": {
    "example-model": {"input": 2, "output": 8, "cache_read": 0.2}
  },
  "currency": "USD"
}
```

### 路由 {#upstream-routing}

| Studio 名称 | API 名称 | 默认值 | 可选值 | 含义 |
| --- | --- | --- | --- | --- |
| 列表位置 | `priority` | `0` | 整数 | 数值越大，新对话越优先使用；相同时按上游 ID 升序排列。Studio 中通过移动上游列表中的行设置。 |
| 失败时改用下一个上游 | `failover` | `false` | `true`、`false` | 在客户端响应开始前遇到符合条件的故障时，允许离开这个上游；每次转移分别检查。触发条件、目标限制和滚动升级要求见[故障转移](07-upstreams.md#failover)。 |
| 启用 | `enabled` | `true` | | 停用的上游不接收请求。 |
| 允许 OpenViking 工具 | `allow_gateway_tools` | `true` | | 能否通过这个上游提供 OpenViking 工具。 |
| 补全推理内容回传 | `replay_reasoning` | `null`（跟随服务商） | `null`、`true`、`false` | 把客户端丢掉的推理内容补回之前的回复。`null` 时 `deepseek`、`ark` 和 `byteplus` 开启，其他服务商关闭；`true` 或 `false` 覆盖服务商默认值。Studio 中开关与服务商默认值一致时保存为 `null`。 |
| 最小可缓存长度 | `cache_min_tokens` | `1024` | 0 及以上 | 仅火山方舟和 BytePlus 方舟；影响缓存资格的报告。 |

## 下一步 {#next-steps}

- [独立部署](../guides/22-gateway-operations.md#standalone-deployment)：生成 `gateway.conf`，单独运行网关。
- [在 Server 中启用](../guides/22-gateway-operations.md#enable-it-in-the-server)：在 `ov.conf` 中开启嵌入网关。
- [上下文配置](08-context-profiles.md)和[上游](07-upstreams.md)：用 Studio 的说法解释上面这些设置的作用。
- [管理 API](../api/25-gateway.md)：网关密钥的字段、全部管理操作、权限规则和错误原因。
