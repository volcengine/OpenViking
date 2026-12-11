---
description: 上下文编译（Compile）、Agent Runtime 执行协议及 VikingBot 代理相关的 HTTP API 参考。
---

# Agent Runtime 与 VikingBot API

本页提供上下文编译（`/api/v1/compile/*`）、外部 Agent Runtime 执行协议（`/runtime/v1/*`）以及 VikingBot 代理（`/bot/v1/*`）的 HTTP 与 SDK 契约。认证方式与标准响应格式见 [HTTP API 与 SDK 约定](overview.md)。

## Compile API

OpenViking 负责 Compile 配置、快照、回滚恢复与任务生命周期管理；配置好的 Agent Runtime 负责执行解析后的计划。

- **命名规则**：`compile_name` 仅允许汉字、ASCII 字母、数字、`_`、`-`（区分大小写，同账号同用户内唯一，不可由 `-` 开头，纯 ASCII ≤ 64 字符 / 含汉字 ≤ 32 字符；空格转 `_`；创建后不可改名）。受理后的执行返回带 `cmp_` 前缀的 `task_id`。
- **目录约束**：普通 Compile 要求每个 `from`（1–100 个去重目录）与 `to` 互不重叠且不互为祖先/后代，拒绝 `to` 的任何严格祖先或后代带有 `compile_target=true`（`to` 自身可复用），且禁止将 `viking://user/{user_id}/memories/experiences` 及其子目录作为 `to`。不传 `from` 的 `skill="memory"` 就地整理模式不受上述约束。

### 端点总览

| 方法 | 路径 | 用途 |
|------|------|------|
| POST | `/api/v1/compile/create` | 创建命名 Compile 配置（含可选定时计划） |
| POST | `/api/v1/compile` | 按 `compile_name` 执行，或触发已弃用的一次性全量编译（`202 Accepted`） |
| GET | `/api/v1/compile/config?compile_name={compile_name}` | 读取已保存的配置、定时计划与时间戳 |
| POST | `/api/v1/compile/config/update` | 按请求体 `compile_name` 替换已保存配置 |
| GET | `/api/v1/compile/configs` | 列出配置（`?scope=user\|account&compile_name=&limit=&cursor=`） |
| GET | `/api/v1/compile/runs?compile_name={compile_name}` | 按时间倒序列出冻结运行记录（`&limit=&cursor=`） |
| GET | `/api/v1/compile/runs/{task_id}?compile_name={compile_name}` | 查询单条冻结运行记录 |
| GET | `/api/v1/compile/runs/{task_id}/outputs?compile_name={compile_name}` | 列出本次快照推导的变更产物文件（`&limit=&cursor=`） |
| GET | `/api/v1/compile/capabilities` | 检查当前认证上下文下的 Compile 可用性 |
| GET | `/api/v1/compile/submissions/{key}` | 按 `Idempotency-Key` 找回已受理任务（16–128 字符 `[A-Za-z0-9:._-]`） |
| POST | `/api/v1/compile/embeddings` | 生成临时路由文本向量，不建立索引（`target_uri`、`texts`、`expected_model`） |

> **已停用旧路由**：`POST /bot/v1/compile`、`GET /bot/v1/compile/{task_id}`、`POST /bot/v1/compile/{task_id}/cancel` 仅返回迁移提示。请改用 `/api/v1/compile` 与 `/api/v1/tasks/{task_id}`（见[系统状态、任务与可观测 API](system-and-ops.md)）。

### 创建配置与执行

**`POST /api/v1/compile/create` 请求体**（返回 `200 OK` `{"status":"ok","result":{"compile_name":"..."}}`，不启动执行）

| 字段 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `compile_name` | string | 是 | 配置名称（返回规范化名称；同用户重名返回冲突） |
| `from` | string[] | 是 | 1–100 个去重来源目录 URI |
| `to` | string | 是 | 调用方有写权限且与 `from` 不重叠的输出目录 URI |
| `skill` | string | 是 | 可读 Skill 目录或 `SKILL.md` URI |
| `instruction` | string\|null | 否 | 补充指令（`null` 使用 Skill 默认行为） |
| `args` | object | 否 | Runtime 参数；`owner_user_id` 仅 GLOBAL 可用（普通用户报 `403`）；`auto_update` / `update_schedule`（`daily` 或 `weekly`，`Asia/Shanghai`，可选 `weekday` 1–7、`hour` 0–23、`minute` 0–59）需启用 `compile_api.scheduler_enabled=true` 与 Redis CacheRuntime |

**`POST /api/v1/compile`** 仅接受 `{"compile_name":"...", "args"?: {"session-id"?: string, "loop_turn"?: int}}`（推荐）或已弃用的完整输入一次性请求（`from`、`to`、`skill` 及可选 `instruction`/`args`；返回 `Deprecation` 与 `Link` 响应头，不影响已有配置）。拒绝调度字段与内部计划键（`mode`、`last_compile_time`、`changes`、`operation_id`）。支持 `Idempotency-Key` 请求头重试（参数不一致报 `409`）。缺失源目录返回 `404 NOT_FOUND`（`details.type="compile source directory"`）。VikingBot Simple 模式下正整数 `args.loop_turn` 将最大轮数设为 `max(150, loop_turn)`（Complex 模式忽略）；`args["session-id"]` 用于续接本地会话。

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/compile/create \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"compile_name":"research-summary","from":["viking://resources/research"],"to":"viking://resources/research-wiki","skill":"viking://agent/skills/llm-wiki","args":{"auto_update":true,"update_schedule":{"frequency":"daily","hour":10,"minute":0}}}'

curl -X POST http://localhost:1933/api/v1/compile \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" -H "Idempotency-Key: studio-compile-001" \
  -d '{"compile_name":"research-summary"}'
```

**Python SDK**

```python
created = client.create_compile_task(
    ["viking://resources/research"], "viking://resources/research-wiki",
    "viking://agent/skills/llm-wiki", compile_name="research-summary",
)
task = client.compile(compile_name=created["compile_name"])
```

**TypeScript SDK**

```typescript
const created = await client.createCompileTask({
  compile_name: "research-summary",
  from: ["viking://resources/research"],
  to: "viking://resources/research-wiki",
  skill: "viking://agent/skills/llm-wiki",
});
const task = await client.compile({ compile_name: created.compile_name });
```

**Go SDK**

```go
created, err := client.CreateCompileTask(ctx, "research-summary", openviking.CompileInput{
    FromURIs: []string{"viking://resources/research"}, To: "viking://resources/research-wiki", Skill: "viking://agent/skills/llm-wiki",
})
task, err := client.Compile(ctx, openviking.CompileRequest{CompileName: created["compile_name"].(string)})
```

```json
{
  "status": "ok",
  "result": {
    "task_id": "cmp_0123456789abcdef",
    "task_type": "compile",
    "status": "pending",
    "stage": "queued",
    "resource_id": "viking://resources/research-wiki"
  }
}
```

### 配置更新、运行历史与辅助接口

- **更新配置（`POST /api/v1/compile/config/update`）**：仅配置所属用户或已保存执行者可调用。必填 `compile_name`、`from`、`skill` 和顶层 `auto_update`；可选 `to`（更换 `to` 会清空增量基线，且新旧 `to` 不可互为祖先/后代）、`instruction`、`args`（勿放调度字段；子树未变时保留脱敏私有字段）、顶层 `update_schedule` 与 `updated_by`（≤ 255 字符）。
- **分页与运行记录**：列表接口均支持 `limit`（`1`–`100`，默认 `20`）与 `cursor`（无更多数据时 `next_cursor` 为 `null`）。`configs` 默认 `scope=user`（账号管理员可传 `scope=account`）。冻结运行记录含 `task_id`、`actor`、`status`、时间戳（`created_at`、`started_at`、`finished_at`）、`params`、`result`（`created`、`updated`、`deleted`，跳过时含 `completion_status: "noop"`）、`error` 与 `meta`（`trigger`：`initial|manual|scheduled`、`mode`：`full|incremental`、`base_snapshot`、`start_snapshot`、`finish_snapshot`、`skill_snapshot_id`、可选 `noop_reason`：`empty_sources|no_changes`）。产物项含 `uri`、`snapshot_id`、`latest_snapshot_id`、`change_type`。失败或取消会将 `to` 回滚至 `start_snapshot`，不推进基线。
- **可用性检查（`GET /api/v1/compile/capabilities`）**：返回 `200 OK`（不探测后端健康状态）：

```json
{
  "status": "ok",
  "result": {"configured": true, "can_create": true, "reason_code": null}
}
```

  `reason_code` 取值为 `null`、`"NOT_CONFIGURED"` 或 `"API_KEY_REQUIRED"`。
- **按提交键查询（`GET /api/v1/compile/submissions/{key}`）**：限任务归属用户凭据查询，返回已有 `TaskRecord`（不存在或属他人报 `404`，格式非法报 `400 INVALID_ARGUMENT`）。
- **路由向量（`POST /api/v1/compile/embeddings`）**：请求体 `{"target_uri": string, "texts"?: string[]（≤ 32 条，每条 1–1024 字符）, "expected_model"?: string}`，返回 `{"status":"ok","result":{"model":"...","vectors":[...]}}`。

## Agent Runtime 执行协议

由 `compile_api.base_url` 指向的外部执行服务实现，供 OpenViking 调用（透传 `X-API-Key` 及可选 `X-Gateway-Token`）：

| 端点 | 请求体 / 请求头 | 响应 |
|------|-----------------|------|
| `POST /runtime/v1/tasks` | 请求头 `Idempotency-Key: <OV task_id>`；请求体 `{"task_type":"compile","payload":{...}}` | `202 Accepted` `{"session_id":"session-123"}`（同用户同键幂等） |
| `POST /runtime/v1/tasks/status` | `{"session_id":"session-123"}` | `200 OK` `{"status":"running","stage":"...","error":null,"meta":{},"result":null}` |
| `POST /runtime/v1/tasks/cancel` | `{"session_id":"session-123"}` | `200 OK` 状态对象（`cancelling` → `cancelled`；终态幂等） |
| `POST /runtime/v1/tasks/archive` | `{"session_id":"session-123","args"?:{...}}` | `200 OK` `{}`（终态后尽力调用的空操作） |

## VikingBot 代理 API

OpenViking 服务端带 `--with-bot` 启动后在 `/bot/v1` 暴露（未启用时返回 `503`）。标准 Python/TypeScript/Go SDK 暂不封装本组接口。

### 端点总览

| 方法 | 路径 | 用途 |
|------|------|------|
| GET | `/bot/v1/health` | 检查 Bot Gateway 可用性（`status`、`version`、`timestamp`） |
| POST | `/bot/v1/chat` | 发送文本和/或图片并等待完整回复 |
| POST | `/bot/v1/chat/stream` | 通过 SSE 流式返回推理、工具事件、增量正文与最终回复 |
| POST | `/bot/v1/feedback` | 对指定助手 `response_id` 提交显式反馈 |
| POST | `/bot/v1/sessions/{session_id}/interrupt` | 中断活跃或排队中的 Bot 会话 |
| POST | `/bot/v1/sessions/{session_id}/steer` | 向活跃流式会话追加用户输入（`{"message":"..."}`） |

### 对话与流式输出（`POST /bot/v1/chat`、`POST /bot/v1/chat/stream`）

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `message` | string | 条件必填 | `""` | 用户文本（`images` 为空时必填） |
| `images` | array | 条件必填 | `[]` | 最多 4 个 OpenAI 风格 `image_url`（`message` 为空时必填）；支持 HTTPS URL 或内联 Base64 JPEG/PNG/GIF/WebP ≤ 10 MiB（拒绝 SVG 与本地路径；可选 `detail`：`auto\|low\|high`） |
| `session_id` | string | 否 | 自动生成 | 续接已有会话的 ID |
| `context` | array | 否 | `null` | 额外 `{role, content}` 上下文消息 |
| `need_reply` | boolean | 否 | `true` | 是否需要 Bot 回复 |
| `disabled_tools` | string[] | 否 | `[]` | 本次请求禁用的工具名列表 |
| `channel_id` | string | 否 | `null` | 多 Channel 路由标识 |

`POST /bot/v1/chat` 返回 `200 OK` JSON：

```json
{
  "session_id": "session-id",
  "response_id": "response-id",
  "message": "当前项目进展摘要如下...",
  "events": null,
  "relevant_memories": null,
  "token_usage": {"prompt_tokens": 120, "completion_tokens": 42, "total_tokens": 162},
  "timestamp": "2026-07-24T09:00:00"
}
```

`POST /bot/v1/chat/stream` 返回 `200 OK`、`Content-Type: text/event-stream` 及响应头 `X-VikingBot-Session-ID`。每帧格式为 `data: <json>`，`event` 取值为 `reasoning`、`reasoning_delta`、`tool_call`、`tool_result`、`content_delta`、`iteration` 或 `response`。`tool_call` 与 `tool_result` 包含可选顶层字段 `tool_call_id`，用于在同一轮 `iteration` 内配对调用与结果（模型未返回 ID 而按工具下标回退时跨轮可能重复；`data` 仍为字符串；`/bot/v1/chat/channel/stream` 同样遵循此约定）。

**HTTP API**

```bash
curl -N -X POST http://localhost:1933/bot/v1/chat/stream \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"message":"分析当前知识库"}'
```

```text
data: {"event":"reasoning_delta","data":"正在检查知识库...","timestamp":"2026-07-24T09:00:00"}
data: {"event":"tool_call","tool_call_id":"call_1","data":"find(\"architecture\")","timestamp":"2026-07-24T09:00:01"}
data: {"event":"tool_result","tool_call_id":"call_1","data":"3 matches","timestamp":"2026-07-24T09:00:01"}
data: {"event":"content_delta","data":"当前知识库包含","timestamp":"2026-07-24T09:00:02"}
data: {"event":"response","data":{"content":"当前知识库包含...","response_id":"response-id"},"timestamp":"2026-07-24T09:00:03"}
```

### 反馈与会话控制

- **`POST /bot/v1/feedback`**：请求体必填 `session_id`、`response_id`、`feedback_type`（`thumb_up`、`thumb_down` 或 `rating`），`feedback_type="rating"` 时必填 `feedback_score`，可选 `feedback_reason`、`feedback_text`、`channel_id`。成功返回 `200 OK`（`accepted`、`response_id`、`session_id`、`feedback_type`、`feedback_delay_sec`、`timestamp`）；目标回复不存在返回 `404`。
- **`POST /bot/v1/sessions/{session_id}/interrupt`**：转发已认证身份，透传 Bot 响应（如 `{"interrupted": true}`）。
- **`POST /bot/v1/sessions/{session_id}/steer`**：请求体 `{"message": "..."}`（服务端会剥离客户端传入的 `openviking_connection` 并注入已认证连接），透传 Bot 响应（如 `{"accepted": true}`）。

**HTTP API**

```bash
curl -X POST http://localhost:1933/bot/v1/feedback \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"session_id":"session-id","response_id":"response-id","feedback_type":"thumb_up"}'

curl -X POST http://localhost:1933/bot/v1/sessions/session-id/steer \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"message":"继续下一步"}'
```

## 相关文档

- [上下文编译指南](../../guides/features/context-compilation.md)
- [VikingBot 使用指南](../../guides/vikingbot.md)
- [系统状态、任务与可观测 API](system-and-ops.md)
- [Skill API](skills.md)
- [HTTP API 与 SDK 约定](overview.md)
