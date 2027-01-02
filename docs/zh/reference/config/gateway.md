---
description: 查询 OpenViking 上下文 API 的配置字段、环境变量、存储后端、上下文配置项与上游设置。
---

# OpenViking 上下文 API 配置

本参考涵盖嵌入模式（`ov.conf` 中的 `gateway` 段）与独立模式（`gateway.conf`）的全部网关字段、环境变量覆盖规则、上下文配置字段与上游设置。概念说明和 Studio 操作见[网关概览](../../agents/gateway/overview.md)、[Studio 网关管理](../../agents/gateway/studio-management.md)与[网关运维](../../agents/gateway/operations.md)。

> **完整 JSON Schema**：独立网关见 [`gateway.conf.schema.json`](/schemas/gateway.conf.schema.json)（嵌入模式见 [`ov.conf.schema.json`](/schemas/ov.conf.schema.json) 的 `gateway` 段），均由 Pydantic 模型自动导出并受 CI 校验。请通过编辑器 `json.schemas` 关联，不要在 `gateway.conf` 内联写入 `"$schema"`。

## 配置文件与位置 {#configuration-reference}

嵌入网关与独立网关共用绝大部分字段，区别仅在文件位置和初始化命令（仅适用于单一形态的字段在下方[网关字段](#gateway-fields)中标注「仅嵌入」/「仅独立」）：

| | 嵌入 | 独立 |
| --- | --- | --- |
| 文件 | `ov.conf` 的 `gateway` 段 | `gateway.conf` 根层，无 `gateway` 外层包裹 |
| 生成命令 | `openviking-server init` | `openviking-gateway init` |
| 读取路径 | Server 自身的 `ov.conf` | `--config` 或 `OPENVIKING_GATEWAY_CONFIG_FILE`（须存在）；否则依次读取 `~/.openviking/gateway.conf`、`/etc/openviking/gateway.conf` |
| 监听与进程 | 跟随 Server | 由 `host`、`port`、`workers` 字段指定 |

`OPENVIKING_CONFIG_FILE` 仅用于选择 Server 的 `ov.conf`，不会影响独立网关。

## 网关字段 {#gateway-fields}

尚未配置账号前直接路由 OpenViking 密钥的独立 `gateway.conf` 示例：

```json
{
  "openviking_url": "http://openviking:1933",
  "management_key": "$GATEWAY_MANAGEMENT_KEY",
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

<table class="ov-grouped-table">
  <thead>
    <tr><th>分组</th><th>字段</th><th>默认值</th><th>说明</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-group" rowspan="8">监听与公网</td>
      <td class="ov-key"><code>enabled</code></td>
      <td class="ov-def"><code>false</code></td>
      <td>（仅嵌入）在 <code>openviking-server</code> 中开启网关</td>
    </tr>
    <tr>
      <td class="ov-key"><code>openviking_url</code></td>
      <td class="ov-def">必填</td>
      <td>（仅独立）OpenViking Server 的 HTTP(S) 地址</td>
    </tr>
    <tr>
      <td class="ov-key"><code>host</code> / <code>port</code></td>
      <td class="ov-def"><code>127.0.0.1:1935</code></td>
      <td>（仅独立）监听地址与端口（<code>1</code>–<code>65535</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>workers</code></td>
      <td class="ov-def"><code>1</code></td>
      <td>（仅独立）worker 进程数（<code>1</code>–<code>64</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>keep_alive_seconds</code></td>
      <td class="ov-def"><code>75</code></td>
      <td>（仅独立）空闲 HTTP 连接保活秒数（<code>&gt; 0</code>），应大于上游 LB 后端空闲超时</td>
    </tr>
    <tr>
      <td class="ov-key"><code>public_url</code></td>
      <td class="ov-def">空</td>
      <td>不带 <code>/context</code> 的对外地址（自动拼接）；为空时嵌入网关沿用 <code>server.public_base_url</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>mcp_file_links</code></td>
      <td class="ov-def"><code>"proxy"</code></td>
      <td><code>"proxy"</code> 改写到 <code>public_url/context/{uploads,downloads}</code>；<code>"direct"</code> 透传服务端链接</td>
    </tr>
    <tr>
      <td class="ov-key"><code>min_server_version</code></td>
      <td class="ov-def"><code>"0.4.16"</code></td>
      <td>独立网关要求的最低 OpenViking Server 版本</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="3">存储与加密</td>
      <td class="ov-key"><code>storage_path</code></td>
      <td class="ov-def"><code>~/.openviking/gateway</code></td>
      <td>本地 SQLite 存储目录</td>
    </tr>
    <tr>
      <td class="ov-key"><code>storage</code></td>
      <td class="ov-def">均为 <code>sqlite</code></td>
      <td>分别选择 <code>kernel</code> / <code>management</code> 后端并共用 Redis（见下文存储后端）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>encryption</code></td>
      <td class="ov-def">明文</td>
      <td>（仅独立）同 <code>ov.conf</code> <code>encryption</code> 段；嵌入网关沿用服务端配置</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="6">鉴权与默认路由</td>
      <td class="ov-key"><code>management_api</code></td>
      <td class="ov-def"><code>true</code></td>
      <td>注册网关管理路由；关闭时同步移除独立网关管理代理与 Studio，保留模型路由与 <code>/health</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>management_key</code></td>
      <td class="ov-def">空</td>
      <td>修改上游与上下文配置所需的密钥（不少于 32 字符），见<a href="../../agents/gateway/operations#gateway-management-key">网关管理密钥</a></td>
    </tr>
    <tr>
      <td class="ov-key"><code>openviking_keys</code></td>
      <td class="ov-def"><code>false</code></td>
      <td>允许直接使用 OpenViking 用户 API Key 访问网关（沿用账号默认配置与已启用上游）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>tenancy</code></td>
      <td class="ov-def"><code>"account"</code></td>
      <td><code>"account"</code> 或 <code>"key"</code>；<code>"key"</code> 要求 <code>management_api: false</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>default_upstreams</code></td>
      <td class="ov-def"><code>{}</code></td>
      <td>账号未配置上游时供 OpenViking 密钥使用的默认上游映射（稳定 ID → 上游设置）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>default_profile</code></td>
      <td class="ov-def">内置默认</td>
      <td>账号无 <code>default</code> 配置时的回退上下文配置（亦用于嵌入 <code>dev</code> 模式初始化）</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="4">会话与规则</td>
      <td class="ov-key"><code>session_ttl_seconds</code></td>
      <td class="ov-def"><code>86400</code>（1 天）</td>
      <td>对话、OpenViking 密钥与用户记录的闲置过期秒数（<code>&gt;= 3600</code>，使用期间自动续期）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>response_ttl_seconds</code></td>
      <td class="ov-def"><code>2592000</code>（30 天）</td>
      <td>Responses 响应 ID 与上游映射的保留秒数（<code>&gt;= 60</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>openviking_auto_commit</code></td>
      <td class="ov-def"><code>false</code></td>
      <td>将保存对话提交交给 OpenViking 自动提交（空闲提交需服务端开启 <code>memory.session_auto_commit.enabled</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>client_rules</code></td>
      <td class="ov-def"><code>{}</code></td>
      <td>增删内置辅助请求、噪声文本与插件检测规则（见下文客户端规则）</td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="10">日志与观测</td>
      <td class="ov-key"><code>log_path</code></td>
      <td class="ov-def">空</td>
      <td>（仅独立）应用日志写入轮转文件（256 MiB × 4，替代 stderr；须 <code>workers: 1</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>request_log_sink</code></td>
      <td class="ov-def"><code>"store"</code></td>
      <td><code>"store"</code>（存储）、<code>"stdout"</code>（JSONL）或 <code>"file"</code>（轮转文件，须单 worker）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>request_log_path</code></td>
      <td class="ov-def">空</td>
      <td><code>request_log_sink: "file"</code> 时必填的目标文件路径</td>
    </tr>
    <tr>
      <td class="ov-key"><code>request_log_rotation_interval_hours</code></td>
      <td class="ov-def"><code>1</code></td>
      <td><code>"file"</code> 输出按小时轮转间隔（<code>&gt;= 1</code>，按起始 UTC 小时命名）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>request_log_backup_count</code></td>
      <td class="ov-def"><code>168</code></td>
      <td><code>"file"</code> 输出保留历史文件数（<code>0</code> 全部保留）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>request_log_limit</code></td>
      <td class="ov-def"><code>10000</code></td>
      <td>概览读取上限及 Redis 单账号保留条数（SQLite 不按条数裁剪；Redis 每万条约 10 MB）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>log_retention_days</code></td>
      <td class="ov-def"><code>30</code></td>
      <td>存储中请求日志保留天数（<code>&gt;= 1</code>；stdout/file 由采集器管理）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>snapshot_interval_seconds</code> / <code>trusted_host_headers</code></td>
      <td class="ov-def"><code>0</code> / <code>false</code></td>
      <td>进程计数状态行输出间隔（<code>0</code> 关闭）；记录可信前置服务传入的 <code>X-OpenViking-{Resource-Id,Request-Source}</code>，按资源隔离状态，并采纳 <code>X-OpenViking-Probe</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>host_routing</code></td>
      <td class="ov-def"><code>false</code></td>
      <td>由可信前置服务随请求下发上游与配置字段，见<a href="../../agents/gateway/operations#host-routing">前置服务下发上游与配置</a></td>
    </tr>
    <tr>
      <td class="ov-key"><code>response_diagnostics</code></td>
      <td class="ov-def"><code>false</code></td>
      <td>允许调用方发送 <code>X-OpenViking-Diagnostics: 1</code>，在回复中取得诊断信息（含上游 ID、模型、工具参数与结果），见<a href="../../agents/gateway/connect-clients#response-diagnostics">在回复中返回诊断信息</a></td>
    </tr>
    <tr>
      <td class="ov-group" rowspan="11">超时、熔断与限流</td>
      <td class="ov-key"><code>max_body_bytes</code></td>
      <td class="ov-def"><code>268435456</code></td>
      <td>请求体与上传大小字节上限（256 MiB，<code>&gt;= 1024</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>max_inflight_requests</code></td>
      <td class="ov-def"><code>0</code>（不限）</td>
      <td>单进程并发模型请求上限，超出返回 HTTP <code>503 gateway_overloaded</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>upstream_timeout_seconds</code></td>
      <td class="ov-def"><code>600</code></td>
      <td>等待上游首包及后续分块秒数（<code>&gt; 0</code>），超时返回 <code>504 upstream_timeout</code> 或流错误</td>
    </tr>
    <tr>
      <td class="ov-key"><code>upstream_egress</code></td>
      <td class="ov-def"><code>"any"</code></td>
      <td><code>"public"</code> 将模型上游限制为 HTTPS 公网地址，见<a href="../../agents/gateway/operations#upstream-egress">上游地址限制</a></td>
    </tr>
    <tr>
      <td class="ov-key"><code>upstream_egress_exempt_hosts</code></td>
      <td class="ov-def"><code>[]</code></td>
      <td><code>"public"</code> 下允许解析到非公网地址的完整域名（不接受 IP、通配符、URL 或端口）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>prepare_timeout_seconds</code></td>
      <td class="ov-def"><code>0</code>（不限）</td>
      <td>上下文准备最长秒数，超时后不带记忆转发并标记 <code>prepare_timeout</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>summary_timeout_seconds</code></td>
      <td class="ov-def"><code>0</code></td>
      <td>单次压缩摘要调用总超时（<code>0</code> 沿用 <code>upstream_timeout_seconds</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>openviking_budget_seconds</code></td>
      <td class="ov-def"><code>0</code></td>
      <td>单请求内鉴权、召回、画像和工具列表共享截止秒数（<code>0</code> 用各自超时）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>openviking_breaker_failures</code></td>
      <td class="ov-def"><code>0</code>（关闭）</td>
      <td>单账号（或可信资源 ID）OpenViking 连续无应答达到此次数后熔断</td>
    </tr>
    <tr>
      <td class="ov-key"><code>openviking_breaker_seconds</code></td>
      <td class="ov-def"><code>30</code></td>
      <td>熔断后跳过 OpenViking 调用的冷却秒数（<code>&gt; 0</code>），期满发试探调用</td>
    </tr>
    <tr>
      <td class="ov-key"><code>health_interval_seconds</code></td>
      <td class="ov-def"><code>60</code></td>
      <td>OpenViking 健康检查间隔秒数（<code>&gt;= 1</code>）</td>
    </tr>
  </tbody>
</table>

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
- `storage.redis` 复用 OpenViking 的 `RedisCacheConfig` 字段（`mode`、`endpoints`、`username`、`password_env`、`db`、`pool_size`、`connect_timeout_ms`、`command_timeout_ms`、`tls_insecure_skip_verify` 与 Sentinel 字段）。`command_timeout_ms` 默认 `5000`（`> 0`）；`default_ttl_seconds` 不控制网关数据保留期。
- Cluster 模式设 `mode: "cluster"`、多种子节点与 `db: 0`。TLS 使用 `rediss://`，私有 CA 通过 `SSL_CERT_FILE` 指定。请为网关准备独立 Redis 实例，启用 `volatile-lru` 驱逐与 AOF；详见[网关运维](../../agents/gateway/operations.md)。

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
- 文件中的值亦可使用 `"$VAR"` 引用环境变量；`encryption` 块仅支持写在配置文件中。
- 对象类字段（`client_rules`、`storage`、`default_upstreams`、`default_profile`）传入整段 JSON（如 `OPENVIKING_GATEWAY_DEFAULT_PROFILE='{"max_tokens":2400}'`），`upstream_egress_exempt_hosts` 传入 JSON 数组。

## 校验规则 {#validation}

| 对象 | 规则 |
| --- | --- |
| `openviking_url`、`public_url` | 须为 HTTP(S)，不含凭据、查询参数与 fragment |
| 上游 `base_url` | 按[Studio 网关管理](../../agents/gateway/studio-management.md)中的上游端点规则校验 |
| `management_key` | 展开 `$VAR` 后不少于 32 个字符；无法解析的 `$VAR` 直接报错 |
| `tenancy` | `"key"` 要求 `management_api: false`；`openviking_keys` 关闭时不生效 |
| `host_routing` | 要求 `trusted_host_headers: true` 且 `management_api: false` |
| `upstream_egress` | 为 `"public"` 时，`default_upstreams` 各项须使用 HTTPS，且不得为非公网 IP |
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

<table class="ov-grouped-table">
  <thead>
    <tr><th>API 字段</th><th>Studio 名称</th><th>默认值</th><th>说明</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-key"><code>seal_secrets</code></td>
      <td>封存密钥</td>
      <td class="ov-def"><code>false</code></td>
      <td>已登记凭据及用户新输入 token 仅以引用发给模型，客户端工具获得真值（需 Server <code>0.5.7+</code>；无法封存时拒绝；不可经请求头覆盖）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>enroll_tool_secrets</code></td>
      <td>同时登记工具输出中的密钥</td>
      <td class="ov-def"><code>false</code></td>
      <td>同时登记工具结果与附件块中的新 token（需开启 <code>seal_secrets</code>；不可经请求头覆盖）</td>
    </tr>
  </tbody>
</table>

### 召回记忆 {#profile-recall}

<table class="ov-grouped-table">
  <thead>
    <tr><th>API 字段</th><th>Studio 名称</th><th>默认值</th><th>说明与范围</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-key"><code>recall</code></td>
      <td>召回记忆</td>
      <td class="ov-def"><code>true</code></td>
      <td>为每条新用户消息检索记忆</td>
    </tr>
    <tr>
      <td class="ov-key"><code>profile</code></td>
      <td>会话开头提供用户画像</td>
      <td class="ov-def"><code>true</code></td>
      <td>新对话开始时注入用户画像（独立于 <code>recall</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>soul</code></td>
      <td>会话开头提供 soul.md</td>
      <td class="ov-def"><code>true</code></td>
      <td>新对话开始时全文注入 <code>memories/soul.md</code>，不占 <code>profile_max_tokens</code>（独立于 <code>recall</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>profile_max_tokens</code></td>
      <td>开头内容预算</td>
      <td class="ov-def"><code>4000</code></td>
      <td>画像和目录独立预算（<code>0</code>–<code>32000</code>；<code>0</code> 省略；目录需提供 <code>openviking_read</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>show_recall</code></td>
      <td>显示召回摘要</td>
      <td class="ov-def"><code>false</code></td>
      <td>在回复开头展示对用户可见的召回摘要（模型不可见）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>context_types</code></td>
      <td>检索范围</td>
      <td class="ov-def">全部三类</td>
      <td><code>["memory", "resource", "skill"]</code>（开启召回时至少选一项）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>max_tokens</code></td>
      <td>单条消息预算</td>
      <td class="ov-def"><code>1600</code></td>
      <td>单条消息最多补充的 token 数（<code>64</code>–<code>32000</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>session_max_tokens</code></td>
      <td>单上下文窗口预算</td>
      <td class="ov-def"><code>30000</code></td>
      <td>单窗口最多补充 token 数（压缩后重置；<code>0</code> 关闭召回）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>score_threshold</code></td>
      <td>相关度阈值</td>
      <td class="ov-def"><code>0.35</code></td>
      <td>接受的最低相关度分数（<code>0</code>–<code>1</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>recall_timeout</code></td>
      <td>超时时间</td>
      <td class="ov-def"><code>2s</code></td>
      <td>召回最长等待秒数（<code>(0, 30]</code>），超时后不带记忆继续发送</td>
    </tr>
    <tr>
      <td class="ov-key"><code>query_max_chars</code></td>
      <td>检索文本长度</td>
      <td class="ov-def"><code>8000</code></td>
      <td>截取多少字符作为检索查询（<code>3</code>–<code>32000</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>recall_peer_scope</code></td>
      <td>Peer 范围</td>
      <td class="ov-def"><code>"all"</code></td>
      <td><code>"all"</code> 优先当前 Peer 且可召回其他 Peer；<code>"actor"</code> 仅召回用户级记忆与当前 Peer，<code>find</code>/<code>search</code>/<code>remember</code> 也默认使用该 Peer，模型仍可用 <code>peer_scope="all"</code> 检索所有 Peer（不写用户级记忆的设置见 <a href="../../agents/gateway/connect-clients#peer">Peer</a>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>quotas</code></td>
      <td>分类配额</td>
      <td class="ov-def"><code>{}</code>（关闭）</td>
      <td>键：<code>events</code>、<code>entities</code>、<code>preferences</code>、<code>experiences</code>、<code>resources</code>、<code>skills</code>（仅检索 <code>&gt; 0</code> 分类；未知键会拒绝召回）</td>
    </tr>
  </tbody>
</table>

### 保存对话 {#profile-saving}

开启 `openviking_auto_commit: true` 时，网关会在首次写入会话（以及配置变更后首次写入）时将这些阈值作为会话的 `auto_commit_policy` 下发给 OpenViking。

<table class="ov-grouped-table">
  <thead>
    <tr><th>API 字段</th><th>Studio 名称</th><th>默认值</th><th>说明与范围</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-key"><code>capture</code></td>
      <td>保存对话</td>
      <td class="ov-def"><code>true</code></td>
      <td>将已完成轮次保存到 OpenViking</td>
    </tr>
    <tr>
      <td class="ov-key"><code>idle_seconds</code></td>
      <td>空闲提交时间</td>
      <td class="ov-def"><code>1800s</code></td>
      <td>最后一轮结束后空闲提交秒数（<code>&gt;= 1</code>；开启自动提交时限制 <code>300</code>–<code>604800</code> 且需服务端开启 <code>memory.session_auto_commit.enabled</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>commit_tokens</code></td>
      <td>提交阈值</td>
      <td class="ov-def"><code>100000</code></td>
      <td>待提交 token 阈值（<code>&gt;= 1</code>；开启自动提交时上限 <code>1000000</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>keep_recent_messages</code></td>
      <td>保留最近消息</td>
      <td class="ov-def"><code>10</code></td>
      <td>按 token 阈值提交时保留的最近消息数（<code>0</code>–<code>1000</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>capture_memory_types</code></td>
      <td>（仅 API）</td>
      <td class="ov-def"><code>null</code></td>
      <td><code>0.5.0+</code> 继承用户策略；<code>[]</code> 不提取（<code>cases</code>/<code>trajectories</code> 须随 <code>experiences</code> 同列；未知/停用名会报 <code>400</code>）</td>
    </tr>
  </tbody>
</table>

### 长对话 {#profile-long-conversations}

<table class="ov-grouped-table">
  <thead>
    <tr><th>API 字段</th><th>Studio 名称</th><th>默认值</th><th>说明与范围</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-key"><code>compaction</code></td>
      <td>压缩</td>
      <td class="ov-def"><code>true</code></td>
      <td>接近上下文窗口上限时用摘要替换较早对话</td>
    </tr>
    <tr>
      <td class="ov-key"><code>compaction_threshold</code></td>
      <td>压缩时机</td>
      <td class="ov-def"><code>0.9</code></td>
      <td>触发压缩的窗口使用比例（<code>0.5</code>–<code>0.98</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>summary_max_tokens</code></td>
      <td>摘要长度上限</td>
      <td class="ov-def"><code>8000</code></td>
      <td>单份压缩摘要的最大 token 数（<code>1000</code>–<code>32000</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>context_window</code></td>
      <td>默认上下文窗口</td>
      <td class="ov-def"><code>1000000</code></td>
      <td>上游未声明模型窗口时的回退值（<code>&gt;= 1024</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>agent_windows</code></td>
      <td>Agent 自管窗口</td>
      <td class="ov-def"><code>false</code></td>
      <td>实验性；允许模型通过 OpenViking 工具自主开启新窗口</td>
    </tr>
    <tr>
      <td class="ov-key"><code>window_soft_ratio</code></td>
      <td>软提醒时机</td>
      <td class="ov-def"><code>0.7</code></td>
      <td>提醒模型尽快开新窗口的比例（<code>0.3</code>–<code>0.95</code>，须小于 <code>window_hard_ratio</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>window_hard_ratio</code></td>
      <td>硬提醒时机</td>
      <td class="ov-def"><code>0.85</code></td>
      <td>要求模型立即开新窗口的比例（<code>0.4</code>–<code>0.97</code>）</td>
    </tr>
  </tbody>
</table>

### OpenViking 工具 {#profile-tools}

<table class="ov-grouped-table">
  <thead>
    <tr><th>API 字段</th><th>Studio 名称</th><th>默认值</th><th>说明与范围</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-key"><code>gateway_tools</code></td>
      <td>OpenViking 工具</td>
      <td class="ov-def"><code>true</code></td>
      <td>为 Chat Completions、完整历史 Responses 和 Anthropic Messages 提供 OpenViking 工具</td>
    </tr>
    <tr>
      <td class="ov-key"><code>disabled_tools</code></td>
      <td>工具（未勾选）</td>
      <td class="ov-def"><code>[]</code></td>
      <td>新对话禁用的工具名列表（不含 <code>openviking_</code> 前缀）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>tools_read_only</code></td>
      <td>—（仅 API）</td>
      <td class="ov-def"><code>false</code></td>
      <td>只提供标为只读的工具（<code>readOnlyHint</code> 为真且不带 <code>destructiveHint</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>show_tool_calls</code></td>
      <td>显示工具调用</td>
      <td class="ov-def"><code>true</code></td>
      <td>每次 OpenViking 工具调用附加一行提示</td>
    </tr>
    <tr>
      <td class="ov-key"><code>tool_max_rounds</code></td>
      <td>每次请求工具轮数</td>
      <td class="ov-def"><code>null</code>（不限）</td>
      <td>单次请求允许的最大工具调用轮数（<code>&gt;= 1</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>tool_timeout_seconds</code></td>
      <td>单次调用超时</td>
      <td class="ov-def"><code>30s</code></td>
      <td>单次工具超时（<code>(0, 120]</code>），超时向模型返回错误</td>
    </tr>
    <tr>
      <td class="ov-key"><code>tool_result_bytes</code></td>
      <td>结果大小上限</td>
      <td class="ov-def"><code>65536</code></td>
      <td>交给模型前的工具结果字节截断上限（<code>1024</code>–<code>1048576</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>tool_total_seconds</code></td>
      <td>总时长</td>
      <td class="ov-def"><code>null</code>（不限）</td>
      <td>单次请求累计工具调用时长上限（<code>&gt; 0</code>）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>tool_total_tokens</code></td>
      <td>Token 预算</td>
      <td class="ov-def"><code>null</code>（不限）</td>
      <td>单次请求工具调用与结果的估算 token 预算（<code>&gt;= 1024</code>）</td>
    </tr>
  </tbody>
</table>

## 上游设置 {#upstream-settings}

在 Studio 中：**上游** → 打开上游。使用说明见[Studio 网关管理](../../agents/gateway/studio-management.md)。

### 接口 {#upstream-endpoint}

<table class="ov-grouped-table">
  <thead>
    <tr><th>API 字段</th><th>Studio 名称</th><th>默认值</th><th>说明与可选值</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-key"><code>name</code></td>
      <td>名称</td>
      <td class="ov-def">必填</td>
      <td>显示名称</td>
    </tr>
    <tr>
      <td class="ov-key"><code>vendor</code></td>
      <td>服务商类型</td>
      <td class="ov-def"><code>"generic"</code></td>
      <td><code>ark</code>、<code>byteplus</code>、<code>openai</code>、<code>anthropic</code>、<code>deepseek</code>、<code>generic</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>protocol</code></td>
      <td>协议</td>
      <td class="ov-def">必填</td>
      <td><code>anthropic</code>、<code>chat</code>、<code>responses</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>base_url</code></td>
      <td>Base URL</td>
      <td class="ov-def">必填</td>
      <td>服务商 HTTP(S) 端点地址</td>
    </tr>
    <tr>
      <td class="ov-key"><code>append_endpoint_path</code></td>
      <td>拼接协议接口路径</td>
      <td class="ov-def"><code>true</code></td>
      <td>自动拼接协议路径；关闭时直接请求 <code>base_url</code></td>
    </tr>
    <tr>
      <td class="ov-key"><code>models_url</code></td>
      <td>模型列表地址</td>
      <td class="ov-def"><code>null</code></td>
      <td>模型列表的完整地址，用于拉取模型和连通性测试，沿用相同凭据；未设置时由 <code>base_url</code> 推导。Studio 会为需要它的服务商自动填写，修改 <code>base_url</code> 时重置</td>
    </tr>
  </tbody>
</table>

### 凭据 {#upstream-credentials}

<table class="ov-grouped-table">
  <thead>
    <tr><th>API 字段</th><th>Studio 名称</th><th>默认值</th><th>说明与可选值</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-key"><code>auth_mode</code></td>
      <td>API Key 提供方</td>
      <td class="ov-def"><code>"managed"</code></td>
      <td><code>"managed"</code>（网关托管）或 <code>"passthrough"</code>（透传客户端密钥）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>key_header</code></td>
      <td>密钥发送方式</td>
      <td class="ov-def"><code>"authorization"</code></td>
      <td><code>"authorization"</code>、<code>"api-key"</code>、<code>"x-api-key"</code>（<code>base_url</code> 含 <code>{api_key}</code> 时忽略）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>api_key</code></td>
      <td>API Key</td>
      <td class="ov-def">空</td>
      <td>只写密钥</td>
    </tr>
    <tr>
      <td class="ov-key"><code>headers</code></td>
      <td>额外请求头</td>
      <td class="ov-def"><code>{}</code></td>
      <td>只写附加请求头映射（头名 → 值）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>coding_plan</code></td>
      <td>Coding Plan / 订阅密钥</td>
      <td class="ov-def"><code>false</code></td>
      <td>标记为订阅套餐密钥，默认拒绝转发</td>
    </tr>
    <tr>
      <td class="ov-key"><code>allow_coding_plan</code></td>
      <td>允许通过网关使用</td>
      <td class="ov-def"><code>false</code></td>
      <td>允许路由被标记为 Coding Plan 的密钥</td>
    </tr>
  </tbody>
</table>

### 模型 {#upstream-models}

<table class="ov-grouped-table">
  <thead>
    <tr><th>API 字段</th><th>Studio 名称</th><th>默认值</th><th>说明</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-key"><code>models</code></td>
      <td>模型</td>
      <td class="ov-def"><code>[]</code></td>
      <td>提供的模型名列表（留空表示接受任意名称）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>accept_unlisted</code></td>
      <td>—（仅 API）</td>
      <td class="ov-def"><code>false</code></td>
      <td>没有上游列出所请求的模型时，也承接未列出的模型</td>
    </tr>
    <tr>
      <td class="ov-key"><code>aliases</code></td>
      <td>模型别名</td>
      <td class="ov-def"><code>{}</code></td>
      <td>客户端模型名 → 上游模型名映射</td>
    </tr>
    <tr>
      <td class="ov-key"><code>context_windows</code></td>
      <td>上下文窗口</td>
      <td class="ov-def"><code>{}</code></td>
      <td>各模型上下文窗口 token 数（<code>&gt;= 1024</code>）</td>
    </tr>
  </tbody>
</table>

### 价格 {#upstream-prices}

上游 API 和 `default_upstreams` 均支持。单价均为每百万 token（有限且 `>= 0`）。每个价格对象必填 `input` 与 `output`，可选 `cache_read`、`cache_write` 默认 `null`（沿用 `input`），未知字段会被拒绝。

```json
{
  "prices": {
    "example-model": { "input": 2, "output": 8, "cache_read": 0.2 }
  },
  "currency": "USD"
}
```

<table class="ov-grouped-table">
  <thead>
    <tr><th>API 字段</th><th>Studio 名称</th><th>默认值</th><th>说明</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-key"><code>prices</code></td>
      <td>价格</td>
      <td class="ov-def"><code>{}</code></td>
      <td>模型名 → 价格对象映射，读日志时用于估算费用</td>
    </tr>
    <tr>
      <td class="ov-key"><code>currency</code></td>
      <td>币种</td>
      <td class="ov-def"><code>""</code></td>
      <td>自由标签（最多 16 字符，如 <code>CNY</code>、<code>USD</code>；不同币种不换算不合并）</td>
    </tr>
  </tbody>
</table>

### 路由 {#upstream-routing}

<table class="ov-grouped-table">
  <thead>
    <tr><th>API 字段</th><th>Studio 名称</th><th>默认值</th><th>说明</th></tr>
  </thead>
  <tbody>
    <tr>
      <td class="ov-key"><code>priority</code></td>
      <td>列表位置</td>
      <td class="ov-def"><code>0</code></td>
      <td>数值越大新对话越优先（相同时按上游 ID 升序）</td>
    </tr>
    <tr>
      <td class="ov-key"><code>failover</code></td>
      <td>失败时切换下一上游</td>
      <td class="ov-def"><code>false</code></td>
      <td>客户端开始接收响应前遇可重试故障时，自动切换到下一上游</td>
    </tr>
    <tr>
      <td class="ov-key"><code>enabled</code></td>
      <td>启用</td>
      <td class="ov-def"><code>true</code></td>
      <td>停用后不接收流量</td>
    </tr>
    <tr>
      <td class="ov-key"><code>allow_gateway_tools</code></td>
      <td>允许 OpenViking 工具</td>
      <td class="ov-def"><code>true</code></td>
      <td>是否允许经此上游提供 OpenViking 工具</td>
    </tr>
    <tr>
      <td class="ov-key"><code>replay_reasoning</code></td>
      <td>补全推理内容回传</td>
      <td class="ov-def"><code>null</code></td>
      <td><code>null</code> 时对 <code>ark</code>、<code>byteplus</code>、<code>deepseek</code> 开启，其余关闭</td>
    </tr>
    <tr>
      <td class="ov-key"><code>cache_min_tokens</code></td>
      <td>最小可缓存长度</td>
      <td class="ov-def"><code>1024</code></td>
      <td>火山方舟与 BytePlus ModelArk 触发缓存的最小 token 数（<code>&gt;= 0</code>）</td>
    </tr>
  </tbody>
</table>

## 相关文档 {#next-steps}

- [网关运维](../../agents/gateway/operations.md)：独立部署、嵌入启用、Redis 内存策略与监控。
- [Studio 网关管理](../../agents/gateway/studio-management.md)：在 Studio 中配置上游、上下文配置与网关密钥。
- [客户端接入](../../agents/gateway/connect-clients.md)：客户端配置、OpenViking 工具与长对话管理。
- [网关管理 API](../api/gateway.md)：完整管理接口、权限规则与错误码。
