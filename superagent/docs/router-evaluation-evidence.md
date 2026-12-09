# Router 评测证据与用例切分

以一条触发输入为锚点，使用实例、`connector_events.seq`、决策切点和可选的 `(task_id, round)` 标识一个评审用例。任务入口从该轮 `origin_seq` 找到触发输入。群话题限定同一会话、话题和根消息，普通群聊按同一会话及时间浏览。

| 想判断的问题 | 证据来源 | 需要注意 |
| --- | --- | --- |
| Listener 是否应该交给 Router | SQLite `connector_events` 的过滤原因、监听状态、@、父消息和话题标识，配合 `activities` 的 held、ignored、delivered 事件 | Listener 暂留和 Router 主动静默是两个阶段。后续补进上下文的消息仍可能有用。 |
| Router 当时知道什么 | SQLite `activities` 的 `agent.turn_started`、`agent.steered`、决策前检索工具回包和 `memory.attached` | 以同一回合和事件顺序归属。`cognition_journal` 与 IM 原文可校对出处。完整运行时上下文还需要会话、压缩内容和配置。 |
| Router 决定做什么 | `activities` 的工具调用、结果和阶段事件，SQLite `decisions` 的结算及覆盖关系 | 分开看回复、派任务和结算状态。任务路由后可能以 `silent` 结算。 |
| Worker 是否选对、接到了什么 | `tasks`、`task_rounds`、`task_inputs`，以及 Router 实际路由参数 | 区分新建、继续和重开。按任务轮隔离，给评审人工判定目标、任务范围及 owner/context 角色。 |
| 是否完成、如何转报和送达 | `task_reports`、`task_report_deliveries`、`outbox`，Pi/Codex 原生会话，必要时查 PM2 | 分开看生成报告、交给 Router 和实际外发。原生会话尾部可能跨轮，PM2 适于核对超时、重试和进程问题。 |
| 同群或话题讨论是否完整 | 从有权访问的 IM 会话或话题补取的根消息、分页、引用、附件以及能取得的编辑时间 | 看板按决策时间展示 Vika 入站和发件箱里已有的记录。评审需要完整讨论时，可回 IM 核对实例未留存的消息。 |
| 能否重新跑出可比结果 | 当时的运行时版本、模型与推理设置、Soul、Router/Worker 策略、监听配置、系统提示、压缩后上下文、检索返回与必要附件 | 核对版本和时间。评测涉及记忆来源时再补 OpenViking 会话归档、检索快照及可取得的 `memory_diff.json`。启用运行时附加 trace 适用于隔离的实验环境。 |

## 在看板评审

从侧栏进入 **会话回看**，按渠道、会话和话题查看实例留存的消息流。也可从 **Router 会话** 中某一轮的「查看 Router 决策证据」直接定位到该条输入。Bot 外发在右侧显示，关联输入可从回复进入审查。点击一条消息的「审查」可在消息流右侧打开审查详情。筛选可以收起，收起时仍可按决策类型定位，并保留当前阅读位置。用「定位决策类型」和上一条、下一条查找同类决策，消息流保留上下文。可以在已加载消息中筛选「只看 Bot」「未标注」或「关联 Worker」。已知输入序号或任务 ID 时，可直接查找。先在 **决策前证据** 核对会话讨论和 Router 实际读到的片段，再在 **动作与后续** 核对工具、Worker 接单、报告和送达。有 Worker 时，可切换接单与结算两个时刻。最后在 **人工评审** 记录期望动作、判断及依据。标注按来源、用例和时刻保存在当前浏览器，审阅包包含当前展示的上下文及分页位置。

本机和 SSH 远端均从所选实例的 Console API 获取数据。参见 [远端来源配置](usage-reference.md#remote-console-sources)。

读取历史输入时，控制台兼容 `msg=` 和 `message_id=` 两种标记，用于还原发送者及区分附带偏好、自动召回等输入片段。
