---
description: 理解 OpenViking 的路径锁、核心写操作一致性顺序、崩溃恢复、QueueFS 队列完成语义与分组调度机制。
---

# 可靠性与恢复

OpenViking 通过**路径锁**（由 Rust RAGFS 维护）与**持久化队列**（QueueFS）两套机制保护并发写入一致性，并在进程重启后恢复中断的后台处理。二者协调并发与派生任务恢复，但不构成跨 VikingFS、VectorDB 与 QueueManager 的原子事务。

## 设计原则

在 OpenViking 中，文件系统（RAGFS）是源数据，向量库是派生索引。索引通常可以从源数据重建，而丢失源数据只能依赖备份。因此写操作排序遵循一条核心原则：

> **宁可搜不到，不要搜到陈旧或错误的结果。**

<PathLockDiagram />

## 路径锁系统

`PathLockManager` 及其可插拔的锁后端（Provider）负责协调受保护的核心写操作（`rm`、`mv`、`add_resource`、`session.commit` 及派生伴随文件写回）。普通读取、`stat`、`ls` 和底层 `mkdir` 不会自动加锁（除非上层显式持锁）；绕过 OpenViking 直接发起的操作系统 I/O 也不会被自动阻断。

### 锁类型（`EXACT` 与 `TREE`）

| 已持有 \ 新请求 | 同路径 `EXACT` | 同路径 `TREE` | 后代 `EXACT` | 祖先 `TREE` |
| --- | --- | --- | --- | --- |
| **`EXACT`（`E`）** | 冲突 | 冲突 | 允许 | 冲突 |
| **`TREE`（`T`）** | 冲突 | 冲突 | 冲突 | 冲突 |

- **`EXACT`**：保护单个具体路径（文件、目录名或尚未创建的路径），不覆盖后代。
- **`TREE`**：逻辑上保护根路径及整棵子树，但在锁后端中只为根路径保存一个锁令牌（token）。
- **路径规范化**：锁路径必须为规范化的绝对路径（拒绝空路径、相对路径、重复 `/`、`.`/`..` 及 NUL；非根路径移除末尾单个 `/`）。

### 锁后端（Provider）对比

| 锁后端（Provider） | 存储与协调范围 | 特点与限制 |
| --- | --- | --- |
| `filesystem`（默认） | 父目录伴随文件（sidecar）`.exact.ovlock.<name>.<hash>` | 兼容读取旧版 `.path.ovlock`；锁文件存放在父目录中，递归删除目标路径后锁记录依然保留，直到正式释放。禁止新旧不兼容协议版本同时写入同一后端。 |
| `sqlite` | 本地 SQLite 数据库 | 仅支持**同机本地磁盘**的多进程协调（不支持 EFS/NFS/SMB）。 |
| `postgres` | 共享 PostgreSQL 主库 | 按 `service_name` + 路径 scope（`global`、`_system`、`account:{account}`、`default`）使用路径层级事务级 advisory lock：Exact 锁共享祖先并独占自身路径，Tree 锁独占子树节点，只有真正重叠的路径才串行（Tree 仅阻塞祖先/子孙，不阻塞同 account 其他分支）；热路径通过单语句 PL/pgSQL 函数与连接池执行；拒绝 `/` 和 `/local` 的 `TREE` 锁及跨 scope 批量锁；时钟以主库为准，独立于 Redis 缓存，不会将业务文件或 QueueFS 迁移到 PostgreSQL。 |
| `cache` | Redis HASH + Lua 脚本 | Key 按 `{service_name}` cluster hash tag 隔离（`global`、`_system`、`account:{account}`）；拒绝 `/` 和 `/local` 的 `TREE` 锁及跨 scope 批量锁。 |
| `memory` | 仅单进程内存 | 仅适合单进程测试。 |

**独立协调域约束**：`filesystem`、`sqlite`、`postgres` 与 `cache` 互不识别对方的锁令牌。切换锁后端前，必须先停止共用同一存储的所有写入服务与队列消费者，修改配置后再统一重启。详见[服务端配置](../reference/config/server.md)与[存储与缓存](../operate/storage/storage-and-cache.md)。

### 租约（Lease）生命周期与失锁检测

- **心跳续租与过期**：活跃租约每隔 `lock_expire / 3` 自动续期一次（默认 `lock_expire_secs = 30.0`，它不是单次操作的最长耗时限制）。超过 `lock_expire` 未续期的过期令牌会在后续加锁时自动回收。
- **授权撤销**：令牌丢失或归属不符（`TokenLost`）会立即使同一持有者（owner）下共享该路径令牌的所有本地租约（含待交接租约）全部失效。发生传输异常时，原授权仅保留至上次成功确认后的 `0.8 × lock_expire`（默认 24 秒），超时即触发 `ConfirmationDeadlineExceeded`；释放或降级锁失败时则通过 `ReleaseFailed` 撤销授权。
- **清理窗口与边界**：失效租约无法再授权后续写入、续租或交接；若因后端不可达导致远端清理持续失败，超过 `2 × lock_expire`（默认 60 秒）后会记录日志并移除本地引用，远端令牌则依赖超时自动过期。失锁检测会阻断尚未开始的后续操作，但不会中止已通过检查的在途写入，也不提供存储侧防脑裂隔离（fencing）。

## 核心写操作的一致性顺序

| 操作 | 加锁策略 | 执行顺序与失败语义 |
| --- | --- | --- |
| `rm(uri)` | 目录用 `TREE`；文件用 `EXACT` | **先删 VectorDB 索引，再删文件系统文件。** 索引删除失败时源文件仍完好；文件删除失败时可安全重试以完成清理。即使目标文件已不存在，`rm` 仍会尝试清理残留的向量记录。 |
| `mv(old, new)` | 目录对源/目标子树各加 `TREE`；文件对源/目标各加 `EXACT` | 先复制到新位置 → 移动目录时清理副本中带过去的锁文件 → 更新 VectorDB URI → 删除源路径。若向量更新失败，会尝试清理目标副本（重试前需核对部分写入状态）。 |
| `add_resource` | 在 `final_uri` 上持有贯穿导入周期的 `TREE` 锁 | 持锁构建 `R/N/F/V` 快照并同步执行 `ContextUpdatePlan` 内容变更，清理临时产物后将索引和 `SemanticMsg` 加入队列，再**将锁交接**给语义处理流程（期间执行 `rm` 会返回 `ResourceBusyError`）。自动生成 `_1`/`_2` 后缀命名时，仅对尚不存在的候选路径执行非阻塞试锁。 |
| 派生伴随文件（`.abstract.md`、`.overview.md`） | `coalesce_version` + 写回时短暂 `EXACT` 锁 | 同目录下的同级文件并发写入时各自持有独立 `EXACT` 锁，互不阻塞；后台目录刷新通过 `coalesce_version` 丢弃过时结果，仅最新版本在短暂 `EXACT` 锁下写回。 |
| `session.commit()` | 仅阶段 1 在会话根持 `EXACT` 锁 | 阶段 1 切分消息、落盘归档、入队 `SessionCommitMsg`、更新活跃消息后立即放锁；阶段 2 在锁外运行 LLM 总结与记忆提取，重启后由持久化队列恢复（重试的 LLM 输出不保证逐字一致）。 |

### 锁交接恢复

进程重启或切换锁后端后，后台消费者（`AddResource`、`Reindex`、`ContentWrite`、`Semantic`）会调用 `adopt_or_reacquire` 接管仍存活的租约，或以原持有者身份重新申请完整的逻辑锁覆盖。遇到 `HandoffRecoveryBlocked` 时，每条投递链最多按 `min(0.5 × 2^retry, 30)` 秒指数退避重试 8 次；重试耗尽后将任务标记为 `FAILED`，并递增指标 `openviking_pathlock_recovery_blocked_total{queue, outcome}`（见[监控与观测](../operate/observability/monitoring.md)）。

## 队列状态与完成语义

QueueFS 通过显式 ACK 生命周期追踪每条消息：

```text
enqueue → pending → dequeue → processing → ack → removed
```

### 队列完成判定标准

队列负载不能用单一计数衡量。QueueFS 通过 `/status` 从同一后端快照原子返回两项状态指标（基于 SQLite 事务快照、Redis Lua `ZCARD` 或内存 `processing` 集合）：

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

因处理异常、ACK 失败或 Worker 退出而未确认的消息会保持未完成状态，并通过 `/retry` 或重启恢复回到 `pending`。

### 分组调度（`/enqueue_ext`）

同一队列可混用三种互斥的消息调度方式（不承诺严格 FIFO）：

| 调度 Key | 同队列内语义 | 典型场景 |
| --- | --- | --- |
| 无 Key | 普通独立投递 | 常规异步任务 |
| `serial_key` | 同 Key 同时最多 1 条消息在 `processing`，最终 ACK 后才投递下一条 | `ExternalTask` 按账号、任务类型与提供方标识（provider key）串行化（在支持 `serial_key` 前入队的 Compile 消息无同目标串行保护，升级前请先处理完） |
| `group_key` | 同 Key 允许多条并发，但全部固定归属同一消费者实例，直至最后一条在途消息 ACK 后释放 | `SessionCommit` 按账号/用户聚合，复用流式记忆批处理器 |

各后端能力边界：

- **Redis / Cache**：在共享 `service_name` 和队列路径的多实例间同时强制 `serial_key` 与 `group_key`，依赖心跳完成退出恢复。涉及不兼容 Redis 布局升级时，需先排空共享队列并同步升级生产者与消费者。
- **SQLite**：仅支持单消费者进程（`serial_key` 约束进程内串行，`group_key` 保留元数据，启动时重投未 ACK 消息）。
- **Memory**：仅支持单进程内存调度，进程退出后队列状态丢失。

## 崩溃恢复速览

| 故障点 | 防护机制 | 恢复时机 |
| --- | --- | --- |
| 持锁期间进程崩溃 | 锁令牌过期（`lock_expire_secs`）+ 过期锁检测 | 下次申请同路径或同范围锁时 |
| `add_resource` 语义处理崩溃 | 持久化 `SemanticQueue` + `adopt_or_reacquire` 接管或重新申请锁 | Worker 重启后 |
| `session.commit` 阶段 2 崩溃 | 持久化 `SessionCommit` 队列从已保存归档续跑 | 服务/Worker 重启时 |
| 入队后、消费前崩溃 | 持久化 QueueFS（SQLite / Redis / Postgres） | Worker 重启后 |
| 孤儿向量索引 | `rm` 对已缺失的文件系统路径仍尝试清理相关向量记录 | 触发 `rm` 请求时 |

关于版本快照的并发与恢复加锁规则，请参见[版本快照指南](../features/snapshots.md)。

## 相关文档

- [架构与存储](architecture.md) — 双层 RAGFS 与向量索引架构
- [上下文提取](extraction.md) — 会话两阶段提交、语义队列与记忆提取机制
- [存储与缓存](../operate/storage/storage-and-cache.md) — PostgreSQL/Redis 路径锁与 QueueFS 配置
- [监控与观测](../operate/observability/monitoring.md) — 恢复阻塞指标与 Prometheus 告警配置
