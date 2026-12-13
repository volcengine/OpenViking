---
description: "解析 OpenViking SuperAgent 的 Router 与 Worker 调度架构：为什么通过 MCP 工具定义而不是原生 Subagent 构建后台任务系统，以及工具权限划分、8 状态机、候选任务召回打分与三级目录回收。"
---

# Router 与 Worker 调度架构

> **对应版本**：本文基于 OpenViking SuperAgent `v0.5.8-final-preview`（`superagent/`）的实现编写。

所有聊天渠道共享同一个全局 Router 会话，保证了跨群、跨平台的上下文连续性，但单一会话本身是串行执行的。如果 Router 直接在主会话里克隆代码仓、跑测试或分析大日志，执行期间其他群聊的实时消息都会被阻塞；反过来，若每个请求都单独开一个无关联的后台会话，又会导致任务状态失联、中途补充条件送不进去、多方同时对外发言造成竞态。

SuperAgent 将消息响应与耗时执行拆为 **Router** 和 **Worker** 两层：前台 Router 保持轻量，能快速回复的直接处理，耗时任务通过标准 MCP 工具派给后台隔离的 Worker 并行执行；Worker 完成后只向 Router 汇报，由 Router 经统一出口转达结果。

## 为什么不复用 Runtime 自带的 Subagent {#why-not-builtin-subagent}

Claude Code、Codex、Antigravity 等 Coding Agent 本身提供内置 Subagent 机制，但将其直接用于长期运行的群聊后台任务会遇到六个架构约束：

| 维度 | Runtime 内置 Subagent | SuperAgent MCP 工具 + Core 调度器 |
| --- | --- | --- |
| **生命周期与阻塞** | 通常绑定在父会话单次轮次内；父会话中断、切换 `/runtime` 或进程重启时子任务随之丢失 | 任务状态持久化在 SQLite，不绑定在 Router 的某一次轮次上；Router 派发后立即返回并继续响应其他对话 |
| **跨 Runtime 兼容** | 各 CLI 的 Subagent 接口、事件和能力差异大，部分引擎不提供该能力 | 只要 CLI 支持非交互执行即可作为 Worker；前台与后台可混用不同 Runtime，并按任务临时指定模型或引擎 |
| **配额耗尽交接** | 底层 CLI 触发 5 小时限流或配额不足时，Subagent 直接失败 | Core 自动将该 Runtime 标记冷却 30 分钟，带着同一任务目录和末尾轨迹无缝交接给备用 Runtime 继续执行 |
| **唯一出口与策略一致** | Subagent 若持有外部发消息能力，会绕过 Freshness Fence、Outbox 幂等和 `SOUL.md` 语气 | 只有 Router 持有对外投递工具；Worker 无对外发言权限，结果统一经 Router 核验后再发送 |
| **中途追加输入与退回** | 子任务启动后难以安全注入请求人新补充的条件，误路由的请求也无法退回 | Core 通过 `task_route` 与运行时钩子将新输入实时送入执行中的 Worker，误路由由 `task_handback` 退回 Router |
| **跨轮次与跨天复用** | Subagent 执行结束即销毁，后续针对同一 PR 的修改只能重新初始化环境 | 通过 `task_rounds` 围绕同一交付物重开新一轮，直接复用原目录、仓库与原生会话 |

内置 Subagent 面向单次推理内部的子任务拆分，而群聊后台任务是跨越分钟、小时甚至多天的持久化状态对象。通过 MCP 工具定义将派发、追加输入、汇报和退回抽象为统一协议后，Core 只需维护一套调度器即可兼容所有外部 CLI。

## Router 和 Worker 各自能调哪些工具 {#tool-protocol}

在 `packages/daemon/src/actions/tools.mjs` 中，Core 维护同一份工具目录，通过 `router: true`、`worker: true`、`workerShared: true` 三个标记按角色裁剪暴露给不同会话的工具集。每次启动 Worker 轮次时，Core 签发一枚仅对该轮次有效的 authority token，通过本地 Unix Socket（`actions.sock`）在工具发现和执行两个阶段校验调用者身份。

![Router 与 Worker 的工具权限划分：左侧 Router 独占对外投递、任务编排、定时器与记忆写入，并受 PreToolUse 工作工具预算限制；中间 Core 维护 SQLite 任务账本、3+1 槽位调度与跨 Runtime 交接；右侧 Worker 仅获 task_check/handback/report 与只读工具，通过钩子实时拉取新条件](/superagent/07-router-worker-tools.zh.svg)

这套工具权限划分建立了三道运行边界：

1. **Router 工作工具预算（`RouterToolBudget`）**：为防止 Router 在前台主会话里连续执行大量本地读文件或 Shell 命令而阻塞其他对话，Core 通过 `PreToolUse` 钩子（在 Pi 上通过扩展的 `tool_call` 钩子）将 Router 的本地工作工具（`bash`、`read`、`edit`、`grep`、`websearch` 等）硬限为每轮最多 **6 次**，单次 Shell 最长 **30 秒**且禁止 `sleep`。超限时直接拦截调用并提示通过 `task_create` 派给 Worker；Core 自身的 MCP 工具（回复、读记忆、任务编排）不计入这 6 次预算。
2. **Worker 无对外写权限，外部发布走交接文件（handoff）**：Worker 在独立目录 `<workspace>/tasks/tN` 中不受 6 次工具上限约束（在 Pi 与 TRAE CLI 上单次 Shell 上限放宽至 1 小时），并可调用只读共享工具（`openviking_find`、`openviking_read`、`list_chat_messages` 以及限定当前请求人范围的 `task_list`）。但 Worker 看不到 `send_message`、`reply_message`、`notify_owner`、`create_timer`、`openviking_write` 等外部写工具。需要发布 PR、提交文档评论或上传附件时，Worker 将完整内容、目标 ID 与校验状态写入任务目录下的交接文件（handoff 文件）并在 `task_report` 中标明，由具备授权的 Router 核验后代为发布。
3. **运行中实时拉取追加输入（Live Input Hooks）**：假设 Worker 正在排查一个耗时 10 分钟的构建问题，2 分钟后提问者在群里补充“只看 0.5.8 之后的提交”。早期版本需等本轮结束才能把补充条件送入下一轮（线上实测等待中位数约 4 分钟，p90 超过 2 小时）。当前实现利用各 CLI 的运行时钩子让 Worker 在执行间隙主动拉取 `task_check`：
   - **Claude Code / Codex / TraeX**：Core 在启动参数中临时注入 `PostToolUse`（通过 `additionalContext` 附带新输入）和 `Stop`（发现未读输入时返回 `decision: block` 拦截退出）两个钩子，不修改用户全局的 `~/.claude` 或 `~/.codex`。
   - **Pi**：随包扩展在 `turn_end` 与 `agent_before_settle` 节点自动拉取 `[task input]`。
   - **无钩子 Runtime（如 Antigravity）**：Worker 在检查点主动调用 `task_check`，且轮次结束时若仍有未读的请求方输入，Core 自动补跑最多 3 次追赶轮次（catch-up turn），确保最终报告覆盖最新条件。

## 8 状态机、Task Rounds 与槽位调度 {#state-machine}

任务在 SQLite 中由 `tasks`、`task_rounds`、`task_inputs`、`task_input_claims`、`task_reports`、`task_report_deliveries`、`task_handovers` 和 `task_workdirs` 等表维护，遵循 8 状态生命周期：

![Worker 状态机与三级目录回收：上半部分展示 queued、running、waiting（5 天转 dormant）、stopped 以及可重开新一轮的四个终态（done/blocked/dropped/failed）；下半部分展示 3 天剪依赖、14 天删干净目录、20 GB 预算腾挪以及同步移入 .trash 的原子清理流程](/superagent/08-worker-lifecycle-and-dirs.zh.svg)

### 状态划分 {#eight-states}

- **活跃态（Live）**：
  - `queued`：任务已创建或收到新输入，等待可用 Worker 槽位。
  - `running`：独立非交互 CLI 进程正在执行当前轮次。
  - `waiting`：Worker 调用 `task_report(state="needs_user")` 提出需要人工决策、补充信息或授权的具体问题后进入该状态。`waiting` **不占用并发槽位**，对方回复后在同一轮次内恢复执行。连续 **5 天**无响应（`OV_SUPERAGENT_TASK_DORMANT_DAYS=5`）后自动转为 `dormant`（休眠），保留目录与可恢复性，但移出活跃工作集（即每条消息到来时优先比对的近期任务池），避免持续占据提示位。
- **终态（Ended）**：
  - `done`：任务交付完成。
  - `blocked`：存在当前无人能立即解除的外部前置条件或权限缺失。早期版本将 `blocked` 归为活跃态，导致部分长期卡死的任务（如代码已改完但无权限更新目标描述）持续占用工作集和目录长达十余天；改为终态后，待前置条件满足并有新消息到来时再重开新轮次。
  - `dropped`：无需处理（无法复现、已解决，或本轮所有输入均被退回）。
  - `failed`：执行失败。
  - `stopped`：由请求人或主人显式停止，**永久拒绝追加路由**；后续若需基于其产物继续，必须新建任务并通过 `follows` 引用。

### Task Rounds：什么时候续跑旧任务，什么时候开新任务 {#task-rounds}

任务归属边界过松或过严都会带来明显问题。在一周真实流量回放（221 个任务、398 条后续消息）中，倾向将同话题消息全部并入旧任务时，398 条追问里有 307 条重开了已结束任务，其中约 1/5 实际是独立的新需求；而彻底禁止已结束任务接收输入时，同一个 PR 的 12 轮评审与修改会分裂出 10 个串联任务和 17 次重复仓库克隆。

当前设计以**是否推进同一份交付物**作为唯一分界：

- **同一交付物的迭代**：如继续修改同一个 PR 的 review 意见、修复该 PR 的 CI 失败、按刚定位的根因直接提交修复，Router 调用 `task_route(role="owner")` 在原任务下开启 **Round N+1**，直接复用同一个任务目录与原生会话（前提是会话文件存在且不超过 4 MB）。
- **新的独立交付物**：如同话题中提出了另一个无关的 bug，或调研完成后另起一篇独立文档，Router 调用 `task_create` 创建新任务；若依赖前序任务产出，则指定 `follows=tN`，新任务的简报会自动附带父任务结论、产物路径与目录，并在同 Runtime 下 fork 其会话。
- **误路由回滚**：若 Router 误将一条无关消息重开了旧任务的第 2 轮，Worker 调用 `task_handback` 退回本轮全部输入后，Core 会将任务状态回滚到上一轮真实终态，同时把退回的消息重新投入 Router 收件箱另行决策。

### 槽位调度、跨 Runtime 交接与投递事务 {#slots-and-handover}

默认配置提供 **3 个常规并发槽**（`OV_SUPERAGENT_WORKER_SLOTS=3`）和 **1 个预留槽**（`OV_SUPERAGENT_WORKER_RESERVED_SLOTS=1`），预留槽专供已有任务的追问和新轮次使用，避免正在迭代修改的任务被其他群突发的新需求阻塞。

当 Worker 遇到模型配额耗尽（如 Claude Code 5 小时限流、Codex 用量上限、HTTP 402）或临时故障连续重试两次仍失败时，Core 将该 Runtime 冷却 **30 分钟**，写入交接记录（`task_handovers`），保留原 `tasks/tN` 工作目录，从旧会话末尾提取最多 **8 条关键消息**（上限 6,000 字符，不含大段工具输出），交由备用 Runtime 继续执行，并提示新 Worker 先核对目录现状与已完成的外部动作。

在数据一致性上，Worker 对输入的领取记录（`task_input_claims`）仅在该轮次成功完成后确认（ack），进程异常中断会自动释放以便重放；任务进入终态与写入 `task_report_deliveries` 在同一个 SQLite 事务内原子提交，报告投递回执需待 Router 实际携带 `task_ids` 发出回复或记录沉默后才结算，避免进程崩溃导致已完成的报告丢失。

## 候选任务召回与打分：`[daemon tasks]` {#recall-and-scoring}

由于 SuperAgent 不做话题级别的程序直通，Core 需要在每条可能相关的消息进入 Router 前，给出紧凑、低延迟的候选任务提示：

```text
[daemon tasks] near this input: t42 [done 2h ago, 2 rounds] "修复 Python 3.13 import 报错" last asked: "CI 挂了看下" (replies to its message, same thread)
```

召回与打分位于 `packages/daemon/src/tasks.mjs` 的 `candidatesFor()`，分为索引召回与加权排序两步。

### 怎么从十万级历史任务里快速筛出候选 {#candidate-pool}

早期按任务状态扫描工作集在 10 万条历史任务规模下耗时会上升到 89 ms。重构后候选池拆为两部分，全部命中 SQLite 索引：

- **常规工作集（`workingSet()`）**：全部非休眠的活跃任务（`queued`、`running` 及 5 天内的 `waiting`）加上按 `ended_at_ms` 倒序取最近结束的 **32 个**任务。
- **靠回复关系和话题捞回更早的旧任务**：即便任务已结束数周、不在最近 32 个之内，只要新消息直接回复了该任务相关的输入或出站消息（查 `task_inputs` 与 `outbox` 索引），或出现在同一话题最近 **10 个**任务中，仍会被召回进候选池。

实测在 10 万条历史任务下，单次候选召回与打分耗时稳定在约 **1.5 ms**。

### 四项打分权重 {#scoring-weights}

非主人消息先按同群或回复命中做权限过滤（仅主人允许跨群召回），随后按四项信号累加打分：

| 匹配信号 | 权重 | 判定规则 |
| --- | --- | --- |
| `replies to its message` | **+5** | 回复了该任务的路由输入，或回复了 Router 为该任务发出的回执或结果消息；在话题中回复根消息时，仅当根消息由 Agent 发出才计分，避免成员互回误命中 |
| `same thread` | **+4** | 与该任务任意一轮的 `(chat_id, thread_id)` 相同 |
| `waiting for this person` | **+4** | 任务处于 `waiting`，且等待对象正是当前发言者并处于同一 scope |
| `similar words` | **+1** | 将消息正文与任务 `title + summary` 切分为重叠双字组（character bigrams，兼容中英文）计算余弦相似度，阈值 `> 0.25`。**约束**：非主人场景下不可单独触发召回，仅在已命中上述精确信号时用于加分排序；仅主人跨群追问时允许单独凭字面相似提示 |

候选结果按总分降序、再按 `updated_at_ms` 降序截取前 **3 个**。由于任务最初创建时的 `title` 在多轮推进后往往不再准确反映当前工作，提示行会额外摘出当前轮（`now on:`）或最后一轮（`last asked:`）请求的前 40 个字符，辅助 Router 快速判断应当 `task_route` 还是 `task_create`。

## 三级目录回收与未保存 Git 检查 {#directory-management}

每个后台任务对应独立的 `<workspace>/tasks/tN/` 目录，执行过程中常会克隆代码仓、安装 `node_modules` 或 Python 虚拟环境并产生构建产物。长期运行既要控制磁盘总量，又要避免误删包含本地未推送提交的工作目录。

`task-dirs.mjs` 与 `tasks.mjs` 在守护进程启动 1 分钟后首次巡检，此后每小时执行一次三阶段清理：

1. **阶段 1 · 结束满 3 天（`OV_SUPERAGENT_TASK_DIR_PRUNE_DAYS=3`）：清理可重建依赖。** 删除 `node_modules`、含 `pyvenv.cfg` 的 Python 虚拟环境、`__pycache__`、`.pytest_cache`、`.mypy_cache`、`.ruff_cache`、`.tox`、`.nox`、`.gradle`、`.next`、`.nuxt`、`.turbo`、`.parcel-cache`，以及与 `Cargo.toml` 或 `pom.xml` 同级的 `target`。源码、`.git` 与产出文件保留；若该任务之后重开，简报会提示依赖目录已清理，按需重新安装。
2. **阶段 2 · 结束满 14 天（`OV_SUPERAGENT_TASK_DIR_REMOVE_DAYS=14`）：整目录与会话回收（检查未提交或未推送的 Git 改动）。** SQLite 中的任务记录永久保留，但工作目录与私有会话文件在通过只读 Git 检查后删除。检查仅针对到期候选目录执行两条命令：`git status --porcelain`（检查未提交或未跟踪文件）和 `git log --all --not --remotes --format=%H -1`（检查分支、tag、detached HEAD 或 stash 上是否存在远端没有的本地提交）。调用时强制传入 `GIT_CEILING_DIRECTORIES`（防止向上穿透父仓库）、`GIT_OPTIONAL_LOCKS=0`（不争抢 git 锁）与 `-c core.fsmonitor=false`（不触发外部钩子）。若检出未保存工作，或 `git` 执行异常、超时无法确认，一律保守视作有未保存工作，仅清理依赖目录，不因到期整目录删除。
3. **阶段 3 · 总占用超过 20 GB（`OV_SUPERAGENT_TASK_DIR_BUDGET_GB=20`）：按结束时间由旧到新分级腾挪。** 先清理所有空闲目录的依赖；仍超预算时，按由旧到新删除无未保存工作的目录；仍超预算时，最后才删除含未保存工作的最旧目录，并记录 `task_dir_removed_unsaved` 告警。

为防止并发重开任务踩进半删除目录，目录回收做了两项文件系统保护：

- **同步移入 `.trash`，异步递归删除**：扫描大小是异步 IO，但最终选定目标并调用 `fs.renameSync` 将目录整体移入同分区 `.trash` 的过程是同步原子的，中间没有任何 `await`。同毫秒重开该任务的 Worker 要么看到完整目录，要么看到已标记移走的干净状态；实际递归删除（`emptyTrash`）随后在后台异步完成。
- **跳过活跃目录与防软链接越界**：活跃任务占用的目录、正被活跃任务作为 `follows` 父目录引用的目录以及进程尚未退出的 `stopped` 任务目录一律跳过；所有删除路径先经 `lstat` 与 `realpath` 校验确实位于 `<workspace>/tasks/tN` 之内，不跟随软链接越界删除。

下一篇介绍如何通过前置门控过滤群聊中无需唤醒主模型的消息：[群聊消息门控](./12-message-gating.md)。
