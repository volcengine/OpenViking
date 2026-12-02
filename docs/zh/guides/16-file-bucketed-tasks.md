# 按过期日期分桶的文件 TaskStore

`file_bucketed` 是独立的 Core TaskStore。它把终态记录按预计过期日期组织，GC 只检查日期目录并整体删除过期桶。默认的 `file`、关系型 TaskStore 和 Access Task GC 保持原行为。

## 启用

```json
{
  "storage": {
    "task_store": {
      "provider": "file_bucketed",
      "params": {}
    }
  }
}
```

需要使用包含原子文件接口的 RAGFS Python binding。缺少所需能力时启动失败，不会退化为无锁写入。

该 provider 使用独立数据根：普通账号为 `/local/{account_id}/_system/tasks_bucketed`，系统任务为 `/local/_system/tasks_bucketed`。它不读取、迁移或清理原 `tasks` 目录。切换 provider 后，Task 接口只查询所选 store 的记录。显式删除整个账号仍沿用原服务的全账号数据删除语义。

## 布局和保留期

```text
tasks_bucketed/
├── running/{user_id}/{task_id}.json
├── completed/{YYYYMMDD}/{user_id}/{task_id}.json
├── failed/{YYYYMMDD}/{user_id}/{task_id}.json
└── _gc/.control.json
```

`pending`、`running`、`cancelling` 留在 running，没有新增运行超时。首次终态为成功或取消时保留 24 小时，失败时保留 7 天。首次终态时间和到期时间在文件内部固定，归档重试不会延长 TTL。内部允许的终态 Skill 取消沿用原保留类别和日期；目录名称不直接等于当前 API status。

桶日期使用 UTC、`YYYYMMDD`。早于今天 UTC 日期的桶逻辑过期，详情返回 NOT_FOUND、列表不再包含；物理 GC 可以随后执行。例如北京时间 12 月 1 日 23:00 成功，预计到期为 12 月 2 日 23:00，进入 `20261202` 桶，从北京时间 12 月 3 日 08:00 起逻辑过期。

## ID 和接口

自动生成的新 ID 是 36 字符 UUIDv8，末尾 48 位存创建时间的 Unix 毫秒，剩余 74 位随机。调用方指定 ID 不改写，不能可靠解码时间的 ID 仍可查询。

Session 提交和恢复通过 TaskTracker 预分配 provider 对应的 Task ID，再在归档标记、队列消息和 Task 记录中复用同一个 ID。原 `file` 等 provider 仍生成 UUIDv4，已有队列消息和外部指定的 ID 保留原值。

详情先读取 running，再按创建时间和保留期推算候选日期；推算未命中时探测整个逻辑保留窗口。不会列举桶内文件来定位单个 Task。列表仍读取候选记录并按 `(created_at, task_id)` 倒序，不能把桶日期当成创建顺序。

公开响应、事件字段、取消限制、wait 和游标格式保持 Core 契约。ROOT 仍查询当前身份、系统任务和本进程已知任务范围，不新增全账号任务查询。旧 store 的 Task ID 不会自动在新 store 中出现。

| 接口或操作 | 新方案行为 |
| --- | --- |
| 创建 Task | 先写 running；自动 ID 使用 UUIDv8，显式 ID 保留原值。 |
| 更新进度、Work、事件 | 从当前持久记录读取并条件发布；活跃状态保留在 running。 |
| 完成、失败、取消完成 | 固定首次终态时间和保留类别；提交源终态后归档，归档失败进入重试。 |
| `GET /api/v1/tasks/{task_id}` | 先查 running，再探测终态桶；逻辑过期返回 `NOT_FOUND`。 |
| `include_events=true` | 使用相同定位和过期规则，保留原事件响应格式。 |
| `GET /api/v1/tasks` | 合并可见源和归档记录并去重；过滤实际字段，按创建时间和 ID 倒序。 |
| `pagination=cursor` | 保留原游标作用域和排序，过期记录不占分页结果。 |
| `POST /api/v1/tasks/{task_id}/cancel` | 保留原可取消类型和协作取消规则；ROOT 仍不可取消。 |
| wait | 沿用当前 TaskTracker 行为，每次读取遵循相同可见性规则。 |
| 显式删除 Task、用户任务 | 保留活跃任务阻断规则，条件删除对应代际的源和归档记录。 |

## 归档和 GC

先原子保存源文件的终态，再发布完整目标文件，最后条件删除源。源终态保存成功就是逻辑更新成功；移桶失败只进入内存重试，不改变业务成功结果。启动恢复检查 running 中已终态的源文件并补做归档，不将仍活跃的文件推断为失败。

维护循环仍每 300 秒处理归档重试和缓存过期。物理桶 GC 在每个实例首次维护时执行，此后至少间隔 3600 秒检查一次账号；两轮之间不发现账号、不读写 GC 租约。独立文件租约默认 60 秒、每 20 秒续租，同账号每天最多完成一次成功桶 GC。`_gc/.control.json` 保存租约及成功 UTC 日期。GC 只列举 completed/failed 的合法日期目录，不读取 Task JSON；删除中途失败不会标记当天完成，在下一轮每小时 GC 时重试。后续日期仍检查所有旧桶，能够清理重新出现的过期目录。逻辑过期仍按 UTC 日期判断，不等待每小时的物理清理。

LocalFS 删除日期桶前，在对应 completed/failed 目录旁持久保存该桶的删除意图，再移走桶并释放命名空间锁，随后执行物理删除。GC 在列举日期桶前恢复中断的目录删除；恢复失败或仍有清理正在执行时，不标记当天完成。恢复只清理移走的目录，不覆盖或删除重新创建的同名桶。这些是底层每次目录删除的恢复记录，没有新增逐 Task pending 或索引目录。

Task 操作禁用自动 OV PathLock，单文件读写不使用挂载根目录的全局锁。Linux LocalFS 按文件名使用独立的 OFD 字节范围同步，保护同一文件的版本条件写删；同目录的其他 Task 可以同时更新。目录共享保护防止提交期间祖先目录被移动或删除，普通资源目录删除只保护相关分支，不阻塞其他分支的 Task 或 GC 续租。

LocalFS 每个 Task 文件所在目录最多保留一个内部零字节锁表，字节范围由文件名确定，不保存逐 Task 索引或状态，整个日期桶删除时一起清理。Linux 部署需要支持目录文件锁和 OFD 范围锁；其他 Unix 平台保留父目录同步，同目录 Task 的并行能力目前在 Linux 路径验证。

物理递归删除仍需要处理桶内文件和元数据。执行中崩溃且没有可恢复队列消息的永久 running 风险沿用原文件方案，不在此功能中增加执行恢复或总时限。

## 部署边界

首先在全新或空的 Task/QueueFS 空间验证。不同 TaskStore 的 worker 不得消费同一批未完成队列消息：消息中的 Task ID 必须能被消费者当前 store 读取。生产启用需要验证 ByteNAS/ByteFUSE 的跨 Pod 原子操作及文件锁语义。
