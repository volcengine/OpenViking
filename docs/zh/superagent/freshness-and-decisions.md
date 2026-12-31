---
description: 解析 OpenViking SuperAgent 的群聊一致性机制：Freshness Fence 双次校验、decision_id 与 covers 逐条决策账本、显式沉默与熔断守卫。
---

# Freshness Fence 与逐条决策

并发群聊有两个典型故障：模型推理耗时期间群里已有新回答导致**发出去的话已经过时**，以及短时间多人连发导致**漏答前面消息**。SuperAgent 在 Core 唯一出口（ActionService）通过 **Freshness Fence** 与 **逐条决策账本（`decisions` + `covers`）** 用代码强制约束，不依赖提示词自觉。

## Freshness Fence：发送前的新鲜度校验 {#freshness-fence}

![Freshness Fence 校验时序](/superagent/05-freshness-fence.zh.svg)

推理期间同一会话若有新消息入账（如 `seq=102` 晚于模型所见 `decision_id=evt_A`），发件调用会被拦截并立刻把错过的原话反馈给模型重新决策（改口、点赞或 `stay_silent`）。

### 发送前怎么校验新鲜度 {#fence-internals}

`packages/daemon/src/actions/service.mjs` 的 `assertFresh()` 遵循五条规则：
- **本地单调 `seq` 比较**：仅看 SQLite `connector_events` 自增序号，不依赖平台时间戳，免疫时钟漂移。
- **按 `scope_key` 隔离**：群主时间线、群话题、邮件线程与定时器各自独立，互不拦截。
- **只计已路由输入**：表情回应、编辑事件和 `listen='held'` 旁听行不触发拦截。
- **双次校验无异步空窗**：工具入口先检一次省去无效准备；写入 `outbox` 占位前紧挨着二次校验，中间无 `await`。
- **拦截即馈新消息**：抛 `stale_decision` 时立刻推入 `inbox_pending` 待处理行或附带最多 5 条错过原话。

### 为什么不直接查询 IM 服务端最新消息 {#why-not-poll-im}

IM 列表含系统进群通知、门控过滤行及长连接丢失事件，它们在 Core 无合法 `event=`；若以此拦截，模型永无更新的 `decision_id` 会导致永久卡死。Core 因此只以本地已路由事件为基准（受限于 IM 无条件 CAS 接口及 2–4 秒长连接延迟，存在极短有界窗口）。

## 逐条决策账本：`decisions`、`covers` 与轮末提醒 {#per-message-decisions}

SuperAgent 将**新鲜度围栏**与**结算清单**彻底解耦，防止多人连发时用最新 `decision_id` 误把前面未答消息标为已处理。

![逐条决策账本](/superagent/06-decision-covers.zh.svg)

### 四个字段的职责划分 {#four-fields}

| 字段 | 类型 | 职责 |
| --- | --- | --- |
| `decision_id` | `event=` | **新鲜度围栏**：必须为当前 scope 已见最新输入，有更新已路由输入即拦截 |
| `covers` | `event=` 列表 | **结算清单**：显式列出本次处理的输入（跨 scope、晚于 `decision_id` 或空列表均拒绝） |
| `response_to_id` | `event=` | **主要答复对象**：省略 `covers` 时默认仅结算该项，而非误结 `decision_id` |
| `message_id` | 平台消息 ID | **IM 渲染位置**：仅决定引用/回复哪条消息，不参与记账 |

轮末 `DecisionPolicy` 核对本轮消费过的每条聊天消息：发现未结算项则复用**原 `seq` 和 `event=`** 带 `undecided=1` 重送提醒（不推移围栏，最多 2 次，仍未表态记 `missing`；曾被围栏拦截项 60 秒后另触发一次提醒）。

### 显式沉默与状态升级规则 {#stay-silent}

- **`stay_silent` 不受围栏拦截**：高活跃群中对旧消息记沉默仍成功，并附推新消息供继续决策。
- **状态只升不降（`missing < silent < delivered`）**：派发 Worker 时先记 `silent`，结果发出自动升 `delivered`；已投递不被覆盖。
- **先记账后发件**：`outbox` 占位后即写 `decisions`；发件中途崩溃时 `outbox` 为 `UNCERTAIN`、`decisions` 已记 `delivered`，避免重启重发。线上连续 **7,315** 条决策实测 `missing = 0`（1,472 `delivered`、5,843 `silent`）。

## 其他配套机制 {#companion-mechanisms}

### 400ms 合批与判断对话对象 {#burst-and-context}

群聊首条消息等待 400ms 合批紧随补充（私聊不等待），并在消息后附带 5–20 行 `[daemon context]`（含自身回复与 `held` 行），用于判断是直呼、他人对话还是开放提问（介入他人对话的唯一例外是已核实的事实纠错）。

### `interim` 与临时 `OnIt` 表情 {#interim-and-onit}

阶段进度（`interim=true`）与临时工作表情（`temporary=true`）均不写入终态；最终投递或 `stay_silent` 后 Core 自动移除临时表情。

### 主人专属工具的校验方式 {#owner-fence}

`create_timer`、`list_timers`、`cancel_timer`、`openviking_write` 与 `openviking_forget` 仅主人可触发：若主人发言后有人插话，将最新消息填 `decision_id`（过围栏）、主人未结算输入填 `response_to_id`（过身份校验），且须**先调工具再发回复**（发回复结算后工具会报 `inactive_decision`）。

### Bot 互答熔断与 Loop Breaker {#fuses}

- **Bot 互答熔断**：自上次真人发言后连续回复其他 bot 达 20 次（`OV_SUPERAGENT_BOT_REPLY_FUSE`）即熔断并私聊主人。
- **Loop Breaker**：同一输入连续 3 次无效重复调用时中止本轮并重放一次，再次触发则报错停止。
