# 运行观测

Observer API 提供队列、向量库、模型、锁、检索和文件系统等组件的即时状态。

## Observer API

queue、lock、retrieval、system HTTP 接口按调用方角色自动隔离：`ROOT` 角色返回运行时整体状态，非 `ROOT` 角色自动按当前鉴权账号返回数据。账号 queue 的 `pending` / `in_progress` 按该账号所有用户的非 Inline Work 的 pending / running 状态统计，包含尚未取出的工作。Work 完成后即退出计数，即使 ACK 失败；runtime 计数仍来自 QueueFS。账号 queue 累计计数、锁和检索统计来自本地内存。models/vikingdb 已按账号选择 provider；非 `ROOT` 调用 system 时，健康和错误汇总这五个账号组件，filesystem 保留在回包中但不参与健康和错误汇总。响应字段、格式、reset 和 metrics 导出保持不变。

以下 Python 示例使用 `SyncHTTPClient`。Observer 接口是返回字典的属性，使用 `client.observer.queue`，不加括号。每次访问都会请求服务端；需要读取多个字段时，先保存返回值。

### observer.queue

#### 1. API 实现介绍

获取队列系统状态（embedding 和语义处理队列）。显示各队列的待处理、进行中、已完成和错误数量。

**代码入口**:
- `openviking/server/routers/observer.py:observer_queue` - HTTP 路由
- `openviking/service/debug_service.py:ObserverService.queue` - 核心实现
- `openviking/storage/observers/queue_observer.py` - 队列观察者

#### 2. 接口和参数说明

无参数。

#### 3. 使用示例

**HTTP API**

```
GET /api/v1/observer/queue
```

```bash
curl -X GET http://localhost:1933/api/v1/observer/queue \
  -H "X-API-Key: your-key"
```

**Python SDK**

```python
status = client.observer.queue
print(status["is_healthy"])
print(status["status"])
```

**TypeScript SDK**

```typescript
console.log(await client.queueStatus());
```

**Go SDK**

```go
status, err := client.QueueStatus(ctx)
if err != nil {
    return err
}
fmt.Println(status["is_healthy"])
```

**CLI**

```bash
ov observer queue
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "name": "queue",
    "is_healthy": true,
    "has_errors": false,
    "status": "Queue                 Pending  In Progress  Processed  Errors  Total\nEmbedding             0        0            10         0       10\nSemantic              0        0            10         0       10\nTOTAL                 0        0            20         0       20"
  }
}
```

---

### observer.vikingdb

#### 1. API 实现介绍

获取 VikingDB 状态。结构化响应还会在后端能够从已加载索引中确定时，返回实际向量 metric 和纯 dense 分数尺度。

**代码入口**:
- `openviking/server/routers/observer.py:observer_vikingdb` - HTTP 路由
- `openviking/service/debug_service.py:ObserverService.account_vikingdb` - 核心实现
- `crates/ov_cli/src/commands/observer.rs` - CLI 命令

#### 2. 接口和参数说明

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `format` | string | 否 | `table` | `table` 返回原有可读状态；`json` 返回结构化运行时详情。 |

#### 3. 使用示例

**HTTP API**

```
GET /api/v1/observer/vikingdb?format=json
```

```bash
curl -X GET 'http://localhost:1933/api/v1/observer/vikingdb?format=json' \
  -H "X-API-Key: your-key"
```

**Python SDK**

```python
status = client.observer.vikingdb
print(status["is_healthy"])
print(status["status"])
```

**TypeScript SDK**

```typescript
console.log(await client.vikingDBStatus());
```

**Go SDK**

```go
status, err := client.VikingDBStatus(ctx)
if err != nil {
    return err
}
fmt.Println(status["is_healthy"])
```

**CLI**

```bash
ov observer vikingdb
```

**响应示例**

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

对于 local 后端，cosine、IP 和 L2 对应的 `pure_dense_score_scale` 分别为 `cosine_affine_0_1`、`inner_product` 和 `one_minus_squared_l2`。其他后端返回 `backend_defined`；如果已加载的元数据没有暴露 metric，`distance_metric` 为 `null`。

该字段只描述纯 dense 向量分数。稀疏融合、时间衰减、rerank 等检索阶段可能产生不同尺度的最终 `score`。从 v0.4.22 起，local 纯 dense cosine 使用 `clamp((cosine_similarity + 1) / 2, 0, 1)`，已有索引也适用。

---

### observer.models

#### 1. API 实现介绍

获取当前账号的 VLM、Embedding 配置和 token 用量信息。观察器解析账号模型信息时未发生错误，`is_healthy` 才为 true；它不会逐一探测提供者是否可达。Embedding 连通性可查看 `/ready`，其他模型应结合实际请求错误排查。

**代码入口**:
- `openviking/server/routers/observer.py:observer_models` - HTTP 路由
- `openviking/service/debug_service.py:ObserverService.models` - 核心实现
- `openviking/storage/observers/models_observer.py` - 模型观察者
- `crates/ov_cli/src/commands/observer.rs` - CLI 命令

#### 2. 接口和参数说明

无参数。

#### 3. 使用示例

**HTTP API**

```
GET /api/v1/observer/models
```

```bash
curl -X GET http://localhost:1933/api/v1/observer/models \
  -H "X-API-Key: your-key"
```

**Python SDK**

```python
status = client.observer.models
print(status["is_healthy"])
print(status["status"])
```

**TypeScript SDK**

```typescript
console.log(await client.modelsStatus());
```

**Go SDK**

```go
status, err := client.ModelsStatus(ctx)
if err != nil {
    return err
}
fmt.Println(status["is_healthy"])
```

**CLI**

```bash
ov observer models
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "name": "models",
    "is_healthy": true,
    "has_errors": false,
    "status": "Account: default\nEmbedding dimension: 1024\nNo model usage data available."
  }
}
```

---

### observer.lock

#### 1. API 实现介绍

获取分布式锁系统状态。

**代码入口**:
- `openviking/server/routers/observer.py:observer_lock` - HTTP 路由
- `openviking/service/debug_service.py:ObserverService.lock` - 核心实现
- `crates/ov_cli/src/commands/observer.rs` - CLI 命令

#### 2. 接口和参数说明

无参数。

#### 3. 使用示例

**HTTP API**

```
GET /api/v1/observer/lock
```

```bash
curl -X GET http://localhost:1933/api/v1/observer/lock \
  -H "X-API-Key: your-key"
```

公开 SDK 和 CLI 目前没有单独的 lock observer 方法。请使用 HTTP API 查询该组件；`ov observer system` 会在汇总状态中包含它。

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "name": "lock",
    "is_healthy": true,
    "has_errors": false,
    "status": "..."
  }
}
```

---

### observer.retrieval

#### 1. API 实现介绍

获取已记录的查询次数、结果数、分数、Rerank 使用情况和延迟。这些数据用于诊断，不能直接衡量结果相关性；空结果也是有效结果，不会使该组件被判定为不健康。

**代码入口**:
- `openviking/server/routers/observer.py:observer_retrieval` - HTTP 路由
- `openviking/service/debug_service.py:ObserverService.retrieval` - 核心实现
- `openviking/storage/observers/retrieval_observer.py` - 检索观察者
- `crates/ov_cli/src/commands/observer.rs` - CLI 命令

#### 2. 接口和参数说明

无参数。

#### 3. 使用示例

**HTTP API**

```
GET /api/v1/observer/retrieval
```

```bash
curl -X GET http://localhost:1933/api/v1/observer/retrieval \
  -H "X-API-Key: your-key"
```

**CLI**

```bash
ov observer retrieval
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "name": "retrieval",
    "is_healthy": true,
    "has_errors": false,
    "status": "..."
  }
}
```

---

### observer.filesystem

#### 1. API 实现介绍

获取文件系统操作指标。

**代码入口**:
- `openviking/server/routers/observer.py:observer_filesystem` - HTTP 路由
- `openviking/service/debug_service.py:ObserverService.filesystem` - 核心实现
- `openviking/storage/observers/filesystem_observer.py` - 文件系统观察者
- `crates/ov_cli/src/commands/observer.rs` - CLI 命令

#### 2. 接口和参数说明

无参数。

#### 3. 使用示例

**HTTP API**

```
GET /api/v1/observer/filesystem
```

```bash
curl -X GET http://localhost:1933/api/v1/observer/filesystem \
  -H "X-API-Key: your-key"
```

**CLI**

```bash
ov observer filesystem
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "name": "filesystem",
    "is_healthy": true,
    "has_errors": false,
    "status": "..."
  }
}
```

---

### observer.system

#### 1. API 实现介绍

获取整体系统状态，包括所有组件（queue、vikingdb、models、lock、retrieval、filesystem）。

**代码入口**:
- `openviking/server/routers/observer.py:observer_system` - HTTP 路由
- `openviking/service/debug_service.py:ObserverService.system` - 核心实现
- `crates/ov_cli/src/commands/observer.rs` - CLI 命令

#### 2. 接口和参数说明

无参数。

#### 3. 使用示例

**HTTP API**

```
GET /api/v1/observer/system
```

```bash
curl -X GET http://localhost:1933/api/v1/observer/system \
  -H "X-API-Key: your-key"
```

**Python SDK**

```python
status = client.observer.system
print(status["is_healthy"])
print(status["components"])
```

**TypeScript SDK**

```typescript
console.log(await client.getStatus());
```

**Go SDK**

```go
status, err := client.GetStatus(ctx)
if err != nil {
    return err
}
fmt.Println(status["is_healthy"])
```

**CLI**

```bash
ov observer system
```

**响应示例**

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
        "status": "..."
      },
      "vikingdb": {
        "name": "vikingdb",
        "is_healthy": true,
        "has_errors": false,
        "status": "..."
      },
      "models": {
        "name": "models",
        "is_healthy": true,
        "has_errors": false,
        "status": "..."
      },
      "lock": {
        "name": "lock",
        "is_healthy": true,
        "has_errors": false,
        "status": "..."
      },
      "retrieval": {
        "name": "retrieval",
        "is_healthy": true,
        "has_errors": false,
        "status": "..."
      },
      "filesystem": {
        "name": "filesystem",
        "is_healthy": true,
        "has_errors": false,
        "status": "..."
      }
    }
  }
}
```

### observer.ttl

#### 1. API 实现介绍

获取目录 TTL 的只读状态：是否启用、writer/reader 角色、调度注册与本进程登记队列，以及每个账号的 cluster/account 策略、回填进度和三类目录索引（`user_events`、`peer_events`、`sessions`）的规模与到期分布。快照只返回计数与时间范围，不返回目录 URI 或 reset intent token，也不会修改索引、回填状态或维护调度。

仅 `ROOT` 和 `ADMIN` 可读，`ADMIN` 只能看自己的账号。未启用 TTL 的部署返回 `enabled: false`，并视为健康。

**代码入口**:
- `openviking/server/routers/observer.py:observer_ttl` - HTTP 路由
- `openviking/service/debug_service.py:ObserverService.get_ttl_status_async` - 组件状态封装
- `openviking/ttl/runtime.py:DirectoryTTL.observe` - 只读快照
- `crates/ov_cli/src/commands/observer.rs` - CLI 命令

#### 2. 接口和参数说明

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- | --- |
| `account_id` | string | 否 | 无 | 仅 `ROOT` 可指定账号；省略时返回所有可枚举账号。`ADMIN` 固定为自己的账号。 |
| `format` | string | 否 | `table` | `table` 返回可读状态；`json` 返回结构化快照。 |

#### 3. 使用示例

**HTTP API**

```
GET /api/v1/observer/ttl?format=json
```

```bash
curl -X GET 'http://localhost:1933/api/v1/observer/ttl?format=json' \
  -H "X-API-Key: your-key"
```

**CLI**

```bash
ov observer ttl
ov observer ttl --output json
```

**响应示例**

```json
{
  "status": "ok",
  "result": {
    "name": "ttl",
    "is_healthy": true,
    "has_errors": false,
    "status": {
      "enabled": true,
      "writer": true,
      "resource_id_hash": "b8cc5e5f",
      "scheduler_registered": true,
      "reporting_started": true,
      "maintenance_started": true,
      "closed": false,
      "scheduled_account_count": 1,
      "pending_initial_account_count": 0,
      "recycle_queued_account_count": 0,
      "registration_retry_depth": 0,
      "registration_dropped_total": 0,
      "next_recycle_after_ms": 1797319191456,
      "scan_limit": 1000,
      "accounts": [
        {
          "account_id": "acme",
          "error": null,
          "policies": {
            "cluster": {"sessions": 30, "user_events": 60},
            "account": {}
          },
          "initial": {
            "done": true,
            "pending": false,
            "discover": false,
            "checkpoint": true,
            "roots_count": 2,
            "reset_required_count": 0
          },
          "indexes": {
            "user_events": {
              "count": 120, "scanned": 120, "truncated": false,
              "oldest_base_ms": 1761955200000, "newest_base_ms": 1796774400000,
              "expired": 3, "due_7d": 5, "due_30d": 40, "due_90d": 72, "later": 0,
              "policy_disabled": 0, "unclassified": 0
            },
            "peer_events": {
              "count": 0, "scanned": 0, "truncated": false,
              "oldest_base_ms": null, "newest_base_ms": null,
              "expired": 0, "due_7d": 0, "due_30d": 0, "due_90d": 0, "later": 0,
              "policy_disabled": 0, "unclassified": 0
            },
            "sessions": {
              "count": 18, "scanned": 18, "truncated": false,
              "oldest_base_ms": 1793949591456, "newest_base_ms": 1797319191456,
              "expired": 1, "due_7d": 0, "due_30d": 17, "due_90d": 0, "later": 0,
              "policy_disabled": 0, "unclassified": 0
            }
          }
        }
      ]
    }
  }
}
```

到期分布按每个索引成员的生效策略计算：`expired` 已到期，`due_7d` / `due_30d` / `due_90d` 为 7 / 30 / 90 天内到期，`later` 更晚，`policy_disabled` 策略未启用，`unclassified` 无法识别或策略读取失败。单次索引扫描最多读取 `scan_limit` 个成员（严格不超过），还有成员未读时 `truncated` 为 `true`。

---

## 相关文档

- [Metrics](09-metrics.md) - Prometheus 指标抓取
- [系统状态](07-system.md) - 健康检查和一致性检查
