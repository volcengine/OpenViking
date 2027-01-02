---
description: 健康检查、系统状态、后台任务查询与取消、运行观测（Observer）与 Prometheus 指标的 HTTP API 参考。
---

# 系统状态、任务与可观测 API

本页提供存活/就绪探针、系统状态、一致性检查、后台任务、组件级 Observer 与 Prometheus 指标的 HTTP 接口契约。认证请求头、SDK 初始化和标准响应格式见 [HTTP API 与 SDK 约定](overview.md)。

> **单次请求性能分析**：在 `ov.conf` 中开启 `server.profile_enabled = true` 后，任意返回 JSON 的端点均支持中间件参数 `?profile=1`（`1`、`true`、`yes` 或 `on`），仅对当次响应追加 `profile` 字段（`pstats` 行数组）。

## 系统状态

### 存活检查

`GET /health` · 权限：`可选`

基础存活探针，返回服务端版本号、健康标志与认证模式。携带凭据时会解析身份并返回 `account_id`、`user_id`、`role`（凭据无效返回 `401`）。`trusted` 模式下同时携带 `X-OpenViking-Account` 与 `X-OpenViking-User` 时须提供匹配的 root API Key（localhost 亦然），且 `root_api_key_required` 恒为 `true`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `profile` | Query | string | 否 | `—` | 传 `1`、`true`、`yes` 或 `on` 时附加本次请求的 `cProfile` 输出（需服务端开启 `server.profile_enabled = true`） |

**请求示例**

```bash
curl "http://localhost:1933/health?profile=1"
```

**返回示例**

```json
{
  "status": "ok",
  "healthy": true,
  "version": "0.5.6",
  "auth_mode": "api_key"
}
```

**返回字段**：`status`（`"ok"`）、`healthy`（`boolean`）、`version`（`string`）、`auth_mode`（`"dev"` / `"api_key"` / `"trusted"`）、可选 `root_api_key_required`（`trusted` 模式下为 `true`）、解析出的身份字段（`account_id`、`user_id`、`role`）及可选 `profile`（`string[]`）。不使用 `result` 包装。凭据无效时返回 `401 UNAUTHENTICATED`。
**SDK**：Python `client.health()` · TypeScript `client.health()` · Go `client.Health(ctx)`

### 就绪探针

`GET /ready` · 权限：`无`

面向 Kubernetes 等编排环境的就绪探针，检查 `agfs`、`vectordb`、`api_key_manager`、`embedding`（仅校验启动初始化，不请求上游）及 `ollama`（仅配置时检查）。所有已配置子系统就绪返回 `200 OK`，初始化中或任意检查未通过返回 `503 Service Unavailable`。

**请求参数**：无。

**请求示例**

```bash
curl http://localhost:1933/ready
```

**返回示例**

```json
{
  "status": "ready",
  "checks": {
    "agfs": {
      "status": "ok",
      "checks": {
        "filesystem": "ok"
      }
    },
    "vectordb": "ok",
    "api_key_manager": "ok",
    "embedding": "ok",
    "ollama": "not_configured"
  }
}
```

**返回字段**：不使用标准响应格式中的 `result` 包装。`status` 为 `"ready"`（`200`）或 `"not_ready"`（`503`）；启动初始化阶段返回 `503` 与 `{"status": "not_ready", "reason": "initializing"}`。检查项值为 `"ok"`、`"not_configured"`、`"not_supported"` 视为通过；`"unhealthy"`、`"not_initialized"`、`"unreachable"`、`"error"` 视为失败。
**SDK**：仅 HTTP。

### 查询系统状态

`GET /api/v1/system/status` · 权限：`已认证用户`

返回服务端初始化状态与当前认证调用方的 `user_id`（来自 API Key 或身份请求头），便于客户端拼接多租户路径。公开 SDK 的 `get_status()` / `getStatus()` / `GetStatus()` 调用的是 `/api/v1/observer/system`，查询本端点请使用 HTTP。

**请求参数**：无。

**请求示例**

```bash
curl http://localhost:1933/api/v1/system/status \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "initialized": true,
    "user": "alice"
  }
}
```

**返回字段**：`result.initialized`（`boolean`）与 `result.user`（`string`，当前认证调用方 `user_id`）。
**SDK**：仅 HTTP。

### 检查数据一致性

`POST /api/v1/system/consistency` · 权限：`已认证用户`

校验指定 Viking URI 子树的文件系统与向量索引一致性，返回汇总统计及最多 20 条缺失索引记录。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `uri` | Body | string | 是 | `—` | 待校验的 Viking URI 子树 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/system/consistency \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{"uri": "viking://resources/my-project"}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "ok": false,
    "expected_count": 3,
    "missing_record_count": 1,
    "missing_records_truncated": false,
    "missing_records": [
      {
        "uri": "viking://resources/my-project/README.md",
        "path": "README.md",
        "level": 2,
        "key": "README.md#level=2"
      }
    ]
  }
}
```

**返回字段**：`result.ok`（`boolean`）、`expected_count`（`integer`）、`missing_record_count`（`integer`）、`missing_records_truncated`（`boolean`，缺失超过 20 条时为 `true`）及 `missing_records`（最多 20 条，含 `uri`、`path`、`level`、`key`）。
**SDK**：Python `client.check_consistency(uri)` · TypeScript `client.checkConsistency(uri)` · Go `client.CheckConsistency(ctx, uri)`

### 等待队列处理完成

`POST /api/v1/system/wait` · 权限：`已认证用户`

等待后台处理队列排空。作用域按调用方角色自动隔离：`ROOT` 等待全局运行态队列并返回原始队列错误信息；非 `ROOT` 调用方仅等待当前认证账号未完成的非 `Inline` Work，并返回脱敏后的 `"Queue processing error"`。本接口不限定为最近一次请求，须检查各队列的 `error_count` 与 `errors`；确认单次导入或提交请轮询 `task_id`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `timeout` | Body | number | 否 | `null` | 已废弃并忽略，请在 HTTP 客户端侧配置超时 |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/system/wait \
  -H "Content-Type: application/json" \
  -H "X-API-Key: your-key" \
  -d '{}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "Embedding": {
      "processed": 10,
      "requeue_count": 0,
      "error_count": 0,
      "errors": []
    },
    "Semantic": {
      "processed": 10,
      "requeue_count": 0,
      "error_count": 0,
      "errors": []
    }
  }
}
```

**返回字段**：按队列名（`Embedding`、`Semantic`）索引的对象，含 `processed`、`requeue_count`、`error_count` 与 `errors`（`string[]`）。支持空请求体调用。
**SDK**：Python `client.wait_processed()` · TypeScript `client.waitProcessed()` · Go `client.WaitProcessed(ctx)`

## 后台任务

异步接口返回 `task_id`。服务重启后仍可查询任务记录，直到保留策略将其清理。非终态为 `pending`、`running`、`cancelling`；终态为 `completed`、`failed`、`cancelled`。停止轮询不会取消后台任务。

### 提交任务

`POST /api/v1/tasks/emit` · 权限：`用户 / 管理员`（非 dev 模式下需租户身份）

为当前认证用户或当前账号下全部活跃成员创建持久化的单次 `directory_expire` 任务。默认 `scope="user"` 只作用于调用者本人目录；显式传入 `scope="account"` 时通过账号存储分页遍历当前账号下非 `GLOBAL` 的活跃用户（仅 `ADMIN` 可用，不允许指定其他账号或单个他人用户）。非 dev 模式下，ROOT API key 和不带租户身份的 trusted 请求会被拒绝。

各 `target` 的覆盖范围与清理规则如下：

| `target` | 覆盖范围 | 清理规则 |
|---|---|---|
| `events` | 目标用户及其 peer 的事件 memory 日历目录（`YYYY/MM/DD`） | 只删除日期完整早于 cutoff 日期的日期目录，cutoff 当天整日保留 |
| `sessions` | 目标用户的整会话目录（包括 `history` 下的归档） | 以 best-effort 方式清理，且不持外层会话树锁 |
| `temp` | 目标用户的 `viking://buckets/temp/{user_id}` 日桶 | 清理整日目录，仍被活跃 OVPack 任务引用的日期保留；默认 TTL 为 2d，`older_than` 最小仍为 1d；每次 shared temp 上传成功后，会通过用户 temp 目录下的标记文件，每 UTC 日最多自动触发一次当前用户的 `temp` target 清理，避免日内重复扫描 |
| `memory_bucket` | 目标用户的 `viking://buckets/user/{user_id}/memory` 日桶（多模态记忆图片） | 仅清理日期完整早于 cutoff 日期的日目录，不设置自动过期检查，由本任务统一处理 |
| `all` | 当前已实现的全部 target | 展开为当前已实现的全部 target |

`older_than` 仅接受正整数天（例如 `1d`）；提交时固化 cutoff，worker 重试不会重新计算。任务不维护 TTL 索引，也不依赖内建调度器。完成后通过 `result.targets.<target>` 汇总 `scanned`、`deleted`、`skipped`、`failed`（有失败时包含最多 20 条 `errors`），`scope="account"` 还会返回 `result.users`（`scanned` / `failed`）。进度查询和取消复用任务 API。CLI：`ov task emit --task-type directory_expire --args '{"target":"all","older_than":"1d"}'` 或管理员账号级清理 `ov task emit --task-type directory_expire --args 'scope:account,older_than:30d'`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `task_type` | Body | string | 是 | — | 任务类型，当前支持 `directory_expire` |
| `args` | Body | object | 是 | — | 任务类型对应的参数对象 |

`directory_expire` 的 `args` 包含：

| 字段 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `scope` | string | 否 | `user` | 清理范围：`user`（仅当前调用者）或 `account`（当前账号下活跃非 `GLOBAL` 成员，仅 `ADMIN` 可用） |
| `target` | string | 否 | `all` | 清理目标：`events`、`sessions`、`temp`、`memory_bucket` 或 `all` |
| `older_than` | string | 是 | — | 正整数天，格式为 `Nd`，例如 `1d` |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/tasks/emit \
  -H "X-API-Key: your-key" \
  -H "Content-Type: application/json" \
  -d '{"task_type":"directory_expire","args":{"target":"all","older_than":"1d"}}'

# 管理员清理当前账号下全部活跃非 GLOBAL 成员
curl -X POST http://localhost:1933/api/v1/tasks/emit \
  -H "X-API-Key: your-admin-key" \
  -H "Content-Type: application/json" \
  -d '{"task_type":"directory_expire","args":{"scope":"account","target":"all","older_than":"30d"}}'
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "task_id": "uuid-xxx",
    "task_type": "directory_expire",
    "status": "pending",
    "resource_id": "directory_task"
  }
}
```

**返回字段**：HTTP `202`，返回任务记录（`scope="account"` 时 `resource_id` 为 `directory_task:account`）；后续通过 `result.task_id` 查询或取消。完成结果见“查询单个任务”。请求体顶层及 `args` 中的未知字段会被拒绝而不是静默忽略。错误码：非 dev 模式下 ROOT、trusted 请求缺少租户身份或非 `ADMIN` 使用 `scope="account"` 返回 `403 PERMISSION_DENIED`；同范围已有活跃清理任务返回 `409 CONFLICT`；`task_type` 不支持或任务参数非法返回 `400 INVALID_ARGUMENT`；畸形或未知字段按标准校验错误响应返回。

### 查询单个任务

`GET /api/v1/tasks/{task_id}` · 权限：`任务归属用户 / ROOT`

查询单个后台任务的状态、可空执行阶段、结果、错误信息及可选的执行事件历史。普通用户仅可查询本人任务，`ROOT` 另可查询系统任务。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `task_id` | Path | string | 是 | `—` | 异步接口返回的后台任务 ID |
| `include_events` | Query | boolean | 否 | `false` | 为 `true` 时附加 `result.execution_events`（单任务最多 64 条 / 32 KiB） |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/tasks/uuid-xxx?include_events=true" \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "task_id": "uuid-xxx",
    "task_type": "add_resource",
    "status": "running",
    "resource_id": "viking://resources/guide",
    "stage": "processing_queue",
    "created_at": 1770000000.0,
    "updated_at": 1770000005.0,
    "processing_seconds": 3.0,
    "result": null,
    "error": null,
    "execution_events": {
      "items": [
        {
          "seq": 1,
          "recorded_at": "2026-02-02T02:40:00.000000+00:00",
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
  }
}
```

**返回字段**：`status`（`pending` / `running` / `cancelling` / `completed` / `failed` / `cancelled`）；可空 `stage`（如 Git 导入上报 `queued`、`fetching`、`parsing`、`finalizing`、`processing_queue`）。`session_commit` 终态结果包含本次 `memories_extracted` 及会话累计 `token_usage`（全 0 表示元数据统计不可用，并非零消耗）。`execution_events`（仅 `include_events=true` 返回，旧任务为 `null`）记录 `kind`：`created`、`status_changed`、`stage_changed`、`error_recorded`、`waiting_for_descendants`。不存在、已过期或属他人返回 `404 NOT_FOUND`。

**任务详情和列表中的耗时**

- 终态任务的总耗时为 `updated_at - created_at`，两个时间戳均为 Unix 秒。运行中的任务用当前时间减去 `created_at`，因为 `updated_at` 只表示最近一次更新。
- `processing_seconds` 统计工作项从领取到结束的时间，包含 I/O 等待，重叠时段只计算一次。任务结束时会保存最终值。`null` 表示未知，例如尚无工作项被领取。
- 假设任务历时 5 秒，两个工作项分别在第 2 至 4 秒和第 3 至 5 秒执行，则处理耗时为 3 秒。剩下的 2 秒可用于估算排队与调度延迟。工作项重新入队会重置计时，因此差值也可能包含先前的尝试。
- 要查看服务记录终态的时间，可在详情请求中指定 `include_events=true`。如果保留了对应的 `status_changed` 事件，读取其 `recorded_at`。

**SDK**：Python `client.get_task(task_id)` · TypeScript `client.getTask(taskId)` · Go `client.GetTask(ctx, taskID)`

### 取消后台任务

`POST /api/v1/tasks/{task_id}/cancel` · 权限：`任务归属用户（ROOT 不可用）`

对 `add_resource`、`add_skill`、`compile`、`session_commit`、`admin_reindex`、`snapshot_restore_reindex` 或 `directory_expire` 发起协作式取消。立即结算待执行与 `Inline` 工作并阻止新建 QueueFS 消息，不回滚已完成写入；对 `cancelling` / `cancelled` 重复调用幂等。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `task_id` | Path | string | 是 | `—` | 待取消的后台任务 ID |

**请求示例**

```bash
curl -X POST http://localhost:1933/api/v1/tasks/uuid-xxx/cancel \
  -H "X-API-Key: your-key"
```

**返回示例**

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

**返回字段**：无剩余工作时直接返回 `status: "cancelled"`；仍有队列工作未收敛时返回 `"cancelling"`（远端工作进程每 30 秒轮询取消信号，请继续轮询 `GET /api/v1/tasks/{task_id}`）。错误码：`403 PERMISSION_DENIED`（`ROOT` 尝试取消）、`404 NOT_FOUND`（不存在、已过期或越权）、`412 FAILED_PRECONDITION`（任务类型不支持或已处于 `completed`/`failed`）。
**SDK**：Python `client.cancel_task(task_id)` · TypeScript `client.cancelTask(taskId)` · Go `client.CancelTask(ctx, taskID)`

### 列出后台任务

`GET /api/v1/tasks` · 权限：`已认证用户`

按创建时间倒序列出当前调用方可见的后台任务，支持条件过滤与游标分页。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `task_type` | Query | string | 否 | `null` | 按任务类型过滤（如 `session_commit`、`add_resource`、`compile`） |
| `status` | Query | string | 否 | `null` | 按状态过滤（`pending`、`running`、`cancelling`、`completed`、`failed`、`cancelled`） |
| `resource_id` | Query | string | 否 | `null` | 按目标 URI 或会话 ID 过滤 |
| `include_internal` | Query | boolean | 否 | `false` | 包含 Connector（`add_resource`）和 Compile（`compile_target_tag`）内部任务 |
| `limit` | Query | integer | 否 | `50` | 每页最大条数（`1`–`200`） |
| `pagination` | Query | string | 否 | `null` | 仅 HTTP；传 `"cursor"` 返回 `{items, has_more, next_cursor}` 分页对象 |
| `cursor` | Query | string | 否 | `null` | 仅 HTTP（≤ 2,048 字符）；上一页返回的 `next_cursor`（翻页须保持过滤条件与身份一致） |
| `q` | Query | string | 否 | `null` | 仅 HTTP（≤ 200 字符，游标模式生效）；不区分大小写匹配 `task_id` 及 Compile `skill`/`to`/`from` |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/tasks?task_type=session_commit&status=running&limit=20" \
  -H "X-API-Key: your-key"
```

**返回示例**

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
      "processing_seconds": 3.0,
      "stage": null,
      "result": null,
      "error": null
    }
  ]
}
```

**返回字段**：默认模式在 `result` 中返回任务数组（不含 `execution_events`）；传 `pagination=cursor` 时 `result` 为 `{"items": [...], "has_more": boolean, "next_cursor": string | null}`。
**SDK**：Python `client.list_tasks(task_type=..., status=..., resource_id=..., limit=...)` · TypeScript `client.listTasks(options)` · Go `client.ListTasks(ctx, opts)`

### 汇总任务结果

`GET /api/v1/tasks/summary` · 需要认证。 沿用任务列表的可见范围并排除内部任务。仅统计近 24 小时内结束的成功或失败尝试，不受列表上限或分组影响。

**请求参数**:

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `task_type` | Query | string | No | — | 按任务类型筛选 |

```bash
curl -H "X-API-Key: $OPENVIKING_API_KEY" \
  "http://localhost:1933/api/v1/tasks/summary?task_type=session_commit"
```

返回窗口起止时间（`since`、`until`，Unix 秒）、`window_seconds`、`completed`、`failed`、`total` 及百分比 `success_rate`（无符合条件的任务时为 `null`）。

```json
{"status":"ok","result":{"window_seconds":86400,"since":1760000000,"until":1760086400,"completed":8,"failed":2,"total":10,"success_rate":80}}
```

## 运行观测（Observer）

提供各组件的即时状态快照。所有端点均支持 `format=table`（默认可读文本）或 `format=json`（结构化对象）。`queue`、`lock`、`retrieval` 与 `system` 端点按调用方角色自动隔离：`ROOT` 查看全局运行态，非 `ROOT` 调用方自动查看当前认证账号。Python 的 `client.observer.*` 为属性访问（不加括号），每次访问发起一次 HTTP 请求。

### 观测队列状态

`GET /api/v1/observer/queue` · 权限：`已认证用户`

返回 Embedding 与 Semantic 队列的待处理、处理中、已处理、重试与错误计数。非 `ROOT` 调用方下 `pending`/`in_progress` 统计当前认证账号全部用户的未完成非 `Inline` Work，累计计数来自当前进程内存。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `format` | Query | string | 否 | `"table"` | `"table"`（文本表格）或 `"json"`（结构化对象） |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/observer/queue?format=json" \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "name": "queue",
    "is_healthy": true,
    "has_errors": false,
    "status": {
      "queues": [
        {
          "queue": "Embedding",
          "pending": 0,
          "in_progress": 0,
          "processed": 10,
          "requeued": 0,
          "errors": 0,
          "total": 10
        },
        {
          "queue": "Semantic",
          "pending": 0,
          "in_progress": 0,
          "processed": 10,
          "requeued": 0,
          "errors": 0,
          "total": 10
        }
      ],
      "total": {
        "pending": 0,
        "in_progress": 0,
        "processed": 20,
        "requeued": 0,
        "errors": 0,
        "total": 20
      }
    }
  }
}
```

**返回字段**：`result.name`、`is_healthy`、`has_errors` 与 `status`（`format=table` 为表格字符串，`format=json` 为队列统计对象）。
**SDK**：Python `client.observer.queue` / `client.queue_status(format=...)` · TypeScript `client.queueStatus(format)` · Go `client.QueueStatus(ctx, options...)`

### 观测向量库状态

`GET /api/v1/observer/vikingdb` · 权限：`已认证用户`

返回当前认证账号的向量库状态，包括向量条数、维度，以及已加载索引的距离度量与纯 dense 分数尺度。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `format` | Query | string | 否 | `"table"` | `"table"` 或 `"json"` |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/observer/vikingdb?format=json" \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "name": "vikingdb",
    "is_healthy": true,
    "has_errors": false,
    "status": {
      "backend": "local",
      "collection": "context",
      "index": "default",
      "dimension": 1024,
      "vector_count": 55,
      "distance_metric": "cosine",
      "pure_dense_score_scale": "cosine_affine_0_1"
    }
  }
}
```

**返回字段**：local 后端的 `pure_dense_score_scale` 取值为 `"cosine_affine_0_1"`（`clamp((cosine_similarity + 1) / 2, 0, 1)`）、`"inner_product"` 或 `"one_minus_squared_l2"`；其他后端返回 `"backend_defined"`（元数据未暴露时 `distance_metric` 为 `null`）。仅描述稀疏融合、时间衰减和 rerank 之前的纯 dense 分数。
**SDK**：Python `client.observer.vikingdb` / `client.vikingdb_status(format=...)` · TypeScript `client.vikingDBStatus(format)` · Go `client.VikingDBStatus(ctx, options...)`

### 观测模型状态

`GET /api/v1/observer/models` · 权限：`已认证用户`

返回当前认证账号解析后的 VLM、Embedding、Rerank 配置及进程内 token 用量。`is_healthy` 仅校验配置解析，不探测上游模型服务连通性。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `format` | Query | string | 否 | `"table"` | `"table"` 或 `"json"` |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/observer/models?format=json" \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "name": "models",
    "is_healthy": true,
    "has_errors": false,
    "status": {
      "vlm": [],
      "embedding": [],
      "rerank": []
    }
  }
}
```

**返回字段**：`format=json` 下 `status` 包含 `vlm`、`embedding`、`rerank` 列表（`format=table` 下为用量文本表）。
**SDK**：Python `client.observer.models` / `client.models_status(format=...)` · TypeScript `client.modelsStatus(format)` · Go `client.ModelsStatus(ctx, options...)`

### 观测分布式锁

`GET /api/v1/observer/lock` · 权限：`已认证用户`

返回路径锁统计指标（`active_locks`、`waiting_locks`、`stale_locks_removed`、`conflict_count`）。账号级统计记录于本地进程内存。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `format` | Query | string | 否 | `"table"` | `"table"` 或 `"json"` |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/observer/lock?format=json" \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "name": "lock",
    "is_healthy": true,
    "has_errors": false,
    "status": {
      "active_locks": 0,
      "waiting_locks": 0,
      "stale_locks_removed": 0,
      "conflict_count": 0
    }
  }
}
```

**返回字段**：`result.name`（`"lock"`）、`is_healthy`、`has_errors` 及 `status` 锁计数器。
**SDK**：仅 HTTP。

### 观测检索诊断

`GET /api/v1/observer/retrieval` · 权限：`已认证用户`

返回检索查询次数、结果条数、分数分布、Rerank 使用与延迟等诊断统计。空结果属正常现象，不会导致 `is_healthy` 为 `false`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `format` | Query | string | 否 | `"table"` | `"table"` 或 `"json"` |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/observer/retrieval?format=json" \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "name": "retrieval",
    "is_healthy": true,
    "has_errors": false,
    "status": {
      "total_queries": 12,
      "total_results": 36,
      "zero_result_queries": 1,
      "avg_score": 0.742,
      "rerank_used": 10,
      "rerank_fallback": 0,
      "avg_latency_ms": 48.5
    }
  }
}
```

**返回字段**：`result.name`（`"retrieval"`）、`is_healthy`、`has_errors` 及进程内存中的检索诊断指标。
**SDK**：仅 HTTP。

### 观测文件系统

`GET /api/v1/observer/filesystem` · 权限：`已认证用户`

返回进程级 AGFS/RAGFS 挂载与文件系统操作指标。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `format` | Query | string | 否 | `"table"` | `"table"` 或 `"json"` |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/observer/filesystem?format=json" \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "name": "filesystem",
    "is_healthy": true,
    "has_errors": false,
    "status": {
      "mounts": []
    }
  }
}
```

**返回字段**：`result.name`（`"filesystem"`）、`is_healthy`、`has_errors` 及各挂载点操作统计。
**SDK**：仅 HTTP。

### 观测系统汇总状态

`GET /api/v1/observer/system` · 权限：`已认证用户`

汇总全部 6 个 Observer 组件（`queue`、`vikingdb`、`models`、`lock`、`retrieval`、`filesystem`）的健康状态、错误列表与快照。非 `ROOT` 调用方下 `components` 仍保留 `filesystem`，但不计入顶层 `is_healthy` 与 `errors`。

**请求参数**

| 参数 | 位置 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|---|
| `format` | Query | string | 否 | `"table"` | 应用于所有组件快照的格式（`"table"` 或 `"json"`） |

**请求示例**

```bash
curl "http://localhost:1933/api/v1/observer/system?format=json" \
  -H "X-API-Key: your-key"
```

**返回示例**

```json
{
  "status": "ok",
  "result": {
    "is_healthy": true,
    "errors": [],
    "components": {
      "queue": {
        "name": "queue",
        "is_healthy": true,
        "has_errors": false,
        "status": {
          "queues": []
        }
      },
      "vikingdb": {
        "name": "vikingdb",
        "is_healthy": true,
        "has_errors": false,
        "status": {
          "backend": "local",
          "vector_count": 55
        }
      },
      "models": {
        "name": "models",
        "is_healthy": true,
        "has_errors": false,
        "status": {
          "vlm": [],
          "embedding": [],
          "rerank": []
        }
      },
      "lock": {
        "name": "lock",
        "is_healthy": true,
        "has_errors": false,
        "status": {
          "active_locks": 0,
          "waiting_locks": 0,
          "stale_locks_removed": 0,
          "conflict_count": 0
        }
      },
      "retrieval": {
        "name": "retrieval",
        "is_healthy": true,
        "has_errors": false,
        "status": {
          "total_queries": 0
        }
      },
      "filesystem": {
        "name": "filesystem",
        "is_healthy": true,
        "has_errors": false,
        "status": {
          "mounts": []
        }
      }
    }
  }
}
```

**返回字段**：`result.is_healthy`（`boolean`）、`result.errors`（`string[]`）及包含 6 个 `ComponentStatus` 的 `result.components`。
**SDK**：Python `client.observer.system` / `client.get_status(format=...)` · TypeScript `client.getStatus(format)` · Go `client.GetStatus(ctx, options...)`

## Prometheus 指标

### 抓取 Prometheus 指标

`GET /metrics` · 权限：`无`

以 Prometheus exposition 文本格式导出进程级运行时指标及抓取时聚合的 VikingBot 反馈指标。服务端不鉴权（若经网关或反向代理保护，请在抓取端配置凭据）。不使用标准响应格式。

**请求参数**：无。

**请求示例**

```bash
curl http://localhost:1933/metrics
```

**返回示例**

```text
# HELP openviking_http_requests_total Total number of HTTP requests
# TYPE openviking_http_requests_total counter
openviking_http_requests_total{method="GET",route="/api/v1/system/status",status="200"} 12
# HELP openviking_http_inflight_requests Number of inflight HTTP requests
# TYPE openviking_http_inflight_requests gauge
openviking_http_inflight_requests{route="/api/v1/system/status"} 0
```

**返回字段**：指标启用时返回 `200 OK`（`Content-Type: text/plain; version=0.0.4; charset=utf-8`）；未启用时返回 `404 Not Found`（`text/plain`）及正文 `Prometheus metrics are disabled.`。
**SDK**：仅 HTTP。

## 相关文档

- [HTTP API 与 SDK 约定](overview.md)
- [监控与可观测](../../operate/observability/monitoring.md)
- [CLI 命令参考](../cli/ov.md)
