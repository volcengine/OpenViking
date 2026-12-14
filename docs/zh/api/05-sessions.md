# 会话

会话用于保存对话消息、跟踪上下文使用情况，并将历史消息归档后在后台异步执行长期记忆提取。会话采用分层存储——L0（`.abstract.md`）、L1（`.overview.md`）与 L2（`messages.jsonl`）——位于已认证用户的规范 URI `viking://user/{user_id}/sessions/{session_id}` 下（基于 URI 的接口同样接受个人目录别名（~）`viking://~/sessions/{session_id}`）。

鉴权方式、SDK 初始化、统一响应结构与错误码见 [API 概览](01-overview.md)。

## 端点总览

| 方法 | 路径 | 权限 | 说明 |
|------|------|------|------|
| `POST` | `/api/v1/sessions` | `USER / ADMIN` | 创建会话 |
| `GET` | `/api/v1/sessions` | `USER / ADMIN` | 列出当前用户的会话 |
| `GET` | `/api/v1/sessions/{session_id}` | `USER / ADMIN` | 获取会话元数据与统计信息 |
| `PATCH` | `/api/v1/sessions/{session_id}/config` | `USER / ADMIN` | 部分更新可变会话配置 |
| `DELETE` | `/api/v1/sessions/{session_id}` | `USER / ADMIN` | 删除会话及其归档 |
| `POST` | `/api/v1/sessions/{session_id}/messages` | `USER / ADMIN` | 追加单条消息 |
| `POST` | `/api/v1/sessions/{session_id}/messages/batch` | `USER / ADMIN` | 单次批量追加 1–100 条消息 |
| `POST` | `/api/v1/sessions/{session_id}/commit` | `USER / ADMIN` | 归档消息并排队后台 Phase 2 提取 |
| `GET` | `/api/v1/sessions/{session_id}/context` | `USER / ADMIN` | 按 token 预算组装 LLM 上下文 |
| `GET` | `/api/v1/sessions/{session_id}/archives/{archive_id}` | `USER / ADMIN` | 读取单个归档及其 SHA-256 哈希 |
| `POST` | `/api/v1/sessions/{session_id}/archives/{archive_id}/retry` | `USER / ADMIN` | 重试失败或无持有者的 Phase 2 任务 |
| `POST` | `/api/v1/sessions/history` | `USER / ADMIN` | 搜索、读取或总览已保存的会话历史 |
| `GET` | `/api/v1/sessions/{session_id}/tool-results` | `USER / ADMIN` | 列出外置的工具结果 |
| `GET` | `/api/v1/sessions/{session_id}/tool-results/{tool_result_id}` | `USER / ADMIN` | 按 Unicode 字符范围读取外置工具结果 |
| `GET` | `/api/v1/sessions/{session_id}/tool-results/{tool_result_id}/search?q={query}` | `USER / ADMIN` | 在单个外置工具结果中搜索文本 |

## 会话生命周期

### 创建会话

`POST /api/v1/sessions` · 权限：`USER / ADMIN`

创建新会话，支持自动生成或指定 `session_id`，并可配置默认记忆策略、提取配置与自动 commit 策略。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `session_id` | Body | string | 否 | 自动生成 | 自定义会话 ID |
| `memory_policy` | Body | object | 否 | `null` | 可选 `self`/`peer` 写入开关、`working_memory.enabled`（默认 `false`，显式设为 `true` 才生成归档/checkpoint 摘要）以及顶层 `memory_types`（`null` 允许全部已启用 schema；包含 `experiences` 时自动激活 `cases` 与 `trajectories`，否则显式传入的 `cases`/`trajectories` 会被忽略）。`enabled` 应使用 JSON 布尔值（旧版 `"false"` 等暂兼容但触发弃用警告）；非法结构或未知类型返回 `InvalidArgumentError` |
| `auto_commit_policy` | Body | object | 否 | 继承默认 | 可选覆盖项，校验并 clamp 到范围后合并至默认值并持久化到元数据：`pending_token_threshold`（默认 `150000`，`0`–`1000000`，写入后严格超出触发 commit）、`message_count_threshold`（`100`，`0`–`1000`，写入后严格超出触发 commit）、`idle_timeout_seconds`（`86400`，`0` 关闭或 `300`–`604800`；需服务端开启 `memory.session_auto_commit.enabled`，归档全部积压并忽略 `keep_recent_count`；存量 `< 300` 正值继续兼容读取）、`keep_recent_count`（`0`，`0`–`500`，阈值触发时保留的最近 live 消息数）、`min_commit_interval_seconds`（`0`，`0`–`604800`，节流间隔）。省略时先继承 `server.user_config_defaults.auto_commit_policy`，再沿用 `memory.session_auto_commit.enabled`。未知字段以 `InvalidArgumentError` 拒绝 |
| `memory_extraction_config` | Body | object | 否 | `null` | 默认提取配置，如 `{"events": {"tags": ["team=search"]}}`（`key=value` 字符串数组） |
| `telemetry` | Body | bool \| object | 否 | `false` | 传 `true` 或 `{"summary": true}` 时返回本次操作遥测摘要 |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/sessions \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"session_id": "a1b2c3d4", "auto_commit_policy": {"pending_token_threshold": 8000, "message_count_threshold": 40, "idle_timeout_seconds": 600, "keep_recent_count": 10}}'
```
**返回示例**
```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "uri": "viking://user/alice/sessions/a1b2c3d4",
    "user": {"account_id": "default", "user_id": "alice"},
    "auto_commit_policy": {"pending_token_threshold": 8000, "message_count_threshold": 40, "idle_timeout_seconds": 600, "keep_recent_count": 10, "min_commit_interval_seconds": 0},
    "memory_extraction_config": {"events": {"tags": []}}
  }
}
```

**返回字段**：`session_id`、规范 `uri`、`user`、生效的 `auto_commit_policy`（未启用时为 `null`）和 `memory_extraction_config`。常见错误：`400 INVALID_ARGUMENT`（非法 `memory_policy`、未知 `auto_commit_policy` 字段或 `idle_timeout_seconds` 落在 `1..299`）。

**SDK**：Python `client.create_session(session_id=..., options={"memory_policy": ..., "auto_commit_policy": ..., "memory_extraction_config": ..., "telemetry": ...})` · TypeScript `client.createSession({ sessionId, memoryPolicy, autoCommitPolicy, memoryExtractionConfig, telemetry })` · Go `client.CreateSession(ctx, &CreateSessionOptions{SessionID, MemoryPolicy, AutoCommitPolicy, DisableAutoCommit, MemoryExtractionConfig, Telemetry})`

### 列出会话

`GET /api/v1/sessions` · 权限：`USER / ADMIN`

列出当前已认证用户的所有会话。

**请求示例**
```bash
curl -X GET http://localhost:1933/api/v1/sessions -H "X-API-Key: your-key"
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

**返回字段**：`{session_id, uri, is_dir}` 对象数组。

**SDK**：Python `client.list_sessions()` · TypeScript `client.listSessions()` · Go `client.ListSessions(ctx)`

### 获取会话详情

`GET /api/v1/sessions/{session_id}` · 权限：`USER / ADMIN`

获取会话元数据、消息计数、提交统计、token 用量与生效策略，支持在会话不存在时自动创建。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `session_id` | Path | string | 是 | — | 会话 ID |
| `auto_create` | Query | bool | 否 | `false` | 会话不存在时是否自动创建 |

**请求示例**
```bash
curl -X GET "http://localhost:1933/api/v1/sessions/a1b2c3d4?auto_create=false" -H "X-API-Key: your-key"
```
**返回示例**
```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4", "uri": "viking://user/alice/sessions/a1b2c3d4",
    "created_at": "2026-03-23T10:00:00+08:00", "updated_at": "2026-03-23T11:30:00+08:00",
    "message_count": 5, "total_message_count": 20, "commit_count": 3, "pending_tokens": 450,
    "memories_extracted": {"profile": 1, "preferences": 2, "entities": 3, "events": 1, "identity": 1, "soul": 1, "cases": 2, "trajectories": 1, "experiences": 2, "tools": 0, "skills": 0, "total": 14},
    "last_commit_at": "2026-03-23T11:00:00+08:00",
    "llm_token_usage": {"prompt_tokens": 5200, "completion_tokens": 1800, "total_tokens": 7000, "cached_tokens": 1200, "reasoning_tokens": 800},
    "user": {"account_id": "default", "user_id": "alice"},
    "auto_commit_policy": {"pending_token_threshold": 150000, "message_count_threshold": 100, "idle_timeout_seconds": 86400, "keep_recent_count": 0, "min_commit_interval_seconds": 0},
    "memory_extraction_config": {"events": {"tags": []}}
  }
}
```

**返回字段**：`message_count`（当前 live 未归档消息数）、`total_message_count`（已归档 + live 累计总数，旧会话可能省略）、`commit_count`、`memories_extracted`、`last_commit_at`、`llm_token_usage`、`pending_tokens`、生效的 `auto_commit_policy`（未启用为 `null`）与 `memory_extraction_config`。常见错误：`404 NOT_FOUND`（会话不存在且 `auto_create=false`）。

**SDK**：Python `client.get_session(session_id=..., auto_create=False)` · TypeScript `client.getSession(sessionId, autoCreate)` · Go `client.GetSession(ctx, sessionID, &GetSessionOptions{AutoCreate})`

### 更新会话配置

`PATCH /api/v1/sessions/{session_id}/config` · 权限：`USER / ADMIN`

部分更新已有会话的可变配置（仅 `/config` 子路径接受 `PATCH`，`/api/v1/sessions/{session_id}` 不支持）。保存 `auto_commit_policy` 时会立即按阈值检查未提交积压并在后台触发 commit；空对象 `{}` 是合法的 no-op。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `session_id` | Path | string | 是 | — | 会话 ID |
| `memory_extraction_config` | Body | object | 否 | 省略 | 支持 `events.tags`（`key=value` 数组，去除首尾空格并按大小写敏感的完整 key 去重）。省略保留原值，`[]` 清空 |
| `auto_commit_policy` | Body | object \| null | 否 | 省略 | 仅合并已提供字段到现有策略，沿用创建会话的校验与 clamp 范围；传 `null` 禁用自动 commit；省略保持不变；策略内部单字段不能为 `null` |
| `telemetry` | Body | bool \| object | 否 | `false` | 传 `true` 或 `{"summary": true}` 时附加操作遥测摘要 |

**请求示例**
```bash
curl -X PATCH http://localhost:1933/api/v1/sessions/a1b2c3d4/config \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"memory_extraction_config": {"events": {"tags": ["team=search", "channel=app"]}}, "auto_commit_policy": {"message_count_threshold": 25}, "telemetry": true}'
```
**返回示例**
```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "auto_commit_policy": {"pending_token_threshold": 150000, "message_count_threshold": 25, "idle_timeout_seconds": 86400, "keep_recent_count": 0, "min_commit_interval_seconds": 0},
    "memory_extraction_config": {"events": {"tags": ["team=search", "channel=app"]}}
  },
  "telemetry": {"id": "tm_xxx", "summary": {"operation": "session.update_config", "status": "ok", "duration_ms": 4.2}}
}
```

**返回字段**：`session_id`、补齐默认值后的生效 `auto_commit_policy`（禁用时为 `null`）、`memory_extraction_config` 与可选 `telemetry`。常见错误：`400 INVALID_ARGUMENT`（未知字段、策略子字段为 `null` 或标签非法）、`404 NOT_FOUND`。

**SDK**：Python `client.update_session_config(session_id=..., options={"memory_extraction_config": ..., "auto_commit_policy": ..., "telemetry": ...})` · TypeScript `client.updateSessionConfig(sessionId, { memoryExtractionConfig, autoCommitPolicy, telemetry })` · Go `client.UpdateSessionConfig(ctx, sessionID, &UpdateSessionConfigOptions{MemoryExtractionConfig, AutoCommitPolicy, Telemetry})`

### 删除会话

`DELETE /api/v1/sessions/{session_id}` · 权限：`USER / ADMIN`

永久删除会话目录（含消息、归档历史和会话审计记录），不提供自动撤销。已经提取到用户或 Peer 记忆目录的长期记忆以及对应的隐私配置（`category=session`、`target_key=session_id`）会保留。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `session_id` | Path | string | 是 | — | 要删除的会话 ID |

**请求示例**
```bash
curl -X DELETE http://localhost:1933/api/v1/sessions/a1b2c3d4 -H "X-API-Key: your-key"
```
**返回示例**
```json
{"status": "ok", "result": {"session_id": "a1b2c3d4"}}
```

**返回字段**：已删除的 `session_id`。常见错误：`404 NOT_FOUND`。

**SDK**：Python `client.delete_session(session_id=...)` · TypeScript `client.deleteSession(sessionId)` · Go `client.DeleteSession(ctx, sessionID)`

## 消息与提交

### 添加单条消息

`POST /api/v1/sessions/{session_id}/messages` · 权限：`USER / ADMIN`

向会话追加一条消息（会话不存在时自动创建），支持简单文本模式（`content`）与结构化 Parts 模式（`parts`，两者同时传入时 `parts` 优先）。支持的 Part 结构：`{"type": "text", "text": "..."}`、`{"type": "image_url", "image_url": {"url": "...", "detail": "auto"}}`（记忆提取时可经 VLM 转为文字描述）、`{"type": "context", "uri": "...", "context_type": "resource|memory|skill", "abstract": "..."}`、`{"type": "tool", "tool_id": "...", "tool_name": "...", "skill_uri": "...", "tool_input": {...}, "tool_status": "pending|running|completed|error", "tool_output": "..."}`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `session_id` | Path | string | 是 | — | 会话 ID |
| `role` | Body | string | 是 | — | `"user"` 或 `"assistant"` |
| `content` | Body | string | 条件必填 | `null` | 纯文本内容（简单模式；未传 `parts` 时必填） |
| `parts` | Body | array | 条件必填 | `null` | Part 字典列表（Python SDK 也支持 `TextPart`/`ImagePart`/`ContextPart`/`ToolPart`）；优先于 `content` |
| `peer_id` | Body | string | 否 | `null` | 可选的稳定交互对象 ID |
| `created_at` | Body | string | 否 | `null` | 可选 ISO 8601 消息时间戳 |
| `turn_id` | Body | string | 否 | `null` | 逻辑轮次 ID |
| `message_kind` | Body | string | 否 | `null` | `"user_query"`、`"assistant_step"`、`"tool_transport"` 或 `"checkpoint"` |
| `source_message_ids` | Body | string[] | 否 | `null` | 派生消息引用的源消息 ID 列表 |
| `interrupted` | Body | bool | 否 | `false` | 标记中断未完成的助手回复；保留已生成片段并在历史读取时返回该标记 |
| `telemetry` | Body | bool \| object | 否 | `false` | 是否附加操作遥测 |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"role": "assistant", "parts": [{"type": "text", "text": "Based on the auth guide..."}, {"type": "context", "uri": "viking://resources/docs/auth/", "context_type": "resource", "abstract": "Auth guide"}]}'
```
**返回示例**
```json
{"status": "ok", "result": {"session_id": "a1b2c3d4", "message_count": 2, "pending_tokens": 180}}
```

**返回字段**：`session_id`、当前 live `message_count` 与写入后的 `pending_tokens`。常见错误：`400 INVALID_ARGUMENT`（`content` 与 `parts` 均未提供，或 Part/URI 非法）。

**SDK**：Python `client.add_message(session_id=..., role=..., content=..., parts=..., peer_id=..., options={"created_at": ..., "turn_id": ..., "message_kind": ..., "source_message_ids": ..., "telemetry": ...})` · TypeScript `client.addMessage(sessionId, { role, content, parts, peerId, createdAt, turnId, messageKind, sourceMessageIds, telemetry })` · Go `client.AddMessage(ctx, sessionID, role, AddMessageOptions{Content, Parts, PeerID, CreatedAt, TurnID, MessageKind, SourceMessageIDs, Telemetry})`

### 批量添加消息

`POST /api/v1/sessions/{session_id}/messages/batch` · 权限：`USER / ADMIN`

单次请求向会话追加 1 至 100 条消息（会话不存在时自动创建），减少网络往返与文件 I/O。每条消息格式与[添加单条消息](#添加单条消息)完全一致，同样支持 `parts` 与 `interrupted: true`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `session_id` | Path | string | 是 | — | 会话 ID |
| `messages` | Body | array | 是 | — | 消息对象数组（单次最多 100 条，超出请分批调用） |
| `telemetry` | Body | bool \| object | 否 | `false` | 是否附加操作遥测 |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages/batch \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"messages": [{"role": "user", "content": "How do I authenticate?"}, {"role": "assistant", "content": "Use OAuth 2.0."}]}'
```
**返回示例**
```json
{"status": "ok", "result": {"session_id": "a1b2c3d4", "message_count": 5, "added": 2, "pending_tokens": 310}}
```

**返回字段**：`session_id`、当前 live `message_count`、本次新增 `added` 数量及写入后的 `pending_tokens`。常见错误：`400 INVALID_ARGUMENT`（消息数超过 100 或单条格式非法）。

**SDK**：Python `client.batch_add_messages(session_id=..., messages=[...], options={"telemetry": ...})` · TypeScript `client.batchAddMessages(sessionId, messages, { telemetry })` · Go `client.BatchAddMessages(ctx, sessionID, messages, &BatchAddMessagesOptions{Telemetry})`

### 提交会话

`POST /api/v1/sessions/{session_id}/commit` · 权限：`USER / ADMIN`

执行两阶段提交（替代已移除的独立 `extract` 接口）：Phase 1 同步按保留策略拆分消息、写入归档与恢复记录、排队 Phase 2 并将保留消息写回 live；Phase 2 在后台异步执行长期记忆提取（包含 `viking://resources/...` 的长期事实、偏好或事件会保留为 Markdown 链接并写入 `MEMORY_FIELDS.resource_refs`），并仅在生效 WM 策略开启时生成 Working Memory 摘要（默认关闭）。有效策略按 Session `.meta.json` -> `settings/user_config.json` -> 内核默认值的顺序解析并在入队前固化。后台 Phase 2 按归档顺序串行推进（`archive_{N+1}` 等待 `archive_N/.done`）；较早归档失败且未处理时，后续提交会返回 `FAILED_PRECONDITION`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `session_id` | Path | string | 是 | — | 要提交的会话 ID |
| `keep_recent_count` | Body | int | 否 | `0` | 提交后保留在 live 中不归档的最近消息数（`0`–`10000`；`0` 归档全部） |
| `enable_working_memory` | Body | bool \| null | 否 | `null` | 严格 JSON 布尔值，仅覆盖本次 commit 的 WM 开关（省略/`null` 沿用策略；拒绝字符串与数字）；响应以 `effective_enable_working_memory` 返回生效值 |
| `reset_context` | Body | bool | 否 | `false` | 仅 HTTP：归档全部 live 消息后追加只含 `.done`（带 `context_reset`）的边界归档，清空注入上下文并阻止后续摘要继承旧 overview，同时保留会话 ID、原始历史与长期记忆。要求 `keep_recent_count=0` 且不设 `retention_mode`；若最新归档已是边界则不重复创建 |
| `retention_mode` | Body | string | 否 | `null` | 传 `"turn_budget"` 启用逻辑轮次保留（配合 `keep_recent_turn_count`、`retained_message_token_budget`、`min_raw_tail_steps`） |
| `keep_recent_turn_count` | Body | int | 否 | `null` | 最多保留的最近用户逻辑轮次数（`0`–`10000`；需 `retention_mode="turn_budget"`） |
| `retained_message_token_budget` | Body | int | 否 | `null` | 保留消息与 checkpoint 的 token 预算（`>= 1`；需 `retention_mode="turn_budget"`） |
| `min_raw_tail_steps` | Body | int | 否 | `null` | 最少原样保留的末尾原子助手步数（`0`–`10000`；需 `retention_mode="turn_budget"`） |
| `session_window_context` | Body | int | 否 | `null` | 用于推导 WM 预算的模型上下文窗口（`>= 1`）；可选 `summary_token_ratio`、`retained_token_ratio`、`reasoning_effort` |
| `extraction_metadata` | Body | object | 否 | `null` | 本次提交的提取覆盖，如 `{"event": {"tags": ["team=search"]}}`（`[]` 可禁用本次默认标签注入） |
| `telemetry` | Body | bool \| object | 否 | `false` | 是否附加遥测（仅覆盖 Phase 1 提交阶段） |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/commit \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"keep_recent_count": 0, "enable_working_memory": true}'
```
**返回示例**
```json
{
  "status": "ok",
  "result": {"session_id": "a1b2c3d4", "status": "accepted", "task_id": "uuid-xxx", "archive_uri": "viking://user/alice/sessions/a1b2c3d4/history/archive_001", "archived": true, "effective_enable_working_memory": true}
}
```

**返回字段**：产生归档时返回 `status: "accepted"`、`task_id`（通过 `GET /api/v1/tasks/{task_id}` 轮询进度，`accepted` 不代表后台提取已完成）、`archive_uri`、`archived: true` 与 `effective_enable_working_memory`。空会话或所有消息均位于 `keep_recent_count` 内时同步返回 no-op：`status: "skipped"`、`task_id: null`、`archive_uri: null`、`archived: false` 与 `reason`（如 `"no_messages"`）。常见错误：`400 INVALID_ARGUMENT`、`404 NOT_FOUND`、`412 FAILED_PRECONDITION`（存在未处理的失败归档）。

**SDK**：Python `client.commit_session(session_id=..., keep_recent_count=0, options={"enable_working_memory": ..., "retention_mode": ..., "keep_recent_turn_count": ..., "retained_message_token_budget": ..., "min_raw_tail_steps": ..., "event_tags": ..., "telemetry": ...})` · TypeScript `client.commitSession(sessionId, { keepRecentCount, enableWorkingMemory, retentionMode, keepRecentTurnCount, retainedMessageTokenBudget, minRawTailSteps, eventTags, telemetry })` · Go `client.CommitSession(ctx, sessionID, &CommitSessionOptions{KeepRecentCount, RetentionMode, KeepRecentTurnCount, RetainedMessageTokenBudget, MinRawTailSteps, EventTags, Telemetry})`

## 上下文、归档与历史查询

### 获取会话上下文

`GET /api/v1/sessions/{session_id}/context` · 权限：`USER / ADMIN`

按 `token_budget` 组装用于 LLM 构建上下文的内容：先为未完成归档消息和当前 live `messages` 分配预算（必要时丢弃或截断），再将剩余预算优先分配给 `latest_archive_overview`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `session_id` | Path | string | 是 | — | 会话 ID |
| `token_budget` | Query | int | 否 | `128000` | 返回上下文的非负总 token 预算（`>= 0`） |

**请求示例**
```bash
curl -X GET "http://localhost:1933/api/v1/sessions/a1b2c3d4/context?token_budget=128000" -H "X-API-Key: your-key"
```
**返回示例**
```json
{
  "status": "ok",
  "result": {
    "latest_archive_overview": "# Session Summary\n\n**Overview**: 用户讨论了部署流程和鉴权配置。",
    "pre_archive_abstracts": [],
    "messages": [{"id": "msg_live_1", "role": "user", "parts": [{"type": "text", "text": "当前 live 消息"}], "created_at": "2026-03-24T09:10:20Z"}],
    "estimatedTokens": 29,
    "stats": {"totalArchives": 2, "includedArchives": 0, "droppedArchives": 2, "failedArchives": 0, "activeTokens": 10, "archiveTokens": 19}
  }
}
```

**返回字段**：`latest_archive_overview`（预算足够时返回最新已完成归档的概览）、`pre_archive_abstracts`（向下兼容字段，固定为空数组）、`messages`、`estimatedTokens` 与 `stats`（`includedArchives` 统计 `pre_archive_abstracts`，是否包含概览应直接查看 `latest_archive_overview`）。常见错误：`400 INVALID_ARGUMENT`（`token_budget < 0`）、`404 NOT_FOUND`。

**SDK**：Python `client.get_session_context(session_id=..., token_budget=128000)` · TypeScript `client.getSessionContext(sessionId, tokenBudget)` · Go `client.GetSessionContext(ctx, sessionID, tokenBudget)`

### 获取会话归档

`GET /api/v1/sessions/{session_id}/archives/{archive_id}` · 权限：`USER / ADMIN`

独立于受预算约束的 `/context` 视图，直接读取单个归档的完整内容。未启用 WM 的已完成归档返回原始 `messages` 与空 `abstract`/`overview`（读取时不补生成摘要）；`failed` 和 `pending` 归档同样返回原始 `messages` 及可选 `failure`，便于在[重试会话归档](#重试会话归档)前核查。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `session_id` | Path | string | 是 | — | 会话 ID |
| `archive_id` | Path | string | 是 | — | 归档 ID，如 `archive_002` |

**请求示例**
```bash
curl -X GET "http://localhost:1933/api/v1/sessions/a1b2c3d4/archives/archive_002" -H "X-API-Key: your-key"
```
**返回示例**
```json
{
  "status": "ok",
  "result": {
    "archive_id": "archive_002", "status": "completed",
    "abstract": "用户讨论了部署流程和鉴权配置。",
    "overview": "# Session Summary\n\n**Overview**: 用户讨论了部署流程和鉴权配置。",
    "messages_sha256": "3f9a1b2c4d5e6f70819293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4",
    "messages": [{"id": "msg_archive_1", "role": "user", "parts": [{"type": "text", "text": "这个服务应该怎么部署？"}], "created_at": "2026-03-24T08:55:01Z"}]
  }
}
```

**返回字段**：`archive_id`、`status`（`"completed"`、`"failed"` 或 `"pending"`）、`abstract`、`overview`、`messages_sha256`（归档原始 `messages.jsonl` 的 SHA-256，重试时原样传回 `expected_messages_sha256`）、`messages` 与可选 `failure`。常见错误：`404 NOT_FOUND`（归档不存在、损坏、不属于该会话，或已完成归档缺少必需 overview）。

**SDK**：Python `client.get_session_archive(session_id=..., archive_id=...)` · TypeScript `client.getSessionArchive(sessionId, archiveId)` · Go `client.GetSessionArchive(ctx, sessionID, archiveID)`

### 重试会话归档

`POST /api/v1/sessions/{session_id}/archives/{archive_id}/retry` · 权限：`USER / ADMIN`

为已失败或 Phase 1 已就绪但无持有者的单个归档手动重新排队 Phase 2，需携带[获取会话归档](#获取会话归档)返回的 `messages_sha256` 做哈希校验。已知取舍：不会重新生成后续已完成归档的 Working Memory，且长期记忆提取会把较旧消息与当前记忆状态合并（重试后请核查 `memory_diff.json`）；已记录在 `completed_memory_steps` 中的长期记忆步骤不会重复执行。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `session_id` | Path | string | 是 | — | 会话 ID |
| `archive_id` | Path | string | 是 | — | 形如 `archive_NNN` 的归档 ID |
| `expected_messages_sha256` | Body | string | 是 | — | `get_session_archive()` 返回的 64 位小写十六进制 `messages_sha256` |
| `allow_ownerless_ready` | Body | bool | 否 | `false` | 允许重试无持有者的 Phase 1 就绪归档 |
| `allow_cancelled_failure` | Body | bool | 否 | `false` | 允许重试因取消而失败的归档 |

**请求示例**
```bash
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/archives/archive_003/retry \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"expected_messages_sha256": "3f9a1b2c4d5e6f70819293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4"}'
```
**返回示例**
```json
{
  "status": "ok",
  "result": {"status": "accepted", "task_id": "0b6c4e12-8a1f-4c9a-9e3a-1b2c3d4e5f6a", "archive_uri": "viking://user/alice/sessions/a1b2c3d4/history/archive_003", "previous_task_id": "9f1e2d3c-4b5a-6789-abcd-ef0123456789", "recovery_kind": "failed", "completed_memory_steps": {}}
}
```

**返回字段**：`status: "accepted"` 时返回 `task_id`（通过[后台任务](17-tasks.md)跟踪）、`archive_uri`、`previous_task_id`、`recovery_kind` 与 `completed_memory_steps`；仍被 QueueFS 或活跃 worker 持有时返回 `status: "skipped"` 与 `reason`（`"already_covered"`、`"archive_owned"` 或 `"session_busy"`）。常见错误：`412 FAILED_PRECONDITION`（归档已完成、哈希不一致、未开启 `allow_cancelled_failure` 的取消失败，或存在 `memory_diff.json` 但缺少持久化长期记忆进度）、`404 NOT_FOUND`。

**SDK**：仅 HTTP（无 Python、TypeScript 或 Go SDK 封装）

### 检索会话历史

`POST /api/v1/sessions/history` · 权限：`USER / ADMIN`

只读、无索引线性扫描会话中所有带 `messages.jsonl` 的归档及 live 尾部（按消息 ID 去重并补全外置工具输出），返回面向模型的文本；与 MCP 工具 `session_history` 共用后端，永不创建会话。所有文本均经过读取时隐私脱敏（存储后新登记的值也会显示为 <code v-pre>{{ov_privacy:…}}</code> 且永不还原；单条消息过大时标记为不可读，工具输出过大时回退为已存储预览）。

- **条目 ID**：`<会话 ID SHA-256 前 6 位>#<从 1 开始的位置>`（如 `7dcf40#870`；输入也接受 `#870` 或 `870` 指代首个会话；`retention_mode="turn_budget"` 会给 live 尾部 ID 加 `~` 前缀）。
- **操作模式**：`search` 对渲染文本做字面量、不区分大小写的子串搜索并按从旧到新输出（含工具名，跳过 `*session_history` 工具调用；`@offset` 精确对应 `read` 的字符偏移；超 400 字符行按命中前后各约 200 字符开窗；每条目最多 5 行；多词短语无命中时回退输出同时包含全部词的条目；单次最多扫描约 32 MB）。`read` 读取单条消息 `[offset, offset+limit)`（内容行前缀 `| `），可附带最多各 20 个 `before`/`after` 相邻条目（每条约 400 token）。`overview` 列出各归档范围、live 尾部范围与 `<session_id>__subagent-...` 子代理会话。
- **上限与错误处理**：响应上限约 4,000 token 并在文中注明截断位置。长度上限：`query` 500、`id`/`from_id`/`to_id` 140、`session` 2,000（支持字符串或逗号拼接列表；忽略未声明字段）。问题均以 HTTP 200 在 `result.text` 中返回说明。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `action` | Body | string | 是 | — | `"search"`、`"read"` 或 `"overview"` |
| `session` | Body | string \| string[] | 是 | — | 会话 ID，逗号分隔、从新到旧（最多使用前 10 个） |
| `query` | Body | string | 条件必填 | `""` | `search`：字面量不区分大小写搜索词（`search` 必填） |
| `role` | Body | string | 否 | `""` | `search`：`"user"`、`"assistant"` 或 `"tool"`（仅含工具结果的 user 消息归为 `"tool"`） |
| `from_id` / `to_id` | Body | string | 否 | `""` | `search`：条目 ID 闭区间范围 |
| `id` | Body | string | 条件必填 | `""` | `read`：目标条目 ID |
| `before` / `after` | Body | int | 否 | `0` | `read`：前后相邻条目数（`0`–`20`） |
| `offset` | Body | int | 否 | `0` | `read`：精确起始字符偏移（如 `search` 输出的 `@offset`） |
| `limit` | Body | int | 否 | 按模式 | `search`：最大行数（默认 `20`，最大 `50`）；`read`：最大字符数（默认 `4000`，最大 `16000`）；`overview`：最大归档行数（默认 `10`，最大 `30`） |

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
    "text": "Session a1b2c3d4 = 7dcf40: 3 items (7dcf40#1 to 7dcf40#3).\nSearch \"ECONNREFUSED\": 2 matching lines, oldest first.\n[7dcf40#1 @0] user · 2026-11-01T10:00:00Z\n| Please fix the ECONNREFUSED error in deploy.sh\n[7dcf40#2 @150] assistant · 2026-11-01T10:00:10Z\n| Error: connect ECONNREFUSED 10.0.3.7:5432",
    "ids": ["7dcf40#1", "7dcf40#2"],
    "has_more": false
  }
}
```

**返回字段**：`text`（面向模型的历史文本或错误诊断）、`ids`（展示的条目 ID 列表）与 `has_more`。

**SDK**：仅 HTTP / MCP（`session_history`）（无 Python、TypeScript 或 Go SDK 封装）

## 外置工具结果

外置工具结果端点当前供服务端与 Web Studio 使用（仅 HTTP）。

### 列出工具结果

`GET /api/v1/sessions/{session_id}/tool-results` · 权限：`USER / ADMIN`

列出会话中因体积较大而外置保存的工具结果。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `session_id` | Path | string | 是 | — | 会话 ID |
| `tool_name` | Query | string | 否 | `null` | 按工具名过滤 |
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
    "tool_results": [{"tool_result_id": "tr_search_a1b2c3", "tool_name": "search", "original_chars": 48210, "preview_chars": 2000, "mime_type": "text/plain", "synopsis_kind": "text", "storage_uri": "viking://user/alice/sessions/a1b2c3d4/tool-results/tr_search_a1b2c3", "offset_unit": "unicode_code_point"}]
  }
}
```

**返回字段**：`tool_results[]` 条目包含 `tool_result_id`、`tool_name`、`original_chars`、`preview_chars`、`mime_type`、`synopsis_kind`、`storage_uri` 与 `offset_unit`。常见错误：`404 NOT_FOUND`。**SDK**：仅 HTTP

### 读取工具结果

`GET /api/v1/sessions/{session_id}/tool-results/{tool_result_id}` · 权限：`USER / ADMIN`

按 Unicode 码点范围读取单个外置工具结果。返回内容可能包含敏感信息占位符，如需还原请通过[内容 API](12-content.md) 读取对应文件。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `session_id` | Path | string | 是 | — | 会话 ID |
| `tool_result_id` | Path | string | 是 | — | 外置工具结果 ID |
| `offset` | Query | int | 否 | `0` | 起始 Unicode 码点偏移（`>= 0`） |
| `limit` | Query | int | 否 | `20000` | 最大字符数（`>= 0`，`-1` 表示读到末尾） |
| `include_metadata` | Query | bool | 否 | `true` | 是否返回 `metadata` |

**请求示例**
```bash
curl --get http://localhost:1933/api/v1/sessions/a1b2c3d4/tool-results/tr_search_a1b2c3 \
  -H "X-API-Key: your-key" --data-urlencode "offset=0" --data-urlencode "limit=20000"
```
**返回示例**
```json
{
  "status": "ok",
  "result": {"tool_result_id": "tr_search_a1b2c3", "content": "工具返回的文本片段……", "offset": 0, "limit": 20000, "offset_unit": "unicode_code_point", "total_chars": 48210, "has_more": true, "metadata": {"tool_name": "search", "mime_type": "text/plain", "sha256": "e3b0c44298fc1c149afbf4c8996fb924"}}
}
```

**返回字段**：`content`、`offset`、`limit`、`offset_unit`、`total_chars`、`has_more` 及可选 `metadata`（`include_metadata=false` 时省略）。继续分页读取时将 `offset` 设为上次 `offset + len(content)`。常见错误：`400 INVALID_ARGUMENT`（`limit < -1`）、`404 NOT_FOUND`。**SDK**：仅 HTTP

### 搜索工具结果

`GET /api/v1/sessions/{session_id}/tool-results/{tool_result_id}/search?q={query}` · 权限：`USER / ADMIN`

在单个外置工具结果中搜索文本，返回命中的 Unicode 偏移及前后上下文片段。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|------|--------|------|
| `session_id` | Path | string | 是 | — | 会话 ID |
| `tool_result_id` | Path | string | 是 | — | 外置工具结果 ID |
| `q` | Query | string | 是 | — | 非空搜索文本（`min_length=1`） |
| `limit` | Query | int | 否 | `20` | 最大命中数（`>= 1`） |
| `context_chars` | Query | int | 否 | `300` | 每个命中前后的上下文字符数（`>= 0`） |

**请求示例**
```bash
curl --get http://localhost:1933/api/v1/sessions/a1b2c3d4/tool-results/tr_search_a1b2c3/search \
  -H "X-API-Key: your-key" --data-urlencode "q=authentication" --data-urlencode "limit=20"
```
**返回示例**
```json
{
  "status": "ok",
  "result": {"tool_result_id": "tr_search_a1b2c3", "matches": [{"offset": 1284, "offset_unit": "unicode_code_point", "snippet": "...authentication failed because..."}]}
}
```

**返回字段**：`tool_result_id` 与 `matches[]`（`offset`、`offset_unit`、`snippet`）。常见错误：`400 INVALID_ARGUMENT`（`q` 为空）、`404 NOT_FOUND`。**SDK**：仅 HTTP

<a id="get_task"></a><a id="list_tasks"></a><a id="内置记忆类型"></a>

## 存储结构与 `memory_diff.json`

`viking://user/{user_id}/sessions/{session_id}/` 下保存 `.abstract.md`（L0）、`.overview.md`（L1）、`.meta.json`、当前 live `messages.jsonl`、`tools/{tool_id}/tool.json`，以及 `history/archive_NNN/`（含 Phase 1 `messages.jsonl`、启用 WM 时写入的 `.abstract.md`/`.overview.md`、`.meta.json`、`memory_diff.json`、`.done` 或 `.failed.json`）。Phase 2 长期记忆提取运行后会写入 `memory_diff.json`（无实际变更或策略性跳过时写入全零计数）：

```json
{
  "archive_uri": "viking://user/alice/sessions/a1b2c3d4/history/archive_001",
  "extracted_at": "2026-04-21T10:00:00Z",
  "operations": {
    "adds": [{"uri": "viking://user/alice/memories/profile.md", "memory_type": "profile", "after": "新增内容"}],
    "updates": [{"uri": "viking://user/alice/memories/preferences/project.md", "memory_type": "preferences", "before": "旧内容", "after": "新内容"}],
    "deletes": [{"uri": "viking://user/alice/memories/preferences/old.md", "memory_type": "preferences", "deleted_content": "已删除内容"}]
  },
  "skipped_operations": [{"memory_type": "events", "page_id": 101, "reason_code": "invalid_ranges", "reason": "无法解析出有效的事件范围"}],
  "summary": {"total_adds": 1, "total_updates": 1, "total_deletes": 1, "total_skipped": 1}
}
```

## 相关文档

- [API 概览](01-overview.md) · [会话管理](../concepts/08-session.md) · [上下文类型](../concepts/02-context-types.md)
- [记忆](16-memory.md) · [检索](06-retrieval.md) · [内容](12-content.md) · [后台任务](17-tasks.md)
