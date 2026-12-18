# 后台任务

任务 API 用于跟踪资源导入、会话提交、索引维护和快照恢复等异步操作。

推荐先提交操作、保存返回的 `task_id`，再通过独立请求查询状态。收到任务 ID 只表示任务已提交；状态为 `completed` 才表示处理成功。`pending`、`running`、`cancelling` 都不是终态。停止轮询不会取消后台任务。

## API 参考

### get_task()

#### 1. API 实现介绍

查询返回 `task_id` 的后台任务状态，例如 session commit、`add_resource` 和 admin reindex。

**任务状态**：
- `pending`: 任务等待执行
- `running`: 任务执行中
- `cancelling`: 已请求取消，正在等待执行中的队列工作退出
- `completed`: 任务成功完成
- `failed`: 任务失败
- `cancelled`: 任务已取消

取消会立即结算待执行的 Work 和 Inline Work。Inline 没有队列消息，执行进程
退出后无法通过消息恢复，因此它不阻塞 Task 进入 cancelled。仍存活的远端进程
会继续轮询本地活跃任务的取消状态，收到信号可能延迟一个轮询周期（当前为 30 秒）；
协程清理还可能需要更长时间。取消不会回滚已经完成的业务写入。

**代码入口**：
- `openviking/server/routers/tasks.py:get_task()` - HTTP 路由

任务记录会持久化到 AGFS，服务重启后仍可查询，但仍受任务保留清理策略影响。

#### 2. 接口和参数说明

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| task_id | str | 是 | - | 后台 API 返回的任务 ID |
| include_events | bool | 否 | false | 在 HTTP 响应中包含持久化的执行事件 |

#### 3. 使用示例

**HTTP API**

```http
GET /api/v1/tasks/{task_id}
```

```bash
curl -X GET http://localhost:1933/api/v1/tasks/uuid-xxx \
  -H "X-API-Key: your-key"
```

**Python SDK**

```python
import time

from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

try:
    submitted = client.add_resource("https://example.com/guide.md")
    task_id = submitted["task_id"]
    print(f"Import task: {task_id}")
    while True:
        task = client.get_task(task_id)
        if task is None:
            raise RuntimeError(f"Task {task_id} is no longer available")
        if task["status"] == "completed":
            break
        if task["status"] in {"failed", "cancelled"}:
            raise RuntimeError(f"Import task {task_id}: {task['status']} ({task.get('error')})")
        time.sleep(2)
    print(task["result"])
finally:
    client.close()
```

**TypeScript SDK**

```typescript
console.log(await client.getTask("task-id"));
```

**Go SDK**

```go
task, err := client.GetTask(ctx, "uuid-xxx")
if err != nil {
    return err
}
if task != nil {
    fmt.Println(task["status"])
}
```

**CLI**

```bash
ov task status uuid-xxx
```

**响应示例（资源导入进行中）**

```json
{
  "status": "ok",
  "result": {
    "task_id": "uuid-xxx",
    "task_type": "add_resource",
    "status": "running",
    "resource_id": "viking://resources/guide",
    "stage": "processing_queue"
  }
}
```

`stage` 可以为 `null`。Git 仓库资源导入任务可能报告 `queued`、`fetching`、`parsing`、`finalizing`、`processing_queue`；其他任务类型可能将其留空。实时队列计数不会出现在任务状态中；需要实时数量时使用 observer queue，任务完成后可读取 `result.queue_status`。

**执行事件记录（HTTP）**

请求 `GET /api/v1/tasks/{task_id}?include_events=true`，即可获得额外的 `result.execution_events` 字段。默认详情响应和任务列表不包含此字段。事件沿用任务记录的权限和保留策略。

```json
{
  "items": [
    {
      "seq": 1,
      "recorded_at": "2026-09-09T01:00:00.123456+00:00",
      "kind": "created",
      "status": "pending",
      "stage": null,
      "operation": null,
      "error": null
    }
  ],
  "dropped_count": 0,
  "started_mid_task": false
}
```

| 事件类型 | 记录的事实 |
|----------|------------|
| `created` | TaskTracker 创建了任务记录 |
| `status_changed` | TaskTracker 接受了新的任务状态，包括取消过程和终态 |
| `stage_changed` | 执行路径在任务活跃期间上报了不同的阶段 |
| `error_recorded` | TaskTracker 接受了任务的首个脱敏错误 |
| `waiting_for_descendants` | 等待路径发现任务仍有未结束的队列工作，已排除自身 work ID |

`recorded_at` 是 TaskTracker 记录事件的 UTC 时间，不是浏览器轮询时间，也不一定是底层异常发生的时间。事件与任务状态在同一次写入成功后才对外发布。`seq` 确定任务内的事件顺序，即使多个事件时间相同也不会混淆。`stage` 表示任务最后上报的阶段；并行工作可能在其他阶段产生错误。`operation` 存在时标识上报事件的工作项。错误沿用现有脱敏和长度限制；这里不包含完整组件日志或 Python 堆栈。

每个任务最多保留 64 条事件，序列化事件数据不超过 32 KiB。超限时优先删除较早事件，`dropped_count` 记录删除数量，保留事件的序号不重置。事件随任务过期清理。旧任务返回 `execution_events: null`；若旧的活跃任务后来产生事件，则 `started_mid_task` 为 true，不会重建此前的历史。旧版本服务即使收到参数也可能不返回该字段。Studio 会说明这些情况，并保留任务元数据、结果和错误展示。

::: details 扩展事件与版本回滚兼容性

扩展执行事件时，在 `openviking/service/task/events.py` 注册事件类型、补充 Studio 翻译，然后在实际执行点调用 `await tracker.record_event(task_id, kind, account_id=..., user_id=..., operation=...)`。这个内部接口不修改任务状态或阶段，只接受有长度限制的操作标识，不接受任意日志内容。现有生命周期方法会自动记录它们接受的状态变化。

持久化任务文件新增 `execution_events` 字段。回滚目标需要具备未知任务字段的保留能力（提交 `a5166386` 或之后的版本）；更早的读取实现可能拒绝这些文件。回滚期间也会停止上报事件，因此跨降级执行的任务历史可能不完整。

:::

**响应示例（完成）**

```json
{
  "status": "ok",
  "result": {
    "task_id": "uuid-xxx",
    "task_type": "session_commit",
    "status": "completed",
    "result": {
      "session_id": "a1b2c3d4",
      "archive_uri": "viking://user/alice/sessions/a1b2c3d4/history/archive_001",
      "memory_diff_uri": "viking://user/alice/sessions/a1b2c3d4/history/archive_001/memory_diff.json",
      "memories_extracted": {
        "profile": 1,
        "preferences": 2,
        "entities": 1,
        "cases": 1
      },
      "token_usage": {
        "llm": {
          "prompt_tokens": 5200,
          "completion_tokens": 1800,
          "total_tokens": 7000
        },
        "embedding": {
          "total_tokens": 1500
        },
        "total": {
          "total_tokens": 8500
        }
      }
    }
  }
}
```

完成任务结果中的 `memories_extracted` 是本次提交各类别的提取数量；`token_usage` 通常是统计更新后的 session 累计用量。如果 Phase 2 无法读到有效的 session 元数据（临时存储错误会有限重试），提取仍可完成，保留 session 的 `.meta.json` 原样并记录统计失败日志。此时 `token_usage` 保持完整结构、所有计数返回 `0`，表示统计不可用，并不代表实际消耗为零。本次累计 token 和记忆数量不会自动补计，提取结果与遥测数据仍然保留。

---

### emit_task()

#### 1. API 实现介绍

任务管理族提供通用任务提交接口；当前支持的 `task_type` 为 `directory_expire`，用于创建单次目录清理任务。任务始终只作用于当前认证用户自己的目录，不接受目标账号或目标用户参数。非 dev 模式下，ROOT API key 及 trusted 模式未携带租户身份的请求不能提交该任务。`events` 清理本人及本人 peer 下按 `YYYY/MM/DD` 组织的事件 memory 目录；只删除日期完整早于 cutoff 日期的日期目录，cutoff 当天整日保留，避免提前删除当天内尚未达到期限的记录。`sessions` 清理本人的整会话目录（包括 `history` 下的归档）；`all` 展开为当前可用的全部 scope。`scope` 默认 `all`。

`older_than` 仅接受正整数天（如 `1d`）。提交任务时计算并固化 cutoff，worker 重试不会重新计算。任务不维护 TTL 索引，也不依赖内建定时器；由调用方通过此接口或 `ov task emit` 触发。任务进入队列后异步执行，进度查询和取消复用任务 API。

任务完成时，`result.scopes.<scope>` 汇总 `scanned`、`deleted`、`skipped`、`failed`，有失败时包含最多 20 条 `errors`。单个目录或会话失败不会中断其余清理。

**代码入口**：
- `openviking/server/routers/tasks.py:emit_task()` - HTTP 路由
- `openviking/service/filesystem/service.py:FSService.emit_directory_expire()` - 任务创建与入队
- `openviking/service/filesystem/service.py:FSService.execute_directory_expire()` - 清理执行
- `openviking/service/filesystem/directory_expire/processor.py:DirectoryTaskProcessor.on_dequeue()` - 队列消费与结果上报
- `crates/ov_cli/src/commands/task.rs:emit_directory_expire()` - CLI 实现

#### 2. 接口和参数说明

**请求体**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| task_type | str | 是 | - | 固定为 `directory_expire` |
| scope | str | 否 | `all` | 清理范围：`events`、`sessions` 或 `all` |
| older_than | str | 是 | - | 正整数天，格式为 `Nd`，例如 `1d` |

**响应**：HTTP 202，返回任务记录；后续通过 `result.task_id` 查询或取消。

#### 3. 使用示例

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/tasks/emit \
  -H "X-API-Key: your-key" \
  -H "Content-Type: application/json" \
  -d '{"task_type":"directory_expire","scope":"all","older_than":"1d"}'
```

**CLI**

```bash
ov task emit directory_expire --older_than 1d --scope all
ov task status <task_id>
```

`--scope` 省略时默认 `all`；`--older_than` 使用下划线拼写，因为命令契约按该名称定义。

### cancel_task()

#### 1. API 实现介绍

请求协作式取消后台任务。接口会立即阻止该任务产生新的 QueueFS work，并取消仍在运行的进程内工作；已经完成的写入不会回滚。当任务仍有待处理的持久化消息或进程内工作时，接口先返回 `cancelling`，全部收敛后任务才进入 `cancelled`。

重复取消处于 `cancelling` 或 `cancelled` 状态的任务是幂等的。

**支持的任务类型**：
- `add_resource`
- `add_skill`
- `compile`
- `session_commit`
- `admin_reindex`
- `snapshot_restore_reindex`
- `directory_expire`

**代码入口**：
- `openviking/server/routers/tasks.py:cancel_task()` - HTTP 路由
- `openviking/service/task/tracker.py:TaskTracker.cancel()` - 任务生命周期
- `crates/ov_cli/src/commands/task.rs:cancel()` - CLI 命令

#### 2. 接口和参数说明

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| task_id | str | 是 | - | 要取消的后台任务 ID |

只有任务所属的当前用户可以取消任务。ROOT 身份不能执行取消操作。

#### 3. 使用示例

**Python SDK**

```python
task = client.cancel_task(task_id="uuid-xxx")
print(task["status"])
```

**TypeScript SDK**

```typescript
const task = await client.cancelTask("uuid-xxx");
console.log(task.status);
```

**Go SDK**

```go
task, err := client.CancelTask(ctx, "uuid-xxx")
if err != nil {
    return err
}
fmt.Println(task["status"])
```

**HTTP API**

```http
POST /api/v1/tasks/{task_id}/cancel
```

```bash
curl -X POST http://localhost:1933/api/v1/tasks/uuid-xxx/cancel \
  -H "X-API-Key: your-key"
```

**CLI**

```bash
ov task cancel uuid-xxx
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "task_id": "uuid-xxx",
    "task_type": "add_resource",
    "status": "cancelling",
    "resource_id": "viking://resources/guide",
    "stage": "processing_queue",
    "result": null,
    "error": null
  }
}
```

如果任务没有剩余 work，响应中的状态可以直接为 `cancelled`。否则继续通过 `get_task()` 查询，直到状态变为 `cancelled`。

**错误处理**：
- `NOT_FOUND`（404）：任务不存在、已过期或不属于当前用户
- `PERMISSION_DENIED`（403）：ROOT 身份请求取消任务
- `FAILED_PRECONDITION`（412）：任务类型不支持取消，或任务已经 `completed`/`failed`

---

### list_tasks()

#### 1. API 实现介绍

列出当前调用方可见的后台任务，支持按类型、状态、资源过滤。

**代码入口**：
- `openviking/server/routers/tasks.py:list_tasks()` - HTTP 路由
- `sdk/python/openviking_sdk/client.py:AsyncHTTPClient.list_tasks()` - Python SDK

#### 2. 接口和参数说明

**参数**

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|------|------|------|--------|------|
| task_type | str | 否 | None | 按任务类型过滤，例如 `session_commit` |
| status | str | 否 | None | 按任务状态过滤：`pending`、`running`、`cancelling`、`completed`、`failed`、`cancelled` |
| resource_id | str | 否 | None | 按资源 ID 过滤，例如会话 ID |
| include_internal | bool | 否 | false | 是否包含 Connector 导入和 Compile 产生的内部任务 |
| limit | int | 否 | 50 | 每次最多返回的任务条数，范围 1～200 |
| pagination | str | 否 | None | 仅 HTTP；传 `cursor` 后以分页对象返回 |
| cursor | str | 否 | None | 仅 HTTP；上一页的 `next_cursor`，与 `pagination=cursor` 一起使用 |
| q | str | 否 | None | 仅 HTTP cursor 模式；在 task ID 和 Compile 请求的 `skill`、`to`、`from` 中做不区分大小写的包含匹配 |

使用 `pagination=cursor` 时，`result` 是包含 `items`、`has_more` 和 `next_cursor` 的对象，而不是数组。请求下一页时原样传入 `next_cursor`，并保持相同的过滤条件和身份。未使用 cursor 模式时，`q` 和 `cursor` 不影响结果。

默认仅返回用户可见任务；可传 `include_internal=true` 查看 Connector 导入产生的内部 `add_resource` 任务，以及 Compile 产生的内部 `ensure_directory_index` 任务。

#### 3. 使用示例

**HTTP API**

```http
GET /api/v1/tasks?task_type=session_commit&status=running&limit=20
```

```bash
curl -X GET "http://localhost:1933/api/v1/tasks?task_type=session_commit&status=running&limit=20" \
  -H "X-API-Key: your-key"
```

**Python SDK**

```python
from openviking_sdk import SyncHTTPClient

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

tasks = client.list_tasks(
    task_type="session_commit",
    status="running",
    limit=20,
)
for task in tasks:
    print(task["task_id"], task["status"])
client.close()
```

**TypeScript SDK**

```typescript
console.log(await client.listTasks());
```

**Go SDK**

```go
tasks, err := client.ListTasks(ctx, &openviking.ListTasksOptions{
    TaskType: "session_commit",
    Status:   "running",
    Limit:    20,
})
if err != nil {
    return err
}
for _, task := range tasks {
    fmt.Println(task)
}
```

**CLI**

```bash
# 列出任务
ov task list

# 按任务类型和状态过滤
ov task list --task-type session_commit --status running
```

**响应示例**

```json
{
  "status": "ok",
  "result": [
    {
      "task_id": "uuid-xxx",
      "task_type": "session_commit",
      "status": "running",
      "resource_id": "a1b2c3d4",
      "created_at": 1770000000.0,
      "updated_at": 1770000005.0,
      "result": null,
      "error": null,
      "stage": null
    }
  ]
}
```

---

## 相关文档

- [会话](05-sessions.md) - 会话提交任务
- [资源](02-resources.md) - 资源导入任务
- [内容](12-content.md) - 异步 reindex 任务
