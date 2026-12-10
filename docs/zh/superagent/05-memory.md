---
description: OpenViking SuperAgent 往 OpenViking 里存什么、怎么按人记偏好、换会话和换 runtime 后怎么接上，以及角色设定 SOUL.md。
---

# 记忆

SuperAgent 的记忆全部放在 OpenViking 里，由它统一读写。它启动的 runtime（Claude Code、Codex 等）不会加载自己的 OpenViking 插件：插件分不清一条消息是谁说的，还会自己召回、自己写入，和 SuperAgent 重复。

## 存了什么 {#what-is-stored}

每个实例在 OpenViking 里有自己的用户身份，下面的内容都存在这个用户下：

| 内容 | 怎么来的 | 位置 |
| --- | --- | --- |
| 对话 | daemon 把每个私聊、群、文档评论的消息同步进 OpenViking 会话，每条标明说话人（`from=`）。没叫醒它的群消息也同步 | 实例的会话 |
| 人物、实体、事件 | OpenViking 从对话里提取，每个事件只存一份 | 实例的记忆 |
| 个人偏好 | 有人说“以后怎么对我”时，它调用 `openviking_remember` 写入 | `memories/preferences/owner/`（主人）、`memories/preferences/<名字>~<id>/`（其他人） |
| 邮件 | 每封邮件交给它之前先存一份，附件解析成文本 | `viking://~/resources/emails/` |
| 会议纪要 | 开启后自动收录你参加的飞书会议的智能纪要和逐字稿 | `viking://~/resources/meetings/` |
| 定时器状态 | 定时器和每次触发的检查记录 | `viking://~/resources/superagent/<实例 ID>/timers-state.json` |
| 别人让它收的资料 | 有人发链接或文件说“存一下”，它导入 OpenViking | 默认 `viking://~/resources/inbox` |

邮件和会议纪要见[定时器、会议纪要与邮件](./06-timers-meetings-email.md)。

## 按人记偏好 {#preferences}

偏好按人存放，不按显示名找。主人在所有渠道共用 `owner` 目录；其他人的目录名是“名字~id”，id 来自渠道身份的哈希，所以重名的两个人不会混，改了名也还是同一个目录。

谁说的偏好就记在谁名下，由 daemon 根据消息的真实发送人决定，模型只提供主题和内容。例如群里小王说“以后给我的回复都用英文”，这条只对小王生效；主人在私聊里说“周报别超过五条”，这是它在所有地方的常驻规则。

它把消息交给模型之前，会附上主人的偏好和这条消息发送人的偏好（最多等 3 秒，超时就不带）。别人的偏好只对这个人生效，也不会被转述给第三个人。

OpenViking 自动提取时不写偏好，也不改它自己的名字和角色。如果有人让它“以后对所有人都这样”或“对某某换个态度”，它会先问主人。

## 它怎么用记忆 {#how-it-uses-memory}

遇到实质性的问题，它先在 OpenViking 里查一下：之前有没有答过、有没有做过决定、有没有没收尾的事。Core 给每个 runtime 提供同一套工具：

| 工具 | 作用 |
| --- | --- |
| `openviking_find`、`openviking_search` | 语义检索和关键词检索 |
| `openviking_read`、`openviking_list` | 读取和浏览 `viking://` 路径 |
| `openviking_add_resource` | 把别人让它保存的链接或工作区文件导入 OpenViking |
| `openviking_remember` | 存、改、删某个人的偏好 |
| `read_openviking_session_context` | 读更早的对话归档 |

如果希望每条消息都自动做一次语义检索，把 `config.json` 里的 `agents[].ovAutoRecall` 设成 `true`（默认 `false`）。只在它大概率要回的地方检索：私聊、@ 它的群消息、文档评论、邮件等事件。

## 换会话、换 runtime、重启 {#session-continuity}

runtime 自己的会话保留它原生的上下文和压缩。开新会话时（`/new`、切换 runtime，或者原来的会话恢复不了），第一条真正的输入会带上 OpenViking 里最近的原始对话，更早的内容它需要时用 `read_openviking_session_context` 去读。所以从 Codex 切到 Claude Code，新会话也知道刚才在聊什么。

## 角色设定：SOUL.md {#soul}

角色设定（Soul）是一份普通的 Markdown，默认放在实例 OpenViking 用户的 `viking://~/SOUL.md`，也可以用 `agents[].soulUri` 指向别的 `viking://` 地址或本地文件。它分两部分：

- **身份和职责**：它是谁、为谁工作、负责什么、在群里的参与程度和说话风格。
- **默认行为**：怎么确认收到、要不要汇报进度、做完的事怎么呈现、私聊和群聊里的习惯。

setup 会用内置模板生成一份，有两种角色可选：同事（`colleague`，在工作群里协作的 AI 同事）和答疑（`qa`，回答产品问题，守住隐私和话题边界）。已有内容时会先问再覆盖，升级也不会改你已有的 Soul。

改 Soul 可以直接在 OpenViking 里编辑，也可以在私聊里让它改，然后重启或发 `/new` 生效。主人和产品的知识应该放进 OpenViking 记忆，不要写进 Soul。Soul 能收紧它的权限和披露范围，不能放宽系统边界，见[信息边界](./04-groups-and-boundaries.md#information-boundary)。

> **注意**：早期版本的 Soul 在 `viking://~/memories/soul.md`。根目录 `SOUL.md` 不存在或为空时仍会读它，这个兼容最晚到 2027 年 3 月 31 日移除，请在这之前把内容移到 `viking://~/SOUL.md`。

## 多个实例 {#multiple-instances}

每个实例都要有自己的 OpenViking 配置（`ovConfig`），setup 会为新实例创建独立的用户身份，所以两个实例的记忆默认互不相通。用 API Key 连接的服务按 Key 区分身份：同一个 Key 已经被别的实例用了，setup 会让你明确选择共享记忆，或者换一个 Key。

同一个实例、同一个 OpenViking 用户只能在一台机器上运行。要搬到另一台机器，先停掉旧的。

## OpenViking 不可用时 {#when-openviking-is-down}

消息照常收发。新会话暂时不带历史，同步在后台重试，恢复后补上；已经在跑的会话不会被突然塞进历史。定时器操作会报告暂不可用，不会用空数据覆盖 OpenViking 里的状态。启动时如果 OpenViking 拒绝了配置或凭证（4xx），daemon 不会启动。

在本地控制台的“记忆”页能看到对话同步了多少、收了哪些邮件和会议纪要、Soul 从哪里读的，以及最近每条消息附带了哪些偏好和检索结果。
