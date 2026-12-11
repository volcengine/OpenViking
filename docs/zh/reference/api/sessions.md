---
description: 会话生命周期、消息写入、上下文用量、两阶段提交归档、历史检索与外置工具结果的 HTTP API 与 SDK 参考。
---

# 会话 API

会话用于管理对话消息、跟踪上下文使用情况，并在提交归档后触发后台长期记忆提取。所有会话接口均按当前认证用户隔离，使用规范 URI `viking://user/{user_id}/sessions/{session_id}`（基于 URI 的接口同样接受个人目录别名 `viking://~/sessions/{session_id}`）。

鉴权、SDK 初始化、标准响应格式和错误码见 [HTTP API 与 SDK 约定](overview.md)；操作指南与 Working Memory 说明见 [记忆与会话指南](../../guides/features/memory-and-sessions.md)。

## 端点总览

| 方法 | 路径 | SDK 方法（Py / TS / Go） | 说明 |
| --- | --- | --- | --- |
| `POST` | `/api/v1/sessions` | `create_session` / `createSession` / `CreateSession` | 创建会话 |
| `GET` | `/api/v1/sessions` | `list_sessions` / `listSessions` / `ListSessions` | 列出当前用户会话 |
| `GET` | `/api/v1/sessions/{session_id}` | `get_session` / `getSession` / `GetSession` | 获取会话元数据与用量统计 |
| `PATCH` | `/api/v1/sessions/{session_id}/config` | `update_session_config` / `updateSessionConfig` / `UpdateSessionConfig` | 部分更新会话可变配置 |
| `DELETE` | `/api/v1/sessions/{session_id}` | `delete_session` / `deleteSession` / `DeleteSession` | 删除会话及其归档 |
| `POST` | `/api/v1/sessions/{session_id}/messages` | `add_message` / `addMessage` / `AddMessage` | 添加单条消息 |
| `POST` | `/api/v1/sessions/{session_id}/messages/batch` | `batch_add_messages` / `batchAddMessages` / `BatchAddMessages` | 批量添加 1–100 条消息 |
| `POST` | `/api/v1/sessions/{session_id}/commit` | `commit_session` / `commitSession` / `CommitSession` | 归档消息并排队记忆提取 |
| `GET` | `/api/v1/sessions/{session_id}/context` | `get_session_context` / `getSessionContext` / `GetSessionContext` | 按 token 预算组装上下文 |
| `GET` | `/api/v1/sessions/{session_id}/archives/{archive_id}` | `get_session_archive` / `getSessionArchive` / `GetSessionArchive` | 读取归档与 SHA-256 哈希 |
| `POST` | `/api/v1/sessions/{session_id}/archives/{archive_id}/retry` | 仅 HTTP | 重试失败或无持有者的 Phase 2 |
| `POST` | `/api/v1/sessions/history` | HTTP 与 MCP `session_history` | 检索、读取或概览已保存历史 |
| `GET` | `/api/v1/sessions/{session_id}/tool-results` | 仅 HTTP | 列出外置工具结果 |
| `GET` | `/api/v1/sessions/{session_id}/tool-results/{tool_result_id}` | 仅 HTTP | 按字符范围读取外置工具结果 |
| `GET` | `/api/v1/sessions/{session_id}/tool-results/{tool_result_id}/search?q={q}` | 仅 HTTP | 在单个外置工具结果内搜索 |

## 会话生命周期

### 创建会话

`POST /api/v1/sessions`

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `session_id` | string | 自动生成 | 自定义会话 ID |
| `memory_policy` | object | `null` | `self`/`peer` 写入开关、`working_memory.enabled`（默认 `false`）与 `memory_types`（`null` 允许所有已启用 schema；含 `experiences` 会激活 `cases` 和 `trajectories`，否则显式传入的 `cases`/`trajectories` 被忽略）。开关须为 JSON 布尔值；未知类型返回 `INVALID_ARGUMENT`。 |
| `auto_commit_policy` | object | 继承默认 | 传入字段按边界限制并合并到默认值；省略时依次继承 `server.user_config_defaults.auto_commit_policy` 与 `memory.session_auto_commit.enabled`。 |
| `memory_extraction_config` | object | `null` | 默认记忆提取配置，例如 `{"events": {"tags": ["team=search"]}}`（严格 `key=value` 格式） |
| `telemetry` | bool \| object | `false` | 传 `true` 或 `{"summary": true}` 时返回操作遥测摘要 |

`auto_commit_policy` 字段（均可选；未知键返回 `INVALID_ARGUMENT`）：

| 字段 | 默认值 | 范围 | 说明 |
| --- | --- | --- | --- |
| `pending_token_threshold` | `150000` | `0`–`1000000` | 未提交 token 严格超过该值时，写入消息后触发自动提交 |
| `message_count_threshold` | `100` | `0`–`1000` | 活跃未归档消息数严格超过该值时，写入消息后触发自动提交 |
| `idle_timeout_seconds` | `86400` | `0`（关闭）或 `300`–`604800` | 空闲超过该秒数后由服务端调度器归档全部积压（忽略 `keep_recent_count`；另需服务端开启 `memory.session_auto_commit.enabled`） |
| `keep_recent_count` | `0` | `0`–`500` | 阈值触发自动提交后保留为活跃状态的最近消息数 |
| `min_commit_interval_seconds` | `0` | `0`–`604800` | 两次自动提交之间的最小间隔秒数（节流） |

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/sessions \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"session_id": "a1b2c3d4", "auto_commit_policy": {"message_count_threshold": 40, "keep_recent_count": 10}}'
```

**Python SDK**

```python
session = client.create_session(
    session_id="a1b2c3d4",
    options={"auto_commit_policy": {"message_count_threshold": 40, "keep_recent_count": 10}},
)
```

**TypeScript SDK**

```typescript
const session = await client.createSession({ sessionId: "a1b2c3d4" });
```

**Go SDK**

```go
session, err := client.CreateSession(ctx, &openviking.CreateSessionOptions{SessionID: "a1b2c3d4"})
```

**响应**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "uri": "viking://user/alice/sessions/a1b2c3d4",
    "user": {"account_id": "default", "user_id": "alice"},
    "auto_commit_policy": {"pending_token_threshold": 150000, "message_count_threshold": 40, "idle_timeout_seconds": 86400, "keep_recent_count": 10, "min_commit_interval_seconds": 0}
  }
}
```

### 列出、获取、更新配置与删除会话

- `GET /api/v1/sessions`：列出当前用户的全部会话（`session_id`、`uri`、`is_dir`）。
- `GET /api/v1/sessions/{session_id}`：返回会话元数据、上下文用量（`pending_tokens`、`llm_token_usage`）、消息统计（`message_count` 当前未归档、`total_message_count` 累计）、`commit_count`、`memories_extracted`、`last_commit_at` 与生效的 `auto_commit_policy`（禁用时为 `null`）。查询参数 `auto_create`（bool，默认 `false`）为 `true` 时不存在则自动创建，否则返回 `404 NOT_FOUND`。
- `PATCH /api/v1/sessions/{session_id}/config`：部分更新 `memory_extraction_config`（`events.tags` 为严格 `key=value`，自动去空白、转小写并去重；`[]` 清空）、`auto_commit_policy`（object 仅合并传入字段并沿用创建边界；`null` 禁用；策略内单字段不可为 `null`）与 `telemetry`（`false`）。保存 `auto_commit_policy` 会立即检查积压并在后台触发提交。仅 `/config` 接受 `PATCH`；`{}` 为合法 no-op；未知字段被拒绝。
- `DELETE /api/v1/sessions/{session_id}`：删除会话目录、消息、归档历史与会话审计记录，无自动撤销。已提取的长期记忆与会话级 Privacy 配置（`category=session`、`target_key=session_id`）保留。

**HTTP API**

```bash
curl http://localhost:1933/api/v1/sessions -H "X-API-Key: your-key"
curl "http://localhost:1933/api/v1/sessions/a1b2c3d4?auto_create=false" -H "X-API-Key: your-key"
curl -X PATCH http://localhost:1933/api/v1/sessions/a1b2c3d4/config \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"memory_extraction_config": {"events": {"tags": ["team=search"]}}, "auto_commit_policy": {"message_count_threshold": 25}}'
curl -X DELETE http://localhost:1933/api/v1/sessions/a1b2c3d4 -H "X-API-Key: your-key"
```

**响应**（`GET /api/v1/sessions/{session_id}`）

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "message_count": 5,
    "total_message_count": 20,
    "commit_count": 3,
    "pending_tokens": 450,
    "memories_extracted": {"profile": 1, "preferences": 2, "events": 1, "total": 4},
    "last_commit_at": "2026-03-23T11:00:00+08:00",
    "llm_token_usage": {"prompt_tokens": 5200, "completion_tokens": 1800, "total_tokens": 7000, "cached_tokens": 1200, "reasoning_tokens": 800},
    "user": {"account_id": "default", "user_id": "alice"},
    "auto_commit_policy": null
  }
}
```

## 消息写入

### 添加单条与批量消息

- 单条：`POST /api/v1/sessions/{session_id}/messages`（会话不存在时自动创建）
- 批量（1–100 条）：`POST /api/v1/sessions/{session_id}/messages/batch`，请求体 `{"messages": [...], "telemetry": false}`

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `role` | string | 是 | `"user"` 或 `"assistant"` |
| `content` | string | 条件必填 | 简单文本模式；与 `parts` 同时传入时以 `parts` 为准 |
| `parts` | array | 条件必填 | 结构化片段字典数组（Python SDK 亦接受 `TextPart`、`ImagePart`、`ContextPart`、`ToolPart`） |
| `peer_id` | string | 否 | 可选稳定交互对象 ID |
| `interrupted` | bool | 否 | 助手回复中途中断时设为 `true`（默认 `false`，历史读取时保留） |
| `created_at` | string | 否 | 可选 ISO 8601 时间戳 |
| `turn_id` / `message_kind` / `source_message_ids` | string / array | 否 | 轮次元数据（`message_kind`：`user_query`、`assistant_step`、`tool_transport`、`checkpoint`） |
| `telemetry` | bool \| object | 否 | 是否返回操作遥测摘要（默认 `false`） |

支持的 `parts` 类型：`text`（`text`）、`image_url`（`image_url: {"url", "detail"}`，记忆提取时可由 VLM 生成文字描述）、`context`（`uri`、`context_type`：`resource`\|`memory`\|`skill`、`abstract`）与 `tool`（`tool_id`、`tool_name`、`skill_uri`、`tool_input`、`tool_status`：`pending`\|`running`\|`completed`\|`error`、`tool_output`）。

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"role": "assistant", "parts": [{"type": "text", "text": "Use OAuth 2.0."}, {"type": "context", "uri": "viking://resources/docs/auth/", "context_type": "resource", "abstract": "Auth guide"}]}'

curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages/batch \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"messages": [{"role": "user", "content": "How do I authenticate?"}, {"role": "assistant", "content": "Use X-API-Key or Bearer tokens."}]}'
```

**Python SDK**

```python
client.add_message(session_id="a1b2c3d4", role="user", content="How do I authenticate?")
client.batch_add_messages(session_id="a1b2c3d4", messages=[{"role": "user", "content": "Next"}, {"role": "assistant", "content": "Answer"}])
```

**TypeScript SDK**

```typescript
await client.addMessage("a1b2c3d4", { role: "user", content: "How do I authenticate?" });
await client.batchAddMessages("a1b2c3d4", [{ role: "user", content: "Next" }, { role: "assistant", content: "Answer" }]);
```

**Go SDK**

```go
_, err := client.AddMessage(ctx, "a1b2c3d4", "user", openviking.AddMessageOptions{Content: openviking.String("How do I authenticate?")})
_, err = client.BatchAddMessages(ctx, "a1b2c3d4", []openviking.Message{{Role: "user", Content: openviking.String("Next")}}, nil)
```

**响应**

```json
{"status": "ok", "result": {"session_id": "a1b2c3d4", "message_count": 5, "added": 2}}
```

单条添加不返回 `added`。

## 提交、上下文组装与归档

### 提交会话

`POST /api/v1/sessions/{session_id}/commit` 采用两阶段提交：
1. **Phase 1（同步）**：按保留策略归档消息并返回 `status: "accepted"`、`task_id` 与 `archive_uri`（会话为空或全在保留窗口内时返回 `status: "skipped"`、`task_id: null`、`archived: false`）。
2. **Phase 2（异步）**：后台执行长期记忆提取（写入 `memory_diff.json`，见 [记忆 API](memory.md)），仅在启用 Working Memory 时生成归档摘要（默认关闭）。同一会话按归档序号串行执行（`archive_N+1` 等待 `archive_N/.done`）。

原独立 `extract` 端点已移除；请统一使用 `commit` 并轮询 `GET /api/v1/tasks/{task_id}`（[后台任务 API](system-and-ops.md)）。若更早归档已失败且无 `.done`，后续提交返回 `FAILED_PRECONDITION`，直至处理完毕。

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `keep_recent_count` | int | `0` | 提交后保留为活跃状态的最近消息数（`0`–`10000`；`0` 归档全部） |
| `enable_working_memory` | bool \| `null` | `null` | 仅覆盖本次 WM 开关；`null` 按 `.meta.json` → `settings/user_config.json` → 内核默认值解析（拒绝字符串/数字；响应返回 `effective_enable_working_memory`） |
| `reset_context` | bool | `false` | 仅 HTTP：归档全部消息后追加空边界 `.done`（`context_reset`），阻断后续摘要继承重置前 overview。要求 `keep_recent_count=0` 且不设 `retention_mode`。 |
| `retention_mode` | `"turn_budget"` | `null` | 启用逻辑轮次保留；设置 `keep_recent_turn_count`、`retained_message_token_budget` 或 `min_raw_tail_steps` 时必填 |
| `extraction_metadata` | object | `null` | `{"event": {"tags": ["key=value"]}}` 覆盖会话默认事件标签（`[]` 禁用默认标签注入） |
| `telemetry` | bool \| object | `false` | 是否返回操作遥测摘要 |

可选 WM 调优参数：`session_window_context`、`summary_token_ratio`、`retained_token_ratio`、`reasoning_effort`。提取的长期记忆中提及 `viking://resources/...` 时会保留为 Markdown 链接并记录至 `MEMORY_FIELDS.resource_refs`。

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/commit \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" -d '{"keep_recent_count": 0}'
curl http://localhost:1933/api/v1/tasks/{task_id} -H "X-API-Key: your-key"
```

**Python SDK**

```python
commit = client.commit_session(session_id="a1b2c3d4")
task = client.get_task(task_id=commit["task_id"]) if commit.get("task_id") else None
```

**TypeScript SDK**

```typescript
const commit = await client.commitSession("a1b2c3d4");
```

**Go SDK**

```go
commit, err := client.CommitSession(ctx, "a1b2c3d4", &openviking.CommitSessionOptions{KeepRecentCount: openviking.Int(0)})
```

**响应**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "status": "accepted",
    "task_id": "uuid-xxx",
    "archive_uri": "viking://user/alice/sessions/a1b2c3d4/history/archive_001",
    "archived": true
  }
}
```

### 获取上下文、读取归档与重试归档

- `GET /api/v1/sessions/{session_id}/context`：按 `token_budget`（查询 int，默认 `128000`，`>= 0`）组装上下文。先为未完成归档和活跃消息分配预算，剩余预算给 `latest_archive_overview`；`pre_archive_abstracts` 为兼容字段固定返回 `[]`（请直接检查 `latest_archive_overview`，而非 `stats.includedArchives`）。返回 `latest_archive_overview`、`pre_archive_abstracts`、`messages`、`estimatedTokens` 与 `stats`。
- `GET /api/v1/sessions/{session_id}/archives/{archive_id}`：返回 `archive_id`、`status`（`completed` \| `failed` \| `pending`）、`abstract`、`overview`、`messages_sha256` 与 `messages`（失败时附带 `failure`）。关闭 WM 的已完成归档返回空 `abstract`/`overview` 且不在读取时补生成；不存在、损坏或缺少必需 overview 返回 `404 NOT_FOUND`。
- `POST /api/v1/sessions/{session_id}/archives/{archive_id}/retry`（仅 HTTP）：为失败或无持有者的 Phase 1 就绪归档重新排队 Phase 2。请求体：`expected_messages_sha256`（必填，原样传回读取归档返回的 64 位十六进制 SHA-256）、`allow_ownerless_ready`（`false`）、`allow_cancelled_failure`（`false`）。注意：不重建后续归档 WM；旧消息会与当前记忆状态合并（重试后请检查 `memory_diff.json`）；已完成、哈希不匹配或未放行的取消类失败返回 `FAILED_PRECONDITION`；仍被持有时返回 `status: "skipped"`（`reason` 为 `already_covered`、`archive_owned`、`session_busy`）；`completed_memory_steps` 避免重复应用长期记忆步骤。

**HTTP API**

```bash
curl "http://localhost:1933/api/v1/sessions/a1b2c3d4/context?token_budget=128000" -H "X-API-Key: your-key"
curl http://localhost:1933/api/v1/sessions/a1b2c3d4/archives/archive_002 -H "X-API-Key: your-key"
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/archives/archive_002/retry \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"expected_messages_sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"}'
```

**响应**（`retry`）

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

## 会话历史检索

`POST /api/v1/sessions/history` 对所有含 `messages.jsonl` 的归档与去重后的活跃尾部执行只读线性扫描，并自动展开外置工具输出（与 MCP 工具 `session_history` 共用同一服务端实现）。不创建会话，单次扫描上限约 32 MB、响应上限约 4,000 token，文本均经读取时隐私脱敏（<code v-pre>{{ov_privacy:…}}</code> 占位符永不还原）。缺少会话或参数非法以 HTTP `200` 写入 `result.text` 返回。

| 字段 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `action` | string | 是 | - | `"search"`、`"read"` 或 `"overview"` |
| `session` | string | 是 | - | 逗号分隔会话 ID，从新到旧（最多使用前 10 个，最长 2,000 字符） |
| `query` | string | `search` 必填 | `""` | 不区分大小写字面量搜索（最长 500 字符）；多词短语无命中时回退至包含全部词的条目 |
| `role` | string | 否 | `""` | `search` 过滤：`"user"`、`"assistant"` 或 `"tool"`（仅含工具结果的 user 消息算作 `"tool"`） |
| `from_id` / `to_id` | string | 否 | `""` | `search` 闭区间条目 ID 范围（各最长 140 字符） |
| `id` | string | `read` 必填 | `""` | 条目 ID `<sha256前6位>#<序号>`（亦接受 `#<序号>` 或 `<序号>`；`turn_budget` 下活跃尾部带 `~` 前缀） |
| `before` / `after` | int | 否 | `0` | `read` 相邻条目数（`0`–`20`，每条约 400 token 上限） |
| `offset` | int | 否 | `0` | `read` 渲染文本起始字符偏移（可直接复用 `search` 的 `@offset`） |
| `limit` | int | 否 | 依动作而定 | `search`：最大行数（`20`，上限 `50`）；`read`：最大字符数（`4000`，上限 `16000`）；`overview`：最大归档行数（`10`，上限 `30`） |

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/sessions/history \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"action": "search", "session": "a1b2c3d4", "query": "ECONNREFUSED", "limit": 5}'
```

**响应**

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

## 外置工具结果

以下端点仅提供 HTTP API（无公开 SDK 或 CLI 封装），用于查看会话中外置保存的大体积工具输出：

| 端点 | 查询参数 | 返回与说明 |
| --- | --- | --- |
| `GET /api/v1/sessions/{session_id}/tool-results` | `tool_name`（可选）、`limit`（`50`） | `tool_results[]`（含 `tool_result_id`、`original_chars`、`storage_uri`、`offset_unit`） |
| `GET /api/v1/sessions/{session_id}/tool-results/{tool_result_id}` | `offset`（`0`）、`limit`（`20000`，`-1` 读至结尾）、`include_metadata`（`true`） | Unicode 码位分段（`content`、`total_chars`、`has_more`、`metadata`）；占位符可通过[内容 API](content.md)还原 |
| `GET /api/v1/sessions/{session_id}/tool-results/{tool_result_id}/search?q={q}` | `q`（**必填**）、`limit`（`20`）、`context_chars`（`300`） | `matches[]`（含 `offset`、`offset_unit` 与 `snippet`） |

**HTTP API**

```bash
curl --get http://localhost:1933/api/v1/sessions/a1b2c3d4/tool-results \
  -H "X-API-Key: your-key" --data-urlencode "tool_name=search" --data-urlencode "limit=50"
curl --get http://localhost:1933/api/v1/sessions/a1b2c3d4/tool-results/tr_search_a1b2c3 \
  -H "X-API-Key: your-key" --data-urlencode "offset=0" --data-urlencode "limit=20000"
curl --get http://localhost:1933/api/v1/sessions/a1b2c3d4/tool-results/tr_search_a1b2c3/search \
  -H "X-API-Key: your-key" --data-urlencode "q=authentication" --data-urlencode "limit=20"
```

**响应**（`search`）

```json
{
  "status": "ok",
  "result": {"tool_result_id": "tr_search_a1b2c3", "matches": [{"offset": 1284, "offset_unit": "unicode_code_point", "snippet": "...authentication failed..."}]}
}
```

## 相关文档

- [记忆与 Agent 进化 API](memory.md)
- [HTTP API 与 SDK 约定](overview.md)
- [后台任务 API](system-and-ops.md)
- [资源与内容 API](content.md)
- [记忆与会话指南](../../guides/features/memory-and-sessions.md)
- [CLI 命令参考](../cli/ov.md)
