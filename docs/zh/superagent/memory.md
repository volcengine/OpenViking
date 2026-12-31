---
description: "介绍 OpenViking SuperAgent 的记忆体系：实例在 OpenViking 中的目录结构、按人隔离的偏好存储、统一记忆工具、跨会话与跨 Runtime 连续性、SOUL.md 角色设定及多实例隔离。"
---

# 记忆

SuperAgent 的所有长期记忆都存放在 OpenViking 中，由 Core 统一读写。启动外部 Runtime（Claude Code、Codex、Pi 等）时，Core 会关闭这些 CLI 自带的 OpenViking 插件：CLI 原生插件分不清群聊里每句话是谁说的，还会独立召回和写入，导致同一份对话被重复存储。

## 存了什么 {#what-is-stored}

每个 SuperAgent 实例在 OpenViking 中拥有独立的用户身份，所有数据都归档在该用户的 `viking://~/` 空间下：

![实例专属的 OpenViking 记忆目录结构与读写工具：左侧展示会话归档、自动提取记忆、按人隔离的偏好目录、邮件/会议/资料资源与 SOUL.md 的路径布局；右侧展示 Core 统一暴露给各 Runtime 的 5 组记忆工具，底部说明不可用降级与控制台监控](/superagent/18-openviking-memory-layout.zh.svg)

| 内容 | 来源与写入方式 | 存储位置 |
| --- | --- | --- |
| **对话记录** | 守护进程将所有私聊、群聊和文档评论同步进 OpenViking 会话，每条标明说话人（`from=`）；未唤醒主模型的群消息同样完整同步 | 实例的 OpenViking 会话 |
| **人物、实体、事件** | 由 OpenViking 后台从对话中自动提取，每个事件只保存一份 | 实例的 `memories/` |
| **个人偏好** | 当有人说明“以后怎么回复我”时，通过 `openviking_remember` 显式写入 | `memories/preferences/owner/`（主人）、`memories/preferences/<名字>~<id>/`（其他人） |
| **邮件** | 收到邮件时先完整入库，PDF、Word、Excel、PPT 等附件自动解析为可检索文本 | `viking://~/resources/emails/` |
| **会议纪要** | 开启飞书会议同步后自动收录你参加的会议的智能纪要与逐字稿 | `viking://~/resources/meetings/` |
| **定时器状态** | 定时器定义及每次触发的检查记录 | `viking://~/resources/superagent/<实例 ID>/timers-state.json` |
| **别人让保存的资料** | 群里或私聊有人发链接或文件要求“存一下”时导入 OpenViking | 默认 `viking://~/resources/inbox` |

邮件和会议纪要的详细用法见 [定时器、会议纪要与邮件](./timers-meetings-email.md)。

## 按人记偏好 {#preferences}

偏好按发送者的渠道身份哈希存放，不按显示名匹配。主人在所有渠道共用 `owner/` 目录；其他成员落在 `<名字>~<id>/` 目录中，其中 `id` 由渠道身份哈希生成，同名成员不会冲突，对方改昵称后依然能定位到原目录。

偏好归属由守护进程根据消息的真实发送者决定，模型只传入主题和偏好文本，不能指定目标目录。例如群里小王说“以后给我的回复都用英文”，该规则只对小王生效；主人在私聊里说“周报别超过五条”，会成为它在所有对话里的常驻规则。

消息送入模型前，Core 会自动附加主人的偏好和当前发言人的偏好（读取上限 3 秒，超时直接放行不阻塞回复）。他人的偏好仅用于回应本人，绝不会转述给第三个人。

OpenViking 后台自动提取记忆时不会写入偏好，也不会改写 Agent 的名字或角色。如果有人要求“以后对所有人都这么回”或“对某某换种态度”，它会先向主人确认。

## 它怎么用记忆 {#how-it-uses-memory}

遇到需要背景或历史结论的问题时，Agent 会先查 OpenViking：之前是否回答过、定过什么结论、还有哪些未收尾的事。无论底层用的是哪一个 Runtime，Core 都提供同一套记忆工具：

| 工具 | 用途 |
| --- | --- |
| `openviking_find`、`openviking_search` | 语义检索和关键词检索 |
| `openviking_read`、`openviking_list` | 读取原文或浏览 `viking://` 目录 |
| `openviking_add_resource` | 将链接或工作区文件导入 OpenViking 资料库 |
| `openviking_remember` | 保存、修改或删除当前说话人的偏好 |
| `read_openviking_session_context` | 分页读取更早归档的原始对话 |

如果希望每次对话都自动先做一次语义检索，可在 `config.json` 里把 `agents[].ovAutoRecall` 设为 `true`（默认 `false`）。自动检索只在高概率需要回复的入口执行（私聊、`@` 它的群消息、文档评论、邮件等），不拖慢常规群消息处理。

## 换会话、换 runtime、重启 {#session-continuity}

正常运行时，各 CLI 沿用自己的原生会话和压缩机制。一旦开启新会话（执行 `/new`、通过 `/runtime` 切换引擎，或原原生会话异常中断无法恢复），首条输入会自动带上 OpenViking 中最近的原始对话，更早的归档在需要时通过 `read_openviking_session_context` 按需读取。例如从 Codex 切到 Claude Code，新会话仍然知道刚才在讨论哪个 PR。

![记忆与上下文流转：多渠道入站进入全局 Router 会话与 cognition_journal，按 epoch 镜像到 OpenViking；待提交达到 24k token 触发 turn_budget 提交并保留 24k 活跃原文，切换 Runtime 或新建会话时一次读取 48k 原文](/superagent/03-memory-pipeline.zh.svg)

关于 24k 滚动提交、48k 原文读取预算以及多成员隔离的底层实现，见 [记忆与上下文连续性](./memory-continuity.md)。

## 角色设定：SOUL.md {#soul}

角色设定（Soul）是一份普通 Markdown 文件，默认存放在实例 OpenViking 用户的 `viking://~/SOUL.md`（也可通过 `agents[].soulUri` 指向其他 `viking://` 路径或本地文件），由两部分组成：

- **身份和职责**：它是谁、为谁工作、负责什么范围、在群里的参与积极度和说话风格。
- **默认行为**：如何确认收到请求、是否汇报阶段进度、最终结果如何呈现，以及私聊和群聊中的习惯。

内置两套模板：**同事型**（`colleague`，作为工作群里的协作同事）和**答疑型**（`qa`，回答产品问题并严守隐私与话题边界）。`ovsa setup` 新建实例时不问角色：OpenViking 里已有角色设定就沿用，没有就看飞书权限那一问：同意它用你的身份，写入同事型；不同意，写入答疑型；其他渠道写入同事型。版本升级不会改动已有的 `SOUL.md`。

调整角色时，可以直接在 OpenViking 中编辑，或在主人私聊里让它修改，随后重启实例或发送 `/new` 生效。关于主人或产品的事实知识应存进 OpenViking 记忆，不要堆在 `SOUL.md` 中。`SOUL.md` 可以收紧行为与披露范围，不能放宽系统安全边界（见 [信息边界](./groups-and-boundaries.md#information-boundary) 与 [Prompt 分层与前缀缓存](./prompts-and-cache.md)）。

> **注意**：早期版本的角色文件位于 `viking://~/memories/soul.md`。当根目录 `SOUL.md` 不存在或为空时系统仍会兼容读取该旧路径，此兼容最晚于 2027 年 3 月 31 日移除，请在此之前迁移到 `viking://~/SOUL.md`。

## 多个实例 {#multiple-instances}

每个实例都需要独立的 OpenViking 配置（`ovConfig`）。用 API Key 连接时，Key 属于哪个用户，实例就是哪个用户，所以你用同一个 Key 打开 OpenViking 就能看到它的记忆。两个实例用同一个 Key 会共用一份记忆，`ovsa setup` 会说明这一点，定时器仍然各是各的。它们也共用 `viking://~/SOUL.md`。想让某个实例有自己的角色设定，把它复制到另一个地址，例如 `viking://~/SOUL-<实例 ID>.md`，在 `~/.ov-superagent/config.json` 里把这个实例的 `soulUri` 改成它，再运行 `ovsa restart <实例 ID>`；也可以直接让 Agent 带你做。想让记忆分开，给它们不同用户的 Key；手里是管理员 Key 时，也可以在 `ovsa setup` 里给实例单独新建用户。没有开启鉴权或使用 Trusted 模式的服务，每个实例自动有自己的用户。

同一个实例和同一个 OpenViking 用户同一时间只应在一台机器上运行；迁移到新机器前请先停掉旧机器上的进程。

## OpenViking 不可用时 {#when-openviking-is-down}

OpenViking 临时不可达时不会中断聊天收发：新会话暂时不带历史照常启动，后台持续重试同步并在恢复后补齐；已经在运行的原生会话不会被中途强行插入历史。期间定时器操作会提示暂不可用，避免用空状态覆盖 OpenViking 中已有数据。如果启动阶段 OpenViking 明确拒绝配置或凭证（返回 4xx），守护进程会直接报错退出。

打开本地控制台（`http://127.0.0.1:3737`）的“记忆”页，可以直观看到对话已同步进度、收录的邮件和会议纪要列表、`SOUL.md` 读取来源，以及最近每条消息附带的偏好与检索结果。
