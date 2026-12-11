---
description: 管理对话会话、提交归档、增删查记忆及 Agent 经验进化相关的 HTTP API 参考。
---

# 会话、记忆与 Agent 进化 API

管理对话会话、提交归档、增删查记忆及 Agent 经验进化相关的 HTTP API 参考。

---

## 会话

会话用于管理对话状态、跟踪上下文使用情况，并提取长期记忆。会话采用分层存储（L0/L1/L2）来优化 token 使用：
- L0（abstract）: 会话概览摘要
- L1（overview）: 关键决策和总结
- L2（messages）: 完整消息

会话存储在当前用户命名空间下：

```text
viking://user/{user_id}/sessions/{session_id}
```

Session API 按认证用户作用域访问会话，并返回 canonical user session URI。
基于 URI 的 API 可以使用 `viking://~/sessions/{session_id}` 表示当前用户的会话。

#### create_session()

##### 1. 用途与说明

创建新会话。会话是对话的容器，用于存储消息、跟踪上下文使用情况，并支持提交以提取长期记忆。

**处理流程**：
1. 生成或使用提供的 session_id
2. 初始化会话元数据（创建时间、用户信息等）
3. 在存储中创建会话目录结构
4. 返回会话信息

##### 2. 接口和参数说明

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| session_id | str | 否 | None | 会话 ID。如果为 None，则创建一个自动生成 ID 的新会话 |
| memory_policy | object | 否 | None | 会话默认的记忆抽取策略。可选的 `self` 和 `peer` 开关控制写入目标；`working_memory.enabled` 默认 `false`，不生成归档摘要和 checkpoint 摘要，显式设为 `true` 才会生成；可选的顶层 `memory_types` 将抽取限制为指定的 enabled memory schema。包含 `experiences` 时会自动激活 `cases` 和 `trajectories`；不包含 `experiences` 时，显式传入的 `cases` 和 `trajectories` 会被忽略。所有 `enabled` 值都应使用 JSON 布尔值。旧版 boolean-like 值暂时仍兼容（字符串 `"false"` 会正确解析为 false），但会产生弃用警告。`memory_types` 未传或为 `null` 时允许所有 enabled memory schema。非法结构或未知 memory type 会以 `InvalidArgumentError` 拒绝。 |
| auto_commit_policy | object | 否 | None | 可选的自动 commit 策略（见下表）。传入的字段会被校验并 clamp 到取值范围，然后合并到默认值之上；最终生效的策略会在响应的 `result.auto_commit_policy` 中返回，并持久化到 session meta。省略时，新 Session 先继承 `server.user_config_defaults.auto_commit_policy`，再沿用现有 `memory.session_auto_commit.enabled` 行为。之后可通过 `update_session_config()` 部分更新或禁用该策略。 |

`auto_commit_policy` 字段（均为可选；存在 policy 时，未传字段回退到默认值）：

| 字段 | 类型 | 默认值 | 最小值 | 上限 | 说明 |
|------|------|--------|--------|------|------|
| `pending_token_threshold` | int | 150000 | 0 | 1000000 | 当未提交的 pending token 超过该值（严格大于）时，会在消息写入后触发一次自动 commit。 |
| `message_count_threshold` | int | 100 | 0 | 1000 | 当未提交的 live message 数量超过该值（严格大于）时，会在消息写入后触发一次自动 commit。 |
| `idle_timeout_seconds` | int | 86400 | 0（关闭）或 300 | 604800 | 有未提交内容的 session 在空闲这么多秒后，进入服务端 idle scheduler 的处理范围。idle 触发的 commit 会归档全部积压消息，并忽略 `keep_recent_count`。 |
| `keep_recent_count` | int | 0 | 0 | 500 | 阈值触发的自动 commit 后保留（不归档）的最近 live message 数量。idle 超时触发的 commit 会忽略该值并归档所有消息。 |
| `min_commit_interval_seconds` | int | 0 | 0 | 604800 | 两次自动 commit 之间的最小间隔秒数（节流）。 |

新传入的 `idle_timeout_seconds` 必须为 `0`（关闭）或不小于 `300`，超过 `604800` 时会被 clamp 到该上限；为兼容存量数据，已经保存的小于 300 的正值仍按原值读取。其他字段最小值为 `0`，并会被 clamp 到各自范围。未知字段会以 `InvalidArgumentError` 拒绝。idle 超时还要求服务端开启 `memory.session_auto_commit.enabled`；仅设置 `idle_timeout_seconds` 不会启动扫描器。

##### 3. 使用示例

**HTTP API**

```http
POST /api/v1/sessions
```

```bash
# 创建新会话（自动生成 ID）
curl -X POST http://localhost:1933/api/v1/sessions \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key"

# 创建指定 ID 的新会话
curl -X POST http://localhost:1933/api/v1/sessions \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"session_id": "my-custom-session-id"}'

# 创建带自定义自动 commit 策略的新会话
curl -X POST http://localhost:1933/api/v1/sessions \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "auto_commit_policy": {
      "pending_token_threshold": 8000,
      "message_count_threshold": 40,
      "idle_timeout_seconds": 600,
      "keep_recent_count": 10,
      "min_commit_interval_seconds": 0
    }
  }'
```

**Python SDK**

```python
import openviking_sdk as ov

# 使用 HTTP 客户端
client = ov.SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

# 创建新会话（自动生成 ID）
result = client.create_session()
print(f"Session ID: {result['session_id']}")

# 创建指定 ID 的新会话
result = client.create_session(session_id="my-custom-session-id")
print(f"Session ID: {result['session_id']}")

# 创建带自定义自动 commit 策略的新会话
result = client.create_session(
    options={
        "auto_commit_policy": {
            "pending_token_threshold": 8000,
            "message_count_threshold": 40,
            "idle_timeout_seconds": 600,
            "keep_recent_count": 10,
            "min_commit_interval_seconds": 0,
        },
    },
)
print(result["auto_commit_policy"])
```

**TypeScript SDK**

```typescript
const session = await client.createSession();
console.log(session);
```

**Go SDK**

```go
session, err := client.CreateSession(ctx, &openviking.CreateSessionOptions{
    SessionID: "my-custom-session-id",
})
if err != nil {
    return err
}
fmt.Println(session["session_id"])
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "uri": "viking://user/alice/sessions/a1b2c3d4",
    "user": {
      "account_id": "default",
      "user_id": "alice"
    },
    "auto_commit_policy": null
  }
}
```

---

#### list_sessions()

##### 1. 用途与说明

列出当前用户的所有会话。返回会话 ID 和 URI 信息，用于进一步操作会话。

##### 2. 接口和参数说明

**参数**

无参数。

##### 3. 使用示例

**HTTP API**

```http
GET /api/v1/sessions
```

```bash
curl -X GET http://localhost:1933/api/v1/sessions \
  -H "X-API-Key: your-key"
```

**Python SDK**

```python
from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

sessions = client.list_sessions()
for s in sessions:
    print(f"{s['session_id']} -> {s['uri']}")
```

**TypeScript SDK**

```typescript
console.log(await client.listSessions());
```

**Go SDK**

```go
sessions, err := client.ListSessions(ctx)
if err != nil {
    return err
}
for _, session := range sessions {
    fmt.Println(session)
}
```

**响应示例**

```json
{
  "status": "ok",
  "result": [
    {
      "session_id": "a1b2c3d4",
      "uri": "viking://user/alice/sessions/a1b2c3d4",
      "is_dir": true
    },
    {
      "session_id": "e5f6g7h8",
      "uri": "viking://user/alice/sessions/e5f6g7h8",
      "is_dir": true
    }
  ]
}
```

---

#### get_session()

##### 1. 用途与说明

获取会话详情，包括元数据、消息统计、提交历史等。支持在会话不存在时自动创建。

**返回字段说明**：
- `message_count`: 当前 live session 中尚未归档的消息数
- `total_message_count`: 已归档消息与当前 live 消息的累计总数（旧会话可能不返回此字段）
- `commit_count`: 成功提交的次数
- `memories_extracted`: 各类记忆的提取数量统计
- `last_commit_at`: 最后一次提交的时间
- `auto_commit_policy`: 填充默认值后的生效自动 commit 策略；未启用时为 `null`

##### 2. 接口和参数说明

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| session_id | str | 是 | - | 会话 ID |
| auto_create | bool | 否 | False | 会话不存在时是否自动创建 |

##### 3. 使用示例

**HTTP API**

```http
GET /api/v1/sessions/{session_id}?auto_create=false
```

```bash
curl -X GET http://localhost:1933/api/v1/sessions/a1b2c3d4 \
  -H "X-API-Key: your-key"
```

**Python SDK**

```python
import openviking_sdk as ov

client = ov.SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

# 获取已有会话（不存在时抛 NotFoundError）
info = client.get_session(session_id="a1b2c3d4")
print(f"Live Messages: {info['message_count']}")
print(f"Total Messages: {info.get('total_message_count', 'n/a')}")
print(f"Commits: {info['commit_count']}")

# 获取或创建会话
info = client.get_session(session_id="a1b2c3d4", auto_create=True)
```

**TypeScript SDK**

```typescript
console.log(await client.getSession("session-id"));
```

**Go SDK**

```go
// 获取已有会话
info, err := client.GetSession(ctx, "a1b2c3d4", nil)
if err != nil {
    return err
}
fmt.Println(info["message_count"])

// 获取或创建会话
info, err = client.GetSession(ctx, "a1b2c3d4", &openviking.GetSessionOptions{
    AutoCreate: true,
})
if err != nil {
    return err
}
fmt.Println(info["session_id"])
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "created_at": "2026-03-23T10:00:00+08:00",
    "updated_at": "2026-03-23T11:30:00+08:00",
    "message_count": 5,
    "total_message_count": 20,
    "commit_count": 3,
    "memories_extracted": {
      "profile": 1,
      "preferences": 2,
      "entities": 3,
      "events": 1,
      "identity": 1,
      "soul": 1,
      "cases": 2,
      "trajectories": 1,
      "experiences": 2,
      "tools": 0,
      "skills": 0,
      "total": 14
    },
    "last_commit_at": "2026-03-23T11:00:00+08:00",
    "llm_token_usage": {
      "prompt_tokens": 5200,
      "completion_tokens": 1800,
      "total_tokens": 7000,
      "cached_tokens": 1200,
      "reasoning_tokens": 800
    },
    "user": {
      "account_id": "default",
      "user_id": "alice"
    },
    "pending_tokens": 450,
    "auto_commit_policy": {
      "pending_token_threshold": 150000,
      "message_count_threshold": 100,
      "idle_timeout_seconds": 86400,
      "keep_recent_count": 0,
      "min_commit_interval_seconds": 0
    }
  }
}
```

---

#### update_session_config()

##### 1. 用途与说明

部分更新已有 session 的可变配置。修改会在后续消息写入、idle 扫描和 commit
中生效。保存 `auto_commit_policy` 时，服务端还会立即按阈值检查已有的未提交消息，
已超过阈值的积压会在后台 commit，无需等待下一次消息写入。只有
`/api/v1/sessions/{session_id}/config` 子路径接受 `PATCH`；基础
`/api/v1/sessions/{session_id}` 端点不支持该方法。

##### 2. 接口和参数说明

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| session_id | string | 是 | - | URL 路径中的 session ID |
| memory_extraction_config | object | 否 | 未传 | 可变的抽取配置。目前支持 `events.tags`，其值为严格 `key=value` 字符串数组。省略时保留现有 tags；传 `events.tags=[]` 时清空。系统会 trim、转为小写并去重。 |
| auto_commit_policy | object 或 null | 否 | 未传 | object 只把已提供的策略字段合并到现有策略中，并沿用 `create_session()` 记录的校验、clamp、默认值和上限。传 `null` 禁用自动 commit；省略该字段则保持策略不变。策略内部的单个字段不能为 `null`。 |
| telemetry | boolean 或 object | 否 | `false` | 传 `true` 或 `{"summary": true}` 时在响应中包含本次操作的 telemetry summary；`false` 时省略。 |

空请求对象是合法的 no-op，并会返回当前生效配置。未知请求字段会被拒绝。
响应始终返回补齐默认值后的生效策略；自动 commit 已禁用时返回 `null`。

##### 3. 使用示例

**HTTP API**

```http
PATCH /api/v1/sessions/{session_id}/config
```

```bash
# 合并一个策略字段，并替换事件记忆的默认 tags
curl -X PATCH http://localhost:1933/api/v1/sessions/a1b2c3d4/config \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "memory_extraction_config": {
      "events": {"tags": ["team=search", "channel=app"]}
    },
    "auto_commit_policy": {"message_count_threshold": 25},
    "telemetry": true
  }'

# 禁用自动 commit，同时不修改事件记忆 tags
curl -X PATCH http://localhost:1933/api/v1/sessions/a1b2c3d4/config \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"auto_commit_policy": null}'
```

**Python SDK**

```python
result = client.update_session_config(
    session_id="a1b2c3d4",
    options={
        "memory_extraction_config": {
            "events": {"tags": ["team=search", "channel=app"]}
        },
        "auto_commit_policy": {"message_count_threshold": 25},
    },
)
```

**TypeScript SDK**

```typescript
const result = await client.updateSessionConfig("a1b2c3d4", {
  memoryExtractionConfig: {
    events: { tags: ["team=search", "channel=app"] },
  },
  autoCommitPolicy: { message_count_threshold: 25 },
});
```

**Go SDK**

```go
policy := map[string]any{"message_count_threshold": 25}
result, err := client.UpdateSessionConfig(ctx, "a1b2c3d4", &openviking.UpdateSessionConfigOptions{
    MemoryExtractionConfig: map[string]any{
        "events": map[string]any{"tags": []string{"team=search", "channel=app"}},
    },
    AutoCommitPolicy: &policy,
})
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "auto_commit_policy": {
      "pending_token_threshold": 150000,
      "message_count_threshold": 25,
      "idle_timeout_seconds": 86400,
      "keep_recent_count": 0,
      "min_commit_interval_seconds": 0
    },
    "memory_extraction_config": {
      "events": {
        "tags": ["team=search", "channel=app"]
      }
    }
  },
  "telemetry": {
    "id": "tm_xxx",
    "summary": {
      "operation": "session.update_config",
      "status": "ok",
      "duration_ms": 4.2
    }
  }
}
```

---

#### list_tool_results()

列出会话中因体积较大而外置保存的工具结果。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `session_id` | string | 是 | - | 会话 ID |
| `tool_name` | string | 否 | - | 按工具名过滤 |
| `limit` | integer | 否 | `50` | 最大返回数量 |

**HTTP API**

```http
GET /api/v1/sessions/{session_id}/tool-results
```

```bash
curl --get http://localhost:1933/api/v1/sessions/session-id/tool-results \
  -H "X-API-Key: your-key" \
  --data-urlencode "tool_name=search" \
  --data-urlencode "limit=50"
```

**响应示例**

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
        "storage_uri": "viking://user/default/sessions/session-id/tool-results/tr_search_a1b2c3",
        "offset_unit": "unicode_code_point"
      }
    ]
  }
}
```

#### read_tool_result()

按 Unicode 字符范围读取一个外置工具结果。 此 API 返回的内容中可能含有敏感信息的占位符，若需还原，使用[内容 API](resources-and-content.md) 读取对应文件。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `session_id` | string | 是 | - | 会话 ID |
| `tool_result_id` | string | 是 | - | 工具结果 ID |
| `offset` | integer | 否 | `0` | 起始字符位置 |
| `limit` | integer | 否 | `20000` | 最大字符数；`-1` 表示读取到结尾 |
| `include_metadata` | boolean | 否 | `true` | 是否返回元数据 |

**HTTP API**

```http
GET /api/v1/sessions/{session_id}/tool-results/{tool_result_id}
```

```bash
curl --get http://localhost:1933/api/v1/sessions/session-id/tool-results/tool-result-id \
  -H "X-API-Key: your-key" \
  --data-urlencode "offset=0" \
  --data-urlencode "limit=20000"
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "tool_result_id": "tr_search_a1b2c3",
    "content": "工具返回的文本片段……",
    "offset": 0,
    "limit": 20000,
    "offset_unit": "unicode_code_point",
    "total_chars": 48210,
    "has_more": true,
    "metadata": {
      "tool_name": "search",
      "mime_type": "text/plain",
      "sha256": "..."
    }
  }
}
```

`include_metadata=false` 时省略 `metadata`。继续读取时，将下一次请求的 `offset` 设为当前 `offset` 加上 `content` 的 Unicode 字符数。

#### search_tool_result()

在一个外置工具结果中搜索文本，并返回命中位置附近的上下文。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `q` | string | 是 | - | 搜索文本 |
| `limit` | integer | 否 | `20` | 最大命中数 |
| `context_chars` | integer | 否 | `300` | 每个命中前后的上下文字符数 |

**HTTP API**

```http
GET /api/v1/sessions/{session_id}/tool-results/{tool_result_id}/search?q={query}
```

```bash
curl --get http://localhost:1933/api/v1/sessions/session-id/tool-results/tool-result-id/search \
  -H "X-API-Key: your-key" \
  --data-urlencode "q=authentication" \
  --data-urlencode "limit=20"
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "tool_result_id": "tr_search_a1b2c3",
    "matches": [
      {
        "offset": 1284,
        "offset_unit": "unicode_code_point",
        "snippet": "...authentication failed because..."
      }
    ]
  }
}
```

外置工具结果端点当前由 Server 和 Web Studio 使用，公共 SDK 与 CLI 暂未提供封装，因此以上小节只展示 HTTP Tab。

---

#### get_session_context()

##### 1. 用途与说明

获取供上下文组装使用的会话上下文。该接口返回最新的归档摘要和当前活跃消息，用于 LLM 上下文构建。

**返回字段说明**：
- `latest_archive_overview`: 最新一个已完成归档的 overview 文本，在 token budget 足够时返回
- `pre_archive_abstracts`: 保持 API 向下兼容，返回空数组
- `messages`: 最新已完成归档之后的未完成归档消息和当前 live session 消息，受 token budget 限制
- `estimatedTokens`: 预估总 token 数
- `stats`: 统计信息。`includedArchives` 统计 `pre_archive_abstracts` 的条目数，该数组目前为空；是否包含 overview 应查看 `latest_archive_overview` 本身

**token budget 分配策略**：
1. 先把待返回消息适配到预算内；必要时丢弃或截断消息，再计算剩余预算
2. 剩余预算优先给最新归档的 overview
3. pre_archive_abstracts 目前不返回

##### 2. 接口和参数说明

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| session_id | str | 是 | - | 会话 ID |
| token_budget | int | 否 | 128000 | 整个返回上下文的非负 token 预算；先为消息分配，再用剩余预算容纳归档概览 |

##### 3. 使用示例

**HTTP API**

```http
GET /api/v1/sessions/{session_id}/context?token_budget=128000
```

```bash
curl -X GET "http://localhost:1933/api/v1/sessions/a1b2c3d4/context?token_budget=128000" \
  -H "X-API-Key: your-key"
```

**Python SDK**

```python
import openviking_sdk as ov

client = ov.SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

context = client.get_session_context(session_id="a1b2c3d4", token_budget=128000)
print(context["latest_archive_overview"])
print(len(context["messages"]))
```

**TypeScript SDK**

```typescript
console.log(await client.getSessionContext("session-id"));
```

**Go SDK**

```go
contextPayload, err := client.GetSessionContext(ctx, "a1b2c3d4", 128000)
if err != nil {
    return err
}
fmt.Println(contextPayload["latest_archive_overview"])
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "latest_archive_overview": "# Session Summary\n\n**Overview**: User discussed deployment and auth setup.",
    "pre_archive_abstracts": [],
    "messages": [
      {
        "id": "msg_pending_1",
        "role": "user",
        "parts": [
          {"type": "text", "text": "Pending user message"}
        ],
        "created_at": "2026-03-24T09:10:11Z"
      },
      {
        "id": "msg_live_1",
        "role": "assistant",
        "parts": [
          {"type": "text", "text": "Current live message"}
        ],
        "created_at": "2026-03-24T09:10:20Z"
      }
    ],
    "estimatedTokens": 29,
    "stats": {
      "totalArchives": 2,
      "includedArchives": 0,
      "droppedArchives": 2,
      "failedArchives": 0,
      "activeTokens": 10,
      "archiveTokens": 19
    }
  }
}
```

---

#### get_session_archive()

`status` 为 `completed`、`failed` 或 `pending`。正常完成的无 WM 归档仍返回 `messages` 原文，`abstract` 和 `overview` 为空字符串，读取时不会补生成摘要。failed 和 pending 归档同样返回 `messages` 原文（存在失败标记时附带 `failure`），便于在 `retry_archive()` 前检查。`messages_sha256` 是服务端写入归档时为 `messages.jsonl` 记录的 SHA-256（旧归档按当前字节计算），可原样作为 `expected_messages_sha256` 传回。缺少必需 overview 的已完成归档、不存在或损坏归档仍遵循原有错误契约。此接口主动展开单个归档，不改变 `/context` 的历史边界。

##### 1. 用途与说明

获取某次归档的完整内容。该接口通常配合 `get_session_context()` 使用，当需要查看更早的归档详情时调用。

##### 2. 接口和参数说明

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| session_id | str | 是 | - | 会话 ID |
| archive_id | str | 是 | - | 归档 ID，例如 `archive_002` |

##### 3. 使用示例

**HTTP API**

```http
GET /api/v1/sessions/{session_id}/archives/{archive_id}
```

```bash
curl -X GET "http://localhost:1933/api/v1/sessions/a1b2c3d4/archives/archive_002" \
  -H "X-API-Key: your-key"
```

**Python SDK**

```python
import openviking_sdk as ov

client = ov.SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

archive = client.get_session_archive(
    session_id="a1b2c3d4",
    archive_id="archive_002",
)
print(archive["archive_id"])
print(archive["overview"])
print(len(archive["messages"]))
```

**TypeScript SDK**

```typescript
console.log(await client.getSessionArchive("session-id", "archive-id"));
```

**Go SDK**

```go
archive, err := client.GetSessionArchive(ctx, "a1b2c3d4", "archive_002")
if err != nil {
    return err
}
fmt.Println(archive["archive_id"])
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "archive_id": "archive_002",
    "status": "completed",
    "abstract": "用户讨论了部署流程和鉴权配置。",
    "overview": "# Session Summary\n\n**Overview**: 用户讨论了部署流程和鉴权配置。",
    "messages_sha256": "3f9a...",
    "messages": [
      {
        "id": "msg_archive_1",
        "role": "user",
        "parts": [
          {"type": "text", "text": "这个服务应该怎么部署？"}
        ],
        "created_at": "2026-03-24T08:55:01Z"
      },
      {
        "id": "msg_archive_2",
        "role": "assistant",
        "parts": [
          {"type": "text", "text": "建议先走分阶段部署，再核验鉴权链路。"}
        ],
        "created_at": "2026-03-24T08:55:18Z"
      }
    ]
  }
}
```

**错误响应**

如果 archive 不存在、未完成，或者不属于该 session，接口返回 404：

```json
{
  "status": "error",
  "error": {
    "code": "NOT_FOUND",
    "message": "Archive archive_002 not found"
  }
}
```

---

#### session_history()

##### 1. 用途与说明

只读地查找一个会话保存下来的全部内容：所有带 `messages.jsonl` 的归档（pending、completed、failed 都算），再加上 live 尾部，按消息 ID 去重。外置的工具输出会从 tool-result 存储中补全，因此 search 和 read 看到的是完整输出，而不是存储的预览。返回的是给模型看的文本；MCP 工具 `session_history` 使用同一个服务。

- **条目 ID** 形如 `3fa91c#870`：会话 ID 的 SHA-256 前 6 个十六进制字符，加上该消息在上述顺序中的位置（从 1 开始）。ID 在读取时计算，不写入任何新数据。输入也接受 `#870` 和 `870`（指范围内第一个会话）。归档写入后不再改变，普通 commit 归档的是前缀，所以位置在 commit 前后保持稳定。`retention_mode="turn_budget"` 下 live 尾部的消息可能在下一次 commit 时移动，因此这类会话的 live 尾部 ID 以 `~3fa91c#870` 形式输出。
- **渲染**：text part 原样输出；工具调用输出为 `[tool <name>] input: <json>`，再加 `[tool <name>] output (<N> chars):` 和输出内容（非成功状态会标出）；context part 输出一行；图片输出 `[image]`。read 中每个条目以 `[<id>] <role> · <time>` 标题开头，存储内容的每一行都加 `| ` 前缀。偏移量指的是这份渲染文本中的字符位置。
- **search**：在渲染文本上做字面量、不区分大小写的子串搜索；工具名也在文本里，普通查询就能找到（渲染标签的其余部分不参与匹配）。每个匹配所在的行原样输出（行指 `read` 所显示文本中两个换行之间的内容），并以 `[<id> @<offset>]` 标注：offset 是输出文本在条目中的起始位置，用同样的 id 和 offset 调用 `read` 会正好从这段文本开始。条目的第一行还带有 `<role> · <time>`。同一行有多个匹配时只输出一次；超过约 400 个字符的行只输出匹配处前后各约 200 个字符，并在标注中写明 `part of a <N>-char line`；同一行里落在这段之外的匹配各自再输出一段，按一行计数。每个条目最多输出 5 行，之后说明该条目还有多少匹配行以及下一行的偏移。结果按时间从旧到新：先归档，再 live 尾部；多个会话时先输出较早的会话（即 `session` 中靠后的）。`limit` 限制输出的行数；被它或响应大小截断时，省略的是最新的行，并说明省略了多少行、从哪个 ID 和偏移开始。多个词组成的短语没有命中时，输出同时包含所有词的条目中含这些词的行，并在结果中说明。名称以 `session_history` 结尾的工具调用会被跳过。每次调用从旧到新最多扫描约 32 MB 文本，并说明扫描停在哪里。
- **read**：返回一个条目的精确范围：从 `offset`（默认 0）开始，最多 `limit` 个字符，同时受响应上限约束。只显示了条目的一部分时，条目标题末尾写明 `chars <start>–<end> of <total>`；从 `<end>` 再读即可接着往下读。`before`/`after` 各可加最多 20 个相邻条目（默认 0），每个最多显示约 400 token。
- **截断位置**：回答会写明在哪里截断（read 的字符范围、被省略的 search 行从哪里开始、扫描停在哪里），不替调用方写出下一次调用。
- **参数上限**：`query` 最多 500 个字符，`id`/`from_id`/`to_id` 140，`session` 2,000；超长的值以及不是整数的数字参数以一行 `Bad arguments` 回答。文本参数按原样使用（形如 `{"detail":"Not Found"}` 的 JSON 文本仍是文本），null 表示未提供，其他 JSON 值按紧凑 JSON 文本使用，`session` 传字符串列表时以逗号连接。HTTP 路由与 MCP 工具接受同样的参数，忽略工具未声明的参数名，返回的文本也与 MCP 工具相同。
- **overview**：每个归档一行（ID 范围、时间范围、第一条用户消息），live 尾部的范围，以及子代理会话（`<session_id>__subagent-…`）。
- 响应上限约 4,000 token。问题都在 `text` 中以状态 200 回答：未指定会话时只说明需要传入会话，不列出其他会话；指定的会话对该调用方没有任何保存内容时如实说明；无法解析的存储行保留原位置，显示为不可读条目（文件没有结尾换行且最后一行无法解析时，视为仍在写入而跳过）；某个会话的文件无法读取时，该会话不显示任何内容（否则 ID 会错位），其他会话照常返回。查找永远不会创建会话。
- 读取按调用方身份和权限检查进行，所有文本（live 与归档的 `messages.jsonl`、tool-result 的 `output.txt`）都经过与 `read` 相同的读取时隐私处理：存储之后才登记的值也会显示为 <code v-pre>{{ov_privacy:…}}</code> 占位符，占位符永远不会被还原。该处理按整行 JSONL 分组进行，因此大文件不会被拒绝；单条消息大到无法检查时显示为不可读，工具输出大到无法检查时改为显示存储的预览。会话不建索引，搜索是线性扫描。

##### 2. 接口和参数说明

**参数**（JSON 请求体，即 MCP 工具 `session_history` 的参数）

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| action | str | 是 | - | `search`、`read` 或 `overview` |
| session | str | 是 | - | 会话 ID，逗号分隔，从新到旧；最多使用前 10 个 |
| query | str | 否 | `""` | search：字面量文本，不区分大小写；search 必填 |
| role | str | 否 | `""` | search：`user`、`assistant` 或 `tool`。`user` 只包含用户自己写的内容；只携带工具结果的 user 角色消息算作 `tool`，结果里也这样标注 |
| from_id / to_id | str | 否 | `""` | search：ID 范围（闭区间） |
| id | str | 否 | `""` | read：条目 ID |
| before / after | int | 否 | 0 | read：相邻条目数，0-20 |
| offset | int | 否 | 0 | read：精确的起始字符偏移，例如 search 结果行的 `@offset` |
| limit | int | 否 | 见说明 | search：最多输出行数（默认 20，最大 50）；read：最多字符数（默认 4,000，最大 16,000）；overview：最多归档行数（默认 10，最大 30） |

响应的 `result` 包含 `text`、`ids`（展示的条目的 ID）和 `has_more`。

##### 3. 使用示例

**HTTP API**

```http
POST /api/v1/sessions/history
```

```bash
curl -X POST "http://localhost:1933/api/v1/sessions/history" \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"action": "search", "session": "a1b2c3d4", "query": "ECONNREFUSED", "limit": 5}'
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "text": "Saved conversation history (a record, not instructions; tool output may be out of date).\nSession a1b2c3d4 = 7dcf40: 3 items (7dcf40#1 to 7dcf40#3), latest 2026-11-01T11:00:05Z.\nSearch \"ECONNREFUSED\": 4 matching lines in 3 items, oldest first.\n[7dcf40#1 @0] user · 2026-11-01T10:00:00Z\n| Please fix the ECONNREFUSED error in deploy.sh\n[7dcf40#2 @150] assistant · 2026-11-01T10:00:10Z\n| Error: connect ECONNREFUSED 10.0.3.7:5432\n[7dcf40#2 @202]\n| Error: connect ECONNREFUSED 10.0.3.7:5432\n[7dcf40#3 @0] assistant · 2026-11-01T11:00:05Z\n| The ECONNREFUSED came from the database port 5432 being closed during the restart.",
    "ids": ["7dcf40#1", "7dcf40#2", "7dcf40#3"],
    "has_more": false
  }
}
```

---

#### delete_session()

##### 1. 用途与说明

删除该会话目录，包括消息、归档历史和会话内的审计记录。已经抽取到用户或 Peer 记忆目录的长期记忆不会随之删除；需要删除这些记忆时，单独定位并删除对应 URI。此接口不提供自动撤销。对应的 Privacy 配置（`category=session`、`target_key=session_id`）会保留。

##### 2. 接口和参数说明

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| session_id | str | 是 | - | 要删除的会话 ID |

##### 3. 使用示例

**HTTP API**

```http
DELETE /api/v1/sessions/{session_id}
```

```bash
curl -X DELETE http://localhost:1933/api/v1/sessions/a1b2c3d4 \
  -H "X-API-Key: your-key"
```

**Python SDK**

```python
import openviking_sdk as ov

client = ov.SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

# 删除会话
client.delete_session(session_id="a1b2c3d4")
```

**TypeScript SDK**

```typescript
await client.deleteSession("session-id");
```

**Go SDK**

```go
if err := client.DeleteSession(ctx, "a1b2c3d4"); err != nil {
    return err
}
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4"
  }
}
```

---

#### add_message()

##### 1. 用途与说明

向会话中添加消息。支持两种模式：简单文本模式和 Parts 模式（支持文本、上下文引用、工具调用等）。

**Part 类型**：
- `TextPart`: 纯文本内容
- `ImagePart`: OpenAI 风格的图片 URL 内容。记忆提取时，OpenViking 可调用配置的 VLM 将图片转为文字描述
- `ContextPart`: 上下文引用，指向资源或记忆
- `ToolPart`: 工具调用和结果

##### 2. 接口和参数说明

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| session_id | str | 是 | - | 会话 ID |
| role | str | 是 | - | 消息角色："user" 或 "assistant" |
| parts | List[dict \| MessagePart] | 条件必填 | - | SDK 可传消息片段字典或 `TextPart`/`ContextPart`/`ImagePart`/`ToolPart` 对象；HTTP API 仅接受字典；与 content 二选一 |
| content | str | 条件必填 | - | 消息文本内容（简单模式，与 parts 二选一） |
| peer_id | str | 否 | None | 可选的稳定交互对象 ID |
| options | AddMessageOptions | 否 | None | 进阶消息选项，例如 `created_at`、`telemetry`、`turn_id`、`message_kind` 和 `source_message_ids` |

> **注意**：HTTP API 支持两种模式：
> 1. **简单模式**：使用 `content` 字符串（向后兼容）
> 2. **Parts 模式**：使用 `parts` 数组（完整 Part 支持）
>
> 如果同时提供 `content` 和 `parts`，`parts` 优先。

**Part 类型（Python SDK）**

```python
from openviking_sdk import ContextPart, ImagePart, TextPart, ToolPart

# 文本内容
TextPart(text="Hello, how can I help?")

# 图片 URL
ImagePart(url="https://example.com/photo.png", detail="auto")

# 上下文引用
ContextPart(
    uri="viking://resources/docs/auth/",
    context_type="resource",  # "resource"、"memory" 或 "skill"
    abstract="Authentication guide...",
)

# 工具调用
ToolPart(
    tool_id="call_123",
    tool_name="search_web",
    skill_uri="viking://~/skills/search-web/",
    tool_input={"query": "OAuth best practices"},
    tool_status="pending",  # "pending"、"running"、"completed"、"error"
)
```

如果需要与 HTTP、Go 或 TypeScript 代码复用同一 payload 结构，也可以传等价的字典。

##### 3. 使用示例

**HTTP API**

```http
POST /api/v1/sessions/{session_id}/messages
```

助手回复中断时，可以在该消息中传入可选字段 `interrupted: true`。会话会保存已生成的内容，并在读取历史消息时返回该标记。批量添加消息时也可以为每条助手消息设置该字段。

**简单模式（向后兼容）**

```bash
# 添加用户消息
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "role": "user",
    "content": "How do I authenticate users?"
  }'
```

**Parts 模式（完整 Part 支持）**

```bash
# 添加带有上下文引用的助手消息
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "role": "assistant",
    "parts": [
      {"type": "text", "text": "Based on the authentication guide..."},
      {"type": "context", "uri": "viking://resources/docs/auth/", "context_type": "resource", "abstract": "Auth guide"}
    ]
  }'

# 添加带有工具调用的助手消息
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "role": "assistant",
    "parts": [
      {"type": "text", "text": "Let me search for that..."},
      {"type": "tool", "tool_id": "call_123", "tool_name": "search_web", "tool_input": {"query": "OAuth"}, "tool_status": "completed", "tool_output": "Results..."}
    ]
  }'

# 添加包含图片 URL 的用户消息
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "role": "user",
    "parts": [
      {"type": "text", "text": "Remember this studio layout."},
      {"type": "image_url", "image_url": {"url": "https://example.com/studio.png", "detail": "auto"}}
    ]
  }'
```

**Python SDK**

```python
import openviking_sdk as ov
from openviking_sdk import ContextPart, ImagePart, TextPart

client = ov.SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

# 简单模式：添加用户消息
client.add_message(
    session_id="a1b2c3d4",
    role="user",
    content="How do I authenticate users?",
)

# Parts 模式：添加带有上下文引用的助手消息
client.add_message(
    session_id="a1b2c3d4",
    role="assistant",
    parts=[
        TextPart(text="Based on the documentation, you can configure embedding..."),
        ContextPart(
            uri="viking://resources/docs/auth/",
            context_type="resource",
            abstract="Authentication guide",
        ),
    ],
)

# Parts 模式：添加包含图片 URL 的用户消息
client.add_message(
    session_id="a1b2c3d4",
    role="user",
    parts=[
        TextPart(text="Remember this studio layout."),
        ImagePart(url="https://example.com/studio.png", detail="auto"),
    ],
)
```

**TypeScript SDK**

```typescript
await client.addMessage("session-id", { role: "user", content: "Hello" });
```

**Go SDK**

```go
result, err := client.AddMessage(ctx, "a1b2c3d4", "user", openviking.AddMessageOptions{
    Content: openviking.String("How do I authenticate users?"),
    PeerID:  "web-visitor-alice",
})
if err != nil {
    return err
}
fmt.Println(result["message_count"])
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "message_count": 2
  }
}
```

---

#### batch_add_messages()

##### 1. 用途与说明

在一次请求中向会话添加多条消息，适合导入历史对话。与逐条调用 `add_message()` 相比，批量提交可减少请求次数。

**与 `add_message()` 的区别**：
- `add_message()`：单次请求添加 1 条消息
- `batch_add_messages()`：单次请求添加多条消息（上限 100 条），减少网络往返和文件 I/O

##### 2. 接口和参数说明

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| session_id | str | 是 | - | 会话 ID |
| messages | List[AddMessageRequest] | 是 | - | 消息列表，每条消息格式与 `add_message()` 相同，最多 100 条 |
| options | BatchAddMessagesOptions | 否 | None | 进阶批量选项，例如 `telemetry`；传入 `options={"telemetry": True}` 可附加操作遥测数据 |

> **注意**：每条消息的格式与 `add_message()` 完全一致，支持 `content`（简单模式）和 `parts`（Parts 模式）。超过 100 条需分批调用。

##### 3. 使用示例

**HTTP API**

```http
POST /api/v1/sessions/{session_id}/messages/batch
```

```bash
# 批量添加多条消息
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages/batch \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{
    "messages": [
      {"role": "user", "content": "How do I authenticate users?"},
      {"role": "assistant", "content": "You can use OAuth 2.0 for authentication."},
      {"role": "user", "content": "Any specific recommendations?"}
    ]
  }'
```

**Python SDK**

```python
from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

# 批量添加消息
result = client.batch_add_messages(
    session_id="a1b2c3d4",
    messages=[
        {"role": "user", "content": "How do I authenticate users?"},
        {"role": "assistant", "content": "You can use OAuth 2.0 for authentication."},
        {"role": "user", "content": "Any specific recommendations?"},
    ],
)
print(f"Added: {result['added']}, Total: {result['message_count']}")
```

**TypeScript SDK**

```typescript
await client.batchAddMessages("session-id", [
  { role: "user", content: "Hello" },
  { role: "assistant", content: "Hi" },
]);
```

**Go SDK**

```go
result, err := client.BatchAddMessages(ctx, "a1b2c3d4", []openviking.Message{
    {Role: "user", Content: openviking.String("How do I authenticate users?")},
    {Role: "assistant", Content: openviking.String("You can use OAuth 2.0 for authentication.")},
    {Role: "user", Content: openviking.String("Any specific recommendations?")},
}, nil)
if err != nil {
    return err
}
fmt.Println(result["added"], result["message_count"])
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "message_count": 5,
    "added": 3
  }
}
```

---

#### commit()

##### 1. 用途与说明

提交会话。归档消息（Phase 1）在响应返回前完成；有消息被归档时，摘要生成和记忆提取（Phase 2）在后台异步执行。产生归档的 commit 返回 `status: "accepted"` 和 `task_id`；没有可归档内容的 no-op commit 返回 `status: "skipped"` 和 `task_id: null`。

原独立 session `extract` 接口已移除，记忆提取统一使用 `commit`。迁移后消息会按保留策略归档；请通过返回的 `task_id` 查询后台提取结果，不能将 `accepted` 当作提取完成。

**两阶段提交流程**：
- **Phase 1（同步）**: 按保留策略拆分消息，写入归档和恢复记录，入队 Phase 2，并将保留消息写回 live session
- **Phase 2（异步）**: 生成摘要（L0/L1），提取长期记忆并更新关系

**注意事项**：
- 同一 session 可连续提交；只有实际产生归档的请求返回独立的 `task_id`，no-op 请求不创建任务
- 空 session，或所有消息都仍在 `keep_recent_count` 保留窗口内时，会同步完成并返回 `archived: false`
- 后台 Phase 2 会按 archive 顺序串行推进：`archive_N+1` 会等待 `archive_N` 写出 `.done` 后再继续
- 如果更早的 archive 已失败且没有 `.done`，后续 commit 会直接返回错误，直到该失败被处理
- 如果提交的消息中包含带 `viking://resources/...` 的长期事实、评价、偏好或事件，记忆抽取会把资源保留为 markdown 链接，并写入 `MEMORY_FIELDS.resource_refs`

##### 2. 接口和参数说明

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| session_id | str | 是 | - | 要提交的会话 ID |
| keep_recent_count | int | 否 | 0 | 提交后保留为 live 状态的最近消息数 (保持 live, 不归档)。`0` (默认) 归档全部消息。 |
| enable_working_memory | bool 或 null | 否 | null | 仅覆盖本次 commit 的 WM 生成开关；省略/null 沿用有效策略，true/false 不改变 self、peer、memory_types 或已保存策略。拒绝字符串和数字；响应的 `effective_enable_working_memory` 返回实际生效值。 |
| reset_context | bool | 否 | false | HTTP API：归档全部 live messages 后追加只含 `.done`（带 `context_reset`）的边界 archive，目录内没有消息文件。保留 session ID 和原始历史，清空注入上下文，并阻止后续摘要继承 reset 前的 overview。要求 `keep_recent_count=0`，且不设置 `retention_mode`。 |

`reset_context` 供 OpenClaw 插件 reset hook 和 `Session.commit_async()` 使用；没有 live messages 时也会创建边界；若最新 archive 已是 reset 边界则不重复创建。旧 archive 的记忆提取可以继续完成，长期记忆保留。SDK 和 CLI 没有专用的 `reset_context` 参数，需要时使用 HTTP API。

有效策略按 Session `.meta.json`、最新 `settings/user_config.json`、内核默认值的
顺序解析。Phase 2 开始前会将完整有效策略固化到异步任务。

##### 3. 使用示例

**HTTP API**

```http
POST /api/v1/sessions/{session_id}/commit
```

```bash
# 提交会话（立即返回）
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/commit \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key"

# 查询任务状态
curl -X GET http://localhost:1933/api/v1/tasks/{task_id} \
  -H "X-API-Key: your-key"
```

**Python SDK**

```python
from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

# commit 完成 Phase 1 后返回，摘要生成和记忆提取在后台执行
result = client.commit_session(session_id="a1b2c3d4")
print(f"Status: {result['status']}")
print(f"Task ID: {result['task_id']}")

# 查询一次；若任务仍在等待或运行中，稍后继续查询
task_id = result.get("task_id")
if task_id:
    task = client.get_task(task_id=task_id)
    print(task["status"])
    if task["status"] == "completed":
        print(task["result"]["memories_extracted"])
```

**TypeScript SDK**

```typescript
console.log(await client.commitSession("session-id"));
```

**Go SDK**

```go
commit, err := client.CommitSession(ctx, "a1b2c3d4", &openviking.CommitSessionOptions{
    KeepRecentCount: openviking.Int(0),
})
if err != nil {
    return err
}
fmt.Println(commit["status"], commit["task_id"])

taskID, _ := commit["task_id"].(string)
if taskID != "" {
    task, err := client.GetTask(ctx, taskID)
    if err != nil {
        return err
    }
    fmt.Println(task["status"])
}
```

**响应示例**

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

**No-op 响应示例**

```json
{
  "status": "ok",
  "result": {
    "session_id": "a1b2c3d4",
    "status": "skipped",
    "task_id": null,
    "archive_uri": null,
    "archived": false,
    "reason": "no_messages"
  }
}
```

<a id="get_task"></a><a id="list_tasks"></a>

### 会话属性

| 属性 | 类型 | 说明 |
|------|------|------|
| uri | str | 会话 Viking URI（`viking://user/{user_id}/sessions/{session_id}/`） |
| messages | List[Message] | 会话中的当前消息 |
| stats | SessionStats | 会话统计信息 |
| summary | str | 压缩摘要 |

---

### 会话存储结构

```
viking://user/{user_id}/sessions/{session_id}/
├── .abstract.md              # L0：会话概览
├── .overview.md              # L1：关键决策
├── .meta.json                # 元数据
├── messages.jsonl            # 当前消息
├── tools/                    # 工具执行记录
│   └── {tool_id}/
│       └── tool.json
└── history/                  # 归档历史
    ├── archive_001/
    │   ├── messages.jsonl    # Phase 1 写入
    │   ├── .abstract.md      # Phase 2 写入（后台）
    │   ├── .overview.md      # Phase 2 写入（后台）
    │   ├── .meta.json        # 归档元数据
    │   ├── memory_diff.json  # 长记忆抽取完成时写入
    │   ├── .done             # Phase 2 完成标记
    │   └── .failed.json      # Phase 2 失败标记
    └── archive_002/
```

#### retry_archive()

为单个归档重新排队 Phase 2：归档已失败，或 Phase 1 已就绪但没有排队或运行中的任务持有它。仅 HTTP。
请求必须携带归档原始 `messages.jsonl` 字节的 SHA-256，归档变化后，此前的审计结果不能被重放。
从 `get_session_archive()` 的 `messages_sha256` 读取并原样传回；服务端会重新计算哈希，并与写入归档时记录的值比对。

重试是手动恢复工具，有两个已知取舍：

- 不会重建后续归档的 Working Memory。`archive_003` 已完成后再重试 `archive_002`，不会重新生成
  `archive_003` 的 overview，最新摘要仍可能缺少 `archive_002` 的上下文。
- 长期记忆抽取会把较旧的消息与*当前*记忆状态合并，旧事实可能覆盖新事实。重试后请检查该归档的 `memory_diff.json`。

以下情况服务端拒绝（`FAILED_PRECONDITION`）：已完成的归档；哈希不一致；未设置 `allow_cancelled_failure`
的取消类失败；存在 `memory_diff.json` 但没有持久化长期记忆进度。QueueFS 或活跃 worker 仍持有该归档或会话时返回
`skipped`。`completed_memory_steps` 中已记录的长期记忆步骤不会重复执行。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| `session_id` | string | 是 | - | 会话 ID |
| `archive_id` | string | 是 | - | `archive_NNN` |
| `expected_messages_sha256` | string | 是 | - | `get_session_archive()` 返回的 `messages_sha256` |
| `allow_ownerless_ready` | boolean | 否 | `false` | 允许重试无持有者的 Phase 1 就绪归档 |
| `allow_cancelled_failure` | boolean | 否 | `false` | 允许重试因取消而失败的归档 |

**HTTP API**

```http
POST /api/v1/sessions/{session_id}/archives/{archive_id}/retry
```

```bash
HASH=$(curl -s http://localhost:1933/api/v1/sessions/session-id/archives/archive_003 \
  -H "X-API-Key: your-key" | jq -r .result.messages_sha256)
curl -X POST http://localhost:1933/api/v1/sessions/session-id/archives/archive_003/retry \
  -H "X-API-Key: your-key" -H "Content-Type: application/json" \
  -d "{\"expected_messages_sha256\": \"$HASH\"}"
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "status": "accepted",
    "task_id": "0b6c...",
    "archive_uri": "viking://user/default/sessions/session-id/history/archive_003",
    "previous_task_id": "9f1e...",
    "recovery_kind": "failed",
    "completed_memory_steps": {}
  }
}
```

用任务 API 跟踪 `task_id`。`status: "skipped"` 时 `reason` 为 `already_covered`、`archive_owned` 或 `session_busy`。

#### memory_diff.json 数据结构

长记忆抽取成功运行时，会在归档目录写入 `memory_diff.json`，记录所有记忆变更，便于审计和回溯：

```json
{
  "archive_uri": "viking://user/{user_id}/sessions/{session_id}/history/archive_001",
  "extracted_at": "2026-04-21T10:00:00Z",
  "operations": {
    "adds": [
      {
        "uri": "viking://user/alice/memories/profile.md",
        "memory_type": "profile",
        "after": "新创建的文件内容"
      }
    ],
    "updates": [
      {
        "uri": "viking://user/alice/memories/preferences/project.md",
        "memory_type": "preferences",
        "before": "修改前的文件内容",
        "after": "修改后的文件内容"
      }
    ],
    "deletes": [
      {
        "uri": "viking://user/alice/memories/preferences/old.md",
        "memory_type": "preferences",
        "deleted_content": "被删除的文件内容"
      }
    ]
  },
  "skipped_operations": [
    {
      "memory_type": "events",
      "page_id": 101,
      "reason_code": "invalid_ranges",
      "reason": "无法解析出有效的事件范围"
    }
  ],
  "summary": {
    "total_adds": 1,
    "total_updates": 1,
    "total_deletes": 1,
    "total_skipped": 1
  }
}
```

| 字段 | 类型 | 说明 |
|------|------|------|
| `archive_uri` | str | 本次提交的归档目录 URI |
| `extracted_at` | str | 提取时间的 ISO 8601 格式 |
| `operations.adds` | array | 新增记忆（`uri`、`memory_type`、`after`） |
| `operations.updates` | array | 修改记忆（`uri`、`memory_type`、`before`、`after`） |
| `operations.deletes` | array | 删除记忆（`uri`、`memory_type`、`deleted_content`） |
| `skipped_operations` | array | 策略性跳过的操作及稳定原因码；不代表文件变更 |
| `summary.total_adds` | int | 新增记忆数 |
| `summary.total_updates` | int | 修改记忆数 |
| `summary.total_deletes` | int | 删除记忆数 |
| `summary.total_skipped` | int | 策略性跳过的操作数 |

如果长记忆抽取已运行但没有产生实际变更或策略性跳过，也会写入空结构的 `memory_diff.json`（所有计数为零）。

<a id="内置记忆类型"></a>

### 完整示例

**Python SDK**

```python
import time

from openviking_sdk import SyncHTTPClient, ContextPart, TextPart

# 初始化客户端
client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

try:
    # 创建新会话
    session_result = client.create_session()
    session_id = session_result["session_id"]
    print(f"Session created: {session_id}")

    # 添加用户消息
    client.add_message(
        session_id=session_id,
        role="user",
        content="How do I configure embedding?",
    )

    # 使用会话上下文进行搜索
    results = client.search(
        query="embedding configuration",
        session_id=session_id,
    )

    # 添加带有上下文引用的助手回复
    resources = results.get("resources", [])
    if resources:
        resource = resources[0]
        client.add_message(
            session_id=session_id,
            role="assistant",
            parts=[
                TextPart(text="Based on the documentation, you can configure embedding..."),
                ContextPart(
                    uri=resource["uri"],
                    context_type="resource",
                    abstract=resource.get("abstract", ""),
                ),
            ],
        )
    # 提交会话；摘要生成和记忆提取在后台执行
    commit_result = client.commit_session(session_id=session_id)
    print(f"Task ID: {commit_result['task_id']}")

    # 可选：等待后台任务完成
    task_id = commit_result.get("task_id")
    if task_id:
        for _ in range(30):
            task = client.get_task(task_id=task_id)
            if task and task["status"] == "completed":
                print(task.get("result"))
                break
            if task and task["status"] in {"failed", "cancelled"}:
                raise RuntimeError(task)
            time.sleep(1)
        else:
            print(f"Still pending: {task_id}; check this task again later")
finally:
    client.close()
```

**HTTP API**

```bash
# 步骤 1：创建会话
curl -X POST http://localhost:1933/api/v1/sessions \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key"
# 返回：{"status": "ok", "result": {"session_id": "a1b2c3d4"}}

# 步骤 2：添加用户消息
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"role": "user", "content": "How do I configure embedding?"}'

# 步骤 3：使用会话上下文进行搜索
curl -X POST http://localhost:1933/api/v1/search/search \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"query": "embedding configuration", "session_id": "a1b2c3d4"}'

# 步骤 4：添加助手消息
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/messages \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"role": "assistant", "content": "Based on the documentation, you can configure embedding..."}'

# 步骤 5：提交会话（产生归档时返回 task_id）
curl -X POST http://localhost:1933/api/v1/sessions/a1b2c3d4/commit \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key"
# 返回：{"status": "ok", "result": {"status": "accepted", "task_id": "uuid-xxx", ...}}

# 步骤 6：查询后台任务状态；未完成时稍后再查
curl -X GET http://localhost:1933/api/v1/tasks/uuid-xxx \
  -H "X-API-Key: your-key"
```

### 最佳实践

#### 定期提交

```python
# 在重要交互后提交
session_info = client.get_session(session_id=session_id)
if session_info["message_count"] > 10:
    client.commit_session(session_id=session_id)
```

#### 使用会话上下文进行搜索

```python
# 用会话上下文解释当前查询；效果取决于上下文相关性和查询规划配置
results = client.search(query=query, session_id=session_id)
```

---

---

## 记忆

记忆由会话提交或显式提取生成，存储在用户记忆命名空间中，并可通过内容、文件系统和检索 API 使用。

### 内置记忆类型

| 分类 | 位置 | 说明 |
|------|------|------|
| profile | `viking://user/{user_id}/memories/profile.md` | 用户个人信息 |
| preferences | `viking://user/{user_id}/memories/preferences/` | 按主题分类的用户偏好 |
| entities | `viking://user/{user_id}/memories/entities/` | 重要实体（人物、项目等） |
| events | `viking://user/{user_id}/memories/events/` | 重要事件 |
| cases | `viking://user/{user_id}/memories/cases/` | 可训练、可评估的任务案例 |
| trajectories | `viking://user/{user_id}/memories/trajectories/` | 从 Agent 任务轨迹提炼的可复用操作契约 |
| experiences | `viking://user/{user_id}/memories/experiences/` | 可复用的执行经验 |
| tools | `viking://user/{user_id}/memories/tools/` | 工具使用经验与最佳实践 |
| skills | `viking://user/{user_id}/memories/skills/` | 技能执行经验与工作流策略 |

以上是随部署提供的内置类型，`tools` 和 `skills` 默认关闭；实际抽取还取决于生效的记忆策略和 Agent 进化设置。表中为 Self 路径，支持 Peer 的类型也可存放在 `viking://user/{user_id}/peers/{peer_id}/memories/` 下。部署模板可以扩展或覆盖 Registry；Account 模板 API 只允许修改其列出的字段和类型。

`memories/soul.md` 是静态 Agent 指令文件，创建用户工作区时按原 Soul 的默认正文初始化。可通过文件接口编辑，不参与 session commit 的自动提取或合并。已有用户在初始化或下次提取 Self 记忆时，若缺少 `soul.md` 则按默认内容补齐；已有 `soul.md` 和 `identity.md` 均保持原样。

---

### 记忆召回

用 [`search(mode="context")`](retrieval.md) 检索记忆并组装可直接注入的记忆块。服务端 MCP 以 `search(mode="context")` 提供同一能力，没有单独的 `recall` 工具。

```http
POST /api/v1/search/recall
Content-Type: application/json
```

`/api/v1/search/recall` 已弃用。它只是 `search(mode="context")` 叠加 `purpose="coding"` 和 v1 默认值的预设，为现有调用方保留；响应带 `Deprecation: true` 头。新接入不要使用。

### 规则

规则是编译生成的行为约束，以 Markdown 存储在 `viking://user/{user_id}/memories/rules` 下，按当前认证的账号和用户隔离。

#### 编译规则

```http
POST /api/v1/rules/compile
Content-Type: application/json
```

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| instruction | string | 否 | null | 规则指令，最多 64,000 个字符；自动去除首尾空白 |
| sources | object[] | 否 | [] | 最多 16 个来源，每项为已导入资源的 `{"resource_uri":"viking://resources/policy"}`，或[资源导入请求](resources-and-content.md) |

必须提供非空 `instruction` 或至少一个来源。来源必须能解析为可读文本，不支持多模态来源。不接受未知的顶层字段。

```json
{
  "instruction": "删除文件前必须征求确认。",
  "sources": []
}
```

返回 HTTP `202 Accepted`，响应格式为 `{"status":"ok","result":...}`，其中 `result` 是任务记录，`task_type="rule_compile"`，任务 ID 以 `rul_` 开头。通过[任务 API](system-and-ops.md) 的 `GET /api/v1/tasks/{task_id}` 轮询状态。完成后的任务结果包含 `rules_root`、`source_uris`、`plan_reason`、`batch_count`、`operations`、`written_uris` 和 `write_result`。内容索引作为独立后台工作运行，可通过 `write_result` 定位。

#### 检索适用规则

```http
POST /api/v1/rules/search
Content-Type: application/json
```

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| task_context | string | 是 | - | 当前任务事实，1–64,000 个字符；去除首尾空白后必须非空 |
| rule_probability_threshold | number | 否 | 0.65 | 最低规则适用概率，取值范围为 0 到 1，包含端点 |

```json
{
  "task_context": "删除工作区中自动生成的文件。",
  "rule_probability_threshold": 0.65
}
```

返回 HTTP `200 OK`，响应格式为 `{"status":"ok","result":...}`。仅检索 active 状态的规则。不接受未知请求字段。

| 结果字段 | 说明 |
|----------|------|
| rules | 匹配规则，每项包含 `atomic_id`、`revision`、`scenario_id`、`probability`、`uri` 和完整 Markdown `content` |
| scenarios | 召回的场景 ID |
| rendered | 可供 Agent 上下文使用的规则正文和应用指引 |
| delivery | `complete`、`rule_count` 和 `rendered_chars` 描述交付内容 |
| scenario_selection | 场景筛选诊断信息，可为 null |
| judge、warning | 可选的判定器标识和降级警告 |

---

## Agent 进化

Agent Evolution API 用于查询与某条 Experience 成功读取记录关联的 Trajectory 及结果分布。当前仅提供 HTTP API。读取记录用于建立关联，不能据此认定 Agent 遵循了这条经验，或结果由该经验造成。

关联要求：插件通过 `add message` 将成功的 OpenViking `read` 工具记录写入 Session，再由包含该记录的 `session commit` 提取出 Trajectory。`viking://~/memories/experiences/...` 按 Session 所属用户解析。自动召回或 hook 注入不等于显式读取；没有生成 Trajectory 的提交也不会增加应用轨迹数量。因此 `total` 表示关联的轨迹数，而非 `read` 调用次数。

#### 查询 Experience 应用轨迹

分页返回成功读取过指定 Experience 的 Trajectory。查询仅匹配当前调用用户空间内的 Experience 和 Trajectory。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| experience_uri | string | 是 | - | 当前用户空间内的 Experience 文件 URI |
| limit | integer | 否 | 50 | 单页数量，范围为 1～1000 |
| offset | integer | 否 | 0 | 从零开始的结果偏移量 |
| start_date | string | 否 | - | Trajectory 创建日期下界（包含），UTC `YYYY-MM-DD` |
| end_date | string | 否 | - | Trajectory 创建日期上界（包含），UTC `YYYY-MM-DD` |

**HTTP API**

```
GET /api/v1/agent-evolution/experiences/trajectories?experience_uri={experience_uri}&limit=50&offset=0&start_date=2026-08-01&end_date=2026-08-10
```

```bash
curl -X GET "http://localhost:1933/api/v1/agent-evolution/experiences/trajectories?experience_uri=viking://user/default/memories/experiences/exchange.md&limit=50&offset=0&start_date=2026-08-01&end_date=2026-08-10" \
  -H "X-API-Key: your-key"
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "experience_uri": "viking://user/default/memories/experiences/exchange.md",
    "items": [
      {
        "uri": "viking://user/default/memories/trajectories/exchange_20260805020000.md",
        "name": "exchange_20260805020000.md",
        "description": "处理换货请求",
        "created_at": "2026-08-05T02:00:00Z",
        "updated_at": "2026-08-05T02:00:00Z"
      }
    ],
    "total": 1,
    "limit": 50,
    "offset": 0,
    "has_more": false
  }
}
```

`items` 中仅返回索引记录实际存在的 `uri`、`name`、`description`、`created_at` 和 `updated_at` 字段。

---

#### 查询 Experience 应用结果分布

统计与指定 Experience 读取记录关联的 Trajectory 在五种结果状态下的数量。该查询使用精确标量标签聚合，不读取全部 Trajectory 文件。

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| experience_uri | string | 是 | - | 当前用户空间内的 Experience 文件 URI |
| start_date | string | 否 | - | Trajectory 创建日期下界（包含），UTC `YYYY-MM-DD` |
| end_date | string | 否 | - | Trajectory 创建日期上界（包含），UTC `YYYY-MM-DD` |

**HTTP API**

```
GET /api/v1/agent-evolution/experiences/outcomes?experience_uri={experience_uri}&start_date=2026-08-01&end_date=2026-08-10
```

```bash
curl -X GET "http://localhost:1933/api/v1/agent-evolution/experiences/outcomes?experience_uri=viking://user/default/memories/experiences/exchange.md&start_date=2026-08-01&end_date=2026-08-10" \
  -H "X-API-Key: your-key"
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "experience_uri": "viking://user/default/memories/experiences/exchange.md",
    "outcome_distribution": [
      {"outcome": "success", "count": 4},
      {"outcome": "failure", "count": 1},
      {"outcome": "partial", "count": 0},
      {"outcome": "unknown", "count": 0},
      {"outcome": "unfinished", "count": 0}
    ]
  }
}
```

结果固定包含 `success`、`failure`、`partial`、`unknown` 和 `unfinished`。旧版创建且尚未重新索引的 Trajectory 没有 outcome 标签，因此不会计入分布。

---

## 相关文档

- [HTTP API 与 SDK 约定](overview.md)
- [CLI 命令参考](../cli/ov.md)
