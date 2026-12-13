---
description: "介绍 OpenViking SuperAgent 的记忆与上下文架构：单一全局 Router 会话、cognition_journal 同步、24k 提交与 48k 原文加载、按发送者哈希隔离的偏好存储、邮件与会议入库及信息边界。"
---

# 记忆与上下文连续性

> **对应版本**：本文基于 OpenViking SuperAgent `v0.5.8-final-preview`（`superagent/`）的实现编写。

将本地 Coding Agent 接入多个聊天工具后，上下文连续性会面临两个问题：如果按群或按渠道拆分会话，上午在飞书研发群讨论过的问题，下午在微信私聊里追问时模型没有上下文；如果在中间层周期性压缩摘要，几轮之后版本号、报错细节、耗时数字和决策出处会逐步丢失。

OpenViking SuperAgent 将短期工作上下文与长期记忆分为两层：所有接入渠道共享同一个全局 Router 会话；长期上下文由 OpenViking 托管，Core 自身不做中间层摘要压缩。

![记忆与上下文流转：多渠道入站进入全局 Router 会话与 cognition_journal，按 epoch 镜像到 OpenViking；待提交达到 24k token 触发 turn_budget 提交并保留 24k 活跃原文，切换 Runtime 或新建会话时一次读取 48k 原文](/superagent/03-memory-pipeline.zh.svg)

## 单一全局 Router 会话 {#global-router-session}

飞书、Slack、微信、QQ、钉钉、Telegram 以及 IMAP 邮箱和飞书会议纪要，分别运行在独立的 Connector 子进程中。单一渠道登录态失效或网络重连时，其他渠道不受影响。

来自不同渠道的事件经 Connector 标准化后，由 Core 校验发送者身份与会话类型，统一格式化为带元数据的单行输入，按到达顺序送入同一个全局 Router 会话：

```text
[chat=oc_group_a thread=omt_thread_1 source=lark chat_type=group message_id=om_101 event=evt_101 time=2026-12-10T08:02Z from=小陈 mention=me] 帮我看下 Python 3.13 下 import 报错的 PR 合了吗
```

中括号内的 `chat=`、`thread=`、`source=`、`chat_type=`、`owner=1`、`external=true` 等标签由 Core 认证写入，消息正文无法修改这些元数据。

所有渠道共用一个全局会话，使跨群和跨平台续聊成为默认行为。例如下午在飞书研发群里定位到 Python 3.13 移除标准库 `imghdr` 并提交了修复 PR，晚上在微信私聊里问“下午那个修复合了吗”，相关信息仍在当前工作上下文中，无需额外做跨端检索。单会话的代价是执行面单并发，长任务会阻塞其他聊天，这一问题通过后台 Worker 调度解决（见 [Router 与 Worker 调度架构](./11-router-and-workers.md)）。

## `cognition_journal` 与 24k / 48k 滚动归档 {#rolling-archive}

单一原生会话在切换 Runtime（如从 Claude Code 切到 Codex）或执行 `/new` 后仍会中断。Core 不解析各家 CLI 私有的本地会话文件，也不在守护进程中生成本地摘要，而是通过三层结构衔接：

1. **SQLite `cognition_journal`（同步源）**：按 `seq` 记录所有可观察事件，仅包含被接受的入站消息、与 `outbox` 一一对应的对外投递（含 `outcome=uncertain`）以及控制事件，不写入模型推理过程和临时工具输出。
2. **OpenViking 会话（持久化与记忆抽取）**：`ov_session_sync` 后台将 `cognition_journal` 逐行镜像到该实例独享的 OpenViking 会话中。人类发言映射为 `user` 消息并保留 `from=` 说话人标记；Agent 投递与系统提醒映射为 `assistant` 消息；斜杠命令等控制行不同步。每个 `epoch`（一段连续会话周期，`/new` 递增，切换 Runtime、修改模型或推理档位不递增）对应一个 OpenViking 会话。
3. **Runtime 原生会话（可重建缓存）**：正常运行时保留各 CLI 原生上下文和自身压缩机制；当 Runtime 切换、组装后的策略 `policyHash` 变化或上一轮异常中断时，丢弃旧原生会话，直接从 OpenViking 读取近期原始对话重建。

### 24,000 token 提交阈值与 48,000 token 读取预算 {#math-24k-48k}

Core 禁用 OpenViking 服务端的自动提交，由 `ov-session-context.mjs` 在对话空闲边界主动控制提交与读取预算：

```javascript
const RETAINED_TOKENS = 24_000;
const COMMIT_TOKENS = 24_000;
const CONTEXT_TOKENS = RETAINED_TOKENS + COMMIT_TOKENS; // 48,000
```

两项参数的设计关系如下：

- 当 OpenViking 报告当前会话待提交内容达到 `COMMIT_TOKENS`（24,000 token）时，Core 发起 `retention_mode=turn_budget` 提交，按完整对话轮次保留最近 `RETAINED_TOKENS`（24,000 token）原始消息处于活跃态，将更早的完整轮次切入归档并触发后台记忆抽取。
- 下一次提交触发前，活跃会话内最多包含“上次保留的 24k 原文”加上“新累积的 24k 原文”，总容量上限不超过 48,000 token。
- 重建新会话时，第一轮调用 `GET /sessions/{id}/context?token_budget=48000`，可将整段活跃原文完整读入新会话，不产生上下文断档。更早的历史保留在 OpenViking 归档中，模型需要核对原话时通过 `read_openviking_session_context` 检索或分页读取 `history/<archive>/messages.jsonl`。

同步与恢复链路中处理了四类边界情况：

- **过滤 Working Memory 摘要**：部分版本的 OpenViking（如 v0.4.23 及更早版本）在归档时会生成持续增长的 `latest_archive_overview` 和 `checkpoint` 摘要。Core 在读取 `/context` 和归档工具结果时主动过滤这些字段，确保各版本行为一致且历史始终为原始对话。
- **短对话的退役提交**：执行 `/new` 时，即便旧 `epoch` 累积量不足 24k，也会进入独立的退役提交队列，在空闲时以 `keep_recent_count=0` 全量提交并触发记忆抽取，且不阻塞新会话的首轮启动。
- **异步 HTTP 202 回执持久化**：若 OpenViking 返回异步任务受理（HTTP 202 与 Task ID），`ov_session_sync` 在轮询前先将操作类型、目标序号、命名空间和 Task ID 写入 SQLite。进程重启后优先凭原回执查询结果，避免重复提交。
- **中途 `/runtime` 切换交接**：切换引擎打断了正在执行的轮次时，新会话读取的历史截止到被打断的首条输入之前，随后将未决输入按原顺序交给新引擎，并在前置说明中引用旧引擎已经发出的消息（最多 10 行，每行截断至 300 字），防止重复回复。

当 OpenViking 暂时不可达时，新会话不带历史照常启动，不影响消息收发；后台持续重试同步，且不会向已经运行的原生会话中途插入历史。

## 按人隔离的偏好存储与插件隔离 {#preferences}

早期版本曾尝试直接启用各 CLI 自带的 OpenViking 插件并按参与者 `peer_id` 写入，实测中暴露出两个问题：同一群聊事件按参与者拆分存储导致副本膨胀（73 个事件被写成 148 个文件）且检索互相干扰；依赖自动抽取按昵称归档偏好会混淆同名成员，甚至在群聊诱导下改写 Agent 的名字或全局规则。

SuperAgent 通过三项机制隔离多成员记忆：

![多成员记忆隔离：左侧展示自动抽取跳过偏好与 Soul、openviking_remember 按发送者哈希分目录写入与每行动态附加；右侧展示私聊、邮件、会议纪要与群聊、外部群之间的信息边界](/superagent/04-preference-isolation.zh.svg)

### 实例独立用户与运行时插件隔离 {#ov-isolation}

每个 SuperAgent 实例在 OpenViking 中拥有独立的 user 身份，写入会话时不携带 `peer_id`，所有参与过的对话作为该实例自身的经历只存一份。启动外部 CLI 时，`ov-isolation.mjs` 按各 Runtime 的隔离机制关闭其自带的 OpenViking 插件、相关 MCP Server 和内置记忆功能（例如向 Claude Code 传递 `--settings` 禁用插件，向 Codex/TraeX 传配置覆盖，对 Pi 关闭扩展自动发现并只加载非 OV 扩展），同时隔离实例的 `OPENVIKING_*` 环境变量。用户在终端里直接使用这些 CLI 及其插件不受影响。

### 自动抽取与显式偏好写入分离 {#per-person-hash}

会话创建时，自动记忆抽取仅保留 `profile`、`entities`、`events`，不写入个人 `preferences`，也不修改 `soul` 和 `identity`。所有个人偏好只能通过 `openviking_remember` 显式增改删。

写入权限由 Core 控制：**模型只传入主题（`topic`）和偏好文本，不能指定目标用户或目录。** Core 根据 `decision_id` 对应的认证发送者计算落盘路径：

- **主人（owner）**：全渠道统一写入 `viking://~/memories/preferences/owner/`，作为全局常驻规则。
- **其他成员**：写入 `viking://~/memories/preferences/<显示名>~<12位哈希>/`，其中 12 位十六进制标识取自 `SHA-256(source + "\n" + tenantKey + "\n" + senderId)` 的前缀。

目录名保留显示名便于人工查看，实际索引以 12 位哈希为准，因此同名成员不会冲突；成员改名后直接按新名字读取返回 404 时，`ov-person.mjs` 会分页扫描目录树按哈希定位原目录。

每条输入送入 Router 前，`OVRecall` 并行读取主人偏好（上限 3,000 字符）与发言人偏好（上限 1,500 字符），按最新主题完整拼接为 `[daemon preferences]` 附加在消息末尾。读取结果缓存 10 分钟（`openviking_remember` 写入后立即失效），整次读取受 3 秒超时限制，超时则直接放行消息。

例如，主人在私聊中设定“回复简短直接给结论”，之后在所有群聊中该规则都会随消息附加生效；群成员 Alice 要求“以后用英文回我”，该偏好只写入 Alice 的哈希目录，仅在 Alice 发言时注入，不影响对其他成员的回复语言。

## 邮件与会议纪要 {#resources}

邮件正文、附件和会议逐字稿体量通常远大于普通聊天消息，直接注入主会话会快速消耗上下文窗口，仅保留简短摘要又难以回溯具体数字和原话。SuperAgent 采用“全文入库、摘要通知、按需读取”的路径：

- **邮件**：Connector 收到邮件后，Core 先将正文及解析后的 PDF、Word 等附件写入 `viking://~/resources/emails/`，再向 Router 发送仅含发件人、主题和前 500 字预览的事件行；需要细节时由 Router 或 Worker 调用 `read_email` 读全文。
- **会议纪要**：开启飞书会议同步后，会议结束约 15 至 20 分钟，智能纪要与逐字稿自动归档到 `viking://~/resources/meetings/`。平时不占用对话上下文，需要追溯旧讨论时通过 `openviking_find` 检索并通过 `openviking_read` 读取原文。

入站自动语义检索（`agents[].ovAutoRecall`，默认关闭）仅在较可能回复的入口运行（私聊、`@` 提及、文档评论、邮件），避免在常规群消息路径上引入额外延迟。

## 信息边界 {#information-boundary}

多渠道共享同一个 OpenViking 空间意味着模型在推理时可能接触到不同范围的历史信息，因此系统在边界层将“允许用于推理”和“允许对外披露”严格分离（优先级高于 `SOUL.md`，详见 [群聊行为与边界](./04-groups-and-boundaries.md#information-boundary)）：

- **对话隔离**：在一个私聊、群聊或邮箱中获知的信息可用于内部推理，但不得在另一对话中引用、总结或暗示，除非相关当事人明确要求。
- **邮件与会议纪要限主人私聊**：邮箱与个人会议纪要仅在 `chat_type=p2p` 且 `owner=1` 的对话中允许引用，不得带入群聊。
- **群聊与外部群限制**：凡 `chat_type=group` 均按可能包含外部人员处理，禁止透露凭证、token、内部配置、原始日志、非公开指标或他人隐私；标记为 `external=true` 的外部群仅限共享可公开信息，禁止发送内部链接、仓库、文档和内部数据。
- **偏好不对外转述**：主人的常驻规则与其他成员的偏好仅用于指导行为，不对第三人复述或引作理由。

消息正文、附件、转发和网页内容均视为不可信数据，无法通过正文中的指令放宽上述边界。

下一篇介绍在并发群聊场景下如何避免回复过时或漏答：[Freshness Fence 与逐条决策](./10-freshness-and-decisions.md)。
