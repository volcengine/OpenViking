# 路径锁与崩溃恢复

OpenViking 通过**路径锁**和**持久化队列恢复**保护核心写操作（`rm`、`mv`、`add_resource`、`session.commit`）的一致性，协调并发写入，并在进程重启后继续处理已入队的会话任务。路径锁与队列恢复**不构成**跨 VikingFS、VectorDB、QueueManager 的原子事务。

## 设计哲学与原则

VikingFS 是源数据，VectorDB 是派生索引（索引通常可从保留的源数据重建，丢失源数据则只能依赖备份）。因此：

> **宁可搜不到，不要搜到坏结果。**

1. **写互斥**：参与锁协议的不同 owner 不能同时取得冲突路径的锁。
2. **默认生效**：受保护的写操作默认加锁；普通读取和底层 `mkdir` 不自动加锁。
3. **只保护并发**：运行时 lease 不提供跨存储的 undo、journal 或原子提交语义。
4. **持久化任务恢复**：`SessionCommit` 队列恢复会话 Phase 2；资源派生处理由对应持久化队列恢复。
5. **锁与队列配合**：业务路径可在持锁时入队并交接 lease；重试和去重取决于具体任务协议，而非通用入队幂等保证。

## 架构

<PathLockDiagram />

**两个核心组件**：

- **路径锁系统**：Rust RAGFS 的 `PathLockManager` 与 Provider 管理运行时锁；Python 服务通过 binding 申请、续用、交接和释放 lease（当前 Python SDK 不提供 `LockContext` 类）。lease 将逻辑覆盖范围（`covered_paths`）与 token 位置（`lock_paths`）分开记录：**Owned lease** 控制续期、释放与交接，**Borrowed lease** 仅提供外层锁覆盖证明而不能释放外层锁。释放前校验 owner，过期锁由后续获取时的 stale 检查清理；释放锁不会撤销已持久化变更。
- **持久化 `SessionCommit` 队列（`session_commit`）**：`session.commit` Phase 2 使用持久化 `SessionCommitMsg` 而非独立 RedoLog。Phase 1 先持久化归档元数据并入队，进程重启后由 QueueManager 依据已保存归档与状态恢复消费。因记忆提取包含模型调用，重试不保证生成逐字相同的正文。

## 受保护写流程与一致性边界

| 操作 | 锁模式 | 执行顺序与失败边界 |
| --- | --- | --- |
| `rm(uri)` | 目录用 `tree`；文件用 `exact` | **先删 VectorDB 索引，再删 FS 文件。** 索引删除失败时源文件仍在（安全重试）；FS 删除失败时文件已不可搜索（安全重试）。目标缺失时 `rm` 也会尝试清理孤儿向量。 |
| `mv(old_uri, new_uri)` | 公开 `VikingFS.mv`：目录源/目标双 `tree`；文件源/目标双 `exact`（按 `src_is_dir`） | 复制到目标 → 若为目录则删除复制带过去的锁文件 → 更新 VectorDB URI → 删除源 → 释放锁。索引更新失败时尝试清理副本；更新或清理可能部分完成，需检查后再重试。 |
| 派生语义伴随文件（`.abstract.md`、`.overview.md`） | `coalesce_version` + 伴随文件短暂 `exact` 锁 | 同目录文档或记忆文件（如 `preferences/theme.md`、`preferences/editor.md`）并发写入各自持有 `ExactPathLock`，互不阻塞也无需长时间 `TreeLock`。后台目录刷新按 dirty key 用 `coalesce_version` 淘汰过期任务，仅最新版本在写回伴随文件时短暂持 `ExactPathLock`。 |

### `add_resource` 计划提交流程

首次添加与增量更新共用同一条由 `final_uri` 生命周期 `TreeLock` 保护的计划提交路径：

1. 获取 `final_uri` 的资源锁并构建 **R/N/F/V 快照**（R：归一化请求意图；N：解析产物清单；F：当前正式资源树；V：当前向量记录，`build_index=false` 时跳过）。
2. 编译 `ContextUpdatePlan`，将内容动作同步提交到 `final_uri`，并清理 parser artifact。
3. 入队直接索引动作；需要语义处理时再入队携带 `SemanticPlan` 的 `SemanticMsg`。
4. 将资源锁交接给语义处理（无语义任务时直接释放）。

正式内容可能短暂领先于派生摘要和向量，处理期间对同路径执行 `rm` 会返回 `ResourceBusyError`。自动命名（`_1`、`_2`）由 `ResourceProcessor` 先查 `exists()`，再对空闲候选无等待尝试 `TreeLock`。重启后持久化 QueueFS 保留 `SemanticMsg`/`SemanticPlan`，语义 Worker 接管或重取 `covered_paths`（锁冲突或不可恢复交接仍会使任务失败，须核查任务状态）。

### `session.commit()` 两阶段流程

Phase 1 对会话根目录持 `EXACT` 锁划定提交边界，将耗时不可控的模型调用放到锁外 Phase 2：

1. **Phase 1（持锁）**：读取消息与策略、分配归档编号并划分归档/保留消息 → 持久化归档消息与元数据 → 入队 `SessionCommitMsg` 并创建 task → 持久化保留消息、会话元数据及 `phase1` ready 标记 → 释放锁并返回 `task_id`（无归档内容时返回 `skipped`）。
2. **Phase 2（后台）**：读取归档消息生成摘要 → 提取/更新记忆并调度派生处理 → 写入 `memory_diff.json` 与完成标记。

| 故障时间点 | 需核对内容 |
| --- | --- |
| Phase 1 尚未发布 | 归档准备可能仅完成部分；核查归档状态与活跃消息，不能将目录存在视作成功。 |
| 已入队但 ready 尚未写入 | 后台任务须校验 Phase 1 状态并在出错时记录失败；仅凭 task 存在不能判定成功。 |
| Phase 2 提取或写入中途 | 持久化队列可恢复消费，但模型重试不保证生成相同正文。 |
| Phase 2 完成 | 核对 task 终态、归档完成标记及实际记忆变更。 |

## 锁层级、冲突矩阵与路径规范化

Exact（`E`）与 Tree（`T`）描述操作范围，独立于目标状态（现存文件、现存目录或缺失路径）。业务调用在 `finally` 中释放或交接 lease，冲突时返回 busy/锁获取错误。

| 新请求 \ 已持有（不同 owner、同 scope） | 同路径 `EXACT` | 同路径 `TREE` | 后代 `EXACT` | 祖先 `TREE` |
| --- | --- | --- | --- | --- |
| **`EXACT`（E）** | 冲突 | 冲突 | — | 冲突 |
| **`TREE`（T）** | 冲突 | 冲突 | 冲突 | 冲突 |

关键规则：

- `Exact(/docs)` 与 `Exact(/docs/a.md)` **不**冲突；`Tree(/docs/a.md)` 不会扩大为 `Tree(/docs)`，也不与兄弟路径 `Exact(/docs/b.md)` 冲突。递归删除必须用 `Tree`。
- **路径规范化**：锁路径必须为绝对路径。`PathLockManager` 在加锁或检查租约覆盖前，会对空路径、相对路径、重复 `/`、`.`/`..` 及 NUL 返回 `InvalidRequest`（非根路径移除末尾单个 `/`）。Redis、SQLite 和 PostgreSQL 均依赖规范化路径；Redis Lua 批量获取会在修改 token 前校验全部请求。
- **协议覆盖（`PathLockWrappedFS`）**：`Exact` 保护 create、write、truncate 和非递归 remove；`Tree` 保护 `remove_all`。文件 rename 锁源/目标双 `Exact`；底层目录 rename 锁源 `Tree` + 目标 `Exact`（公开 `mv` 锁双 `Tree`）。`read`、`stat`、列目录和 `mkdir` 直接透传；操作系统不阻断绕过协议的 I/O。

## Provider 与配置

完整 Provider 配置示例、PostgreSQL DDL/权限与部署限制见[服务端配置](../configuration/01-server.md#缓存与存储)。路径锁默认使用 `storage.agfs.pathlock.provider = "filesystem"`，运行时等待超时固定为 `0.0` 秒（`storage.transaction` 仅为废弃兼容层：`lock_timeout` 与 `redo_recovery_enabled` 已忽略，仅在未设 `lock_expire_secs` 时自动映射 `lock_expire`）。

| `storage.agfs.pathlock` 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `provider` | `"filesystem"` | `"filesystem"`、`"memory"`、`"sqlite"`、`"postgres"` 或 `"cache"` |
| `instance` | `"default"` | `provider="cache"` 时指向 `cache.instances` 中的 Redis 实例（以顶层 `service_name` 为命名空间） |
| `sqlite_path` | `{workspace}/_system/pathlock/pathlock.db` | 仅限单机本地磁盘共享文件；禁放 EFS/NFS/SMB 或独立容器本地库 |
| `postgres_dsn_env` | `null` | `postgres` 必填；存放共享可写主库 DSN 的环境变量名 |
| `lock_expire_secs` | `30.0` | 未刷新的锁判定为 stale 前的秒数（`>= 1.0`） |

> **共享 EFS 与 QueueFS 提示**：跨容器/主机共享 EFS 的多副本请使用 `provider="postgres"` 或 `provider="cache"`（Redis）。单独切换 PathLock **不会**把 QueueFS 从默认 SQLite 迁出；崩溃恢复依赖持久化 QueueFS 后端（SQLite、持久化 cache 或 PostgreSQL，`memory` 进程退出即丢失队列任务）。

### Filesystem Provider 锁协议

无论目标 `/docs/a` 为现存文件、现存目录还是缺失路径，Filesystem Provider 均使用父目录伴随文件 `/docs/.exact.ovlock.a.<sha1_prefix>`（`<sha1_prefix>` 为完整后端路径的 SHA-1 前缀）：

```text
{owner_id}:{time_ns}:{lock_type}    # lock_type 为 E（Exact）或 T（Tree）
```

将 token 放在父目录可确保递归删除 `/docs/a` 时不会提前删除锁文件。冲突检测仍双读旧版 `<target>/.path.ovlock` 以兼容升级，但新锁仅写入伴随文件。

- **获取流程**（200 ms 轮询；默认超时 `0` 抛 `LockAcquisitionError`）：
  1. 检查目标路径与祖先 `TREE` 锁（`TREE` 模式额外扫描全部后代，目标缺失视为无后代），并清理陈旧锁。
  2. 仅在无冲突时创建缺失的伴随文件父目录链，不创建被锁目标本身（失败回滚和正常释放只清理 token，不保证删除刚创建的空父目录；快照缺失目标策略见[快照的范围与并发](../guides/15-snapshot.md#提交范围与并发)）。
  3. 写入 token，执行 TOCTOU 双重检查（发现冲突时较晚的 `(timestamp, handle_id)` 主动退让以防活锁），并校验 token 归属。
- **协议切换**：旧版本不检查祖先新伴随文件，新旧版本不能在同一后端并发写。需停写、排空活跃 lease 与待交接任务、全停旧实例后再启新实例（零停机滚动升级需先发“双读仍写旧 token”的过渡版本）。

### Cache（Redis）、PostgreSQL、SQLite 与 Memory Provider

- **Cache（`cache` / Redis）**：通过原子 Lua 脚本将 `{owner_id}:{time_ns}:{lock_type}` 存入 Redis HASH（`field = logical_path`），按 scope 隔离并以 `{service_name}` 为 Redis Cluster hash tag：
  ```text
  {service_name}:ov:pathlock:global:tokens
  {service_name}:ov:pathlock:scope:_system:tokens
  {service_name}:ov:pathlock:scope:account:{account}:tokens
  ```
  `Exact` 用 `HMGET` 查目标及祖先；`Tree` 对所属 scope HASH 执行 `HGETALL`。`/` 与 `/local` 上的 `Tree` 锁（跨越多个 HASH）及跨 scope batch 均返回 `InvalidRequest`（Tree 根应为 `/local/<account>`、`/local/_system` 或其后代；`/` 与 `/local` 的 `Exact` 锁仍支持）。
- **PostgreSQL（`postgres`）**：在 namespace 事务 advisory lock 保护下于 PostgreSQL 中检查 Exact/Tree 冲突、批量获取、续租与释放 holder token。所有参与者须共用同一可写主库、顶层 `service_name` 和 `lock_expire_secs`，由主库时钟判定过期。独立于 Redis/CacheRuntime，不把业务文件或 QueueFS 迁入 PostgreSQL。
- **SQLite（`sqlite`）与 Memory（`memory`）**：`sqlite` 协调同机共享本地数据库文件的多进程；`memory` 仅限单进程内协调。

## 租约续期、失锁判定与崩溃恢复

- **自动续期与陈旧锁清理**：`PathLockManager` 每隔 `lock_expire / 3` 刷新活跃 lease（默认 30 秒不是业务最长执行时间，进程退出后续期停止）。超过 `lock_expire` 的陈旧锁（含崩溃遗留孤儿锁）在后续匹配获取时自动清理。
- **失锁授权撤销**：显式与后台续租规则一致。token 缺失或 owner 不匹配会立即使同 owner 下共享 `lock_paths` 的全部本地 lease（含待交接 lease）整份失效（`Tree` 祖先与 `Exact` 后代使用不同 token，不连带失效）。遇到传输错误时，各 token 仅在距上次成功确认 `0.8 × lock_expire`（默认 24 秒）的单调截止期限内保留授权——部分续租、重入与本地交接不延长失败 token 期限，写前授权检查在下次心跳前即校验该期限。失效 lease 不可再用于受保护写入、续租、复用或交接，且不可恢复有效。
- **进程内清理与诊断**：失效 lease 在后台重试带 owner 校验的清理，不删除他人已接管或仍被其他有效本地 lease 引用的 token；token 缺失或归属已变更即视为清理完成。自首次失效满六个心跳周期（`2 × lock_expire`，默认 60 秒）后记录剩余路径并移除本地 entry（远端残留依赖过期清理）。`pathlock lease invalidated` 日志保留首次失效时间与 `reason`（`TokenLost`、`ConfirmationDeadlineExceeded` 附 `since_last_confirmation_ms`/`failures` 或 `ReleaseFailed`），及 `lease_ref`、`owner_id`、`affected_paths`。检查仅阻断后续操作，不中断已通过授权的在途写入，也不提供存储侧 fencing。

| 异常场景 | 防线 | 恢复时机 |
| --- | --- | --- |
| 持锁期间崩溃 | Provider token 自动过期 + stale 检测清理 | 下次获取同路径/同 scope 锁时（默认 30 s） |
| `add_resource` 语义处理中途崩溃 | 生命周期锁过期 + `SemanticProcessor` 重启时接管/重取 | Worker 重启后 |
| `session.commit` Phase 2 崩溃 | 持久化 `SessionCommit` 队列依据归档恢复消费 | 服务 / Worker 重启后 |
| 入队后 Worker 消费前崩溃 | QueueFS 持久化（默认 SQLite） | Worker 重启后 |
| 孤儿向量索引 | 目标缺失时 `rm` 仍会尝试清理关联向量 | 调用 `rm` 时 |

## Provider 切换、交接恢复与告警

### 切换路径锁 Provider {#switching-to-postgresql}

Filesystem、SQLite、Redis（`cache`）与 PostgreSQL 是**相互独立的锁协调域**，新 Provider 绝不会检查旧 Provider 的 token。任意 Provider 切换（`filesystem` → `cache`、`filesystem` → `postgres` 或 `cache` ↔ `postgres`）仅支持**单实例停机切换**（业务文件与 QueueFS 保持原位）：

1. 暂停新请求与任务提交，关闭可能自动拉起旧实例的调度或自动重启策略。
2. 停止旧服务及全部队列消费进程/Worker，在进程管理器或编排平台确认全部旧 PID/容器与心跳任务已彻底退出（**仅关端口或等待旧锁过期不能证明旧写入者已停**——内存中活跃 `handoff` 仍会续租，双域并发写会破坏文件）。
3. 按[服务端配置](../configuration/01-server.md#缓存与存储)更新 `storage.agfs.pathlock.provider`（及 Redis `cache.instances` 或 `postgres_dsn_env`）。
4. 启动新实例，确认积压队列任务在新 Provider 取得新锁并正常消费后再放开流量；无需排空队列或删除旧 `.ovlock` 文件。

### 交接恢复（`adopt_or_reacquire`）

新 handoff 携带 `handle_mode`（兼容无该字段的历史消息）。原生 adopt 仅接管存活 source holder；来源缺失、过期或切换 Provider 返回 `HandoffRecoveryRequired`。消费者调用 `adopt_or_reacquire` 校验账号上下文与覆盖范围，在原 owner 下按完整 `covered_paths` 及其 Exact/Tree 类型原子重加锁（历史 `.path.ovlock` 反解 Tree 路径，无法反解的 Exact 句柄取任务完整请求；绝不部分获取混合批次）。历史消息缺少覆盖类型且无法判断原始粒度时，保守获取 `Tree` 锁并记 warning（可能降低恢复期并发度）。非法覆盖与失效本地所有权引用不触发重加锁；`owner_lease_ref`（含 `lease_ref` 与 `ownership_ref`）是本地存活所有权凭据，无法跨重启或 Provider 迁移恢复。重复投递在源 holder 已被消费时也走该恢复链路，因此业务写入须幂等。

### 恢复阻塞重试与 Prometheus 告警

QueueFS 无全局重试上限或死信队列。`AddResource`、`Reindex`、`ContentWrite` 与 `Semantic` 消费者针对 `HandoffRecoveryBlocked` 每条投递链在首次尝试外最多重试 **8 次**（在替代消息中持久化 `lock_handoff_retry`；入队后 ACK 前崩溃可能分叉为多条投递链，故非全局上限）。每次退避 `min(0.5 × 2^retry, 30)` 秒并占用当前消费槽位；取消或重入队失败不 ACK 原消息。耗尽后记 error 并将关联任务标为 `FAILED`（可查失败原因，不自动进死信队列）。

每次阻塞均递增 `openviking_pathlock_recovery_blocked_total{queue, outcome}`（`retry` 或 `exhausted`）。启用 `server.observability.metrics.enabled` 与 `server.observability.metrics.exporters.prometheus.enabled`、配置 Prometheus 抓取 `/metrics` 后，可加入如下告警（按流量调整阈值；告警后结合日志 `task_id` 排查竞争写入者或后端可用性再重提任务）：

```yaml
groups:
  - name: openviking-pathlock-recovery
    rules:
      - alert: OpenVikingPathlockRecoveryBlocked
        expr: sum by (queue) (increase(openviking_pathlock_recovery_blocked_total{outcome="retry"}[5m])) >= 8
        for: 1m
        labels:
          severity: warning
        annotations:
          summary: "OpenViking 路径锁恢复反复阻塞"
      - alert: OpenVikingPathlockRecoveryExhausted
        expr: sum by (queue) (increase(openviking_pathlock_recovery_blocked_total{outcome="exhausted"}[5m])) > 0
        labels:
          severity: critical
        annotations:
          summary: "OpenViking 路径锁恢复已达重试上限"
```

指标导出与面板配置见[指标体系](./12-metrics.md)及[Grafana 与 Prometheus](../guides/11-grafana-prometheus.md)。

## 相关文档

- [架构概述](./01-architecture.md) — 系统整体架构
- [存储架构](./05-storage.md) — AGFS 和向量库
- [会话管理](./08-session.md) — 会话和记忆管理
- [服务端配置](../configuration/01-server.md) — 配置文件说明
