---
description: 解析 OpenViking SuperAgent 的群聊消息门控：全量先入库、三档热加载规则、ReleaseGate 安静窗口、五题概率判官（F1=93）与设计来源。
---

# 群聊消息门控

未加门控前，4 天实测的 **1,670 条**群消息中有 **88%** 在唤醒 42 万 token 上下文的主模型后最终选择 `stay_silent`。SuperAgent 将「入库记忆」「唤醒主模型（Listen Gate）」与「决定发言（Router + `SOUL.md`）」拆为三道独立环节：所有消息先持久入库 OpenViking，再由低成本门控拦截无效唤醒。

![消息门控全链路](/superagent/09-listen-gate-pipeline.zh.svg)

## 哪些消息过门控：先入库，再决定是否唤醒 {#scope-and-principle}

- 门控**仅作用于群聊消息**（`chat_type === 'group'` 且 `kind` 为 `message.*`）；私聊、文档评论、邮件、定时器与斜杠命令始终直通。
- 所有群消息在门控前已写入 SQLite 并排入 OpenViking 同步队列；被拦为 `listen='held'` 的消息零 token 旁听，但长期记忆完整保留，随时可检索。

## 三层门控流水线 {#three-layer-pipeline}

### 第一层：确定性规则分流（`listenVerdict`） {#layer-1-rules}

零 token 规则按优先级分三档（配置热加载自 `<dataDir>/listen.json`）：

| 优先级 | 触发信号 | 结果 |
| --- | --- | --- |
| **1. 直接唤醒** | `@bot`、回复/引用/卡片点击/表情、正文命中名称或 `names`（中英边界精确匹配）、`data.addressed === true` | `listen=NULL`，立即放行 |
| **2. 粘性与弱信号** | 30 分钟人粘性、8 小时话题粘性（明确 `@`/回复他人即失效）、`keywords`（10 分钟冷却）、`@` 主人 | `listen='pending'`，进安静窗口 |
| **3. 按群档位分流** | 无以上信号：`all` → `pending`；`smart` → `judge`；`mention` → **`held`** | 仅 `pending`/`judge` 进下一层 |

- `held` 行不唤醒模型、不需写 `decisions`、不触发 Freshness Fence；下次该群唤醒时自动把最多 20 条未处理行（含 `held`）拼入 `[daemon context]`。
- 同一群或话题连续交流时只补增量。运行时无法可靠上报压缩，或切换会话后在 30 分钟内返回时，历史不足 2 条会用旧消息补齐。首次参与、间隔达到 30 分钟、压缩成功、轮次失败或会话重置后，补齐下限为 5 条。每批只在首条输入附带历史，排除本批直接投递的消息。话题历史不足 5 条时可额外附上根消息。

### 第二层：等群聊安静后再批量放行（`ReleaseGate`） {#layer-2-release-gate}

活跃群成员常连续发短消息，立刻唤醒会反复触发 Freshness Fence 重算。`release-gate.mjs` 用单调时钟（`performance.now()`）计算批释放时刻：

```text
due = min(
  max(lastActivity + SETTLE_MS, grace ? lastRelease + TURN_GRACE_MS : -∞),
  firstWaiting + MAX_HOLD_MS
)
```

- `SETTLE_MS = 3s`：安静防抖，连发顺延 3 秒成批释放。
- `TURN_GRACE_MS = 20s`：释放后给正在推理的轮次留出冷却窗（发出回复或判官判不唤醒即提前解除）。
- `MAX_HOLD_MS = 45s`：持续刷屏时的最长等待上限；直呼信号不等待窗口，立即连同积压行一并放行。

### 第三层：用小模型判断是否唤醒（`smart` 档） {#layer-3-smart-judge}

安静窗口到期后，`listen-judge.mjs` 送入本批消息（最多 50 条）、前 10 条上下文、角色描述首段、活跃任务与单群 `focus`，并行评估 5 个是非题：

- `addressed`（直呼/延续对话）、`owner_signal`（实质主人信号）、`owned_domain`（职责/活跃任务/`focus`）、`open_call`（全群开放提问）、`other_recipient`（明确指向他人）。

```text
p = max(
  addressed,
  max(owner_signal, owned_domain, open_call) × (1 - other_recipient)
)
```

- 默认阈值 `0.5`；47 条真实群聊样本四轮评测下，System One（`doubao-seed-2-1-lite`）平均 **F1 = 93**（召回 95%–100%、精确 84%–96%），通用 chat 模型 F1 ≈ 83。
- **防注入与降级**：调用前剥离伪造 `[daemon ...]`/`<profile>` 标签；硬限 **10 秒超时、不重试**，失败安全回落 `held`（连续失败超 10 分钟私聊通知主人）。

### `listen.json` 热加载 {#hot-reload}

通过检查 `ino:size:mtimeMs` 自动热加载：启动期配置非法直接报错退出，运行期保留旧合法配置继续工作；调整档位/关键词/focus 不改 `policyHash`，不破坏主模型前缀缓存。

## 开源参考与演进取舍 {#inspirations}

- **全量入站收件箱**：参考 [Raft.build](https://github.com/botiverse/raft-source) 的常驻收件箱模型，并针对飞书/Slack/微信大群噪声补充三档门控与安静窗口。
- **统一收归 Core 裁决**：参考 DeepSeek 两级过滤（Gate + Eval），将原分散在各 Connector 的过滤收归 Core 的 `Listen` 与 `ReleaseGate`，确保跨渠道行为一致。
