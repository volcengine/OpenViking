---
description: 总览 OpenViking SuperAgent 的整体架构与三层状态划分，并逐项对照 DeepSeek Super-agent 原型的实现取舍。
---

# 与 DeepSeek Super-agent 原型的对比

OpenViking SuperAgent（`ovsa`）采用与 [`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype)（[设计探索文章](https://mp.weixin.qq.com/s/zoS7GlReWPhfCjENGxXCdg)）相同的 **Router / Worker** 双层事件驱动模型，并针对多平台工作群、本机多 Runtime 与长期记忆做了工程重构。

![OpenViking SuperAgent 系统架构](/superagent/01-overall-architecture.zh.svg)

## 系统整体架构 {#architecture-overview}

单条群聊消息的完整执行路径：

1. **Connector 接入**：各渠道作为独立子进程运行，经 NDJSON 标准化上报 Core；Core 在同一 SQLite 事务内去重、分配单调递增序号 `seq` 并写入 `connector_events` 与 `cognition_journal`。
2. **门控与同步**：`listen` 门控决定是否唤醒主模型；未唤醒消息标为 `held`（零 token 旁听），但仍异步同步进 OpenViking。
3. **收件箱排队与上下文附着**：Router 忙碌时新输入进 `inbox_pending`（3 秒后推送计数提示）；送入 Router 前附加 `[daemon preferences]`、`[daemon tasks]` 与 `[daemon context]`。
4. **Router 派发与 Worker 执行**：耗时任务经 `task_create` 派给独立目录 `<workspace>/tasks/tN` 的后台 Worker；Worker 无外发权限，完成后通过 `task_report` 回传摘要与产物路径。
5. **唯一出口核验**：Router 调用 `reply_message` 携带 `decision_id`、`covers` 与 `task_ids`，经 ActionService 执行权限校验、双次 Freshness Fence 与 `outbox` 占位防重发后交 Connector 投递。

## 三层状态存储划分 {#state-separation}

| 存储层 | 存放内容 | 定位与恢复 |
| --- | --- | --- |
| **本地 SQLite** | 入站 `seq`、决策账本、`outbox`、任务与目录状态、`cognition_journal` | 记录“本地发生了什么”，保证幂等、新鲜度校验与重启恢复 |
| **OpenViking** | 对话原文与归档、实体/事件记忆、按人哈希偏好、`SOUL.md`、邮件与纪要 | 负责“长期记住了什么”，跨群、跨平台与切换 Runtime 共享 |
| **Runtime 原生会话** | Claude Code / Codex 等 CLI 自身会话文件 | 仅作热缓存；切换 Runtime、策略变更或异常中断时直接丢弃重建 |

## 与 DeepSeek 原型的逐项对照 {#comparison}

![架构对照：DeepSeek Super-agent 原型与 OpenViking SuperAgent](/superagent/02-deepseek-topology.zh.svg)

| 机制 | DeepSeek 原型 | OpenViking SuperAgent 实现 | 核心取舍 |
| --- | --- | --- | --- |
| **Router / Worker** | Router 分派，单 Ticket 独立 Worker 与 Report 回传 | 完整实现，新增 **Task Rounds**、**3+1 槽位**、单任务指定模型与额度耗尽跨 Runtime 交接 | 同一交付物复用会话与仓库，避免重复克隆与缓存失效（[调度架构](./router-and-workers.md)） |
| **部署与 Runtime** | 云端 ReAct + 端侧 daemon；原型绑定 DSH | **本机 BYOM**：Core 跑在本地，统一驱动 Claude Code / Codex / TRAE / Pi / DSH / Antigravity / Qoder | 代码、内网工具与凭据不出本机，不绑定单一模型或 CLI |
| **长期记忆** | Inline & Spill 链式召回 | **OpenViking 托管**：不做中间摘要，24k 滚动提交、48k 原文加载，按发送者哈希隔离偏好 | 避免多轮摘要丢数字与出处，切换 Runtime 保留完整原文（[记忆连续性](./memory-continuity.md)） |
| **两级过滤** | 规则 Gate + 模型 Eval | Core 统一三档热加载门控（`mention`/`smart`/`all`）+ 安静窗口 `ReleaseGate` + 五题判官（F1 = 93） | 保留全量入库的同时过滤 88% 无效唤醒（[群聊门控](./message-gating.md)） |
| **Thread 直通** | 订阅话题绕过 Router 直投 Worker | **暂不直通**：经 `[daemon tasks]` 索引打分提示后由 Router 按交付物归属，误路由用 `task_handback` 退回 | 221 任务回放显示按话题硬直通约 1/5 新需求会误并旧任务 |
| **Inline & Spill** | 先给摘要与 ID，按需展开全文 | 邮件先推 500 字预览（按需 `read_email`），记忆/纪要先查摘要，收件箱先推计数 | 暂未提供按单条消息 ID 读正文的独立工具 |
| **投机执行** | 独立规则准入表 + 观察模式 | `smart`/`all` 档下支持无 `@` 静默派发 Worker，无结论则 `dropped`/`stay_silent` | 触发边界目前由 `SOUL.md` 约束，未单独做静态准入表 |
| **Watchdog** | 独立语义监控会话巡检 Worker | 确定性守卫：3 次无效调用 Loop Breaker、额度耗尽冷却 30 分钟换引擎、Shell 硬超时 | 零额外 token 消耗且行为确定 |
| **出口一致性** | SQLite Effects 队列 | ActionService 代码强制双次 Freshness Fence、`decisions` + `covers`、`outbox` 占位与 20 轮互答熔断 | 高并发群聊下由代码而非提示词兜底（[Freshness Fence](./freshness-and-decisions.md)） |

## 架构中的重点工程取舍 {#key-tradeoffs}

- **约束下沉到代码**：新鲜度校验、逐条决策结算、防重发占位和 owner 权限校验全部在 ActionService 执行，不依赖模型自觉遵守提示词。
- **推理共享与披露隔离**：全局会话共享记忆，但个人偏好按哈希目录隔离，私聊/邮件/纪要禁止流入群聊与外部群。
- **围绕前缀缓存设计**：五层固定 System Prompt（`SOUL.md` 置末），动态偏好、上下文与任务目录全部尾置，保持高缓存命中率（[Prompt 与缓存](./prompts-and-cache.md)）。

## 后续专题 {#next-articles}

- [记忆与上下文连续性](./memory-continuity.md) · [Freshness Fence 与逐条决策](./freshness-and-decisions.md) · [Router 与 Worker 调度架构](./router-and-workers.md) · [群聊消息门控](./message-gating.md) · [Prompt 分层与前缀缓存](./prompts-and-cache.md)
