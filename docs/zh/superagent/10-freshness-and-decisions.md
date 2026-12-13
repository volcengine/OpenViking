---
description: "解析 OpenViking SuperAgent 的群聊一致性机制：Freshness Fence 双次校验、decision_id 与 covers 逐条决策账本、显式沉默、判断对话对象与防循环熔断。"
---

# Freshness Fence 与逐条决策

> **对应版本**：本文基于 OpenViking SuperAgent `v0.5.8-final-preview`（`superagent/`）的实现编写。

三五好友聊天，有人问“周六聚餐定在哪家店？”。你正要开口说“去西门那家烤肉吧”，就在这一瞬间，朋友 A 先说了一句：“刚问了，西门那家装修关门了，咱们改去南门火锅吧。”这时候你不会把“去西门烤肉”照原样说出口，而是先把话收回来，顺着新情况改口说“行，南门离我也近”，或者干脆点点头不说话。

这就是 **Freshness Fence（新鲜度围栏）** 要解决的问题。在异步并发的群聊中，模型推理、检索或查资料往往需要几秒到十几秒，期间群里很可能已经有同事给出了答案，或者提问者自己补充、取消了需求。如果系统在发送前不做状态核对，已经过时的回复就会直接发进群里。

除了防止发送过时回复，群聊还需要解决另一个并发问题：短时间内多人连续提问时，模型容易只回复最后一条而静默漏掉前面的消息。SuperAgent 在 Core 的消息出口上通过 **Freshness Fence** 和 **逐条决策账本（`decisions` + `covers`）**，由代码强制执行这两条规则，而不依赖提示词自觉遵守。

## Freshness Fence：发送前的新鲜度校验 {#freshness-fence}

以研发群中的一个具体流程为例：

1. `10:00:00` 小陈 `@bot` 问“0.6.0 的发布日期定了吗”，Core 入账分配 `seq=101`（`event=evt_A`）并送入 Router。
2. Router 开始检索记录，耗时约 12 秒。
3. `10:00:08` 小李在群里回复“定了，12 月 16 号”，Core 入账分配 `seq=102`（`event=evt_B`）。
4. `10:00:12` Router 带着 `decision_id=evt_A` 调用 `reply_message`，尝试发出基于旧记录草拟的回答。

ActionService 的校验过程如下：

![Freshness Fence 校验时序：小陈提问获得 seq=101，Router 思考期间小李答复获得 seq=102；Router 携带旧 decision_id 发起回复时被 assertFresh 拦截并反馈小李原话，重读后改用点赞回应并同时结算两条输入](/superagent/05-freshness-fence.zh.svg)

### 发送前怎么校验新鲜度 {#fence-internals}

校验逻辑位于 `packages/daemon/src/actions/service.mjs` 的 `assertFresh()` 中，依赖五项规则：

- **基于 Core 本地单调序号 `seq` 比较**：每条消息写入 `connector_events` 时获得本地自增整数 `seq`。比较谁更新只看本地 `seq`，不依赖平台时间戳，避免跨主机时钟漂移或断线补投造成的乱序误判。
- **按 `scope_key` 区分比较范围**：`scope_key` 用来标识一条独立对话的范围，群主时间线、群内各个话题（thread）以及邮件线程或定时器各自独立。其他群或其他话题的新消息不会拦截当前回复。
- **仅计入已路由给模型的输入**：表情回应（reaction）、消息编辑事件以及被门控保留为上下文的 `listen='held'` 行，均不触发新鲜度拦截。
- **双次校验且占位前不挂起**：`assertFresh()` 在工具入口先执行一次，提前拦截以避免无效的群成员花名册查询或附件上传；发送准备阶段可能包含异步等待（如解析 `@mention` 或上传图片），因此在向 SQLite 的 `outbox`（发件箱）表写入占位记录前紧挨着执行第二次 `assertFresh()`，两次动作之间没有任何异步让出，尽可能收窄竞态窗口。
- **拦截后即时反馈错过的输入**：抛出 `stale_decision` 时，若同一 `scope_key` 仍有新消息等待在收件箱（`inbox_pending`），Core 会立刻将它们送入当前轮次；否则在拒绝信息中引用错过的最新消息原文（最多 5 条）。模型重读后可放弃文字回复、改为点赞或 `stay_silent`，或基于最新的 `decision_id` 重新组织回答。

### 为什么不直接查询 IM 服务端最新消息 {#why-not-poll-im}

IM 长连接通常比平台服务端存在 2 到 4 秒延迟。早期版本曾尝试在发送前调用 IM 接口查询群内最新消息，但上线两天后撤回。原因是 IM 服务端列表包含系统进群通知、被确定性规则过滤掉的消息以及长连接丢失的事件，这些记录在 Core 中不会生成合法的 `event=`；若以它们拦截发件，模型永远无法获得更新的 `decision_id`，导致该会话的发件永久卡死。

因此 Core 坚持只以本地已入账且已路由的事件作为围栏基准。受限于 IM 平台不提供类似数据库 CAS 的条件发送接口，外加长连接 2 到 4 秒的传输延迟，极端并发下仍存在极短窗口，这是已知且有界的工程取舍。

## 逐条决策账本：`decisions`、`covers` 与轮末提醒 {#per-message-decisions}

在早期实现中，只要模型对群里最新一条消息做出决定，系统就默认该群更早的消息也已一并处理。这在多人连发或同一人连续追问的场景下会导致漏答。例如 400 毫秒内到达三条消息：

- `evt_A`（小陈）：“支不支持钉钉？”
- `evt_B`（小陈）：“Windows 能装吗？”
- `evt_C`（小李）：“recall 一直超时，附上日志。”

若 Router 先回答小陈的问题并传入最新围栏 `decision_id=evt_C`，旧规则会误将小李的 `evt_C` 一并标记为已处理，后续不再提醒。

SuperAgent 的做法是将**新鲜度围栏**与**决策结算清单**彻底分离：

![逐条决策账本：400ms 合批到达三条消息，Action 1 以 decision_id=evt_C 作为围栏并用 covers=[evt_A, evt_B] 仅结算前两条；轮末 DecisionPolicy 检出 evt_C 未结算并以原 seq 带 undecided=1 重送提醒；SQLite decisions 表按单调序记录终态](/superagent/06-decision-covers.zh.svg)

### 四个字段的职责划分 {#four-fields}

每条进入 Core 的消息都携带两个不同的标识：`event=` 是 Core 内部的入站事件 ID，`message_id=` 是 IM 平台的消息 ID（如飞书的 `om_...`）。发送与沉默工具中四个字段各管一事：

| 字段 | 取值类型 | 职责 |
| --- | --- | --- |
| `decision_id` | `event=` | **新鲜度围栏**：必须为当前 scope 已看到的最新输入；有更新的已路由输入则拦截 |
| `covers` | `event=` 列表 | **结算清单**：显式声明本次回复或沉默处理了哪些输入。列表中只要存在跨 scope、比 `decision_id` 更新或空列表，整次调用直接拒绝 |
| `response_to_id` | `event=` | **主要答复对象**：省略 `covers` 时默认结算该字段（或被回复/加表情的消息），而非误结最新的围栏行 `decision_id` |
| `message_id` | 平台消息 ID | **IM 渲染位置**：决定在聊天客户端中引用哪条消息或回复到哪个话题，不参与决策记账 |

回到上面的三条消息：

1. Router 合并回答小陈的两条简单问题，传入 `message_id=om_A`、`decision_id=evt_C`、`covers=[evt_A, evt_B]`。账本仅将 `evt_A` 和 `evt_B` 标记为 `delivered`，`evt_C` 保持未结算。
2. Router 调用 `task_create(trigger_ids=[evt_C])` 将日志排查派给后台 Worker。Core 先把 `evt_C` 记为 `silent`，待 Worker 汇报并由 Router 转发结果给小李时，状态升级为 `delivered`。
3. 若 Router 结束本轮时遗漏了 `evt_C`，`DecisionPolicy` 会在轮末核对本轮消费过的每条聊天消息，发现未结算项后以**原来的 `seq` 和 `event=`** 附加 `undecided=1` 重送提醒。复用原 `seq` 不会推移新鲜度围栏，也不会计作新输入。默认最多提醒 2 次，仍未表态则记为 `missing`；此前被新鲜度围栏拦截过的输入，在 60 秒后还会额外触发一次定时提醒（提醒计数存放在内存中，不持久化）。

### 显式沉默与状态升级规则 {#stay-silent}

在群聊里，每条进入模型的聊天消息都需要明确终态：投递、派发任务，或显式调用 `stay_silent`（可附带私有理由记入本机活动日志，不外发）。下面三条规则保证记账不会乱：

- **`stay_silent` 不受新鲜度围栏拦截**：即使同一会话或话题已有更新消息，对旧消息记录沉默仍会成功，并同时推送新消息供模型继续决策，避免因群聊持续刷屏而无法完成沉默记账。
- **状态只升不降（`missing < silent < delivered`）**：已经投递的消息不会被后续误调的 `stay_silent` 覆盖；派发任务时先记为 `silent`，最终结果发出时自动升级为 `delivered`。
- **先写记录再发消息，配合 `outbox` 防重发**：决策记录在 `outbox` 占位后、实际调用平台 API 前写入。若进程在 IM 已收下消息但尚未收到响应时崩溃，重启后 `outbox` 状态为 `UNCERTAIN`，`decisions` 已记为 `delivered`，轮末提醒不会诱导模型重复发送。

在一个长期运行的实例统计中，连续 7,315 条消息决策包含 1,472 条 `delivered`、5,843 条 `silent`（其中 143 条经由 `covers` 合并结算），`missing` 为 0。

## 其他配套机制 {#companion-mechanisms}

### 400ms 合批与判断对话对象 {#burst-and-context}

群聊中第一条消息到达后，Core 等待 400 毫秒将紧随其后的补充消息合并进入同一轮次（私聊立即进入，不等待）。

由于全局会话中多个群的消息交错排列，每条群消息后面会附加 `[daemon context]`，从 `cognition_journal` 读取同一群或同一话题自上次唤醒以来的最近 5 至 20 行（每行截断至 200 字，包含 Agent 自身回复以及被门控暂留的 `held` 行）。模型先据此判断对话对象：对它说的直接处理；明确 `@` 或回复他人、或延续与自身无关的对话时保持沉默；对全群的开放提问按 `SOUL.md` 决定。唯一允许主动介入他人对话的例外是事实纠错，即讨论前提或他人回答存在已核实的事实性错误。

### `interim` 与临时 `OnIt` 表情 {#interim-and-onit}

阶段性进度提示（`interim=true`）和工作指示表情（`react_to_message` 且 `temporary=true`）均不写入 `decisions` 终态，不会提前结算输入。临时 `OnIt` 表情由 Core 在最终投递或 `stay_silent` 完成后自动移除。

### 主人专属工具的校验方式 {#owner-fence}

`create_timer`、`list_timers`、`cancel_timer` 和 `openviking_write` 仅允许认证的主人触发。若主人在群里提出建定时器后紧跟着其他同事插了一句话，模型调用工具时将最新消息填入 `decision_id`（满足新鲜度围栏），将主人那条尚未结算的请求填入 `response_to_id`（满足 owner 身份与当前轮未结算校验）。由于回复会结算主人输入，顺序必须先执行工具再发送回复，否则后续调用会被 `inactive_decision` 拒绝。

### Bot 互答熔断与 Loop Breaker {#fuses}

为避免两个 bot 在群里连续互相回复，Core 统计同一会话自上次真人发言后连续回复其他 bot 的次数，达到 20 次（可通过 `OV_SUPERAGENT_BOT_REPLY_FUSE` 调整）即熔断并私聊通知主人，真人发言后计数清零。

若模型在同一输入上连续发起 3 次无效重复调用（如重复 `stay_silent`、重复发送相同文本或重复创建相同定时器），Loop Breaker 会中止当前轮次并将未结算输入重放一次；第二次再次触发则停止重放并返回错误提示。

下一篇介绍如何将耗时任务从前台 Router 剥离到后台并行执行：[Router 与 Worker 调度架构](./11-router-and-workers.md)。
