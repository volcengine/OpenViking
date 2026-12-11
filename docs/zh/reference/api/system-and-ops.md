---
description: 健康检查、系统状态、后台任务查询与取消、运行观测（Observer）及 Prometheus 指标端点参考。
---

# 系统状态、任务与可观测 API

本页提供存活/就绪探针、系统状态、一致性检查、后台任务、组件级 Observer 与 Prometheus 指标的 HTTP 和 SDK 接口契约。认证方式、SDK 初始化和标准响应格式见 [HTTP API 与 SDK 约定](overview.md)。

## 端点总览

| 方法 | 路径 | 认证 | 用途 |
|------|------|------|------|
| GET | `/health` | 可选 | 存活探针、版本号、认证模式与可选身份解析 |
| GET | `/ready` | 无需 | 编排环境就绪探针（`200` 就绪 / `503` 未就绪） |
| GET | `/api/v1/system/status` | 需要 | 初始化状态与当前认证 `user` ID |
| POST | `/api/v1/system/consistency` | 需要 | 检查指定 URI 子树的文件系统与向量索引一致性 |
| POST | `/api/v1/system/wait` | 需要 | 等待处理队列或当前账号工作排空 |
| GET | `/api/v1/tasks/{task_id}` | 需要 | 查询后台任务状态及可选执行事件 |
| POST | `/api/v1/tasks/{task_id}/cancel` | 需要 | 协作式取消后台任务 |
| GET | `/api/v1/tasks` | 需要 | 列表查询后台任务（支持过滤与游标分页） |
| GET | `/api/v1/observer/queue` | 需要 | Embedding 与语义处理队列指标 |
| GET | `/api/v1/observer/vikingdb` | 需要 | 向量库状态与纯 dense 分数尺度信息 |
| GET | `/api/v1/observer/models` | 需要 | 当前账号 VLM/Embedding 配置与 token 用量 |
| GET | `/api/v1/observer/lock` | 需要 | 分布式锁指标 |
| GET | `/api/v1/observer/retrieval` | 需要 | 检索诊断统计（查询数、分数、Rerank 与延迟） |
| GET | `/api/v1/observer/filesystem` | 需要 | 文件系统操作指标 |
| GET | `/api/v1/observer/system` | 需要 | 全部 6 个组件的聚合健康状态与快照 |
| GET | `/metrics` | 无需 | Prometheus 文本格式指标（`200` / `404`） |

## 系统状态

### 存活、就绪与身份状态（`GET /health`、`GET /ready`、`GET /api/v1/system/status`）

- **`GET /health`**：免认证存活探针，返回 `status`、`healthy`、`version`、`auth_mode`。携带凭据时解析并返回 `account_id`、`user_id`、`role`（凭据无效应答认证错误）。`trusted` 模式下同时携带 `X-OpenViking-Account` 与 `X-OpenViking-User` 时须提供匹配的 root API Key（localhost 亦然），且 `root_api_key_required` 恒为 `true`。`ov.conf` 开启 `server.profile_enabled = true` 时，任意返回 JSON 的接口均接受中间件参数 `?profile=1`（`1`/`true`/`yes`/`on`），仅对当次响应追加 `profile`（`pstats` 行数组）。
- **`GET /ready`**：免认证 Kubernetes 就绪探针，所有已配置子系统就绪返回 `200`，否则 `503`。检查项包括 `agfs`（`{"status":"ok","checks":{"filesystem":"ok"}}`）、`vectordb`、`api_key_manager`、`embedding`（仅校验启动初始化，不请求上游）及 `ollama`（仅配置时检查）。
- **`GET /api/v1/system/status`**：返回 `{"initialized": true, "user": "<当前 user_id>"}`。公开 SDK 的 `get_status()` / `getStatus()` / `GetStatus()` 调用的是 `/api/v1/observer/system`，查询本接口请使用 HTTP。

**HTTP API**

```bash
curl "http://localhost:1933/health?profile=1"
curl http://localhost:1933/ready
curl http://localhost:1933/api/v1/system/status -H "X-API-Key: your-key"
```

**Python SDK**

```python
healthy = client.health()
```

**TypeScript SDK**

```typescript
const healthy = await client.health();
```

**Go SDK**

```go
healthy, err := client.Health(ctx)
```

```json
{
  "status": "ready",
  "checks": {
    "agfs": {"status": "ok", "checks": {"filesystem": "ok"}},
    "vectordb": "ok",
    "api_key_manager": "ok",
    "embedding": "ok",
    "ollama": "not_configured"
  }
}
```

### 一致性检查与队列排空（`POST /api/v1/system/consistency`、`POST /api/v1/system/wait`）

| 端点 | 请求体字段 | 类型 | 必填 | 默认值 | 说明 |
|------|------------|------|------|--------|------|
| `POST /api/v1/system/consistency` | `uri` | string | 是 | — | 待校验 Viking URI 子树；返回汇总计数及最多 20 条 `missing_records`（`missing_records_truncated`） |
| `POST /api/v1/system/wait` | `scope` | string | 否 | `"runtime"` | `"account"` 等待当前鉴权账号的未完成非 `Inline` Work；`"runtime"` 等待全局队列排空（`timeout` 已废弃并忽略） |

> `POST /api/v1/system/wait` 不限定为最近一次请求；须检查各队列的 `error_count` 与 `errors`，确认单次导入或会话提交应轮询 `task_id`。

**HTTP API**

```bash
curl -X POST http://localhost:1933/api/v1/system/consistency \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"uri":"viking://resources/my-project"}'

curl -X POST http://localhost:1933/api/v1/system/wait \
  -H "Content-Type: application/json" -H "X-API-Key: your-key" \
  -d '{"scope":"account"}'
```

**Python SDK**

```python
report = client.check_consistency(uri="viking://resources/my-project")
queues = client.wait_processed()
```

**TypeScript SDK**

```typescript
const report = await client.checkConsistency("viking://resources/my-project");
const queues = await client.waitProcessed();
```

**Go SDK**

```go
report, err := client.CheckConsistency(ctx, "viking://resources/my-project")
queues, err := client.WaitProcessed(ctx)
```

```json
{
  "status": "ok",
  "result": {
    "ok": false,
    "expected_count": 3,
    "missing_record_count": 1,
    "missing_records_truncated": false,
    "missing_records": [{"uri": "viking://resources/my-project/README.md", "path": "README.md", "level": 2, "key": "README.md#level=2"}]
  }
}
```

## 后台任务

异步接口返回持久化于 AGFS 的 `task_id`。非终态为 `pending`、`running`、`cancelling`；终态为 `completed`、`failed`、`cancelled`。停止轮询不会取消后台任务。

### 查询与取消（`GET /api/v1/tasks/{task_id}`、`POST /api/v1/tasks/{task_id}/cancel`）

- **`GET /api/v1/tasks/{task_id}`**：HTTP 可选查询参数 `include_events=true` 返回 `result.execution_events`（`items`、`dropped_count`、`started_mid_task`），单任务最多保留 64 条 / 32 KiB（字段：`seq`、`recorded_at`、`kind`、`status`、`stage`、`operation`、`error`；事件类型：`created`、`status_changed`、`stage_changed`、`error_recorded`、`waiting_for_descendants`；旧任务返回 `null`）。`stage` 可为 `null`（如 Git 导入上报 `queued`、`fetching`、`parsing`、`finalizing`、`processing_queue`）。`session_commit` 终态返回本次 `memories_extracted` 及会话累计 `token_usage`（全 0 表示元数据统计不可用，并非实际零消耗）。
- **`POST /api/v1/tasks/{task_id}/cancel`**：支持 `add_resource`、`add_skill`、`compile`、`session_commit`、`admin_reindex`、`snapshot_restore_reindex` 的协作式取消。立即结算待执行与 `Inline` 工作并阻止新建 QueueFS 消息，不回滚已完成写入；仍有队列工作未收敛时返回 `cancelling`（远端进程每 30 秒轮询取消状态），无剩余工作时直接返回 `cancelled`。对 `cancelling`/`cancelled` 重复调用幂等。仅归属用户可取消：`ROOT` 返回 `403 PERMISSION_DENIED`，不存在/越权返回 `404 NOT_FOUND`，不支持或已终态返回 `412 FAILED_PRECONDITION`。

**HTTP API**

```bash
curl "http://localhost:1933/api/v1/tasks/uuid-xxx?include_events=true" -H "X-API-Key: your-key"
curl -X POST http://localhost:1933/api/v1/tasks/uuid-xxx/cancel -H "X-API-Key: your-key"
```

**Python SDK**

```python
while True:
    task = client.get_task(task_id)
    if task is None or task["status"] in {"completed", "failed", "cancelled"}:
        break
    time.sleep(2)
cancelled = client.cancel_task(task_id="uuid-xxx")
```

**TypeScript SDK**

```typescript
const task = await client.getTask("uuid-xxx");
const cancelled = await client.cancelTask("uuid-xxx");
```

**Go SDK**

```go
task, err := client.GetTask(ctx, "uuid-xxx")
cancelled, err := client.CancelTask(ctx, "uuid-xxx")
```

```json
{
  "status": "ok",
  "result": {"task_id": "uuid-xxx", "task_type": "add_resource", "status": "running", "resource_id": "viking://resources/guide", "stage": "processing_queue"}
}
```

### 列出任务（`GET /api/v1/tasks`）

默认 `result` 为数组；传 `pagination=cursor` 时返回 `{"items": [...], "has_more": bool, "next_cursor": string|null}`（翻页须保持过滤条件与身份一致）。

| Query 参数 | 类型 | 默认值 | 说明 |
|------------|------|--------|------|
| `task_type` | string | — | 按任务类型过滤（如 `session_commit`） |
| `status` | string | — | `pending`、`running`、`cancelling`、`completed`、`failed`、`cancelled` |
| `resource_id` | string | — | 按目标 URI 或会话 ID 过滤 |
| `include_internal` | boolean | `false` | 包含 Connector（`add_resource`）和 Compile（`ensure_directory_index`）内部任务 |
| `limit` | integer | `50` | 每页最大条数（`1`–`200`） |
| `pagination` / `cursor` / `q` | string | — | 仅 HTTP：`pagination=cursor` 启用游标分页；`cursor` 传 `next_cursor`；`q` 不区分大小写匹配 `task_id` 及 Compile `skill`/`to`/`from` |

**HTTP API**

```bash
curl "http://localhost:1933/api/v1/tasks?task_type=session_commit&status=running&limit=20" -H "X-API-Key: your-key"
```

**Python SDK**

```python
tasks = client.list_tasks(task_type="session_commit", status="running", limit=20)
```

**TypeScript SDK**

```typescript
const tasks = await client.listTasks();
```

**Go SDK**

```go
tasks, err := client.ListTasks(ctx, &openviking.ListTasksOptions{TaskType: "session_commit", Status: "running", Limit: 20})
```

```json
{
  "status": "ok",
  "result": [{"task_id": "uuid-xxx", "task_type": "session_commit", "status": "running", "resource_id": "a1b2c3d4", "stage": null, "error": null}]
}
```

## 运行观测（Observer）

提供各组件的即时状态快照。所有端点支持 `format=table`（默认可读文本）或 `format=json`（结构化对象）；支持 `scope` 的端点可传 `runtime`（默认）或 `account`（其他值报错）。Python 中 `client.observer.*` 为属性访问（不加括号），每次访问发起一次请求。

| 端点 | Query 参数 | Python 属性 | TS / Go SDK | 说明 |
|------|------------|-------------|-------------|------|
| `GET /api/v1/observer/queue` | `format`, `scope` | `client.observer.queue` | `queueStatus()` / `QueueStatus` | `account` 下 `pending`/`in_progress` 统计该账号非 `Inline` Work；累计计数来自本地内存 |
| `GET /api/v1/observer/vikingdb` | `format` | `client.observer.vikingdb` | `vikingDBStatus()` / `VikingDBStatus` | `format=json` 返回 `distance_metric` 与 `pure_dense_score_scale` |
| `GET /api/v1/observer/models` | `format` | `client.observer.models` | `modelsStatus()` / `ModelsStatus` | 检查账号模型配置解析，不探测上游连通性 |
| `GET /api/v1/observer/lock` | `format`, `scope` | 仅 HTTP | 仅 HTTP | 分布式锁统计；账号统计来自本地内存 |
| `GET /api/v1/observer/retrieval` | `format`, `scope` | 仅 HTTP | 仅 HTTP | 检索诊断统计；空结果仍视为健康 |
| `GET /api/v1/observer/filesystem` | `format` | 仅 HTTP | 仅 HTTP | 文件系统操作指标 |
| `GET /api/v1/observer/system` | `format`, `scope` | `client.observer.system` | `getStatus()` / `GetStatus` | 汇总全部 6 个组件；`scope=account` 响应保留 `filesystem` 但不计入健康与错误汇总 |

`/api/v1/observer/vikingdb?format=json` 中，local 后端返回 `pure_dense_score_scale`：`cosine_affine_0_1`（`clamp((cosine_similarity + 1) / 2, 0, 1)`）、`inner_product` 或 `one_minus_squared_l2`；其他后端返回 `backend_defined`（无法获取 metric 时 `distance_metric: null`）。仅描述稀疏融合、时间衰减与 rerank 之前的纯 dense 分数。

**HTTP API**

```bash
curl "http://localhost:1933/api/v1/observer/vikingdb?format=json" -H "X-API-Key: your-key"
curl "http://localhost:1933/api/v1/observer/system?scope=account" -H "X-API-Key: your-key"
```

**Python SDK**

```python
vdb = client.observer.vikingdb
sys_status = client.observer.system
```

**TypeScript SDK**

```typescript
const [q, vdb, models, sys] = await Promise.all([
  client.queueStatus(), client.vikingDBStatus(), client.modelsStatus(), client.getStatus(),
]);
```

**Go SDK**

```go
sys, err := client.GetStatus(ctx)
```

```json
{
  "status": "ok",
  "result": {
    "name": "vikingdb", "is_healthy": true, "has_errors": false,
    "status": {"backend": "local", "collection": "context", "index": "default", "dimension": 1024, "vector_count": 55, "distance_metric": "cosine", "pure_dense_score_scale": "cosine_affine_0_1"}
  }
}
```

## Prometheus 指标（`GET /metrics`）

导出进程级运行时指标及抓取时聚合的 VikingBot 反馈指标。服务端不鉴权（若经网关/代理保护，请在抓取端配置凭据）。本端点**不使用**标准响应格式。

- **200 OK**（`Content-Type: text/plain; version=0.0.4; charset=utf-8`）：Prometheus exposition 文本。
- **404 Not Found**（`text/plain`）：指标未启用时返回 `Prometheus metrics are disabled.`。

**HTTP API**

```bash
curl http://localhost:1933/metrics
```

```text
# HELP openviking_http_requests_total Total number of HTTP requests
# TYPE openviking_http_requests_total counter
openviking_http_requests_total{method="GET",route="/api/v1/system/status",status="200"} 12
# HELP openviking_http_inflight_requests Number of inflight HTTP requests
# TYPE openviking_http_inflight_requests gauge
openviking_http_inflight_requests{route="/api/v1/system/status"} 0
```

## 相关文档

- [HTTP API 与 SDK 约定](overview.md)
- [监控与可观测](../../operate/observability/monitoring.md)
- [CLI 命令参考](../cli/ov.md)
