---
description: "总览 OpenViking SuperAgent 的整体架构，逐项对照 DeepSeek Super-agent 原型，说明各模块的实现方式、设计取舍与后续专题入口。"
---

# 与 DeepSeek Super-agent 原型的对比

> **对应版本**：本文基于 OpenViking SuperAgent `v0.5.8-final-preview`（`superagent/`）的实现编写。

2026 年 10 月底，DeepSeek Harness 团队发布了[《Super-agent 设计探索：迈向更自主的 Agent 系统》](https://mp.weixin.qq.com/s/zoS7GlReWPhfCjENGxXCdg)以及配套研究原型 [`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype)。文章讨论了一个多会话协作的根本约束：人能同时盯住的活跃 Agent 会话通常只有 3 到 5 个；要让系统持续响应多方消息并同时推进多项耗时任务，需要将负责全局沟通的 Router 层与负责隔离执行的 Worker 层拆开，通过事件流驱动。

OpenViking SuperAgent（命令 `ovsa`）采用同样的 Router/Worker 双层模型，但在部署方式、记忆底座、群聊门控、发件校验以及缓存管理上结合实际团队群聊的运行经验做了不少调整。本文先给出整体架构与状态划分，再逐项对照 DeepSeek 原型说明我们的实现与取舍；具体细节分别在后面五篇文档展开。

![OpenViking SuperAgent 系统架构：左侧多渠道 Connector 子进程将消息标准化接入，中间 Core 守护进程负责入站账本、门控、收件箱、全局 Router 与 ActionService 唯一出口，底部 OpenViking 托管长期记忆，右侧后台 Worker 池并行执行任务](/superagent/01-overall-architecture.zh.svg)

## 系统整体架构 {#architecture-overview}

以研发群里的一条具体消息为例：小陈在群里 `@bot` 问“帮我看下这个 PR 能不能合”。这条消息在系统里按以下路径流转：

1. **Connector 接入**：每个渠道作为独立子进程运行，通过 NDJSON 协议把平台事件转成统一格式交给 Core。Core 在同一个 SQLite 事务内去重、分配全局单调递增的接收序号 `seq`，并写入 `connector_events` 与 `cognition_journal`。
2. **门控与异步归档**：`listen` 门控根据 `@` 信号判定立即唤醒。若是一条不满足唤醒条件的群聊消息，门控会将其标记为 `held`，不调用主模型，但消息仍然异步同步进 OpenViking。
3. **收件箱排队**：当 Router 正在执行当前轮次时，新输入写入 `inbox_pending`。首条等待输入到达约 3 秒后，Core 向 Router 推送不含正文的汇总提示，由 Router 在检查点通过 `message_check` 按顺序读取。
4. **附加实时上下文**：交给 Router 前，Core 自动附加三类信息：主人与发言人的偏好（`[daemon preferences]`）、与当前消息相关的候选任务（`[daemon tasks]`），以及该群自上次唤醒以来的最近上下文（`[daemon context]`）。
5. **Router 决策与派发**：检查 PR 需要切分支并运行测试，超出前台快速响应范围。Router 调用 `task_create` 创建任务 `t42`，发送简短回执后继续处理其他对话。
6. **Worker 隔离执行**：后台 Worker 在独立目录 `<workspace>/tasks/t42` 与独立 CLI 会话中执行。Worker 没有对外发消息的工具，完成后通过 `task_report` 将摘要、草稿和产物路径送回 Router 收件箱。
7. **唯一出口核验与投递**：Router 调用 `reply_message` 转达结果，传入 `decision_id`（该会话看到的最新事件）、`covers`（本次结算的请求）和 `task_ids`。ActionService 在出口依次执行权限校验、两次 Freshness Fence 校验，并在本地 `outbox`（发件箱）表占位防重发，再交回 Connector 发送。

## 三层状态存储划分 {#state-separation}

系统状态按职责拆分在三个位置，避免不同生命周期的数据相互耦合：

| 存储位置 | 保存内容 | 定位与恢复方式 |
| --- | --- | --- |
| **本地 SQLite** | 入站事件序号、消息决策账本、出站 `outbox`、任务与轮次记录、工作目录状态、`cognition_journal` | 负责“本地发生了什么”，保证投递幂等、新鲜度校验与重启恢复 |
| **OpenViking** | 对话原文与归档、抽取出的实体与事件、按人隔离的偏好目录、`SOUL.md`、邮件与会议纪要、定时器状态 | 负责“长期记住了什么”，跨群、跨平台与切换 Runtime 时共享 |
| **Runtime 原生会话** | 外部 CLI 自身的会话文件（如 Claude Code session 或 Codex thread） | 仅作为热工作缓存；切换 Runtime、修改策略或轮次异常中断时直接丢弃并从 OpenViking 重建 |

## 与 DeepSeek 原型的逐项对照 {#comparison}

DeepSeek 的文章和研究原型覆盖了双层调度、两级过滤、Thread 订阅直通、Inline & Spill 链式召回、投机执行、云端脑手分离和独立 Watchdog 等设计。对照 `v0.5.8-final-preview` 的代码，各项机制的实现与取舍如下：

![架构对照：左侧为 DeepSeek Super-agent 原型的云端脑手分离、DSH 绑定与订阅直通设计，右侧为 OpenViking SuperAgent 的本机 BYOM 多 Runtime、热加载三档门控、OpenViking 记忆底座与 Core 出口校验设计](/superagent/02-deepseek-topology.zh.svg)

| 机制 / 维度 | DeepSeek 原型设计 | OpenViking SuperAgent 实现 | 取舍原因 |
| --- | --- | --- | --- |
| **Router / Worker 双层架构** | Router 负责全局交互和分派，每个 Ticket 对应独立 Worker 会话与目录；Worker 通过结构化 Report 回传结果 | 完整实现，并增加 **Task Rounds（多轮推进）**、**3 常规槽 + 1 追问预留槽**、按任务指定 Runtime/Model 以及额度耗尽跨 Runtime 交接 | 围绕同一交付物（如同一个 PR 的多次修改）复用会话与目录，可避免重复克隆仓库和前缀缓存失效。见 [Router 与 Worker 调度架构](./11-router-and-workers.md) |
| **部署方式与多 Runtime 支持** | 文章设想云端 ReAct Loop 加端侧 daemon；开源原型实现为 DSH 插件，绑定 DSH 的会话与预设 | **本机 BYOM，不绑定单一 Runtime**：Core 守护进程运行在用户本机，通过统一驱动调用 Claude Code、Codex、TRAE CLI、Pi、DSH、Antigravity、Qoder 等外部 CLI | 代码库、内网工具和 CLI 登录态都在本机，Core 跑在本地可保证代码与凭证不离开机器，同时不绑定单一模型或 CLI 生态 |
| **长期记忆与上下文管理** | Inline & Spill 截断配合 Trigger/Thread/Ticket/Session ID 引用链式召回；文章明确指出跨周跨月的记忆层仍是扩展瓶颈 | 由 **OpenViking** 原生承担：全局 Router 会话不做中间层摘要，按 24k 滚动提交、48k 原文加载，按发送者哈希隔离偏好目录，邮件和会议纪要全文入库 | 多轮摘要叠加容易丢失精确数字和出处；将记忆存储、归档与检索交给独立的上下文数据库，切换 Runtime 或 `/new` 后能保留完整原文。见 [记忆与上下文连续性](./09-memory-continuity.md) |
| **两级过滤（Gate + Eval）** | 未订阅事件先经过规则 Gate，再交给模型 Eval 判断是否处理 | 统一在 Core 实现三档热加载门控（`mention` / `smart` / `all`），包含确定性规则、安静窗口批释放（`ReleaseGate`）和五题概率判官（实测 F1 = 93） | 群聊中大量消息无需唤醒主模型，但仍需入库 OpenViking；将唤醒与发言拆为两道关卡，可在保留完整记忆的同时降低无效唤醒。见 [群聊消息门控](./12-message-gating.md) |
| **Thread 订阅直通** | Ticket 与 Thread 多对多订阅，已订阅话题的新事件绕过 Router 由程序直投 Worker（原型实验减少约 30% Router 决策） | **暂不做程序直通**：同话题后续消息仍先进入 Router，由 Core 通过 `[daemon tasks]` 索引打分给出候选提示，Router 按交付物判断归属；运行中的 Worker 通过 hook 拉取追加输入，误路由可通过 `task_handback` 退回 | 真实群聊的同一话题中常混合原任务修改、新需求与成员闲聊。线上 221 个任务回放显示，按话题直接归并会让约 1/5 的新需求误入旧任务；保留一次轻量 Router 决策可显著降低误合并率。见 [Router 与 Worker 调度架构](./11-router-and-workers.md) |
| **Inline & Spill（链式召回）** | 大体量内容先提供摘要和 ID，需要时按 ID 展开全文 | 大部分已实现：邮件先推头部与前 500 字预览（按需 `read_email`），会议纪要与 OV 记忆先查摘要再读原文，Router 忙碌时先推 `[daemon inbox]` 计数提示再由 `message_check` 拉取 | 尚未提供按单条消息 ID 精确读取正文的独立工具（现有工具按会话或话题分页拉取） |
| **投机执行（Speculative Execution）** | 无人 `@` 时按规则准入表自动触发后台调查，得出结果后再决定是否回复，支持只记录不执行的观察模式 | 链路已具备：在 `smart` 或 `all` 档下无需 `@` 即可响应报错或问题并静默派发 Worker，若已有人解决或无法复现则 `dropped` / `stay_silent` | 未引入独立的静态准入规则表和观察模式，触发边界目前主要由 `SOUL.md` 约束 |
| **独立语义 Watchdog** | 由独立监控会话周期性检查 Worker 是否卡死或偏离目标 | 暂未实现独立语义巡检，以确定性机制覆盖常见故障：连续 3 次无效调用触发 Loop Breaker、额度耗尽冷却 30 分钟自动换 Runtime 交接、Shell 硬超时限制 | 确定性守卫无额外 token 消耗且行为可控；语义级巡检留待更长周期任务场景再补充 |
| **发件可靠性与群聊一致性** | 通过 SQLite Effects 队列管理派发、投递与重启恢复 | 在唯一出口 ActionService 由代码强制执行双次 Freshness Fence、逐条决策账本（`decisions` + `covers`）、`outbox` 占位防重发、20 轮 bot 互答熔断和 owner 权限校验 | 群聊并发度高，模型推理期间对话状态随时变化；新鲜度校验与逐条结算必须由 Core 代码强约束。见 [Freshness Fence 与逐条决策](./10-freshness-and-decisions.md) |

## 架构中的重点工程取舍 {#key-tradeoffs}

除对照原型所做的调整外，面向长期运行的团队群聊场景，设计中还重点处理了三类工程问题：

- **发件校验下沉到 Core 代码**：新鲜度校验、逐条决策提醒、防重发占位和 owner 专属权限校验全部在 ActionService 代码层执行，而不是仅靠提示词约定。模型负责判断语义，Core 代码守住不重复发送、不漏结算和不越权。
- **共享记忆与披露边界分离**：所有渠道汇入同一个全局会话和实例专属的 OpenViking 空间，以换取跨群跨平台连续性；同时通过发送者哈希目录隔离个人偏好，并在边界层禁止私聊、邮件和会议纪要流入群聊或外部群。
- **围绕前缀缓存组织 Prompt 与会话**：Router Prompt 拆为五层，将唯一可编辑的 `SOUL.md` 置于最末，偏好、上下文片段和工作目录路径放在消息尾部，并分离 Worker 策略与 `SOUL.md`，使常驻会话与跨目录任务分叉都能维持较高的前缀缓存命中率。见 [Prompt 分层与前缀缓存](./13-prompts-and-cache.md)。

## 后续专题 {#next-articles}

下面五篇文档按数据与控制流顺序分别拆解各层实现：

1. [记忆与上下文连续性](./09-memory-continuity.md)：全局 Router 会话、24k/48k 滚动归档、按人偏好隔离、邮件与会议入库及信息边界。
2. [Freshness Fence 与逐条决策](./10-freshness-and-decisions.md)：`decision_id` 双次校验、`covers` 与 `decisions` 账本、显式沉默及判断对话对象。
3. [Router 与 Worker 调度架构](./11-router-and-workers.md)：为什么不用原生 Subagent、Router 与 Worker 的工具权限划分、8 状态机、候选任务召回打分与三级目录回收。
4. [群聊消息门控](./12-message-gating.md)：`mention` / `smart` / `all` 规则分流、`ReleaseGate` 安静窗口批释放、小模型判官及开源参考。
5. [Prompt 分层与前缀缓存](./13-prompts-and-cache.md)：五层 Prompt 与 Worker 策略拆分、221 个任务回放定位缓存失效原因及修复方案。
