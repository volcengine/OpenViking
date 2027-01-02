---
description: 会话生命周期、消息写入、上下文用量、两阶段提交归档、历史检索与外置工具结果的 HTTP API 与 SDK 参考。
---

# 会话 API

会话用于保存对话消息、统计上下文用量，并在提交归档后触发后台长期记忆提取。所有会话接口均按当前认证用户隔离，使用规范 URI `viking://user/{user_id}/sessions/{session_id}`（基于 URI 的接口同样接受个人目录别名 `viking://~/sessions/{session_id}`）。

鉴权、SDK 初始化、标准响应格式和错误码见 [HTTP API 与 SDK 约定](overview.md)；操作流程与 Working Memory 说明见 [记忆与会话指南](../../features/memory-and-sessions.md)。

## 端点总览

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| `POST` | `/api/v1/sessions` | `USER / ADMIN` | 创建会话 |
| `GET` | `/api/v1/sessions` | `USER / ADMIN` | 列出当前用户全部会话 |
| `GET` | `/api/v1/sessions/{session_id}` | `USER / ADMIN` | 获取会话元数据与用量统计 |
| `PATCH` | `/api/v1/sessions/{session_id}/config` | `USER / ADMIN` | 部分更新会话可变配置 |
| `DELETE` | `/api/v1/sessions/{session_id}` | `USER / ADMIN` | 删除会话及其归档 |
| `POST` | `/api/v1/sessions/{session_id}/messages` | `USER / ADMIN` | 添加单条消息 |
| `POST` | `/api/v1/sessions/{session_id}/messages/batch` | `USER / ADMIN` | 批量添加 1–100 条消息 |
| `POST` | `/api/v1/sessions/{session_id}/commit` | `USER / ADMIN` | 归档消息并排队后台记忆提取 |
| `GET` | `/api/v1/sessions/{session_id}/context` | `USER / ADMIN` | 按 token 预算组装上下文 |
| `GET` | `/api/v1/sessions/{session_id}/archives/{archive_id}` | `USER / ADMIN` | 读取单个归档与 SHA-256 哈希 |
| `POST` | `/api/v1/sessions/{session_id}/archives/{archive_id}/retry` | `USER / ADMIN` | 重试失败或无持有者的 Phase 2 |
| `POST` | `/api/v1/sessions/history` | `USER / ADMIN` | 搜索、读取或概览已保存历史 |
| `GET` | `/api/v1/sessions/{session_id}/tool-results` | `USER / ADMIN` | 列出外置工具结果 |
| `GET` | `/api/v1/sessions/{session_id}/tool-results/{tool_result_id}` | `USER / ADMIN` | 按 Unicode 字符范围读取外置工具结果 |
| `GET` | `/api/v1/sessions/{session_id}/tool-results/{tool_result_id}/search?q={q}` | `USER / ADMIN` | 在单个外置工具结果内搜索 |

## 会话生命周期

### 创建会话

`POST /api/v1/sessions` · 权限：`USER / ADMIN`

创建新会话（自动生成或使用指定 ID），可选配置记忆策略、提取默认标签与自动提交策略。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `session_id` | Body | string | 否 | 自动生成 | 自定义会话 ID |
| `memory_policy` | Body | object | 否 | `null` | `self`/`peer` 开关、`working_memory.enabled`（`false`）与 `memory_types`（`null` 允许所有已启用 schema；含 `experiences` 会激活 `cases` 和 `trajectories`，否则显式传入的 `cases`/`trajectories` 被忽略）。开关须为 JSON 布尔值 |
| `auto_commit_policy` | Body | object | 否 | 继承默认 | 合并到默认值并按范围裁剪：`pending_token_threshold`（`150000`，`0`–`1000000`）、`message_count_threshold`（`100`，`0`–`1000`）、`idle_timeout_seconds`（`86400`，`0` 或 `300`–`604800`；另需服务端开启 `memory.session_auto_commit.enabled`，触发时归档全部积压）、`keep_recent_count`（`0`，`0`–`500`）、`min_commit_interval_seconds`（`0`，`0`–`604800`）。省略时继承服务端默认配置 |
| `memory_extraction_config` | Body | object | 否 | `null` | 默认记忆提取配置，如 `{"events": {"tags": ["team=search"]}}`（严格 `key=value` 字符串） |
| `telemetry` | Body | bool \| object | 否 | `false` | 传 `true` 或 `{"summary": true}` 时返回操作遥测摘要 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/sessions \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"session_id": "a1b2c3d4", "auto_commit_policy": {"message_count_threshold": 40, "keep_recent_count": 10}}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "uri": "viking://user/alice/sessions/a1b2c3d4",
    "user": {"account_id": "default", "user_id": "alice"},
    "auto_commit_policy": {"pending_token_threshold": 150000, "message_count_threshold": 40, "idle_timeout_seconds": 86400, "keep_recent_count": 10, "min_commit_interval_seconds": 0},
    "memory_extraction_config": {"events": {"tags": []}}
  }
}
```

**返回字段**：`session_id`、规范 `uri`、`user`、生效的 `auto_commit_policy`（禁用时为 `null`）、生效的 `memory_extraction_config` 及可选顶层 `telemetry`。常见错误：`400 INVALID_ARGUMENT`（未知策略键、`idle_timeout_seconds` 位于 `1`–`299`、未知 `memory_types` 或标签格式非法）。
**SDK**：Python `client.create_session(session_id=..., options=...)` · TypeScript `client.createSession(options)` · Go `client.CreateSession(ctx, opts)`

### 列出会话

`GET /api/v1/sessions` · 权限：`USER / ADMIN`

列出当前认证用户拥有的全部会话。

**请求参数**：无。

**请求示例**

```bash
curl http://localhost:1933/api/v1/sessions -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": [
    {"session_id": "a1b2c3d4", "uri": "viking://user/alice/sessions/a1b2c3d4", "is_dir": true},
    {"session_id": "e5f6g7h8", "uri": "viking://user/alice/sessions/e5f6g7h8", "is_dir": true}
  ]
}
```

**返回字段**：`result[]` 每项包含 `session_id`、规范 `uri` 与 `is_dir`。
**SDK**：Python `client.list_sessions()` · TypeScript `client.listSessions()` · Go `client.ListSessions(ctx)`

### 获取会话详情

`GET /api/v1/sessions/{session_id}` · 权限：`USER / ADMIN`

获取会话元数据、当前与累计消息数、token 用量、记忆提取计数及生效配置。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `session_id` | Path | string | 是 | — | 会话 ID |
| `auto_create` | Query | bool | 否 | `false` | 会话不存在时是否自动创建；为 `false` 时返回 `404 NOT_FOUND` |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/sessions/a1b2c3d4?auto_create=false" -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "uri": "viking://user/alice/sessions/a1b2c3d4",
    "created_at": "2026-03-23T10:00:00+08:00",
    "updated_at": "2026-03-23T11:30:00+08:00",
    "message_count": 5,
    "total_message_count": 20,
    "commit_count": 3,
    "pending_tokens": 450,
    "memories_extracted": {"profile": 1, "preferences": 2, "events": 1, "total": 4},
    "last_commit_at": "2026-03-23T11:00:00+08:00",
    "llm_token_usage": {"prompt_tokens": 5200, "completion_tokens": 1800, "total_tokens": 7000, "cached_tokens": 1200, "reasoning_tokens": 800},
    "user": {"account_id": "default", "user_id": "alice"},
    "auto_commit_policy": null,
    "memory_extraction_config": {"events": {"tags": []}}
  }
}
```

**返回字段**：`message_count`（当前未归档消息数）、`total_message_count`（累计归档与活跃消息数，旧会话可能省略）、`commit_count`、`pending_tokens`、`memories_extracted`、`llm_token_usage`、`auto_commit_policy`（禁用时为 `null`）与 `memory_extraction_config`。常见错误：不存在且 `auto_create=false` 时返回 `404 NOT_FOUND`。
**SDK**：Python `client.get_session(session_id, auto_create=False)` · TypeScript `client.getSession(sessionId, autoCreate)` · Go `client.GetSession(ctx, sessionID, opts)`

### 更新会话配置

`PATCH /api/v1/sessions/{session_id}/config` · 权限：`USER / ADMIN`

部分更新会话的记忆提取默认配置或 `auto_commit_policy`（仅 `/config` 子路径接受 `PATCH`）。保存 `auto_commit_policy` 会立即检查现有积压，超阈值时在后台触发自动提交。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `session_id` | Path | string | 是 | — | 会话 ID |
| `memory_extraction_config` | Body | object | 否 | 省略 | 支持 `events.tags`（`key=value`，保留输入大小写，去空白并按精确键去重；`[]` 清空；省略保持不变） |
| `auto_commit_policy` | Body | object \| `null` | 否 | 省略 | 传 object 仅合并传入字段并沿用创建边界（子字段不可为 `null`）；传 `null` 禁用自动提交；省略保持不变 |
| `telemetry` | Body | bool \| object | 否 | `false` | 是否返回操作遥测摘要 |

**请求示例**

```bash
curl -X PATCH http://localhost:1933/api/v1/sessions/a1b2c3d4/config \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"memory_extraction_config": {"events": {"tags": ["team=search"]}}, "auto_commit_policy": {"message_count_threshold": 25}}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "auto_commit_policy": {"pending_token_threshold": 150000, "message_count_threshold": 25, "idle_timeout_seconds": 86400, "keep_recent_count": 0, "min_commit_interval_seconds": 0},
    "memory_extraction_config": {"events": {"tags": ["team=search"]}}
  }
}
```

**返回字段**：`session_id`、生效的 `auto_commit_policy`（禁用时为 `null`）与 `memory_extraction_config`。空对象 `{}` 为合法无操作请求。常见错误：`404 NOT_FOUND`、`400 INVALID_ARGUMENT`（未知字段或策略子字段为 `null`）。
**SDK**：Python `client.update_session_config(session_id, options=...)` · TypeScript `client.updateSessionConfig(sessionId, options)` · Go `client.UpdateSessionConfig(ctx, sessionID, opts)`

### 删除会话

`DELETE /api/v1/sessions/{session_id}` · 权限：`USER / ADMIN`

永久删除会话目录、活跃消息、归档历史与会话审计记录，无自动撤销。已提取的长期记忆与会话级隐私配置（`category=session`、`target_key=session_id`）保留。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `session_id` | Path | string | 是 | — | 要删除的会话 ID |

**请求示例**

```bash
curl -X DELETE http://localhost:1933/api/v1/sessions/a1b2c3d4 -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {"session_id": "a1b2c3d4"}
}
```

**返回字段**：被删除会话的 `session_id`。常见错误：会话不存在时返回 `404 NOT_FOUND`。
**SDK**：Python `client.delete_session(session_id)` · TypeScript `client.deleteSession(sessionId)` · Go `client.DeleteSession(ctx, sessionID)`

## 消息写入

### 添加单条消息

`POST /api/v1/sessions/{session_id}/messages` · 权限：`USER / ADMIN`

向会话追加单条消息（会话不存在时自动创建），并在写入后检查自动提交阈值。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `session_id` | Path | string | 是 | — | 会话 ID |
| `role` | Body | string | 是 | — | `"user"` 或 `"assistant"` |
| `content` | Body | string | 条件必填 | `null` | 纯文本消息；与 `parts` 二选一，同时传入时以 `parts` 为准 |
| `parts` | Body | object[] | 条件必填 | `null` | 结构化片段字典数组（Python SDK 亦接受 `TextPart`/`ImagePart`/`ContextPart`/`ToolPart`）：`text`（`text`）、`image_url`（`image_url: {"url", "detail"}`，记忆提取时可由 VLM 描述）、`context`（`uri`、`context_type`：`resource`\|`memory`\|`skill`、`abstract`）、`tool`（`tool_id`、`tool_name`、`skill_uri`、`tool_input`、`tool_status`：`pending`\|`running`\|`completed`\|`error`、`tool_output`） |
| `peer_id` | Body | string | 否 | `null` | 稳定交互对象 ID |
| `interrupted` | Body | bool | 否 | `false` | 助手回复中途中断时设为 `true`（历史读取时保留） |
| `created_at` | Body | string | 否 | `null` | 可选 ISO 8601 时间戳 |
| `client_message_id` | Body | UUID | 否 | `null` | 可选的投递 UUID，会话内每条新消息使用不同的值 |
| `turn_id` | Body | string | 否 | `null` | 逻辑轮次 ID |
| `message_kind` | Body | string | 否 | `null` | `"user_query"`、`"assistant_step"`、`"tool_transport"` 或 `"checkpoint"` |
| `source_message_ids` | Body | string[] | 否 | `null` | 关联的源消息 ID 列表 |
| `telemetry` | Body | bool \| object | 否 | `false` | 是否返回操作遥测摘要 |

在支持 `client_message_id` 的服务端，重试时请复用原 UUID 和消息字段，批量发送后逐条重试也一样。消息归档后重试仍不会新增记录。复用同一 UUID 但更改消息字段（不含遥测）会返回 HTTP 409，整批消息均不写入。主动再次发送相同文本时，请使用新 UUID。省略此字段时仍按原方式追加消息。旧版服务端可能忽略此字段。

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"role": "assistant", "parts": [{"type": "text", "text": "Use OAuth 2.0."}, {"type": "context", "uri": "viking://resources/docs/auth/", "context_type": "resource", "abstract": "Auth guide"}]}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {"session_id": "a1b2c3d4", "message_count": 2, "pending_tokens": 184}
}
```

**返回字段**：`session_id`、`message_count`（当前活跃消息数）与 `pending_tokens`（写入后未提交 token 数）。常见错误：`400 INVALID_ARGUMENT`（缺少 `content` 与 `parts`、片段结构或 URI 非法）。
**SDK**：Python `client.add_message(session_id, role, content=..., parts=..., peer_id=..., options=...)` · TypeScript `client.addMessage(sessionId, message)` · Go `client.AddMessage(ctx, sessionID, role, opts)`

### 批量添加消息

`POST /api/v1/sessions/{session_id}/messages/batch` · 权限：`USER / ADMIN`

在单次请求中批量追加 1–100 条消息（会话不存在时自动创建），并在整批写入完成后评估一次自动提交阈值。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `session_id` | Path | string | 是 | — | 会话 ID |
| `messages` | Body | object[] | 是 | — | 1–100 条消息对象，字段与「添加单条消息」一致（`role`、`content`/`parts`、`peer_id`、`interrupted`、`created_at`、`turn_id`、`client_message_id`、`message_kind`、`source_message_ids`） |
| `telemetry` | Body | bool \| object | 否 | `false` | 是否返回操作遥测摘要 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages/batch \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"messages": [{"role": "user", "content": "How do I authenticate?"}, {"role": "assistant", "content": "Use X-API-Key or Bearer tokens."}]}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {"session_id": "a1b2c3d4", "message_count": 5, "added": 2, "pending_tokens": 420}
}
```

**返回字段**：`session_id`、`message_count`（当前活跃消息数）、`added`（本次写入条数）与 `pending_tokens`。常见错误：`400 INVALID_ARGUMENT`（超过 100 条或单条消息字段非法）。
**SDK**：Python `client.batch_add_messages(session_id, messages, options=...)` · TypeScript `client.batchAddMessages(sessionId, messages, options)` · Go `client.BatchAddMessages(ctx, sessionID, messages, opts)`

## 提交、上下文与归档

### 提交会话

`POST /api/v1/sessions/{session_id}/commit` · 权限：`USER / ADMIN`

执行两阶段提交：Phase 1 同步按保留策略归档消息并返回 `task_id`；Phase 2 异步执行长期记忆提取（写入 `memory_diff.json`，见[记忆与 Agent 进化 API](memory.md)），仅在启用 Working Memory 时生成摘要，同会话按归档序号串行执行（`archive_N+1` 等待 `archive_N/.done`）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `session_id` | Path | string | 是 | — | 要提交的会话 ID |
| `keep_recent_count` | Body | int | 否 | `0` | 提交后保留为活跃状态的最近消息数（`0`–`10000`；`0` 归档全部） |
| `enable_working_memory` | Body | bool \| `null` | 否 | `null` | 仅覆盖本次 WM 开关；`null` 按 `.meta.json` → `settings/user_config.json` → 内核默认值（`false`）解析，拒绝非布尔值 |
| `reset_context` | Body | bool | 否 | `false` | 仅 HTTP：归档全部消息并追加 `context_reset` 空边界 `.done`，阻断后续摘要继承重置前 overview；要求 `keep_recent_count=0` 且不设 `retention_mode` |
| `retention_mode` | Body | `"turn_budget"` | 否 | `null` | 启用逻辑轮次保留；设置 `keep_recent_turn_count`、`retained_message_token_budget` 或 `min_raw_tail_steps` 时必填 |
| `keep_recent_turn_count` | Body | int | 否 | `null` | 最多保留的最新逻辑用户轮次数（`0`–`10000`） |
| `retained_message_token_budget` | Body | int | 否 | `null` | 保留原文消息与 checkpoint 的 token 预算（`>= 1`） |
| `min_raw_tail_steps` | Body | int | 否 | `null` | 至少原样保留的最新原子助手步骤数（`0`–`10000`） |
| `session_window_context` | Body | int | 否 | `null` | 用于推导 WM 预算的模型上下文窗口（`>= 1`） |
| `summary_token_ratio` | Body | float | 否 | `null` | WM 摘要预算占 `session_window_context` 的比例（`> 0`） |
| `retained_token_ratio` | Body | float | 否 | `null` | 保留原文预算占 `session_window_context` 的比例（`> 0`） |
| `reasoning_effort` | Body | string | 否 | `null` | 透传给 WM 生成的推理强度参数 |
| `extraction_metadata` | Body | object | 否 | `null` | `{"event": {"tags": ["key=value"]}}` 覆盖会话默认事件标签（`[]` 禁用默认标签注入） |
| `telemetry` | Body | bool \| object | 否 | `false` | 是否返回操作遥测摘要 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/commit \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"keep_recent_count": 0}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "status": "accepted",
    "task_id": "tsk_01j9x",
    "archive_uri": "viking://user/alice/sessions/a1b2c3d4/history/archive_001",
    "archived": true,
    "effective_enable_working_memory": false
  }
}
```

**返回字段**：产生归档时返回 `status: "accepted"`、`task_id`、`archive_uri`、`archived: true` 与 `effective_enable_working_memory`，须轮询 `GET /api/v1/tasks/{task_id}`（[后台任务 API](system-and-ops.md)）至 `completed` 并显式处理 `failed`/`cancelled`。空会话或全部消息处于保留窗口时返回 `status: "skipped"`、`task_id: null`、`archive_uri: null`、`archived: false` 与 `reason`。提取记忆中提及 `viking://resources/...` 时会保留为 Markdown 链接并记录至 `MEMORY_FIELDS.resource_refs`。原独立 `extract` 端点已移除。常见错误：若更早归档失败且无 `.done` 返回 `412 FAILED_PRECONDITION`；参数组合冲突返回 `400 INVALID_ARGUMENT`。
**SDK**：Python `client.commit_session(session_id, keep_recent_count=..., options=...)` · TypeScript `client.commitSession(sessionId, options)` · Go `client.CommitSession(ctx, sessionID, opts)`

### 获取会话上下文

`GET /api/v1/sessions/{session_id}/context` · 权限：`USER / ADMIN`

按 `token_budget` 组装可直接送入 LLM 的会话上下文：优先为未完成归档与活跃消息分配预算，剩余预算分配给 `latest_archive_overview`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `session_id` | Path | string | 是 | — | 会话 ID |
| `token_budget` | Query | int | 否 | `128000` | 非负总 token 预算（`>= 0`） |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/sessions/a1b2c3d4/context?token_budget=128000" -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "latest_archive_overview": "# Session Summary\n\nUser configured deployment and auth.",
    "pre_archive_abstracts": [],
    "messages": [
      {"id": "msg_live_1", "role": "user", "parts": [{"type": "text", "text": "Next step?"}], "created_at": "2026-03-24T09:10:11Z"}
    ],
    "estimatedTokens": 29,
    "stats": {"totalArchives": 2, "includedArchives": 0, "droppedArchives": 2, "failedArchives": 0, "activeTokens": 10, "archiveTokens": 19}
  }
}
```

**返回字段**：`latest_archive_overview`（预算允许时的最新已完成归档概览）、`pre_archive_abstracts`（兼容字段固定返回 `[]`，请直接检查 `latest_archive_overview` 而非 `stats.includedArchives`）、`messages`（未完成归档与活跃消息）、`estimatedTokens` 与 `stats`。常见错误：`400 INVALID_ARGUMENT`（`token_budget < 0`）、`404 NOT_FOUND`。
**SDK**：Python `client.get_session_context(session_id, token_budget=128000)` · TypeScript `client.getSessionContext(sessionId, tokenBudget)` · Go `client.GetSessionContext(ctx, sessionID, tokenBudget)`

### 读取会话归档

`GET /api/v1/sessions/{session_id}/archives/{archive_id}` · 权限：`USER / ADMIN`

读取单个归档的状态、摘要、原始消息列表与 `messages_sha256`（失败与待处理归档同样返回原文供重试前检查）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `session_id` | Path | string | 是 | — | 会话 ID |
| `archive_id` | Path | string | 是 | — | 归档 ID，如 `archive_002` |

**请求示例**

```bash
curl http://localhost:1933/api/v1/sessions/a1b2c3d4/archives/archive_002 -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "archive_id": "archive_002",
    "status": "completed",
    "abstract": "User discussed deployment and authentication setup.",
    "overview": "# Session Summary\n\nUser discussed deployment and auth setup.",
    "messages_sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    "messages": [
      {"id": "msg_archive_1", "role": "user", "parts": [{"type": "text", "text": "How should I deploy this service?"}], "created_at": "2026-03-24T08:55:01Z"}
    ]
  }
}
```

**返回字段**：`status`（`"completed"` \| `"failed"` \| `"pending"`）、`abstract` 与 `overview`（关闭 WM 的已完成归档为空串，读取时不补生成）、`messages_sha256`（原样传给「重试会话归档」）、`messages[]` 及失败归档附带的 `failure`。常见错误：归档不存在、损坏或已完成归档缺少必需 overview 时返回 `404 NOT_FOUND`。
**SDK**：Python `client.get_session_archive(session_id, archive_id)` · TypeScript `client.getSessionArchive(sessionId, archiveId)` · Go `client.GetSessionArchive(ctx, sessionID, archiveID)`

### 重试会话归档

`POST /api/v1/sessions/{session_id}/archives/{archive_id}/retry` · 权限：`USER / ADMIN`

通过 `messages.jsonl` 的 SHA-256 哈希校验，为失败或无持有者的 Phase 1 就绪归档重新排队 Phase 2。重试不会重建后续归档的 Working Memory，且旧消息会基于当前记忆状态重新合并（重试后请检查 `memory_diff.json`）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `session_id` | Path | string | 是 | — | 会话 ID |
| `archive_id` | Path | string | 是 | — | 归档 ID，须匹配 `^archive_[0-9]+$` |
| `expected_messages_sha256` | Body | string | 是 | — | 从「读取会话归档」原样复制的 64 位小写十六进制 `messages_sha256` |
| `allow_ownerless_ready` | Body | bool | 否 | `false` | 允许恢复无队列或任务持有者的 Phase 1 就绪归档 |
| `allow_cancelled_failure` | Body | bool | 否 | `false` | 允许重试失败原因为取消（cancelled）的归档 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/archives/archive_002/retry \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"expected_messages_sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "status": "accepted",
    "task_id": "0b6c1234",
    "archive_uri": "viking://user/alice/sessions/a1b2c3d4/history/archive_002",
    "previous_task_id": "9f1e5678",
    "recovery_kind": "failed",
    "completed_memory_steps": {}
  }
}
```

**返回字段**：轮询 `GET /api/v1/tasks/{task_id}` 至 `completed`；`completed_memory_steps` 中已落盘的步骤不会重复应用。归档仍被持有时返回 `status: "skipped"`（`reason` 为 `already_covered`、`archive_owned`、`session_busy`）。常见错误：已完成、哈希不匹配、未放行的取消类失败或缺少持久进度的 `memory_diff.json` 返回 `412 FAILED_PRECONDITION`。
**SDK**：仅 HTTP（无 Python / TypeScript / Go 封装）

## 会话历史检索

### 检索会话历史

`POST /api/v1/sessions/history` · 权限：`USER / ADMIN`

对所有含 `messages.jsonl` 的归档与去重后的活跃尾部执行只读线性扫描，自动展开外置工具输出并应用读取时隐私脱敏（不创建会话；与 MCP 工具 `session_history` 共用服务端实现）。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `action` | Body | string | 是 | — | `"search"`、`"read"` 或 `"overview"` |
| `session` | Body | string | 是 | — | 逗号分隔会话 ID，从新到旧（最多使用前 10 个，最长 2,000 字符） |
| `query` | Body | string | 条件必填 | `""` | `search` 必填：不区分大小写字面量搜索（最长 500 字符；多词无命中时回退至包含全部词的条目） |
| `role` | Body | string | 否 | `""` | `search` 过滤：`"user"`、`"assistant"` 或 `"tool"`（仅含工具结果的 user 消息计作 `"tool"`） |
| `from_id` | Body | string | 否 | `""` | `search` 闭区间起始条目 ID（最长 140 字符） |
| `to_id` | Body | string | 否 | `""` | `search` 闭区间结束条目 ID（最长 140 字符） |
| `id` | Body | string | 条件必填 | `""` | `read` 必填：条目 ID `<sha256前6位>#<序号>`（亦接受 `#<序号>` 或 `<序号>`；`turn_budget` 下活跃尾部带 `~` 前缀） |
| `before` | Body | int | 否 | `0` | `read` 向前附带的相邻条目数（`0`–`20`，每条约 400 token 上限） |
| `after` | Body | int | 否 | `0` | `read` 向后附带的相邻条目数（`0`–`20`，每条约 400 token 上限） |
| `offset` | Body | int | 否 | `0` | `read` 渲染文本起始字符偏移（可直接复用 `search` 的 `@offset`） |
| `limit` | Body | int | 否 | 依动作而定 | `search`：最大行数（`20`，上限 `50`）；`read`：最大字符数（`4000`，上限 `16000`）；`overview`：最大归档行数（`10`，上限 `30`） |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/sessions/history \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"action": "search", "session": "a1b2c3d4", "query": "ECONNREFUSED", "limit": 5}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "text": "Session a1b2c3d4 = 7dcf40: 3 items (7dcf40#1 to 7dcf40#3).\n[7dcf40#2 @150] assistant · 2026-11-01T10:00:10Z\n| Error: connect ECONNREFUSED 10.0.3.7:5432",
    "ids": ["7dcf40#2"],
    "has_more": false
  }
}
```

**返回字段**：`text`（面向模型的渲染文本，单次扫描上限约 32 MB、返回上限约 4,000 token，<code v-pre>{{ov_privacy:…}}</code> 占位符永不还原）、`ids[]` 与 `has_more`。缺少会话或参数非法时以 HTTP `200` 将诊断信息写入 `result.text`。
**SDK**：HTTP 与 MCP `session_history`（无 Python / TypeScript / Go 封装）

## 外置工具结果

### 列出外置工具结果

`GET /api/v1/sessions/{session_id}/tool-results` · 权限：`USER / ADMIN`

列出会话消息中因体积过大而被外置保存的工具结果清单。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `session_id` | Path | string | 是 | — | 会话 ID |
| `tool_name` | Query | string | 否 | `null` | 按工具名称过滤 |
| `limit` | Query | int | 否 | `50` | 最大返回条数（`>= 1`） |

**请求示例**

```bash
curl --get http://localhost:1933/api/v1/sessions/a1b2c3d4/tool-results \
  -H "X-API-Key: your-key" --data-urlencode "tool_name=search" --data-urlencode "limit=50"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "tool_results": [
      {
        "tool_result_id": "tr_search_a1b2c3",
        "tool_name": "search",
        "original_chars": 48210,
        "preview_chars": 2000,
        "mime_type": "text/plain",
        "synopsis_kind": "text",
        "storage_uri": "viking://user/alice/sessions/a1b2c3d4/tool-results/tr_search_a1b2c3",
        "offset_unit": "unicode_code_point"
      }
    ]
  }
}
```

**返回字段**：`tool_results[]` 包含 `tool_result_id`、`tool_name`、`original_chars`、`preview_chars`、`mime_type`、`synopsis_kind`、`storage_uri` 与 `offset_unit`。常见错误：会话不存在时返回 `404 NOT_FOUND`。
**SDK**：仅 HTTP（无 Python / TypeScript / Go 封装）

### 读取外置工具结果

`GET /api/v1/sessions/{session_id}/tool-results/{tool_result_id}` · 权限：`USER / ADMIN`

按 Unicode 码位范围分段读取单个外置工具结果。返回文本中的敏感值可能以占位符形式展示，如需还原请通过[内容 API](content.md)读取对应文件。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `session_id` | Path | string | 是 | — | 会话 ID |
| `tool_result_id` | Path | string | 是 | — | 外置工具结果 ID |
| `offset` | Query | int | 否 | `0` | 起始 Unicode 字符偏移（`>= 0`） |
| `limit` | Query | int | 否 | `20000` | 最大返回 Unicode 字符数（`>= 0`，传 `-1` 读至结尾） |
| `include_metadata` | Query | bool | 否 | `true` | 是否在响应中附带 `metadata` |

**请求示例**

```bash
curl --get http://localhost:1933/api/v1/sessions/a1b2c3d4/tool-results/tr_search_a1b2c3 \
  -H "X-API-Key: your-key" --data-urlencode "offset=0" --data-urlencode "limit=20000"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "tool_result_id": "tr_search_a1b2c3",
    "content": "A chunk of the tool output...",
    "offset": 0,
    "limit": 20000,
    "offset_unit": "unicode_code_point",
    "total_chars": 48210,
    "has_more": true,
    "metadata": {"tool_name": "search", "mime_type": "text/plain", "sha256": "e3b0c44298fc1c149afbf4c8996fb924"}
  }
}
```

**返回字段**：`content`、`offset`、`limit`、`offset_unit`（`"unicode_code_point"`）、`total_chars`、`has_more` 及可选 `metadata`（`include_metadata=false` 时省略）。继续分页时将 `offset` 增加当前 `content` 的 Unicode 字符数。常见错误：`400 INVALID_ARGUMENT`（`limit < -1`）、`404 NOT_FOUND`。
**SDK**：仅 HTTP（无 Python / TypeScript / Go 封装）

### 搜索外置工具结果

`GET /api/v1/sessions/{session_id}/tool-results/{tool_result_id}/search?q={q}` · 权限：`USER / ADMIN`

在单个外置工具结果内搜索关键词，返回命中的 Unicode 偏移量及上下文片段。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `session_id` | Path | string | 是 | — | 会话 ID |
| `tool_result_id` | Path | string | 是 | — | 外置工具结果 ID |
| `q` | Query | string | 是 | — | 非空搜索词（`min_length=1`） |
| `limit` | Query | int | 否 | `20` | 最大命中条数（`>= 1`） |
| `context_chars` | Query | int | 否 | `300` | 每条命中前后附带的上下文字符数（`>= 0`） |

**请求示例**

```bash
curl --get http://localhost:1933/api/v1/sessions/a1b2c3d4/tool-results/tr_search_a1b2c3/search \
  -H "X-API-Key: your-key" --data-urlencode "q=authentication" --data-urlencode "limit=20"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "tool_result_id": "tr_search_a1b2c3",
    "matches": [
      {"offset": 1284, "offset_unit": "unicode_code_point", "snippet": "...authentication failed..."}
    ]
  }
}
```

**返回字段**：`tool_result_id` 与 `matches[]`（`offset`、`offset_unit`、`snippet`），可将 `offset` 直接传给「读取外置工具结果」查看更多上下文。常见错误：`400 INVALID_ARGUMENT`（`q` 为空）、`404 NOT_FOUND`。
**SDK**：仅 HTTP（无 Python / TypeScript / Go 封装）

## 相关文档

- [记忆与 Agent 进化 API](memory.md)
- [HTTP API 与 SDK 约定](overview.md)
- [系统状态、任务与可观测 API](system-and-ops.md)
- [内容 API](content.md)
- [记忆与会话指南](../../features/memory-and-sessions.md)
- [CLI 命令参考](../cli/ov.md)
