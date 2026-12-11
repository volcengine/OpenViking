---
description: 管理网关上游模型、上下文配置、网关密钥、概览与请求日志的 HTTP API 参考。
---

# OpenViking 网关管理 API

本页提供网关上游、上下文配置（`policies`）、网关密钥、权限、用量概览与请求日志的管理 HTTP 契约。所有路径以 `/gateway/admin/` 开头，嵌入 OpenViking 服务端运行时复用服务端端口（默认 `1933`），独立部署时使用网关端口（默认 `1935`）。模型客户端则调用 `/gateway/v1/*`、`/gateway/api/v3/*` 或 `/gateway/api/compatible/v1/*`（见[接入客户端](../../guides/gateway/connect-clients.md)）。

## 认证与账号范围

请求在 `X-API-Key` 或 `Authorization: Bearer` 中携带 OpenViking API Key（身份缓存 ≤ 30 秒；本地 dev 模式固定为 root `default/default`；不支持 `trusted` 模式）。所有端点均接受可选 `?account_id=<id>`，仅 root 可跨账号指定，admin 和 user 限于本账号。

配置网关管理密钥后，修改/测试上游与上下文配置及导入 VLM 配置必须携带 `X-OpenViking-Gateway-Management-Key`（admin 和 root 亦然；错误密钥直接返回 `401 management_key_invalid`）。管理密钥可单独调用 `/access` 与读写上游/上下文配置（`account_id` 默认 `default`），但签发密钥、读取概览与日志始终需要 OpenViking 身份。

| 操作 | 未设置管理密钥 | 已设置管理密钥 |
|------|----------------|----------------|
| 读取上游与上下文配置 | 本账号用户 | 本账号用户，或单独使用管理密钥（任意账号） |
| 创建/修改/删除上游与配置；测试/拉取模型 | 本账号用户 | 必须携带管理密钥 |
| 导入 OpenViking VLM 配置 | 嵌入部署 root | 必须携带管理密钥（仅嵌入部署） |
| 签发/读取/吊销密钥；重置保存 | user 限本人；admin 限本账号；root 限目标账号 | 同左（管理密钥不附加权限） |
| 读取概览与请求日志 | user 限本人；admin/root 限本账号 | 同左（必须携带 OpenViking 身份） |
| 删除用户 / 账号网关数据 | 用户数据：admin 或 root；账号数据：root | 同左 |

只读视图省略上游的 `api_key`、请求头值和请求头名称（保留 `has_api_key` 和 `auth_mode`）。

## 端点总览

| 方法 | 路径 | 用途 |
|------|------|------|
| GET | `/gateway/admin/access` | 查询调用方权限、角色、账号范围与告警 |
| GET | `/gateway/admin/overview` | 汇总用量、缓存、召回、保存异常、OpenViking 状态与费用（`?today_start=`） |
| GET | `/gateway/admin/logs` | 读取可见最新请求元数据日志，按时间倒序（`?limit=`，1–1000，默认 200） |
| GET | `/gateway/admin/guides` | 获取客户端接入 `base_url` 与 `public_url_configured` |
| GET | `/gateway/admin/tools` | 获取调用方可用的 OpenViking 工具目录（root 复用账号内网关密钥或缓存目录） |
| GET | `/gateway/admin/upstreams` | 列出目标账号的上游 |
| GET | `/gateway/admin/upstreams/{identifier}` | 读取单个上游 |
| PUT | `/gateway/admin/upstreams/{identifier}` | 创建或替换上游 |
| DELETE | `/gateway/admin/upstreams/{identifier}` | 删除无密钥引用的上游（仍被引用返回 `409 in_use`） |
| POST | `/gateway/admin/upstreams/{identifier}/test` | 测试上游连接（`{}`）或模型生成（`{"model":"..."}`） |
| POST | `/gateway/admin/upstreams/{identifier}/models` | 从已保存上游拉取去重后的模型 ID 列表 |
| POST | `/gateway/admin/upstreams/import-vlm` | 将嵌入服务端 VLM 凭据导入为上游 |
| GET | `/gateway/admin/policies` | 列出上下文配置（`policies`） |
| GET | `/gateway/admin/policies/{identifier}` | 读取单个上下文配置 |
| PUT | `/gateway/admin/policies/{identifier}` | 创建或替换上下文配置 |
| DELETE | `/gateway/admin/policies/{identifier}` | 删除无密钥引用的上下文配置（仍被引用返回 `409 in_use`） |
| GET | `/gateway/admin/keys` | 列出可见网关密钥（不含密钥明文） |
| GET | `/gateway/admin/keys/{identifier}` | 读取单个可见网关密钥 |
| POST | `/gateway/admin/keys` | 签发网关密钥（仅此一次返回完整 `key`） |
| DELETE | `/gateway/admin/keys/{identifier}` | 吊销网关密钥（保留用户数据） |
| POST | `/gateway/admin/keys/{identifier}/capture/reset` | 重置对话保存状态，下轮写入新 OpenViking 会话 |
| DELETE | `/gateway/admin/users/{user_id}/data` | 吊销指定用户全部密钥并删除其网关状态与日志 |
| DELETE | `/gateway/admin/account/data` | 删除目标账号全部网关对象、密钥、对话状态与日志 |

## 权限、概览与请求日志

**HTTP API**

```bash
curl "http://127.0.0.1:1933/gateway/admin/access" -H "X-API-Key: $OPENVIKING_API_KEY"
curl "http://127.0.0.1:1933/gateway/admin/overview?today_start=1796000400" -H "X-API-Key: $OPENVIKING_API_KEY"
curl "http://127.0.0.1:1933/gateway/admin/logs?limit=50" -H "X-API-Key: $OPENVIKING_API_KEY"
```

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

独立网关连接公共 OpenViking 服务且未配置管理密钥时，`warnings` 包含 `public_openviking_without_management_key`。

- **请求日志（`/logs`）**：仅记元数据（`event: "request"`、`schema: 2`），不含正文、密钥和错误详情。除 `.../models` 外，每次模型路由请求均写入一条记录，涵盖：
  - 身份与路由：`request_id`、`time`、`received_at`、`method`、`endpoint`（`messages|count_tokens|chat|responses|responses_item|other`）、`kind`（`user|continuation|auxiliary|subagent|count|passthrough`）、`model`、`stream`、`upstream_id`、`credential_id`、`openviking_account`、`session`、`protocol`、`peer`、`session_source`（`header|reply_match|new`）。
  - 状态、转移与错误：`status`（客户端中断为 `499`）、`upstream_attempted`、`upstream_status`、`error_reason`、`error_origin`（`gateway|openviking|upstream|client`）、`error_class`、`upstream_error_code`、`stream_error`、`client_disconnected`、`failover`（`[{upstream_id, status, reason, kind?}]`）、`degradation`、`degradations`、`revocation_reason`、`bookkeeping_failed`。
  - 记忆、工具与压缩：`recall_reason`、`recall_count`、`recall_ms`、`replay_hits`、`capture_status`（`active|disabled|failed`）、`capture_reason`、`capture_messages`、`openviking_session`、`tool_skip_reason`、`tool_stop_reason`、`compaction_failed`、`context_tokens`、`context_window`。
  - 用量与耗时：`input_tokens`（含缓存命中与写入）、`output_tokens`、`cached_tokens`、`cache_write_tokens`、`first_upstream_*` / `hidden_upstream_*`、`upstream_calls[]`（逐次调用的 `kind`、`upstream_id`、`model`、`auth_mode`、原始 `usage` 及状态/错误）、`duration_ms`、`read_ms`、`auth_ms`、`route_ms`、`prepare_ms`、`added_ms`、`upstream_ttfb_ms`、`first_chunk_ms`、`total_ms`、`compaction_ms`。
- **费用估算**：读取时按当前上游 `prices` 与 `currency` 实时计算，不做汇率换算。`/logs` 附加 `estimated_cost`（`{"totals":[{"currency":"USD","amount":0.012}],"partial":false,"includes_summary":false}` 或 `null`；无定价时省略）。`/overview` 汇总最多 `request_log_limit`（默认 `10,000`）条记录，返回 `degradations`、`capture_issues`、`cache_alerts`、`openviking`、`log_retention_days` 及 `cost`（`scope` 在 `?today_start=` 不早于最早加载记录时为 `today` 否则 `recent`、`since`、`request_count`、`totals`、`models`、`usage_reported`、`usage_eligible`）：

```json
{
  "cost": {
    "scope": "recent",
    "since": 1796000400,
    "request_count": 12,
    "totals": [{"currency": "USD", "amount": 0.24}],
    "models": [{"model": "example-model", "currency": "USD", "amount": 0.24}],
    "usage_reported": 8,
    "usage_eligible": 10
  }
}
```

- **进程状态行**：`snapshot_interval_seconds > 0` 时，各网关进程周期输出 JSON 状态行（`event: "snapshot"`、`schema: 1`），包含区间计数（`inflight_requests`、`inflight_streams`、`requests`、`errors`、`degradations`、`stream_errors`、`rejected_overload`、`records_unlogged`、`records_failed`、`records_dropped`、`store_errors`、`openviking`、`capture`），不含租户或请求 ID。

## 上游与上下文配置

ID 由调用方指定。`PUT` 提交完整对象并拒绝未知字段；完整字段定义见[网关配置参考](../config/gateway.md)。

- **上游规则**：`PUT` 省略 `priority` 时保留已存值（新建默认为 `0`）。`failover: true`（默认 `false`）开启从该上游切出的故障转移（须所有网关实例升级后再传此字段）。`api_key` 和 `headers` 只写不读：`base_url` 不变时留空/省略均保留已存凭据（提交 `headers` 对象替换整组，空值项沿用同名旧值）；**修改 `base_url` 会清空已存 `api_key` 及全部请求头值**。可编辑视图返回 `has_api_key` 和 `header_names`。
- **`POST /gateway/admin/upstreams/{identifier}/test`**：需写权限，超时取 `min(upstream_timeout, 60s)`。`{}` 通过 `GET /v1/models` 测连通性；`{"model":"<名称>"}` 发送轻量非流式生成请求（解析别名并附加允许的 OpenViking 工具）。返回 `{ok, kind: "connection"|"model", status?, reason, url, response?}`（失败 `response.body` 上限 16 KiB）。连接测试 `reason`：`passed`/`models_unavailable`/`rate_limited`（`ok: true`），或 `exact_endpoint_untestable`、`upstream_key_missing`、`upstream_key_rejected`、`invalid_response`、`model_request_rejected`、`upstream_unavailable`（`ok: false`）。模型测试额外校验 `coding_plan_blocked`，且 `rate_limited`/`404`/`405` 返回 `ok: false`。
- **`POST /gateway/admin/upstreams/{identifier}/models`**：需写权限，发单次不翻页模型列表请求（Chat/Responses 追加 `/models`；Anthropic 追加 `/v1/models?limit=1000`，默认 `anthropic-version: 2023-06-01`；响应体上限 1 MiB）。返回 `{ok, reason, url, kind: "models", models: string[], status?, truncated?}`，不修改已存上游（`models_unavailable` 与 `rate_limited` 返回 `ok: false`）。
- **`POST /gateway/admin/upstreams/import-vlm`**：仅嵌入部署可用（独立网关返回 `404 vlm_import_unavailable`）。按固定 ID `vlm-<credential id>` 创建或刷新上游，保留网关侧自定义字段（`name`、`enabled`、`priority`、`models`、`aliases`、`context_windows`、`allow_coding_plan`、`failover`、`prices`、`currency`）。返回 `{"imported":[...],"needs_confirmation":[...],"skipped":[{"id":"...","reason":"openai_codex|litellm_no_api_base|litellm_unsupported_route|invalid_configuration"}]}`。

**HTTP API**

```bash
curl -X PUT "http://127.0.0.1:1933/gateway/admin/upstreams/openai?account_id=team" \
  -H "X-OpenViking-Gateway-Management-Key: $GATEWAY_MANAGEMENT_KEY" -H "Content-Type: application/json" \
  -d '{"name":"OpenAI","protocol":"chat","base_url":"https://api.openai.com/v1","api_key":"<provider-key>"}'

curl -X POST "http://127.0.0.1:1933/gateway/admin/upstreams/openai/test" \
  -H "X-OpenViking-Gateway-Management-Key: $GATEWAY_MANAGEMENT_KEY" -H "Content-Type: application/json" \
  -d '{"model":"gpt-4o-mini"}'
```

## 网关密钥与数据删除

网关密钥不可修改（无 `PUT`），变更配置须重新签发并吊销旧密钥。给自己签发时复用调用方 OpenViking 密钥；admin/root 为他人签发时向 OpenViking 读取该用户密钥（仅存哈希时返回 `409 user_key_unreadable`，须传 `openviking_key`）。除本地 dev 的 `default/default` 外，root API Key 不可绑定网关密钥。绑定的用户删除或轮换密钥后，对应网关密钥自动失效删除。

**`POST /gateway/admin/keys` 请求体**

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `name` | string | 是 | 显示名称 |
| `policy_id` | string | 是 | 绑定的上下文配置 ID |
| `upstream_ids` | string[] | 是 | 允许使用的上游 ID 列表（至少一个） |
| `models` | string[] | 否 | 允许的模型名/别名列表（`[]` 表示不限） |
| `user_id` | string | 否 | 归属 OpenViking 用户（默认调用方本人；root 须指定或传 `openviking_key`） |
| `openviking_key` | string | 否 | 服务端无法读取明文时显式传入的目标用户 OpenViking API Key |
| `default_peer_id` | string | 否 | 请求未携带 `X-OpenViking-Actor-Peer` 时的默认 Peer |

**HTTP API**

```bash
curl -X POST "http://127.0.0.1:1933/gateway/admin/keys?account_id=team" \
  -H "X-API-Key: $OPENVIKING_API_KEY" -H "Content-Type: application/json" \
  -d '{"name":"Alice laptop","user_id":"alice","policy_id":"default","upstream_ids":["openai"]}'
```

```json
{
  "id": "3f9c01",
  "name": "Alice laptop",
  "user_id": "alice",
  "policy_id": "default",
  "upstream_ids": ["openai"],
  "models": [],
  "prefix": "ovgw_Xk2pQ7a",
  "created_at": 1760000000.0,
  "revision": 1,
  "key": "ovgw_Xk2pQ7a_secret"
}
```

- **重置保存（`POST /gateway/admin/keys/{identifier}/capture/reset`）**：请求体 `{"session":"<id>","protocol":"chat|anthropic|responses"}`，成功返回 `{"status":"ready","message":"..."}`（不存在返回 `404 not_found`），下轮结束时将完整历史写入新 OpenViking 会话。
- **删除数据（`DELETE /gateway/admin/users/{user_id}/data`、`DELETE /gateway/admin/account/data`）**：清理网关侧对话状态、日志与密钥（账号级同时清理上游与配置），不影响已写入 OpenViking 的会话和记忆。

## 错误码（`reason`）

程序应按顶层 `reason` 分支处理，勿匹配英文 `detail`。未归类错误记为 `openviking_http_<status>` 或 `gateway_http_<status>`；网关未启用时返回 `404`。

### 管理 API 错误

| HTTP | `reason` | 说明 |
|------|----------|------|
| 400 | `unknown_user`、`unknown_policy`、`unknown_upstream`、`user_required` | 目标对象不存在，或 root 签发密钥未提供 `user_id`/`openviking_key` |
| 401 | `management_key_invalid`、`openviking_http_401`、`openviking_identity_missing` | 管理密钥错误，或 OpenViking API Key 被拒绝/无对应身份 |
| 403 | `management_key_required`、`trusted_mode_unsupported`、`other_account`、`forbidden`、`root_key_not_allowed`、`vlm_import_forbidden` | 权限不足、越权跨账号或认证模式不支持 |
| 404 | `not_found`、`vlm_import_unavailable` | 对象不存在/不可见，或独立网关调用 VLM 导入 |
| 409 | `in_use`（含 `key_count`）、`user_key_unreadable` | 对象仍被密钥引用，或目标用户密钥仅存哈希需传 `openviking_key` |
| 422 | `invalid_configuration` | 请求体或 `base_url` 非法（不回显凭据） |
| 503 | `openviking_unavailable`、`openviking_unreachable`、`openviking_timeout`、`openviking_version_mismatch`（含 `required_version`） | OpenViking 不可达、超时，或版本低于独立网关最低要求 |

### 模型路由错误

网关在 `/gateway/v1/*`、`/gateway/api/v3/*`、`/gateway/api/compatible/v1/*` 产生的错误体为 `{"reason":"...","detail":"...","request_id":"..."}`（服务商错误原样透传；Responses 路由上的 WebSocket 请求返回空 `426`，日志记为 `websocket_unsupported`）。

| 来源 | HTTP 与 `reason` |
|------|------------------|
| `openviking` | `401` `openviking_key_invalid`、`openviking_identity_missing`；`402` `openviking_not_ordered`；`403` `openviking_forbidden`、`root_key_not_allowed`、`trusted_mode_unsupported`；`429` `openviking_rate_limited`；`503` `openviking_unavailable`、`openviking_timeout`、`openviking_version_mismatch`、`secret_seal_failed`；`502` `secret_unseal_failed`；不定 `openviking_error` |
| `gateway` | `400` `model_missing`、`context_override_invalid`、`peer_invalid`、`secret_seal_invalid_request`；`401` `gateway_key_invalid`、`upstream_key_missing`；`403` `oauth_credential_unsupported`、`model_not_allowed`、`context_override_not_allowed`、`policy_unavailable`、`upstream_url_not_allowed`、`response_upstream_disallowed`、`coding_plan_disabled`；`404` `no_matching_upstream`、`upstream_endpoint_mismatch`、`response_unknown`；`413` `body_too_large`；`415` `compressed_body_unsupported`；`500` `internal_error`；`502` `tool_loop_limit`；`503` `store_unavailable`、`gateway_overloaded`（附 `Retry-After: 1`）；`504` `tool_loop_timeout` |
| `upstream` | `502` `upstream_unreachable`、`upstream_disconnected`、`tool_upstream_invalid`、`tool_upstream_incomplete`、`tool_upstream_stream_error`、`tool_call_invalid`；`504` `upstream_timeout` |

## 相关文档

- [网关配置参考](../config/gateway.md)
- [网关概览](../../guides/gateway/overview.md)
- [Studio 网关管理](../../guides/gateway/studio-management.md)
- [网关运维与排查](../../guides/gateway/operations.md)
