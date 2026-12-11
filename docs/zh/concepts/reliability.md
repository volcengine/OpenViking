---
description: 理解 OpenViking 的路径锁、核心写操作一致性顺序、崩溃恢复、QueueFS 队列完成语义与分组调度机制。
---

# 可靠性与恢复

OpenViking 通过**路径锁**（由 Rust RAGFS 维护）与**持久化队列**（QueueFS）两套机制保护并发写入一致性，并在进程重启后恢复中断的后台处理。二者协调并发与派生任务恢复，但不构成跨 VikingFS、VectorDB 与 QueueManager 的原子事务。

## 设计哲学

在 OpenViking 中，文件系统（RAGFS）是源数据，向量库是派生索引。索引通常可以从源数据重建，而丢失源数据只能依赖备份。因此写操作排序遵循一条核心原则：

> **宁可搜不到，不要搜到陈旧或错误的结果。**

<PathLockDiagram />

## 路径锁系统

`PathLockManager` 及其可插拔 Provider 协调受保护的核心写操作（`rm`、`mv`、`add_resource`、`session.commit` 及派生 sidecar 写回）。普通读取、`stat`、`ls` 和底层 `mkdir` 不自动加锁（除非上层显式持锁）；绕过 OpenViking 的操作系统 I/O 也不会被自动阻断。

### 锁类型（`EXACT` 与 `TREE`）

| 已持有 \ 新请求 | 同路径 `EXACT` | 同路径 `TREE` | 后代 `EXACT` | 祖先 `TREE` |
| --- | --- | --- | --- | --- |
| **`EXACT`（`E`）** | 冲突 | 冲突 | 允许 | 冲突 |
| **`TREE`（`T`）** | 冲突 | 冲突 | 冲突 | 冲突 |

- **`EXACT`**：保护单个具体路径（文件、目录名或尚未创建的路径），不覆盖后代。
- **`TREE`**：逻辑上覆盖根路径及整棵子树，但在 Provider 中仅保存一个根路径 token。
- **路径规范化**：锁路径必须为规范化的绝对路径（拒绝空路径、相对路径、重复 `/`、`.`/`..` 及 NUL；非根路径移除末尾单个 `/`）。

### 锁 Provider 对比

| Provider | 存储与协调范围 | 特点与限制 |
| --- | --- | --- |
| `filesystem`（默认） | 父目录 sidecar `.exact.ovlock.<name>.<hash>` | 双读旧 `.path.ovlock` 兼容；父目录 sidecar 在递归删除目标后仍存活直至正式释放。禁止新旧不兼容协议版本同时写入同一后端。 |
| `sqlite` | 本地 SQLite 数据库 | 仅支持**同机本地磁盘**的多进程协调（不支持 EFS/NFS/SMB）。 |
| `postgres` | 共享 PostgreSQL 主库 | 在事务级 namespace advisory lock 保护下执行，时钟以主库为准；独立于 Redis/缓存，不迁移业务文件或 QueueFS。 |
| `cache` | Redis HASH + Lua 脚本 | Key 按 `{service_name}` cluster hash tag 隔离（`global`、`_system`、`account:{account}`）；拒绝 `/` 和 `/local` 的 `TREE` 锁及跨 scope 批量锁。 |
| `memory` | 仅单进程内存 | 仅适合单进程测试。 |

**独立协调域约束**：`filesystem`、`sqlite`、`postgres` 与 `cache` 互不检查对方 token。切换任何锁 Provider 前，必须先停止共用同一存储的所有写入者与队列消费者，修改配置后再重启。详见[服务端配置](../reference/config/server.md)与[存储与缓存](../operate/storage/storage-and-cache.md)。

### Lease 生命周期与失锁失效

- **心跳续租与过期**：活跃 lease 每隔 `lock_expire / 3` 自动续期（默认 `lock_expire_secs = 30.0`，并非单次操作的最长允许耗时）。超过 `lock_expire` 未续期的陈旧 token 会在后续加锁时自动清理。
- **授权撤销**：token 丢失或归属不符（`TokenLost`）会立即使同 owner 下共享该 token 路径的全部本地 lease（含待交接 lease）整份失效。传输异常仅保留至上次成功确认后 `0.8 × lock_expire`（默认 `24s`），超时即触发 `ConfirmationDeadlineExceeded`；释放或降级错误通过 `ReleaseFailed` 撤销授权。
- **清理窗口与边界**：失效 lease 无法再授权后续写入、续租或交接；若远端清理持续不可达，超过 `2 × lock_expire`（默认 `60s`）后记录日志并移除本地引用，远端 token 依赖过期回收。失锁检查会阻断后续操作，但不会中断已通过检查的在途写入，也不提供存储侧 fencing。

## 核心写操作的一致性顺序

| 操作 | 加锁策略 | 执行顺序与失败语义 |
| --- | --- | --- |
| `rm(uri)` | 目录用 `TREE`；文件用 `EXACT` | **先删 VectorDB 索引，再删 FS 文件。** 索引删除失败时源文件完好；FS 删除失败时重试可安全补完。目标文件不存在时也会尝试清理残留向量记录。 |
| `mv(old, new)` | 目录双子树 `TREE`；文件源/目标各 `EXACT` | 先复制到新位置 → 目录移动清理副本携带的锁文件 → 更新 VectorDB URI → 删除源。向量更新失败时尝试清理目标副本（重试前需核对部分状态）。 |
| `add_resource` | `final_uri` 上的生命周期 `TREE` 锁 | 持锁构建 `R/N/F/V` 快照并同步执行 `ContextUpdatePlan` 内容变更，清理临时产物后入队索引/`SemanticMsg`，再**交接锁**给语义处理（期间 `rm` 返回 `ResourceBusyError`）。自动 `_1`/`_2` 命名仅对不存在的候选无等待尝试加锁。 |
| 派生 Sidecar（`.abstract.md`、`.overview.md`） | `coalesce_version` + 写回时短暂 `EXACT` 锁 | 同目录兄弟文件并发写入各持独立 `EXACT` 锁互不阻塞；后台目录刷新通过 `coalesce_version` 丢弃过期结果，仅最新版本在短暂 `EXACT` 锁下写回。 |
| `session.commit()` | 仅 Phase 1 在会话根持 `EXACT` 锁 | Phase 1 切分消息、落盘归档、入队 `SessionCommitMsg`、更新活跃消息后立即放锁；Phase 2 在锁外运行 LLM 总结与记忆提取，重启后由持久化队列恢复（重试的 LLM 输出不保证逐字一致）。 |

### 锁交接恢复

后台消费者（`AddResource`、`Reindex`、`ContentWrite`、`Semantic`）在进程重启或 Provider 切换后通过 `adopt_or_reacquire` 接管存活 lease 或按原 owner 重新申请完整逻辑覆盖。遇到 `HandoffRecoveryBlocked` 时，每条投递链最多按 `min(0.5 × 2^retry, 30)` 秒退避重试 8 次，耗尽后将任务置为 `FAILED` 并递增 `openviking_pathlock_recovery_blocked_total{queue, outcome}`（见[监控与观测](../operate/observability/monitoring.md)）。

## 队列状态与完成语义

QueueFS 通过显式 ACK 生命周期追踪每条消息：

```text
enqueue → pending → dequeue → processing → ack → removed
```

### 权威完成条件

队列占用不是单一标量。QueueFS 通过 `/status` 从同一后端快照原子返回两个状态指标（SQLite 事务快照、Redis Lua `ZCARD` 或内存 `processing` 集合）：

| 指标 | 含义 |
| --- | --- |
| `pending` | 尚未 dequeue 的消息数（含因分组占用暂时阻塞的消息） |
| `processing` | 已 dequeue 但尚未 ACK 的在途消息数 |
| `unacked` | `pending + processing` |

队列仅在满足以下条件时视为完成：

```text
pending == 0 && processing == 0
```

把 `/size`（仅 `pending`）与进程内计数器拼接判断完成存在跨线程/跨进程竞态，系统不再采用。累计指标（`processed`、`requeue_count`、`error_count`）描述处理结果，不代表当前队列占用。

> **队列为空 ≠ 业务成功**：`unacked == 0` 仅表示当前无未确认消息，不能证明每个导入或会话提交都执行成功。确认业务结果请查询对应 `task_id` 的终态（`completed` / `failed` / `cancelled`，见[系统与运维 API](../reference/api/system-and-ops.md)）。

因处理异常、ACK 失败或 worker 退出而未确认的消息会保持未完成状态，并通过 `/retry` 或重启恢复回到 `pending`。

### 内核分组调度（`/enqueue_ext`）

同一队列可混用三种互斥的消息调度方式（不承诺严格 FIFO）：

| 调度 Key | 同队列内语义 | 典型场景 |
| --- | --- | --- |
| 无 Key | 普通独立投递 | 常规异步任务 |
| `serial_key` | 同 Key 同时最多 1 条消息在 `processing`，最终 ACK 后才投递下一条 | `ExternalTask` 按账号、任务类型与 Provider Key 串行化 |
| `group_key` | 同 Key 允许多条并发，但全部固定归属同一消费者实例，直至最后一条在途消息 ACK 后释放 | `SessionCommit` 按账号/用户聚合，复用流式记忆批处理器 |

各后端能力边界：

- **Redis / Cache**：在共享 `service_name` 和队列路径的多实例间同时强制 `serial_key` 与 `group_key`，依赖心跳完成退出恢复。涉及不兼容 Redis 布局升级时，需先排空共享队列并同步升级生产者与消费者。
- **SQLite**：仅支持单消费者进程（`serial_key` 约束进程内串行，`group_key` 保留元数据，启动时重投未 ACK 消息）。
- **Memory**：仅支持单进程内存调度，进程退出后队列状态丢失。

## 崩溃恢复速览

| 故障点 | 防护机制 | 恢复时机 |
| --- | --- | --- |
| 持锁期间进程崩溃 | token 过期（`lock_expire_secs`）+ 陈旧锁检测 | 下次申请同路径或同范围锁时 |
| `add_resource` 语义处理崩溃 | 持久化 `SemanticQueue` + `adopt_or_reacquire` 重申锁 | Worker 重启后 |
| `session.commit` Phase 2 崩溃 | 持久化 `SessionCommit` 队列从已保存归档续跑 | 服务/Worker 重启时 |
| 入队后、消费前崩溃 | 持久化 QueueFS（SQLite / Redis / Postgres） | Worker 重启后 |
| 孤儿向量索引 | `rm` 对已缺失的 FS 路径仍尝试清理相关向量记录 | 触发 `rm` 请求时 |

关于快照针对缺失目标的并发策略，参见[版本快照指南](../guides/features/snapshots.md)。

## 相关文档

- [架构与存储](architecture.md) — 双层 RAGFS 与向量索引架构
- [会话与记忆](sessions-and-memory.md) — 两阶段提交与记忆审计记录
- [存储与缓存](../operate/storage/storage-and-cache.md) — PostgreSQL/Redis 路径锁与 QueueFS 配置
- [监控与观测](../operate/observability/monitoring.md) — 恢复阻塞指标与 Prometheus 告警配置
