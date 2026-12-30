---
description: 管理网关上游、上下文配置、网关密钥、用量概览与请求日志的 HTTP API 参考。
---

# OpenViking 上下文 API 管理接口

本页提供网关上游、上下文配置（`policies`）、网关密钥、权限、用量概览与请求日志的管理 HTTP 契约。所有路径以 `/context/admin/` 开头，嵌入 OpenViking 服务端时复用端口 `1933`，独立部署时使用网关端口 `1935`，直接返回 JSON 对象或数组（不使用 `{status, result}` 标准响应格式）。模型客户端调用 `/context/v1/*`、`/context/api/v3/*` 或 `/context/api/compatible/v1/*`（见[接入客户端](../../agents/gateway/connect-clients.md)）。

## 端点总览

| 模块 | 路径前缀 | 端点 |
|---|---|---|
| [权限、概览与发现](#权限、概览与发现) | `/context/admin/access`、`/overview`、`/logs`、`/guides`、`/tools` | [`GET` 调用方权限](#查询调用方权限) · [`GET` 用量概览](#查询用量概览) · [`GET` 请求日志](#查询请求日志) · [`GET` 客户端接入地址](#查询客户端接入地址) · [`GET` 可用工具](#列出可用-openviking-工具) |
| [上游管理](#上游管理) | `/context/admin/upstreams` | [`GET` 列出](#列出上游) · [`GET` 查询](#查询单个上游) · [`PUT` 创建/替换](#创建或替换上游) · [`DELETE` 删除](#删除上游) · [`POST` 测试连接](#测试上游连接或模型) · [`POST` 拉取模型](#拉取上游模型列表) · [`POST` 导入 VLM 配置](#导入服务端-vlm-配置) |
| [上下文配置](#上下文配置) | `/context/admin/policies` | [`GET` 列出](#列出上下文配置) · [`GET` 查询](#查询单个上下文配置) · [`PUT` 创建/替换](#创建或替换上下文配置) · [`DELETE` 删除](#删除上下文配置) |
| [网关密钥与对话保存](#网关密钥与对话保存) | `/context/admin/keys` | [`GET` 列出](#列出网关密钥) · [`GET` 查询](#查询单个网关密钥) · [`POST` 签发](#签发网关密钥) · [`DELETE` 吊销](#吊销网关密钥) · [`POST` 重置保存状态](#重置对话保存状态) |
| [前置服务上游检查](#host-upstream-checks) | `/context/host/upstreams` | `POST` 测试 · `POST` 拉取模型（仅开启 `host_routing` 时） |
| [数据清理](#数据清理) | `/context/admin/users/{user_id}/data`、`/context/admin/account/data` | [`DELETE` 用户数据](#删除用户网关数据) · [`DELETE` 账号数据](#删除账号网关数据) |

## 认证与账号范围

在 `X-API-Key` 或 `Authorization: Bearer` 中携带 OpenViking API Key（其他 `Authorization` 方案不视为密钥，两个请求头携带不同密钥返回 `401 credential_conflict`；身份缓存 ≤ 30 秒；本地 dev 模式固定为 root `default/default`；不支持 `trusted` 模式）。所有端点均接受可选 `?account_id=<id>`，仅 root 可跨账号指定，admin 和 user 限于本账号。

修改上游与上下文配置、测试上游、拉取模型列表及导入 VLM 配置必须携带 `X-OpenViking-Gateway-Management-Key`，admin 和 root 亦然：未携带返回 `403 management_key_required`，密钥错误返回 `401 management_key_invalid`。部署未设[管理密钥](../../agents/gateway/operations.md#gateway-management-key)时，这些调用返回 `403 management_key_not_configured`；仅本地 dev 模式的 OpenViking 服务可免密钥调用。管理密钥可单独调用 `/access` 与读写上游/上下文配置（`account_id` 默认 `default`）；签发密钥、读取概览与日志始终需要 OpenViking 身份。

| 操作 | 可调用者 |
|---|---|
| 读取上游与上下文配置 | 本账号用户，或单独使用管理密钥（任意账号） |
| 写/删上游与配置；测试/拉取模型 | 管理密钥 |
| 导入服务端 VLM 配置 | 管理密钥（仅嵌入部署） |
| 签发/读取/吊销密钥；重置保存 | user 限本人 · admin 限本账号 · root 限目标账号 |
| 读取概览与请求日志 | user 限本人 · admin/root 限本账号 |
| 删除用户 / 账号网关数据 | 用户数据：admin 或 root · 账号数据：root |

## 权限、概览与发现

### 查询调用方权限

`GET /context/admin/access` · 权限：`OpenViking API Key 或管理密钥`

返回调用方解析后的角色、账号范围、能力标志与部署告警。管理界面和自动化脚本应依据这些标志控制可执行操作。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Query | string | 否 | 调用方账号 / `"default"` | 目标账号（仅 root 或独立使用管理密钥时可指定） |

**请求示例**

```bash
curl "http://127.0.0.1:1933/context/admin/access" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**返回示例**

```json
{
  "managed": true,
  "can_write_objects": false,
  "can_import_vlm": false,
  "can_issue_for_others": true,
  "role": "admin",
  "account_id": "team",
  "user_id": "alice",
  "warnings": []
}
```

**返回字段**：`managed`（是否配置管理密钥）、能力布尔值（`can_write_objects`、`can_import_vlm`、`can_issue_for_others`）、`role` / `account_id` / `user_id` 以及 `warnings`（未设管理密钥且调用方无写权限时为 `["management_key_not_configured"]`，否则为空）。无效 OpenViking API Key 返回 `401 openviking_http_401`。
**SDK**：仅 HTTP。

### 查询用量概览

`GET /context/admin/overview` · 权限：`OpenViking API Key`

汇总最多 `request_log_limit`（默认 `10,000`）条可见请求日志，返回用量、提示词缓存命中率与告警、召回统计、保存异常、OpenViking 状态及按当前定价实时估算的费用。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `today_start` | Query | number | 否 | `null` | 查看者本地零点的 Unix 秒时间戳；不早于最早加载记录时 `cost.scope` 为 `"today"` |
| `account_id` | Query | string | 否 | 调用方账号 | 目标账号（仅 root） |

**请求示例**

```bash
curl "http://127.0.0.1:1933/context/admin/overview?today_start=1796000400" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**返回示例**

```json
{
  "requests": 12,
  "last_request_at": 1796003600.5,
  "output_tokens": 4200,
  "cache": {
    "first_call": {
      "requests": 8,
      "input_tokens": 24000,
      "cached_tokens": 12000,
      "cache_hit_ratio": 0.5
    },
    "continuation": {
      "requests": 4,
      "input_tokens": 16000,
      "cached_tokens": 14000,
      "cache_hit_ratio": 0.875
    }
  },
  "degradations": {},
  "recall_count": 18,
  "recall_requests": 8,
  "recall_ms": 42.5,
  "capture_issues": {
    "failed": 0
  },
  "cache_alerts": null,
  "sample_limit": 10000,
  "openviking": {
    "status": "ok"
  },
  "log_retention_days": 7,
  "cost": {
    "scope": "recent",
    "since": 1796000400,
    "request_count": 12,
    "totals": [
      {
        "currency": "USD",
        "amount": 0.24
      }
    ],
    "models": [
      {
        "model": "gpt-4o-mini",
        "currency": "USD",
        "amount": 0.24
      }
    ],
    "usage_reported": 8,
    "usage_eligible": 10
  }
}
```

**返回字段**：无定价配置或无加载记录时 `cost` 为 `null`；不同币种分别汇总不做汇率换算。`cost.scope` 为 `"today"` 或 `"recent"`，`usage_eligible` 为 2xx API Key 主调用数，`usage_reported` 为返回了 token 计数的合格请求数。`capture_issues.failed` 统计最新结束轮次保存失败的会话数。
**SDK**：仅 HTTP。

### 查询请求日志

`GET /context/admin/logs` · 权限：`OpenViking API Key`

按时间倒序返回当前调用方可见的最新模型路由元数据日志。日志不包含消息正文、凭据和原始错误文本。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `limit` | Query | integer | 否 | `200` | 返回条数上限（限制在 `1`–`1000`） |
| `account_id` | Query | string | 否 | 调用方账号 | 目标账号（仅 root） |

**请求示例**

```bash
curl "http://127.0.0.1:1933/context/admin/logs?limit=50" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**返回示例**

```json
[
  {
    "event": "request",
    "schema": 2,
    "time": 1796003600.5,
    "received_at": 1796003599.2,
    "request_id": "req_01abc",
    "method": "POST",
    "endpoint": "chat",
    "kind": "user",
    "model": "gpt-4o-mini",
    "stream": true,
    "status": 200,
    "upstream_attempted": true,
    "upstream_status": 200,
    "upstream_id": "openai",
    "credential_id": "3f9c01",
    "openviking_account": "team",
    "session": "sess_01",
    "protocol": "chat",
    "input_tokens": 1200,
    "output_tokens": 180,
    "cached_tokens": 600,
    "cache_write_tokens": 0,
    "duration_ms": 1240,
    "estimated_cost": {
      "totals": [
        {
          "currency": "USD",
          "amount": 0.012
        }
      ],
      "partial": false,
      "includes_summary": false
    }
  }
]
```

**返回字段**：元数据按分组涵盖身份与路由（`request_id`、`endpoint`、`kind`、`model`、`stream`、`upstream_id`、`credential_id`、`session`、`protocol`、`peer`、`session_source`）、状态/转移/错误（`status`、客户端中断为 `499`、`error_reason`、`error_origin`、`error_class`、`upstream_error_code`、`stream_error`、`client_disconnected`、`failover[]`、`degradation`、`degradations`、`revocation_reason`、`bookkeeping_failed`）、记忆/工具/压缩（`recall_reason`、`recall_count`、`recall_ms`、`replay_hits`、`context_skip_reason`（未注入上下文的原因）、`capture_status`、`capture_reason`、`capture_messages`、`openviking_session`、`tool_skip_reason`、`tool_stop_reason`、`tools[]`（每次网关工具调用一条：`round`、`name`、`outcome` 取 `done` / `failed` / `skipped` / `unknown`、`reason`、`duration_ms`、`result_bytes`）、`compaction_failed`、`context_tokens`、`context_window`）与用量/耗时（`input_tokens` 含缓存读写、`output_tokens`、`first_upstream_*` / `hidden_upstream_*`、`upstream_calls[]`、`read_ms` / `auth_ms` / `route_ms` / `prepare_ms` / `added_ms` / `upstream_ttfb_ms` / `first_chunk_ms` / `total_ms` / `compaction_ms`）。`estimated_cost` 读取时计算（无定价时省略，不可估时为 `null`）。另在 `snapshot_interval_seconds > 0` 时，各网关进程周期输出 `{"event": "snapshot", "schema": 1}` 区间状态行，不含租户 ID。
**SDK**：仅 HTTP。

### 查询客户端接入地址

`GET /context/admin/guides` · 权限：`OpenViking API Key`

返回模型客户端应连接的网关 `base_url` 以及是否显式配置了 `public_url`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Query | string | 否 | 调用方账号 | 目标账号（仅 root） |

**请求示例**

```bash
curl "http://127.0.0.1:1933/context/admin/guides" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**返回示例**

```json
{
  "base_url": "http://127.0.0.1:1933/context",
  "public_url_configured": false
}
```

**返回字段**：`base_url`（`public_url` 拼 `/context`，未配置时取当前请求源拼 `/context`）与 `public_url_configured`（`boolean`）。
**SDK**：仅 HTTP。

### 列出可用 OpenViking 工具

`GET /context/admin/tools` · 权限：`OpenViking API Key`

列出当前调用方账号可用的 OpenViking MCP 工具。非 dev 模式的 `root` 会复用账号内已签发网关密钥对应的凭据或回退至缓存目录（OpenViking 拒绝 `root` 访问 `/mcp`）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Query | string | 否 | 调用方账号 | 目标账号（仅 root） |

**请求示例**

```bash
curl "http://127.0.0.1:1933/context/admin/tools" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**返回示例**

```json
[
  {
    "name": "find",
    "description": "Search resources, memories, and skills by semantic query.",
    "annotations": {
      "readOnlyHint": true
    }
  }
]
```

**返回字段**：工具描述对象数组（`name`、`description` 与可选 `annotations`）。
**SDK**：仅 HTTP。

## 上游管理

### 列出上游

`GET /context/admin/upstreams` · 权限：`OpenViking API Key 或管理密钥`

列出目标账号下的全部模型上游。只读视图省略 `api_key`、请求头值与 `header_names`（保留 `has_api_key` 与 `auth_mode`）；可编辑视图包含 `header_names`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Query | string | 否 | 调用方账号 / `"default"` | 目标账号（仅 root 或独立管理密钥） |

**请求示例**

```bash
curl "http://127.0.0.1:1933/context/admin/upstreams?account_id=team" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**返回示例**

```json
[
  {
    "id": "openai",
    "revision": 1,
    "name": "OpenAI",
    "protocol": "chat",
    "base_url": "https://api.openai.com/v1",
    "append_endpoint_path": true,
    "models_url": null,
    "key_header": "authorization",
    "auth_mode": "managed",
    "models": ["gpt-4o-mini"],
    "aliases": {},
    "priority": 0,
    "enabled": true,
    "failover": false,
    "vendor": "openai",
    "allow_gateway_tools": true,
    "replay_reasoning": null,
    "coding_plan": false,
    "allow_coding_plan": false,
    "cache_min_tokens": 1024,
    "context_windows": {},
    "prices": {},
    "currency": "",
    "has_api_key": true
  }
]
```

**返回字段**：公开上游对象数组（永不返回 `api_key` 与请求头值；仅具备写权限时返回 `header_names`）。
**SDK**：仅 HTTP。

### 查询单个上游

`GET /context/admin/upstreams/{identifier}` · 权限：`OpenViking API Key 或管理密钥`

按调用方指定的标识符查询单个上游配置。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `identifier` | Path | string | 是 | `—` | 上游标识符 |
| `account_id` | Query | string | 否 | 调用方账号 / `"default"` | 目标账号（仅 root 或独立管理密钥） |

**请求示例**

```bash
curl "http://127.0.0.1:1933/context/admin/upstreams/openai?account_id=team" \
  -H "X-OpenViking-Gateway-Management-Key: $GATEWAY_MANAGEMENT_KEY"
```

**返回示例**

```json
{
  "id": "openai",
  "revision": 1,
  "name": "OpenAI",
  "protocol": "chat",
  "base_url": "https://api.openai.com/v1",
  "append_endpoint_path": true,
  "models_url": null,
  "key_header": "authorization",
  "auth_mode": "managed",
  "models": ["gpt-4o-mini"],
  "aliases": {},
  "priority": 0,
  "enabled": true,
  "failover": false,
  "vendor": "openai",
  "has_api_key": true,
  "header_names": []
}
```

**返回字段**：公开上游对象（仅具写权限时包含 `header_names`）。不存在返回 `404 not_found`。
**SDK**：仅 HTTP。

### 创建或替换上游

`PUT /context/admin/upstreams/{identifier}` · 权限：`管理密钥（未设密钥的本地 dev 模式除外）`

在 `{identifier}` 下创建或整包替换上游配置（未知字段报 `422 invalid_configuration`）。省略 `priority` 时保留已存值（新建为 `0`）。`api_key` 与 `headers` 只写不读：`base_url` 不变时留空或省略均保留已存凭据（提交 `headers` 对象替换整组，空字符串项沿用同名旧值）；**修改 `base_url` 会清空已存 `api_key` 及全部请求头值**。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `identifier` | Path | string | 是 | `—` | 调用方指定的上游 ID |
| `account_id` | Query | string | 否 | 调用方账号 / `"default"` | 目标账号（root 或管理密钥） |
| `name` | Body | string | 是 | `—` | 显示名称 |
| `protocol` | Body | string | 是 | `—` | `"chat"`、`"anthropic"` 或 `"responses"` |
| `base_url` | Body | string | 是 | `—` | HTTP(S) 服务商地址（Anthropic 开启 `append_endpoint_path` 时不可以 `/v1` 结尾） |
| `models_url` | Body | string | 否 | `null` | 模型列表的完整地址，用于列表不在 `base_url` 下的服务商；未设置时由 `base_url` 推导。设置新值与修改 `base_url` 一样，会清除已存的 `api_key` 与 `headers`，须重新提交 |
| `api_key` | Body | string | 否 | `""` | 服务商 API Key（只写） |
| `headers` | Body | object | 否 | `{}` | 附加请求头（只写） |
| `models` / `aliases` | Body | array / object | 否 | `[]` / `{}` | 模型列表与别名映射 |
| `priority` / `enabled` / `failover` | Body | integer / boolean / boolean | 否 | 已存值或 `0` / `true` / `false` | 路由优先级、启用开关与故障切出标志（传 `failover` 前须升级全部网关副本） |
| `accept_unlisted` | Body | boolean | 否 | `false` | 没有上游列出所请求的模型时，也承接未列出的模型 |
| `prices` / `currency` | Body | object / string | 否 | `{}` / `""` | 按模型定价（`input`、`output`、`cache_read`、`cache_write`）与币种；完整字段见[网关配置参考](../config/gateway.md) |

**请求示例**

```bash
curl -X PUT "http://127.0.0.1:1933/context/admin/upstreams/openai?account_id=team" \
  -H "X-OpenViking-Gateway-Management-Key: $GATEWAY_MANAGEMENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "OpenAI", "protocol": "chat", "base_url": "https://api.openai.com/v1", "api_key": "<provider-key>"}'
```

**返回示例**

```json
{
  "id": "openai",
  "revision": 1,
  "name": "OpenAI",
  "protocol": "chat",
  "base_url": "https://api.openai.com/v1",
  "append_endpoint_path": true,
  "models_url": null,
  "key_header": "authorization",
  "auth_mode": "managed",
  "models": [],
  "aliases": {},
  "priority": 0,
  "enabled": true,
  "failover": false,
  "vendor": "generic",
  "has_api_key": true,
  "header_names": []
}
```

**返回字段**：保存后的可编辑上游视图（含 `has_api_key`、`header_names`、`revision`）。常见错误：`403 management_key_required` 或 `management_key_not_configured`、`422 invalid_configuration`（绝不回显提交的凭据）、`422 upstream_address_blocked`（[上游地址限制](../../agents/gateway/operations.md#upstream-egress)）。
**SDK**：仅 HTTP。

### 删除上游

`DELETE /context/admin/upstreams/{identifier}` · 权限：`管理密钥（未设密钥的本地 dev 模式除外）`

删除未被网关密钥引用的上游。若仍有密钥引用，返回 `409 in_use`（含 `key_count`）；请先吊销相关密钥或设置 `enabled: false`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `identifier` | Path | string | 是 | `—` | 上游标识符 |
| `account_id` | Query | string | 否 | 调用方账号 / `"default"` | 目标账号（root 或管理密钥） |

**请求示例**

```bash
curl -X DELETE "http://127.0.0.1:1933/context/admin/upstreams/openai?account_id=team" \
  -H "X-OpenViking-Gateway-Management-Key: $GATEWAY_MANAGEMENT_KEY"
```

**返回示例**

```json
{
  "deleted": true
}
```

**返回字段**：`deleted`（`true`）。被密钥引用时返回 `409 in_use` 与 `key_count`。
**SDK**：仅 HTTP。

### 测试上游连接或模型

`POST /context/admin/upstreams/{identifier}/test` · 权限：`管理密钥（未设密钥的本地 dev 模式除外）`

执行连通性测试（`{}`，请求 `GET /v1/models`，设置了 `models_url` 时请求该地址）或轻量非流式生成测试（`{"model": "<名称>"}`，解析别名并附加允许的 OpenViking 工具）。超时取 `min(upstream_timeout_seconds, 60s)`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `identifier` | Path | string | 是 | `—` | 已保存上游标识符 |
| `account_id` | Query | string | 否 | 调用方账号 / `"default"` | 目标账号（root 或管理密钥） |
| `model` | Body | string | 否 | `null` | 省略（`{}`）执行连接测试；传入模型名/别名执行真实生成测试 |

**请求示例**

```bash
curl -X POST "http://127.0.0.1:1933/context/admin/upstreams/openai/test" \
  -H "X-OpenViking-Gateway-Management-Key: $GATEWAY_MANAGEMENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model": "gpt-4o-mini"}'
```

**返回示例**

```json
{
  "ok": true,
  "kind": "model",
  "status": 200,
  "reason": "passed",
  "url": "https://api.openai.com/v1/chat/completions"
}
```

**返回字段**：`ok`、`kind`（`"connection"` / `"model"`）、可选 `status`、`reason`、`url`，失败时附 `response`（`http_version`、`status`、`reason`、`headers`、上限 16 KiB 的 `body` 及可选 `truncated`）。连接测试 `reason`：`passed` / `models_unavailable` / `rate_limited`（`ok: true`），或 `exact_endpoint_untestable`、`upstream_key_missing`、`upstream_key_rejected`、`invalid_response`、`model_request_rejected`、`upstream_address_blocked`、`upstream_unavailable`（`ok: false`）。模型测试收到 1 MiB 以内、符合协议的回复即通过，包括只有推理、工具调用或在 Token 上限处截断的回复。模型测试额外校验 `coding_plan_blocked`，且 `rate_limited` 与 `404`/`405` 返回 `ok: false`。
**SDK**：仅 HTTP。

### 拉取上游模型列表

`POST /context/admin/upstreams/{identifier}/models` · 权限：`管理密钥（未设密钥的本地 dev 模式除外）`

向已保存上游发起单次不翻页的模型列表 `GET`（Chat/Responses 追加 `/models`；Anthropic 追加 `/v1/models?limit=1000` 并默认附 `anthropic-version: 2023-06-01`；设置了 `models_url` 时原样使用该地址；响应体上限 1 MiB，超时取 `min(upstream_timeout_seconds, 60s)`），不修改已存配置。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `identifier` | Path | string | 是 | `—` | 已保存上游标识符 |
| `account_id` | Query | string | 否 | 调用方账号 / `"default"` | 目标账号（root 或管理密钥） |

**请求示例**

```bash
curl -X POST "http://127.0.0.1:1933/context/admin/upstreams/openai/models" \
  -H "X-OpenViking-Gateway-Management-Key: $GATEWAY_MANAGEMENT_KEY"
```

**返回示例**

```json
{
  "ok": true,
  "reason": "passed",
  "url": "https://api.openai.com/v1/models",
  "kind": "models",
  "status": 200,
  "models": [
    "gpt-4o",
    "gpt-4o-mini"
  ]
}
```

**返回字段**：`ok`、`reason`、`url`、`kind`（`"models"`）、去重后的 `models`（`string[]`）、可选 `status` 与 `truncated`（`has_more` 或超过 1 MiB 时为 `true`）。与连接测试不同，`models_unavailable` 和 `rate_limited` 均返回 `ok: false`；地址被 `upstream_egress: public` 拒绝时返回 `upstream_address_blocked`。上游不存在返回 `404 not_found`。
**SDK**：仅 HTTP。

### 导入服务端 VLM 配置

`POST /context/admin/upstreams/import-vlm` · 权限：`管理密钥（未设密钥的本地 dev 模式除外）`

将嵌入部署的 OpenViking 服务端 VLM 凭据导入目标账号，固定生成 ID `vlm-<credential id>`。重复导入会刷新服务端来源字段（`base_url`、`api_key`、`headers`、`protocol`、`vendor`、`coding_plan`、`append_endpoint_path`、`key_header`），保留网关侧编辑的字段（`name`、`enabled`、`priority`、`models`、`aliases`、`context_windows`、`allow_coding_plan`、`failover`、`prices`、`currency`）。`models_url` 会重置为 `null`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Query | string | 否 | 调用方账号 / `"default"` | 目标账号（root 或管理密钥） |

**请求示例**

```bash
curl -X POST "http://127.0.0.1:1933/context/admin/upstreams/import-vlm" \
  -H "X-OpenViking-Gateway-Management-Key: $GATEWAY_MANAGEMENT_KEY"
```

**返回示例**

```json
{
  "imported": [
    {
      "id": "vlm-default",
      "name": "default"
    }
  ],
  "needs_confirmation": [
    {
      "id": "vlm-coding",
      "name": "coding"
    }
  ],
  "skipped": [
    {
      "id": "vlm-codex",
      "reason": "openai_codex"
    }
  ]
}
```

**返回字段**：`imported`、`needs_confirmation`（需显式开启 `allow_coding_plan: true` 的 Coding Plan 上游）与 `skipped`（`reason`：`"openai_codex"`、`"litellm_no_api_base"`、`"litellm_unsupported_route"`、`"upstream_address_blocked"` 或 `"invalid_configuration"`）。独立网关返回 `404 vlm_import_unavailable`，无写权限返回 `403 management_key_required` 或 `management_key_not_configured`。
**SDK**：仅 HTTP。

## 上下文配置

### 列出上下文配置

`GET /context/admin/policies` · 权限：`OpenViking API Key 或管理密钥`

列出目标账号下的全部上下文配置（`policies`）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Query | string | 否 | 调用方账号 / `"default"` | 目标账号（仅 root 或独立管理密钥） |

**请求示例**

```bash
curl "http://127.0.0.1:1933/context/admin/policies?account_id=team" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**返回示例**

```json
[
  {
    "id": "default",
    "revision": 1,
    "name": "Default",
    "recall": true,
    "profile": true,
    "soul": true,
    "capture": true,
    "context_types": ["memory", "resource", "skill"],
    "max_tokens": 1600,
    "score_threshold": 0.35,
    "compaction": true,
    "gateway_tools": true,
    "seal_secrets": false,
    "client_overrides": true
  }
]
```

**返回字段**：含存储 `id` 与 `revision` 的上下文配置对象数组。完整字段默认值与取值范围见[网关配置参考](../config/gateway.md)。
**SDK**：仅 HTTP。

### 查询单个上下文配置

`GET /context/admin/policies/{identifier}` · 权限：`OpenViking API Key 或管理密钥`

按标识符查询单个上下文配置。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `identifier` | Path | string | 是 | `—` | 上下文配置标识符 |
| `account_id` | Query | string | 否 | 调用方账号 / `"default"` | 目标账号（仅 root 或独立管理密钥） |

**请求示例**

```bash
curl "http://127.0.0.1:1933/context/admin/policies/default" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**返回示例**

```json
{
  "id": "default",
  "revision": 1,
  "name": "Default",
  "recall": true,
  "profile": true,
  "soul": true,
  "capture": true,
  "context_types": ["memory", "resource", "skill"],
  "max_tokens": 1600,
  "score_threshold": 0.35,
  "compaction": true,
  "gateway_tools": true,
  "seal_secrets": false,
  "client_overrides": true
}
```

**返回字段**：上下文配置对象。不存在返回 `404 not_found`。
**SDK**：仅 HTTP。

### 创建或替换上下文配置

`PUT /context/admin/policies/{identifier}` · 权限：`管理密钥（未设密钥的本地 dev 模式除外）`

在 `{identifier}` 下创建或整包替换上下文配置（拒绝未知字段并返回 `422 invalid_configuration`；回传的存储字段 `id` 与 `revision` 会被自动忽略）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `identifier` | Path | string | 是 | `—` | 调用方指定的配置 ID |
| `account_id` | Query | string | 否 | 调用方账号 / `"default"` | 目标账号（root 或管理密钥） |
| `name` | Body | string | 否 | `"Default"` | 显示名称 |
| `recall` / `capture` / `compaction` | Body | boolean | 否 | `true` | 开启记忆召回、对话保存与上下文压缩 |
| `gateway_tools` / `seal_secrets` | Body | boolean | 否 | `true` / `false` | 开启 OpenViking MCP 工具与凭据封存（客户端不可覆盖 `seal_secrets`） |
| 其他策略字段 | Body | mixed | 否 | 默认值 | `profile`、`soul`、`context_types`、`max_tokens`、`score_threshold`、`recall_peer_scope`、`client_overrides` 等（见[网关配置参考](../config/gateway.md)） |

**请求示例**

```bash
curl -X PUT "http://127.0.0.1:1933/context/admin/policies/strict?account_id=team" \
  -H "X-OpenViking-Gateway-Management-Key: $GATEWAY_MANAGEMENT_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "Strict", "recall": true, "capture": true, "seal_secrets": true, "client_overrides": false}'
```

**返回示例**

```json
{
  "id": "strict",
  "revision": 1,
  "name": "Strict",
  "recall": true,
  "profile": true,
  "soul": true,
  "capture": true,
  "context_types": ["memory", "resource", "skill"],
  "max_tokens": 1600,
  "score_threshold": 0.35,
  "compaction": true,
  "gateway_tools": true,
  "seal_secrets": true,
  "client_overrides": false
}
```

**返回字段**：保存后的上下文配置及递增后的 `revision`。常见错误：`403 management_key_required` 或 `management_key_not_configured`、`422 invalid_configuration`。
**SDK**：仅 HTTP。

### 删除上下文配置

`DELETE /context/admin/policies/{identifier}` · 权限：`管理密钥（未设密钥的本地 dev 模式除外）`

删除未被网关密钥引用的上下文配置。若仍被引用，返回 `409 in_use`（含 `key_count`）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `identifier` | Path | string | 是 | `—` | 上下文配置标识符 |
| `account_id` | Query | string | 否 | 调用方账号 / `"default"` | 目标账号（root 或管理密钥） |

**请求示例**

```bash
curl -X DELETE "http://127.0.0.1:1933/context/admin/policies/strict?account_id=team" \
  -H "X-OpenViking-Gateway-Management-Key: $GATEWAY_MANAGEMENT_KEY"
```

**返回示例**

```json
{
  "deleted": true
}
```

**返回字段**：`deleted`（`true`）。被密钥引用时返回 `409 in_use` 与 `key_count`。
**SDK**：仅 HTTP。

## 网关密钥与对话保存

### 列出网关密钥

`GET /context/admin/keys` · 权限：`OpenViking API Key`

列出当前调用方可见的网关密钥（user 仅见本人密钥；admin 与 root 可见目标账号全部密钥）。绝不返回密钥明文与底层 OpenViking API Key。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Query | string | 否 | 调用方账号 | 目标账号（仅 root） |

**请求示例**

```bash
curl "http://127.0.0.1:1933/context/admin/keys?account_id=team" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**返回示例**

```json
[
  {
    "id": "3f9c01",
    "name": "Alice laptop",
    "user_id": "alice",
    "policy_id": "default",
    "upstream_ids": ["openai"],
    "models": [],
    "default_peer_id": null,
    "prefix": "ovgw_Xk2pQ7a",
    "created_at": 1760000000.0,
    "revision": 1
  }
]
```

**返回字段**：不含 `key` 和 `openviking_key` 的密钥元数据数组。
**SDK**：仅 HTTP。

### 查询单个网关密钥

`GET /context/admin/keys/{identifier}` · 权限：`OpenViking API Key`

按 ID 查询单个可见网关密钥的元数据（不含密钥明文）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `identifier` | Path | string | 是 | `—` | 网关密钥 ID（`id`） |
| `account_id` | Query | string | 否 | 调用方账号 | 目标账号（仅 root） |

**请求示例**

```bash
curl "http://127.0.0.1:1933/context/admin/keys/3f9c01?account_id=team" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**返回示例**

```json
{
  "id": "3f9c01",
  "name": "Alice laptop",
  "user_id": "alice",
  "policy_id": "default",
  "upstream_ids": ["openai"],
  "models": [],
  "default_peer_id": null,
  "prefix": "ovgw_Xk2pQ7a",
  "created_at": 1760000000.0,
  "revision": 1
}
```

**返回字段**：不含 `key` 的密钥元数据对象。不存在或无权查看返回 `404 not_found`。
**SDK**：仅 HTTP。

### 签发网关密钥

`POST /context/admin/keys` · 权限：`OpenViking API Key`

签发不可变的网关密钥，绑定目标用户的 OpenViking API Key、上下文配置与允许的上游（无 `PUT` 接口，变更需重签并吊销旧密钥）。给自己签发时复用调用方 OpenViking API Key；admin/root 为他人签发时从 OpenViking 读取该用户密钥（仅存哈希时返回 `409 user_key_unreadable`，需传 `openviking_key`）。除本地 dev 的 `default/default` 外，root API Key 不可绑定网关密钥。绑定的用户删除或轮换 OpenViking API Key 后，网关密钥自动失效删除。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Query | string | 否 | 调用方账号 | 目标账号（仅 root） |
| `name` | Body | string | 是 | `—` | 显示名称 |
| `policy_id` | Body | string | 是 | `—` | 已存在的上下文配置 ID |
| `upstream_ids` | Body | string[] | 是 | `—` | 一个或多个已存在的上游 ID |
| `models` | Body | string[] | 否 | `[]` | 允许的模型名/别名（`[]` 表示不限） |
| `user_id` | Body | string | 否 | 调用方 `user_id` | 归属 OpenViking 用户（root 须指定，或显式提供 `openviking_key`） |
| `openviking_key` | Body | string | 否 | `""` | 服务端仅存哈希时显式传入的目标用户 OpenViking API Key |
| `default_peer_id` | Body | string | 否 | `null` | 请求未带 `X-OpenViking-Actor-Peer` 时的默认 Peer |

**请求示例**

```bash
curl -X POST "http://127.0.0.1:1933/context/admin/keys?account_id=team" \
  -H "X-API-Key: $OPENVIKING_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "Alice laptop", "user_id": "alice", "policy_id": "default", "upstream_ids": ["openai"]}'
```

**返回示例**

```json
{
  "id": "3f9c01",
  "name": "Alice laptop",
  "user_id": "alice",
  "policy_id": "default",
  "upstream_ids": ["openai"],
  "models": [],
  "default_peer_id": null,
  "prefix": "ovgw_Xk2pQ7a",
  "created_at": 1760000000.0,
  "revision": 1,
  "key": "ovgw_Xk2pQ7a_secret"
}
```

**返回字段**：完整 `key` 明文**仅此一次**返回，请立即保存。常见错误：`400 unknown_user` / `unknown_policy` / `unknown_upstream` / `user_required`，`403 forbidden` / `other_account` / `root_key_not_allowed`，`409 user_key_unreadable`。
**SDK**：仅 HTTP。

### 吊销网关密钥

`DELETE /context/admin/keys/{identifier}` · 权限：`OpenViking API Key`

立即吊销可见网关密钥，同时保留用户的对话状态与日志。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `identifier` | Path | string | 是 | `—` | 网关密钥 ID（`id`） |
| `account_id` | Query | string | 否 | 调用方账号 | 目标账号（仅 root） |

**请求示例**

```bash
curl -X DELETE "http://127.0.0.1:1933/context/admin/keys/3f9c01?account_id=team" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**返回示例**

```json
{
  "deleted": true
}
```

**返回字段**：`deleted`（`true`）。普通用户尝试吊销他人密钥返回 `404 not_found`。
**SDK**：仅 HTTP。

### 重置对话保存状态

`POST /context/admin/keys/{identifier}/capture/reset` · 权限：`OpenViking API Key`

重置指定对话在网关侧的保存状态，使下一轮结束时将完整历史写入一个新的 OpenViking 会话。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `identifier` | Path | string | 是 | `—` | 网关密钥 ID（`id`） |
| `account_id` | Query | string | 否 | 调用方账号 | 目标账号（仅 root） |
| `session` | Body | string | 是 | `—` | 来自 `X-OpenViking-Session` 或请求日志的会话 ID（1–128 字符） |
| `protocol` | Body | string | 是 | `—` | 对话协议：`"chat"`、`"anthropic"` 或 `"responses"` |

**请求示例**

```bash
curl -X POST "http://127.0.0.1:1933/context/admin/keys/3f9c01/capture/reset" \
  -H "X-API-Key: $OPENVIKING_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"session": "sess_01", "protocol": "chat"}'
```

**返回示例**

```json
{
  "status": "ready",
  "message": "Capture will resync from the next request history"
}
```

**返回字段**：`status`（`"ready"`）与 `message`。密钥或对话不存在返回 `404 not_found`。
**SDK**：仅 HTTP。

## 数据清理

### 删除用户网关数据

`DELETE /context/admin/users/{user_id}/data` · 权限：`Admin / Root`

吊销 `{user_id}` 的全部网关密钥，并删除其网关侧对话状态与请求日志。已写入 OpenViking 的会话和记忆不受影响。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `user_id` | Path | string | 是 | `—` | 目标账号下的用户 ID |
| `account_id` | Query | string | 否 | 调用方账号 | 目标账号（仅 root） |

**请求示例**

```bash
curl -X DELETE "http://127.0.0.1:1933/context/admin/users/alice/data?account_id=team" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**返回示例**

```json
{
  "deleted": true
}
```

**返回字段**：`deleted`（`true`）。普通用户调用返回 `403 forbidden`。
**SDK**：仅 HTTP。

### 删除账号网关数据

`DELETE /context/admin/account/data` · 权限：`Root`

删除目标账号下的全部网关上游、上下文配置、网关密钥、对话状态与请求日志。已写入 OpenViking 的会话和记忆不受影响。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `account_id` | Query | string | 否 | 调用方账号 | 待清理的目标账号 |

**请求示例**

```bash
curl -X DELETE "http://127.0.0.1:1933/context/admin/account/data?account_id=team" \
  -H "X-API-Key: $OPENVIKING_API_KEY"
```

**返回示例**

```json
{
  "deleted": true
}
```

**返回字段**：`deleted`（`true`）。非 root 调用返回 `403 forbidden`。
**SDK**：仅 HTTP。

## 前置服务上游检查 {#host-upstream-checks}

`POST /context/host/upstreams/test` · `POST /context/host/upstreams/models` · 权限：`无需凭证（须用网络策略只放行前置服务）`

开启 [`host_routing: true`](../../agents/gateway/operations.md#host-routing) 后，前置服务可检查网关尚未保存的上游。结果与[测试上游](#测试上游连接或模型)和[拉取模型](#拉取上游模型列表)相同，但不附加 OpenViking 工具，且 Claude 订阅令牌以 `reason: "oauth_credential_unsupported"` 报告。检查不写入任何内容：不保存上游、不写请求记录、不在日志中记录密钥。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `upstream` | Body | object | 是 | `—` | 与 `X-OpenViking-Upstreams` 条目字段相同（`id` 可选） |
| `model` | Body | string | 否 | `null` | 传入时执行模型测试而非连接测试；`/models` 忽略此字段 |

**请求示例**

```bash
curl -X POST "http://127.0.0.1:1935/context/host/upstreams/test" \
  -H "Content-Type: application/json" \
  -d '{"upstream": {"protocol": "chat", "base_url": "https://models.example.com/v1", "api_key": "<provider-key>"}, "model": "example-model"}'

curl -X POST "http://127.0.0.1:1935/context/host/upstreams/models" \
  -H "Content-Type: application/json" \
  -d '{"upstream": {"protocol": "chat", "base_url": "https://models.example.com/v1", "api_key": "<provider-key>"}}'
```

**返回示例**

```json
{
  "ok": true,
  "status": 200,
  "url": "https://models.example.com/v1/chat/completions",
  "kind": "model",
  "reason": "passed"
}
```

**返回字段**：同上。请求体无效时返回 `422 invalid_configuration`，最多指出字段名。
**SDK**：仅 HTTP。

## 错误码（`reason`）

程序应按稳定的顶层 `reason` 字段分支处理，勿依赖英文 `detail`。未归类错误记为 `openviking_http_<status>` 或 `gateway_http_<status>`；网关未启用时返回 `404`。

### 管理 API 错误

| HTTP | `reason` | 说明 |
|---|---|---|
| 400 | `unknown_user`、`unknown_policy`、`unknown_upstream`、`user_required` | 目标对象不存在，或 root 签发密钥未提供 `user_id` 与 `openviking_key` |
| 401 | `management_key_invalid`、`credential_conflict`、`openviking_http_401`、`openviking_identity_missing` | 管理密钥错误、`X-API-Key` 与 `Authorization: Bearer` 密钥冲突，或 OpenViking API Key 被拒绝/无对应身份 |
| 403 | `management_key_required`、`management_key_not_configured`、`trusted_mode_unsupported`、`other_account`、`forbidden`、`root_key_not_allowed` | 请求未携带或部署未设管理密钥、权限不足、越权跨账号或认证模式不支持 |
| 404 | `not_found`、`vlm_import_unavailable` | 对象不存在/不可见，或独立网关调用 VLM 导入 |
| 409 | `in_use`（含 `key_count`）、`user_key_unreadable` | 对象仍被密钥引用，或目标用户密钥仅存哈希需传 `openviking_key` |
| 422 | `invalid_configuration` | 请求体或 `base_url` 非法（绝不回显凭据） |
| 422 | `upstream_address_blocked` | `upstream_egress: public` 下 `base_url` 或 `models_url` 不是 HTTPS 或为非公网 IP |
| 503 | `openviking_unavailable`、`openviking_unreachable`、`openviking_timeout`、`openviking_version_mismatch`（含 `required_version`） | OpenViking 不可达、超时，或版本低于独立网关要求 |

### 模型路由错误 {#model-route-errors}

网关在 `/context/v1/*`、`/context/api/v3/*`、`/context/api/compatible/v1/*` 产生的错误体为 `{"reason": "...", "detail": "...", "request_id": "..."}`（服务商错误原样透传；Responses 路由上的 WebSocket 请求返回空 `426`，日志记为 `websocket_unsupported`）。请求启用[诊断信息](../../agents/gateway/connect-clients.md#response-diagnostics)时，错误体还带 `openviking_diagnostics`。

| 来源 | HTTP 与 `reason` |
|---|---|
| `openviking` | `401` `openviking_key_invalid`、`openviking_identity_missing`；`402` `openviking_not_ordered`；`403` `openviking_forbidden`、`root_key_not_allowed`、`trusted_mode_unsupported`；`429` `openviking_rate_limited`；`503` `openviking_unavailable`、`openviking_timeout`、`openviking_version_mismatch`、`secret_seal_failed`；`502` `secret_unseal_failed`；不定 `openviking_error` |
| `gateway` | `400` `model_missing`、`context_override_invalid`、`host_upstreams_invalid`、`host_profile_invalid`、`peer_invalid`、`session_prefix_invalid`、`secret_seal_invalid_request`；`401` `gateway_key_invalid`、`credential_conflict`、`upstream_key_missing`；`403` `oauth_credential_unsupported`、`model_not_allowed`、`context_override_not_allowed`、`policy_unavailable`、`upstream_url_not_allowed`、`upstream_address_blocked`、`response_upstream_disallowed`、`coding_plan_disabled`；`404` `no_matching_upstream`、`upstream_endpoint_mismatch`、`response_unknown`；`413` `body_too_large`；`415` `compressed_body_unsupported`；`500` `internal_error`；`502` `tool_loop_limit`；`503` `store_unavailable`、`gateway_overloaded`（附 `Retry-After: 1`）；`504` `tool_loop_timeout` |
| `upstream` | `502` `upstream_unreachable`、`upstream_disconnected`、`tool_upstream_invalid`、`tool_upstream_incomplete`、`tool_upstream_stream_error`、`tool_call_invalid`；`504` `upstream_timeout` |

## 相关文档

- [网关配置参考](../config/gateway.md)
- [网关概览](../../agents/gateway/overview.md)
- [Studio 网关管理](../../agents/gateway/studio-management.md)
- [网关运维与排查](../../agents/gateway/operations.md)
