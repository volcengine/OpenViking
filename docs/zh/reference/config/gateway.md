---
description: 查询 OpenViking 网关的配置字段、环境变量、存储后端、上下文配置项与上游设置。
---

# OpenViking 网关配置

本参考涵盖嵌入模式（`ov.conf` 中的 `gateway` 段）与独立模式（`gateway.conf`）的全部网关字段、环境变量覆盖规则、上下文配置字段与上游设置。概念说明和 Studio 操作见[网关概览](../../agents/gateway/overview.md)、[Studio 网关管理](../../agents/gateway/studio-management.md)与[网关运维](../../agents/gateway/operations.md)。

> **完整 JSON Schema**：独立网关见 [`gateway.conf.schema.json`](/schemas/gateway.conf.schema.json)（嵌入模式见 [`ov.conf.schema.json`](/schemas/ov.conf.schema.json) 的 `gateway` 段），均由 Pydantic 模型自动导出并受 CI 校验。请通过编辑器 `json.schemas` 关联，不要在 `gateway.conf` 内联写入 `"$schema"`。

## 配置文件与位置 {#configuration-reference}

嵌入网关与独立网关共用绝大部分字段，区别仅在文件位置和初始化命令。仅适用于单一形态的字段在[网关字段](#gateway-fields)的「适用于」列中标明。

| | 嵌入 | 独立 |
| --- | --- | --- |
| 文件 | `ov.conf` 的 `gateway` 段 | `gateway.conf` 根层，无 `gateway` 外层包裹 |
| 生成命令 | `openviking-server init` | `openviking-gateway init` |
| 读取哪个文件 | Server 自身的 `ov.conf` | `--config` 或 `OPENVIKING_GATEWAY_CONFIG_FILE`（须指向已存在文件）；未设置时依次读取 `~/.openviking/gateway.conf` 和 `/etc/openviking/gateway.conf` 中首个存在的文件 |
| host、port 和 workers | 跟随 Server | 由 `host`、`port`、`workers` 字段指定 |

`OPENVIKING_CONFIG_FILE` 仅用于选择 Server 的 `ov.conf`，不会影响独立网关。

## 网关字段 {#gateway-fields}

| 字段 | 适用于 | 默认值 | 可选值 | 含义 |
| --- | --- | --- | --- | --- |
| `enabled` | 嵌入 | `false` | `true`、`false` | 在 `openviking-server` 中开启网关 |
| `openviking_url` | 独立 | —（必填） | HTTP(S) URL | OpenViking Server 地址 |
| `host` | 独立 | `127.0.0.1` | IP / 主机名 | 监听地址 |
| `port` | 独立 | `1935` | `1`–`65535` | 监听端口 |
| `workers` | 独立 | `1` | `1`–`64` | worker 进程数 |
| `log_path` | 独立 | 空 | 文件路径 | 将应用日志以 UTC 文本格式写入轮转文件（256 MiB，保留 4 个旧文件）以替代 stderr；需 `workers: 1`，见[网关运维](../../agents/gateway/operations.md) |
| `keep_alive_seconds` | 独立 | `75` | `> 0` | 空闲 HTTP 连接保活秒数，应大于负载均衡器的后端空闲超时 |
| `public_url` | 两者 | 空 | 不带 `/gateway` 的 HTTP(S) URL | 客户端访问的对外地址（网关自动拼接 `/gateway`）。为空时嵌入网关沿用 `server.public_base_url`；均为空时接入指引取请求来源，MCP 文件链接需改用 `mcp_file_links: "direct"` |
| `mcp_file_links` | 两者 | `"proxy"` | `"proxy"`、`"direct"` | MCP 上传/下载链接返回方式。`"proxy"` 改写为 `public_url` + `/gateway/uploads` 或 `/gateway/downloads`（需配 `public_url`）；`"direct"` 原样透传 OpenViking 链接（需服务端 `OPENVIKING_PUBLIC_BASE_URL` 或 `server.public_base_url` 对客户端可达） |
| `storage_path` | 两者 | `~/.openviking/gateway` | 目录路径 | 本地 SQLite 存储目录 |
| `storage` | 两者 | 两个后端均为 `sqlite` | 见[存储后端](#storage) | 分别选择后端并共用 Redis 连接配置 |
| `encryption` | 独立 | 未设置（明文） | 同 `ov.conf` `encryption` 段 | 加密本地保存的数据；见[服务端配置](./server.md)与[网关运维](../../agents/gateway/operations.md)。嵌入网关沿用服务端配置 |
| `management_api` | 两者 | `true` | `true`、`false` | 注册网关管理路由；关闭时同步移除独立网关的 OpenViking 管理代理与 Studio，保留模型路由和 `/health` |
| `management_key` | 两者 | 空 | 至少 32 字符 | 可选网关管理密钥；见[网关运维](../../agents/gateway/operations.md) |
| `openviking_keys` | 两者 | `false` | `true`、`false` | 允许客户端直接使用 OpenViking 用户 API Key 访问网关，沿用账号默认上下文配置和全部已启用上游 |
| `tenancy` | 两者 | `"account"` | `"account"`、`"key"` | 按账号或按密钥隔离 OpenViking 密钥请求；`"key"` 要求 `management_api: false` |
| `default_upstreams` | 两者 | `{}` | 稳定 ID → [上游设置](#upstream-settings) | 账号尚未存储上游时供 OpenViking 密钥使用的默认上游 |
| `default_profile` | 两者 | 内置默认值 | [上下文配置项](#context-profile-settings) | 账号无 `default` 配置时使用；也是嵌入 `dev` 模式初始化写入的配置 |
| `min_server_version` | 两者 | `"0.4.16"` | 版本号 | 独立网关要求的最低 OpenViking Server 版本 |
| `session_ttl_seconds` | 两者 | `86400`（1 天） | `>= 3600` | 对话闲置过期秒数，亦决定 OpenViking 密钥记录与用户记录的有效期（密钥使用期间自动续期） |
| `response_ttl_seconds` | 两者 | `2592000`（30 天） | `>= 60` | Responses 响应 ID 与上游映射的保留秒数 |
| `request_log_sink` | 两者 | `"store"` | `"store"`、`"stdout"`、`"file"` | 请求日志写入存储、逐行刷新 JSON 到 stdout，或写入 `request_log_path` 轮转文件（`"file"` 要求单 worker） |
| `request_log_path` | 两者 | 空 | 文件路径 | `request_log_sink: "file"` 的目标文件（使用 `"file"` 时必填） |
| `request_log_rotation_interval_hours` | 两者 | `1` | `>= 1` | `"file"` 输出按小时轮转间隔（以起始 UTC 小时命名，如 `requests.jsonl.2026-01-31_13`） |
| `request_log_backup_count` | 两者 | `168` | `>= 0` | `"file"` 输出保留的历史文件数（`0` 全部保留） |
| `request_log_limit` | 两者 | `10000` | `>= 1` | 概览读取上限及 Redis 单账号保留条数（SQLite 不按条数裁剪；Redis 每 10,000 条基线估算约 10 MB） |
| `snapshot_interval_seconds` | 两者 | `0` | `>= 0` | 输出本进程计数状态行的间隔秒数（`0` 关闭） |
| `trusted_host_headers` | 两者 | `false` | `true`、`false` | 记录前置服务传入的 `X-OpenViking-Resource-Id` 与 `X-OpenViking-Request-Source`；仅在客户端无法直连网关时开启 |
| `log_retention_days` | 两者 | `30` | `>= 1` | 存储中请求日志保留天数（stdout/file 保留由日志采集器管理） |
| `max_body_bytes` | 两者 | `268435456`（256 MiB） | `>= 1024` | 请求体与上传大小字节上限 |
| `upstream_timeout_seconds` | 两者 | `600` | `> 0` | 等待上游首包及后续分块的秒数；超时返回 HTTP `504 upstream_timeout` 或流末错误事件 |
| `prepare_timeout_seconds` | 两者 | `0` | `>= 0` | 上下文准备（会话查询、召回、画像、工具）最长耗时，超时后不带记忆转发并标记 `prepare_timeout`（不计压缩摘要；`0` 不限） |
| `summary_timeout_seconds` | 两者 | `0` | `>= 0` | 单次压缩摘要调用总超时（`0` 沿用 `upstream_timeout_seconds`） |
| `openviking_budget_seconds` | 两者 | `0` | `>= 0` | 单请求内密钥检查、召回、画像和工具列表的共享截止时间（`0` 各调用用自身超时） |
| `openviking_breaker_failures` | 两者 | `0` | `>= 0` | 单账号 OpenViking 调用连续无应答达到此次数后熔断（`0` 关闭） |
| `openviking_breaker_seconds` | 两者 | `30` | `> 0` | 触发熔断后跳过 OpenViking 调用的冷却秒数，期满发一次试探调用 |
| `health_interval_seconds` | 两者 | `60` | `>= 1` | OpenViking 健康检查间隔秒数 |
| `openviking_auto_commit` | 两者 | `false` | `true`、`false` | 将保存对话的提交交给 OpenViking 会话自动提交（空闲提交需服务端开启 `memory.session_auto_commit.enabled: true`）。开启时，直接使用的 OpenViking 密钥记录不存密钥。见[保存对话](../../agents/gateway/studio-management.md#save-conversations) |
| `max_inflight_requests` | 两者 | `0` | `>= 0` | 单进程并发模型请求上限，超出返回 HTTP `503 gateway_overloaded`（`0` 不限） |
| `client_rules` | 两者 | `{}`（仅内置规则） | 见[客户端规则](#client-rules) | 在内置辅助请求、噪声文本与插件检测规则上增删条目 |

尚未配置账号前直接路由 OpenViking 密钥的独立 `gateway.conf` 示例：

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
  "default_profile": { "max_tokens": 2400 }
}
```

## 存储后端 {#storage}

默认使用本地 SQLite，无外部依赖。`storage.kernel` 与 `storage.management` 可分别选择 `"sqlite"` 或 `"redis"`；选用 Redis 时共用一个由 `storage.redis` 配置的客户端（非官方镜像环境需 `pip install "openviking[expiry]"`）。网关 CI 覆盖 Redis 单机与 Cluster；Sentinel 配置可通过校验但不在网关 CI 覆盖范围内。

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

- `OPENVIKING_GATEWAY_STORAGE` 接受同一 `storage` 对象的 JSON 字符串。
- `key_prefix` 默认 `"ovgw:"`，不可包含 `{`、`}`、`*`、`?`、`[`、`]`、`\`，所有键均以 `<key_prefix>v1:` 开头；不同部署请使用不同前缀。
- `storage.redis` 复用 OpenViking 的 `RedisCacheConfig` 字段（`mode`、`endpoints`、`username`、`password_env`、旧式 `password`、`db`、`pool_size`、`connect_timeout_ms`、`command_timeout_ms`、`default_ttl_seconds`、`tls_insecure_skip_verify` 以及 Sentinel 字段 `master_name`、`sentinel_username`、`sentinel_password_env`、`sentinel_password`）。`command_timeout_ms` 默认 `5000`（`> 0`）；`default_ttl_seconds` 不控制网关数据保留期。
- Cluster 模式设 `mode: "cluster"`、多种子节点与 `db: 0`。TLS 使用 `rediss://`，私有 CA 通过 `SSL_CERT_FILE` 指定。
- 请为网关准备独立 Redis 实例，启用 `volatile-lru` 驱逐与 AOF；详见[网关运维](../../agents/gateway/operations.md)。

创建最小权限 Redis ACL 用户（Cluster 必须在**每个节点**分别执行，ACL 不自动同步）：

```bash
redis-cli ACL SETUSER gateway reset on '>replace-with-secret' '~ovgw:*' \
  +@read +@write +@scripting +@connection +@transaction +ping +time +scan +unlink
```

Cluster 模式另需授予 `'+cluster|slots' '+cluster|shards'`。Lua 脚本依赖 `+time`。应用命令遇连接错误不会自动重试，避免重复写入。

## 环境变量 {#environment-variables}

两种部署形态下，所有网关字段均可通过 `OPENVIKING_GATEWAY_<大写字段名>` 覆盖：

```bash
OPENVIKING_GATEWAY_OPENVIKING_URL=http://openviking:1933
OPENVIKING_GATEWAY_PUBLIC_URL=https://ov.example.com
OPENVIKING_GATEWAY_MANAGEMENT_KEY='<management-key>'
```

- **环境变量优先于配置文件。** 非空值覆盖文件，空值视作未设置。
- 以 `tcp://` 或 `udp://` 开头的值自动忽略，避免 Kubernetes Service 自动注入的变量（如 `OPENVIKING_GATEWAY_PORT=tcp://...`）误覆盖配置。
- 文件中的值亦可使用 `"$VAR"` 引用环境变量。
- `encryption` 块仅支持写在配置文件中。
- 对象类字段（`client_rules`、`storage`、`default_upstreams`、`default_profile`）传入整段 JSON（如 `OPENVIKING_GATEWAY_DEFAULT_PROFILE='{"max_tokens":2400}'`）。

## 校验规则 {#validation}

| 对象 | 规则 |
| --- | --- |
| `openviking_url`、`public_url` | 须为 HTTP(S)，不含凭据、查询参数与 fragment |
| 上游 `base_url` | 按[Studio 网关管理](../../agents/gateway/studio-management.md)中的上游端点规则校验 |
| `management_key` | 展开 `$VAR` 后不少于 32 个字符；无法解析的 `$VAR` 直接报错 |
| `tenancy` | `"key"` 要求 `management_api: false`；`openviking_keys` 关闭时不生效 |
| `client_rules` | 新增模式须为合法 Python 正则；新增标签以英文字母开头，仅含字母、数字、`_`、`.`、`:`、`-` |
| 未知字段 | 校验失败 |
| 已删除字段 | 忽略并输出启动警告：`encryption_key_env`、`session_ttl_days`、`capture_concurrency`、`capture_delivery_records`、`request_log_max_bytes` 及 `ov.conf` 中已移除的 v0.5 字段 |

## 客户端规则 {#client-rules}

网关依据内置 [`client-rules.json`](https://github.com/volcengine/OpenViking/blob/main/openviking_gateway/client-rules.json) 识别辅助请求、客户端插入的噪声文本与客户端记忆插件。可通过 `client_rules` 增删条目（`gateway.conf` 放根层，`ov.conf` 放 `gateway` 下）：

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

| 列表 | 条目格式 | 命中效果 |
| --- | --- | --- |
| `auxiliary_patterns` | 不区分大小写正则 | 匹配 Messages `system`、Responses `instructions`、最后一条用户消息及工具结果后附加文本；命中后归类为**辅助请求**（不检查 Chat Completions `messages` / Responses `input` 内的 system 消息） |
| `noise_patterns` | 区分大小写正则 | 分类、召回和保存时忽略，仍原样发给模型；剔除后为空的用户消息视为本轮延续 |
| `noise_tags` | 标签名 | 不区分大小写的 `<tag ...>...</tag>` 块，处理同 `noise_patterns` |
| `plugin_tags` | 标签名 | 代码块之外出现完整 `<tag>...</tag>` 时识别为客户端 OpenViking 记忆插件，该对话此后仅透传转发 |

`add` 追加到内置列表，`remove` 按精确原文删除（未匹配项警告并忽略）。噪声正则建议锚定整条消息（JSON 写作 `"\\A...\\Z"`）以免误裁正文。修改需重启生效。

## 上下文配置项 {#context-profile-settings}

在 Studio 中：**上下文配置** → 打开配置（管理 API 中称为 `policies`）。**名称**（`name`，默认 `"Default"`）为显示名；**允许客户端覆盖设置**（`client_overrides`，默认 `true`）允许客户端通过 `X-OpenViking-Context` 请求头为新对话覆盖其余设置，但[密钥封存](#profile-seal-secrets)除外。

### 密钥封存 {#profile-seal-secrets}

详见[网关概览](../../agents/gateway/overview.md)。

| Studio 名称 | API 名称 | 默认值 | 含义 |
| --- | --- | --- | --- |
| 封存密钥 | `seal_secrets` | `false` | 已登记凭据及用户新输入的 token 仅以引用发给模型，客户端工具获得真值（需 Server `0.5.7+`；无法封存的请求会被拒绝；不可通过 `X-OpenViking-Context` 修改） |
| 同时登记工具输出中的密钥 | `enroll_tool_secrets` | `false` | 同时登记工具结果与附件块中出现的新 token（需启用 `seal_secrets`；不可通过 `X-OpenViking-Context` 修改） |

### 召回记忆 {#profile-recall}

| Studio 名称 | API 名称 | 默认值 | 取值范围 | 含义 |
| --- | --- | --- | --- | --- |
| 召回记忆 | `recall` | `true` | boolean | 为每条新用户消息检索记忆 |
| 会话开头提供用户画像 | `profile` | `true` | boolean | 新对话开始时注入用户画像（独立于 `recall`） |
| 会话开头提供 soul.md | `soul` | `true` | boolean | 新对话开始时全文注入 `memories/soul.md`，不占 `profile_max_tokens`（独立于 `recall`） |
| 开头内容预算 | `profile_max_tokens` | `4000` | `0`–`32000` | 画像和目录的独立预算（`0` 省略；目录需提供 `openviking_read` 工具） |
| 显示召回摘要 | `show_recall` | `false` | boolean | 在回复开头展示对用户可见的召回摘要（模型不可见） |
| 检索范围 | `context_types` | `["memory", "resource", "skill"]` | 开启召回时至少一项（Studio 校验） | 参与检索的上下文类型 |
| 单条消息预算 | `max_tokens` | `1600` | `64`–`32000` | 单条消息最多补充的 token 数 |
| 单个上下文窗口预算 | `session_max_tokens` | `30000` | `>= 0` | 单窗口最多补充的 token 数（压缩后重置；`0` 关闭召回） |
| 相关度阈值 | `score_threshold` | `0.35` | `0`–`1` | 接受的最低相关度分数 |
| 超时时间 | `recall_timeout` | `2`（秒） | `(0, 30]` | 召回最长等待时间，超时后不带记忆继续发送 |
| 检索文本长度 | `query_max_chars` | `8000` | `3`–`32000` | 截取多少字符作为检索查询 |
| Peer 范围 | `recall_peer_scope` | `"all"` | `"all"`、`"actor"` | `"all"` 优先当前 Peer 且可召回其他 Peer；`"actor"` 仅限用户级记忆与当前请求 Peer |
| 分类配额 | `quotas` | `{}`（关闭） | 键：`events`、`entities`、`preferences`、`experiences`、`resources`、`skills` | 各分类最多命中条数（仅检索大于 `0` 的分类；出现未知键会导致 OpenViking 拒绝所有召回） |

### 保存对话 {#profile-saving}

开启 `openviking_auto_commit: true` 时，网关会在首次写入会话（以及配置变更后首次写入）时将这些阈值作为会话的 `auto_commit_policy` 下发给 OpenViking。

| Studio 名称 | API 名称 | 默认值 | 取值范围 | 含义 |
| --- | --- | --- | --- | --- |
| 保存对话 | `capture` | `true` | boolean | 将已完成轮次保存到 OpenViking |
| 空闲提交时间 | `idle_seconds` | `1800`（秒） | `>= 1`（开启 `openviking_auto_commit` 时限制在 `300`–`604800`） | 最后一轮结束后的空闲提交时长（开启 `openviking_auto_commit` 时需服务端启用 `memory.session_auto_commit.enabled: true`） |
| 提交阈值 | `commit_tokens` | `100000` | `>= 1`（开启 `openviking_auto_commit` 时上限 `1000000`） | 达到该待提交 token 数时立即提交 |
| 保留最近消息 | `keep_recent_messages` | `10` | `0`–`1000` | 按 token 阈值提交时保留的最近消息数 |
| （仅 API） | `capture_memory_types` | `null`（`0.5.0+` 继承用户策略） | 记忆类型名数组，`[]` 不提取 | 从保存对话中提取的记忆类型（`cases` 和 `trajectories` 须随 `experiences` 一同列出；未知或停用类型会导致新对话报错 `openviking_http_400`） |

### 长对话 {#profile-long-conversations}

| Studio 名称 | API 名称 | 默认值 | 取值范围 | 含义 |
| --- | --- | --- | --- | --- |
| 压缩 | `compaction` | `true` | boolean | 接近上下文窗口上限时用摘要替换较早对话 |
| 压缩时机 | `compaction_threshold` | `0.9` | `0.5`–`0.98` | 触发压缩的窗口使用比例 |
| 摘要长度上限 | `summary_max_tokens` | `8000` | `1000`–`32000` | 单份压缩摘要的最大 token 数 |
| 默认上下文窗口 | `context_window` | 未设置（默认按 `1000000` 计） | `>= 1024` | 上游未声明模型窗口时的回退值 |
| Agent 自管上下文窗口 | `agent_windows` | `false` | boolean | 实验性；允许模型通过 OpenViking 工具自主开启新窗口 |
| 软提醒时机 | `window_soft_ratio` | `0.7` | `0.3`–`0.95`（须小于 `window_hard_ratio`） | 提醒模型尽快开新窗口的比例 |
| 硬提醒时机 | `window_hard_ratio` | `0.85` | `0.4`–`0.97` | 要求模型立即开新窗口的比例 |

### OpenViking 工具 {#profile-tools}

| Studio 名称 | API 名称 | 默认值 | 取值范围 | 含义 |
| --- | --- | --- | --- | --- |
| OpenViking 工具 | `gateway_tools` | `true` | boolean | 为 Chat Completions、完整历史 Responses 和 Anthropic Messages 提供 OpenViking 工具 |
| 工具（未勾选） | `disabled_tools` | `[]` | 不含 `openviking_` 前缀的工具名 | 新对话禁用的工具列表 |
| 显示工具调用 | `show_tool_calls` | `true` | boolean | 每次 OpenViking 工具调用附加一行提示 |
| 每次请求工具轮数 | `tool_max_rounds` | `null`（不限） | `>= 1` | 单次请求允许的最大工具调用轮数 |
| 单次调用超时 | `tool_timeout_seconds` | `30`（秒） | `(0, 120]` | 单次工具超时，超时向模型返回错误 |
| 结果大小上限 | `tool_result_bytes` | `65536` | `1024`–`1048576` | 交给模型前的工具结果字节截断上限 |
| 总时长 | `tool_total_seconds` | `null`（不限） | `> 0` | 单次请求累计工具调用时长上限 |
| Token 预算 | `tool_total_tokens` | `null`（不限） | `>= 1024` | 单次请求工具调用与结果的估算 token 预算 |

## 上游设置 {#upstream-settings}

在 Studio 中：**上游** → 打开上游。使用说明见[Studio 网关管理](../../agents/gateway/studio-management.md)。

### 接口 {#upstream-endpoint}

| Studio 名称 | API 名称 | 默认值 | 可选值 | 含义 |
| --- | --- | --- | --- | --- |
| 名称 | `name` | —（必填） | string | 显示名称 |
| 服务商 | `vendor` | `"generic"` | `ark`、`byteplus`、`openai`、`anthropic`、`deepseek`、`generic` | 服务商标识 |
| 协议 | `protocol` | —（必填） | `anthropic`、`chat`、`responses` | 上游接口协议 |
| Base URL | `base_url` | —（必填） | HTTP(S) URL | 服务商端点地址 |
| 拼接协议接口路径 | `append_endpoint_path` | `true` | boolean | 自动拼接协议路径；关闭时直接请求 `base_url` |

### 凭据 {#upstream-credentials}

| Studio 名称 | API 名称 | 默认值 | 可选值 | 含义 |
| --- | --- | --- | --- | --- |
| API Key 提供方 | `auth_mode` | `"managed"` | `"managed"`、`"passthrough"` | 由网关托管密钥或透传客户端密钥 |
| 密钥发送方式 | `key_header` | `"authorization"` | `"authorization"`、`"api-key"`、`"x-api-key"` | `base_url` 含 `{api_key}` 时忽略 |
| API Key | `api_key` | 空 | string | 只写密钥 |
| 额外请求头 | `headers` | `{}` | 请求头名 → 值 | 只写附加请求头 |
| Coding Plan / 订阅密钥 | `coding_plan` | `false` | boolean | 标记为订阅套餐密钥，默认拒绝转发 |
| 允许通过网关使用该套餐 | `allow_coding_plan` | `false` | boolean | 允许路由被标记为 Coding Plan 的密钥 |

### 模型 {#upstream-models}

| Studio 名称 | API 名称 | 默认值 | 可选值 | 含义 |
| --- | --- | --- | --- | --- |
| 模型 | `models` | `[]` | string[] | 提供的模型名列表（留空表示接受任意名称） |
| 模型别名 | `aliases` | `{}` | 客户端模型名 → 上游模型名 | 模型名称映射 |
| 上下文窗口 | `context_windows` | `{}` | 模型名 → token 数（`>= 1024`） | 各模型上下文窗口大小 |

### 价格 {#upstream-prices}

上游 API 和 `default_upstreams` 均支持。单价均为每百万 token（有限且 `>= 0`）。每个价格对象必填 `input` 与 `output`，可选 `cache_read`、`cache_write` 默认 `null`（沿用 `input`），未知字段会被拒绝。

| Studio 名称 | API 名称 | 默认值 | 可选值 | 含义 |
| --- | --- | --- | --- | --- |
| 价格 | `prices` | `{}` | 非空模型名 → 价格对象 | 读日志时用于估算费用的单价表 |
| 币种 | `currency` | `""` | 自由标签，最多 16 字符 | 例如 `USD`、`CNY`，不同币种不换算不合并 |

```json
{
  "prices": {
    "example-model": { "input": 2, "output": 8, "cache_read": 0.2 }
  },
  "currency": "USD"
}
```

### 路由 {#upstream-routing}

| Studio 名称 | API 名称 | 默认值 | 可选值 | 含义 |
| --- | --- | --- | --- | --- |
| 列表位置 | `priority` | `0` | integer | 数值越大新对话越优先（相同时按上游 ID 升序） |
| 失败时切换下一上游 | `failover` | `false` | boolean | 客户端开始接收响应前遇可重试故障时，自动切换到下一上游 |
| 启用 | `enabled` | `true` | boolean | 停用后不接收流量 |
| 允许 OpenViking 工具 | `allow_gateway_tools` | `true` | boolean | 是否允许经此上游提供 OpenViking 工具 |
| 补全推理内容回传 | `replay_reasoning` | `null`（跟随服务商） | `null`、`true`、`false` | `null` 时对 `ark`、`byteplus`、`deepseek` 开启，其余关闭 |
| 最小可缓存长度 | `cache_min_tokens` | `1024` | `>= 0` | 火山方舟与 BytePlus ModelArk 触发缓存的最小 token 数 |

## 相关文档 {#next-steps}

- [网关运维](../../agents/gateway/operations.md)：独立部署、嵌入启用、Redis 内存策略与监控。
- [Studio 网关管理](../../agents/gateway/studio-management.md)：在 Studio 中配置上游、上下文配置与网关密钥。
- [客户端接入](../../agents/gateway/connect-clients.md)：客户端配置、OpenViking 工具与长对话管理。
- [网关管理 API](../api/gateway.md)：完整管理接口、权限规则与错误码。
