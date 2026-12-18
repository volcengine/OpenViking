---
description: 解析 OpenViking SuperAgent 的 Router 与 Worker 调度架构：MCP 工具权限边界、8 状态机与 Task Rounds、候选任务打分与三级目录回收。
---

# Router 与 Worker 调度架构

SuperAgent 将前台对话与耗时执行拆为 **Router**（轻量响应、统一对外出口）和 **Worker**（后台独立目录与 CLI 会话并行执行），通过标准 MCP 工具与 Core 调度器衔接。

## 为什么不复用 Runtime 自带的 Subagent {#why-not-builtin-subagent}

| 维度 | Runtime 内置 Subagent | SuperAgent MCP 工具 + Core 调度器 |
| --- | --- | --- |
| **生命周期** | 绑定父会话单轮次，切 Runtime 或重启即丢 | SQLite 持久化，Router 派发后立即返回继续响应 |
| **跨 Runtime** | 各 CLI 接口不统一，部分不支持 | 任意非交互 CLI 可当 Worker，支持单任务指定模型 |
| **配额交接** | 触限流直接失败 | 冷却 30 分钟，携目录与末尾轨迹无缝换备用 Runtime |
| **唯一出口** | 可能绕过 Freshness Fence 与 `outbox` | Worker 无外发权限，全部经 Router 统一核验发送 |
| **中途补充与退回** | 难以注入新条件，误路由无法退回 | 钩子实时拉取 `task_route` 新输入，误路由 `task_handback` 退回 |
| **跨轮复用** | 结束即销毁，同 PR 修改需重克隆 | `task_rounds` 围绕同一交付物复用目录与会话 |

## Router 和 Worker 各自能调哪些工具 {#tool-protocol}

Core 按 `router` / `worker` / `workerShared` 标记裁剪工具集，每轮 Worker 签发一次性 authority token 通过 `actions.sock` 鉴权。

![Router 与 Worker 的工具权限划分](/superagent/07-router-worker-tools.zh.svg)

三道运行边界：
- **Router 工作工具预算（`RouterToolBudget`）**：`PreToolUse` / `tool_call` 钩子将 Router 的本地工作工具（`bash`/`read`/`edit`/`grep`/`websearch`）硬限为每轮 **6 次**、单次 Shell 最长 **30 秒**且禁 `sleep`，超限拦截并提示派给 Worker（Core 自身 MCP 工具不计入）。
- **Worker 无外发写权限**：Worker 在 `<workspace>/tasks/tN` 不受 6 次上限（Pi/TRAE 单次 Shell 放宽至 1 小时），仅可见只读共享工具与 `task_check`/`task_handback`/`task_report`；需发 PR 或附件时写 handoff 文件由 Router 核验代发。
- **实时拉取追加输入（Live Input Hooks）**：Claude Code / Codex / TraeX 临时注入 `PostToolUse` + `Stop` 钩子，Pi 通过扩展在 `turn_end` 拉取，无钩子 Runtime 依靠 `task_check` + 最多 3 次追赶轮次，避免等待整轮结束。

## 8 状态机、Task Rounds 与槽位调度 {#state-machine}

![Worker 状态机与三级目录回收](/superagent/08-worker-lifecycle-and-dirs.zh.svg)

### 状态划分 {#eight-states}

| 分组 | 状态 | 语义 |
| --- | --- | --- |
| **活跃态（Live）** | `queued` / `running` / `waiting` | 排队 / 执行中 / 等人工答复（不占并发槽，5 天无响应转 `dormant` 移出工作集） |
| **终态（Ended）** | `done` / `blocked` / `dropped` / `failed` / `stopped` | 前四项可在新消息到来时重开新轮次；`stopped` 永久拒绝追加路由，须新建并通过 `follows` 引用 |

### Task Rounds：什么时候续跑旧任务，什么时候开新任务 {#task-rounds}

以**是否推进同一交付物**为唯一分界（基于一周 221 任务 / 398 条后续消息回放收敛）：
- **同一交付物迭代**（如修同一 PR 的 review/CI）：`task_route(role="owner")` 开 **Round N+1**，复用原目录与原生会话（≤ 4 MB）。
- **新独立交付物**：`task_create` 建新任务；依赖前序产物传 `follows=tN` 自动附带结论与目录并 fork 会话。
- **误路由回滚**：Worker 调 `task_handback` 退回全部输入，Core 回滚原终态并将消息重投 Router 收件箱。

### 槽位调度、跨 Runtime 交接与投递事务 {#slots-and-handover}

- **3 + 1 并发槽**：3 个常规槽（`OV_SUPERAGENT_WORKER_SLOTS`）+ 1 个预留槽（`OV_SUPERAGENT_WORKER_RESERVED_SLOTS`）专供已有任务追问，防止被突发新需求阻塞。
- **配额交接**：遇限流/HTTP 402 或连续两次瞬时失败时冷却该 Runtime 30 分钟，保留原目录并提取末尾最多 8 条关键消息（≤ 6,000 字符）交接给备用 Runtime。
- **原子事务**：`task_input_claims` 在轮次成功时 ack（异常中断自动释放）；终态与 `task_report_deliveries` 同事务提交，待 Router 带 `task_ids` 回复或沉默才结算。

## 候选任务召回与打分：`[daemon tasks]` {#recall-and-scoring}

```text
[daemon tasks] near this input: t42 [done 2h ago, 2 rounds] "修复 Python 3.13 import 报错" last asked: "CI 挂了看下" (replies to its message, same thread)
```

### 怎么从十万级历史任务里快速筛出候选 {#candidate-pool}

`candidatesFor()` 全程命中 SQLite 索引（10 万条历史任务下约 **1.5 ms**）：非休眠活跃任务 + 最近结束 **32 个**任务，叠加回复命中（查 `task_inputs`/`outbox`）及同话题最近 **10 个**任务。

### 四项打分权重 {#scoring-weights}

非主人消息先按同群或回复命中过滤（仅主人跨群召回），再累加打分取前 **3 个**（附当前/末轮前 40 字摘要）：

| 信号 | 权重 | 规则 |
| --- | --- | --- |
| `replies to its message` | **+5** | 回复任务路由输入或回执/结果消息（话题根消息须为 Agent 所发） |
| `same thread` | **+4** | 同 `(chat_id, thread_id)` |
| `waiting for this person` | **+4** | `waiting` 状态且等待对象即当前发言人 |
| `similar words` | **+1** | 双字组（character bigrams）余弦相似度 `> 0.25`（非主人场景仅作排序加分，不可单独触发） |

## 三级目录回收与未保存 Git 检查 {#directory-management}

每小时巡检一次 `<workspace>/tasks/tN/`，按三级策略清理：

| 阶段 | 触发条件 | 清理动作 |
| --- | --- | --- |
| **阶段 1** | 结束满 **3 天**（`OV_SUPERAGENT_TASK_DIR_PRUNE_DAYS=3`） | 删除可重建依赖（`node_modules`、venv、`__pycache__`、`.next`、Rust/Maven `target` 等），保留源码与 `.git` |
| **阶段 2** | 结束满 **14 天**（`OV_SUPERAGENT_TASK_DIR_REMOVE_DAYS=14`） | 只读 Git 检查（`git status --porcelain` + `git log --all --not --remotes`）确认无未提交/未推送改动后删整目录；有未保存或检查失败一律保守保留 |
| **阶段 3** | 总占用超 **20 GB**（`OV_SUPERAGENT_TASK_DIR_BUDGET_GB=20`） | 按结束时间由旧到新依次清依赖 → 删干净目录 → 最后删未保存最旧目录并告警 `task_dir_removed_unsaved` |

文件系统保护：跳过活跃/`follows` 引用目录，校验 `lstat`/`realpath` 防软链接越界，通过**同步原子 `renameSync` 移入 `.trash` + 后台异步删除**避免并发重开踩进半删目录。
