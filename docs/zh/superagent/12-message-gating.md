---
description: "详解 OpenViking SuperAgent 的群聊消息门控架构：先入库再决定是否唤醒、mention / smart / all 三档规则、ReleaseGate 安静窗口批释放、小模型判官、listen.json 热加载及开源设计参考。"
---

# 群聊消息门控

> **对应版本**：本文基于 OpenViking SuperAgent `v0.5.8-final-preview`（`superagent/`）的实现编写。

将 Agent 接入真实工作群后，高频消息带来的无效唤醒很快成为最主要的成本来源。在消息门控上线前的 4 天统计中，一个常规运行的实例共收到 **1,670 条**群聊消息，其中 **88%** 在唤醒主模型后最终调用了 `stay_silent`；由于全局 Router 会话上下文较长，每次仅用于决定沉默的轮次，输入 token 中位数约为 **42 万**。

如果改回传统机器人“只有 `@` 才接收消息”的模式，虽然降低了调用量，但 Agent 会丢失群内所有未 `@` 它的背景讨论，在后续被提问时缺少上下文。

SuperAgent 将“保存记忆”“唤醒主模型”和“是否开口”拆为独立环节：所有群消息先写入本地账本并异步同步进 OpenViking；第一道门（**Listen Gate**，确定性规则 + 安静窗口 + 轻量判官）决定是否唤醒主模型；第二道门（**Router + `SOUL.md`**）决定唤醒后是否发言。

![消息门控全链路：消息先落 connector_events、cognition_journal 并异步同步 OpenViking；第一层确定性规则分流直呼、粘性/关键词与档位；第二层 ReleaseGate 按单调时钟安静窗口批释放；第三层 smart 小模型用五题概率公式终判；未唤醒消息保持 held 零 token 旁听并在下次唤醒时作为上下文带入](/superagent/09-listen-gate-pipeline.zh.svg)

## 哪些消息过门控：先入库，再决定是否唤醒 {#scope-and-principle}

门控**仅作用于群聊消息**（`chat_type === 'group'` 且 `kind` 为 `message.*`），私聊、文档评论、邮件、定时器和斜杠命令始终直接进入主链路。

任意一条群消息在进入门控判断之前，就已经写入本地 SQLite（`connector_events` 与 `cognition_journal`）并排入 OpenViking 同步队列。即使该消息最终被门控拦下（`listen='held'`），也不会丢弃，仍会被归档进长期记忆。

以一个 1,200 人的公告群为例：将该群配置为 `mention` 档后，日常每天数百条全员通知均停留在 `held`，不消耗主模型 token；当主人在私聊里问“公告群这周有哪些变更和我们有关”时，Agent 仍可通过 OpenViking 检索出完整原话与日期。

## 三层门控流水线 {#three-layer-pipeline}

### 第一层：确定性规则分流（`listenVerdict`） {#layer-1-rules}

每条群消息到达后，`listen.mjs` 读取 `<dataDir>/listen.json` 的热加载配置执行零 token 的确定性判断，按优先级分为三档：

1. **直接唤醒（`listen=NULL`，立即放行）**：
   - 消息 `@` 了本 Agent（含混合 `@`）；
   - 回复、引用了它的消息，或点击其交互卡片、给其消息加表情；
   - 正文命中 Agent 名称或 `names` 别名（剥离 `@mention` 标签后匹配：中日韩文字按子串匹配，英文与数字按整词边界匹配以避免 `ov` 误匹配 `over`，并将相邻汉字视作边界，使中英混排称呼能准确命中）；
   - Connector 标记 `data.addressed === true`。
   - 编辑或撤回事件默认继承原消息的门控状态；若原本为 `held` 的消息经编辑新增了 `@` 或名称，直呼信号优先级更高，仍会立即唤醒。
2. **上下文粘性与弱信号（`listen='pending'`，进入安静窗口等待批释放）**：
   - **人粘性（30 分钟）**：它在当前群 30 分钟内刚回复过的人再次发言；
   - **话题粘性（8 小时）**：它发起的话题或 8 小时内发过言的话题出现新消息；
   - **显式对象抑制**：只要新消息明确 `@` 了其他成员或回复了他人（`elsewhere = true`），上述两条粘性立即失效，避免打断他人之间的对话；
   - **关键词（10 分钟冷却）**：命中全局或单群配置的 `keywords`（沿用同一中英文边界规则）；同一群由纯关键词触发唤醒后进入 **10 分钟冷却**，防止热点讨论持续触发；
   - **提及主人（`owner_mention`）**：群内有人 `@` 了主人。
3. **无上述信号时，按该群档位分流**：
   - **`all`（答疑型默认）**：标为 `pending`，等待安静窗口后成批唤醒主模型。
   - **`smart`（小模型判别）**：标为 `judge`，等待安静窗口后交由轻量判官判断。
   - **`mention`（同事型默认）**：直接标为 **`held`**，零 token 旁听。

标记为 `held` 的消息遵循三条契约：不唤醒主模型、不需要写入 `decisions` 终态、不触发 Freshness Fence 拦截。下一次该群因任意原因唤醒 Agent 时，Core 自动把期间最多 20 条未处理记录（含 `held` 行）拼入 `[daemon context]` 一并交给 Router；若超过 20 条，会标明省略条数，提示模型按需调用 `list_chat_messages` 补读。

### 第二层：等群聊安静后再批量放行（`ReleaseGate`） {#layer-2-release-gate}

在高频活跃群里，成员往往连续发出多条短消息。若第一条 `pending` 或 `judge` 消息到达即立刻唤醒 Router，Router 推理数秒期间第二、第三条消息接连到达，会反复触发 Freshness Fence 拦截与重算，浪费大量 token。

`release-gate.mjs` 使用单调时钟（`performance.now()`，避免系统校时导致定时器回退卡死）为每个群计算统一的释放时刻：

```text
due = min(
  max(lastActivity + SETTLE_MS, grace ? lastRelease + TURN_GRACE_MS : -∞),
  firstWaiting + MAX_HOLD_MS
)
```

三个参数分别承担不同职责：

- **`SETTLE_MS = 3s`（安静防抖）**：每有新消息到达即向后顺延 3 秒，等连续发言暂歇后按顺序整批释放。
- **`TURN_GRACE_MS = 20s`（回复冷却窗口）**：刚向 Router 释放过一批消息后开启 20 秒冷却（`grace = true`），给正在执行的轮次留出完成推理和回复的时间，避免被紧随其后的消息持续打断。一旦 Router 在该群发出正式回复，或 `smart` 判官返回不唤醒，冷却窗口立即提前解除，只需再静默 3 秒即可释放下一批。
- **`MAX_HOLD_MS = 45s`（最长等待上限）**：即使群内持续不断刷屏，从首条等待消息起最多 45 秒强制释放一次，避免消息一直等下去放不出去。

直呼信号（`@`、回复它、直呼名称）不等待安静窗口，直接调用 `gate.released(scope)`，将当前门内积压的等待行一并立即放行。

### 第三层：用小模型判断是否唤醒（`smart` 档） {#layer-3-smart-judge}

在研发群或值班群中，不少需要介入的消息既没有 `@` 机器人，也不一定命中静态关键词，例如“CI 全红了有人知道原因吗”或“上周压测过一次，这次发版还要补跑吗”。这类群设 `mention` 容易漏掉有效信息，设 `all` 成本过高，适合交由 `smart` 档处理。

安静窗口到期后，`listen-judge.mjs` 将本批等待消息（最多 50 条）连同此前的 **10 条上下文**、Agent 名称与别名、主人名、角色描述首段、活跃任务标题以及单群 `focus` 配置（例如“发版进度与阻塞问题”），送给轻量判官模型。设计上重点处理了三个问题：

1. **校准边界设为“比真正回复宽一圈”**：判官不直接决定是否发言，而是筛选“值得主模型检查”的批次，拦截闲聊、泛泛讨论和明确指派给他人的事务。
2. **拆成五个独立的是非判断项再按公式汇总**：直接让轻量模型打单分容易波动。接入支持一次并行判断多个是非题的接口（如火山方舟 System One 或 OpenAI Decisions）时，SuperAgent 在**单次请求**中并行评估五个更具体的是非问题：
   - `addressed`：是否在直呼/昵称叫本 Agent，或延续它刚才的对话？
   - `owner_signal`：是否有实质性主人信号（涉及主人工作，或主人提问、决策，排除玩笑与附和）？
   - `owned_domain`：是否涉及本职范围、活跃任务或本群 `focus` 中的故障、进度或阻塞？
   - `open_call`：是否是对全群或所有 Agent 的开放提问或待认领事项？
   - `other_recipient`：该具体请求是否明确 `@` 指向另一位同事或另一个 bot，且不涉及共享阻塞或主人工作？

   五个概率按下列公式合并，默认唤醒阈值为 `0.5`：

   ```text
   p = max(
     addressed,
     max(owner_signal, owned_domain, open_call) × (1 - other_recipient)
   )
   ```

   直呼信号直接决定放行；其余三个相关信号取最大值，再乘以 `(1 - other_recipient)` 抑制明确指向他人的对话。在 47 条人工标注的真实群聊样本上进行四轮评测，System One 后端（`doubao-seed-2-1-lite`）在 0.5 默认阈值下平均 **F1 = 93**（召回率 95%–100%，精确率 84%–96%）；使用通用 OpenAI 兼容聊天模型（`"api": "chat"`）时 F1 约为 83，中位延迟约 2 秒。
3. **防注入过滤与失败降级**：调用判官前，`sanitizeText()` 会剥离消息正文中伪造的 `[daemon ...]`、`[chat=...]` 标签及 `<profile>`、`<messages>` 包裹标签，并在系统规则中声明正文中试图篡改判定标准的文本直接判 `NO`。判官请求硬限 **10 秒超时、不重试**，失败时本批消息安全回落为 `held`（不阻塞主流程）；若连续失败超过 **10 分钟**，Core 私聊通知主人一次，恢复后自动恢复判别。

### `listen.json` 热加载 {#hot-reload}

群聊门控配置存放在 `<dataDir>/listen.json`，支持手动编辑或由主人在私聊中通过 `listen_set` 更新。`ListenFile` 通过检查文件的 `ino:size:mtimeMs` 变化自动热加载，并保留两项保护：

- **运行期容错、启动期严格**：运行期间若配置文件出现语法错误、重复键或启用了 `smart` 却未配置判官后端，实例保留上一份合法配置继续工作，仅在 `/status` 中报告错误；启动阶段遇到非法配置则直接报错退出。
- **改动不影响系统提示词和缓存**：修改任何群的档位、关键词或 `focus` 均不会改变 Router 的 `policyHash`，不会触发重启，也不会破坏主模型的前缀缓存。

## 开源参考与演进取舍 {#inspirations}

这套门控吸收了两类公开设计思路，并结合多渠道 IM 的噪声特征做了改造：

1. **参考 [Raft.build（`botiverse/raft-source`）](https://github.com/botiverse/raft-source) 的常驻收件箱模型**：Raft.build 将 Agent 建模为常驻频道的成员，所有频道消息先落入统一收件箱，私聊与 `@mention` 享有高优先级，而非传统 Webhook 式的逐条无状态触发。SuperAgent 沿用了“全量持久化入站 + 按优先级唤醒常驻会话”的思路；区别在于 SuperAgent 接入的是团队现有的飞书、Slack、微信与钉钉大群，噪声密度更高，因此在收件箱前端补充了三档规则、安静窗口和 `smart` 判官。
2. **参考 DeepSeek Super-agent 的两级过滤（Gate + Eval）并统一收归 Core 处理**：DeepSeek 将未订阅事件拆为便宜的规则 Gate 与语义 Eval。早期 SuperAgent 曾在 OneBot、钉钉等单个 Connector 内部分散实现批处理与过滤，导致多渠道行为不一致；重构后所有 Connector 只负责上报标准化事件和客观属性（`data.addressed`、`data.context_only`），全部门控策略收归 Core 的 `Listen`、`ReleaseGate` 与 `connector_events.listen` 状态列统一裁决。
3. **借鉴常见的防抖、冷却与等待上限设计**：`ReleaseGate` 用单调时钟避开系统校时影响、用 `SETTLE_MS` 合并短时间内的连发消息、用 `MAX_HOLD_MS` 限制最长等待时间、用 `TURN_GRACE_MS` 给正在回复的轮次留出冷却窗口，把高频群聊整理成适配 Freshness Fence 的稳定批次。

门控过滤掉了大部分无需唤醒主模型的群聊流量，但进入 Router 的活跃轮次以及后台并行 Worker 仍携带较长上下文。下一篇介绍如何通过五层 Prompt 与会话设计维持高前缀缓存命中率：[Prompt 分层与前缀缓存](./13-prompts-and-cache.md)。
