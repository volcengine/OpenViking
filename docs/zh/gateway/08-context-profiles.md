---
description: 创建上下文配置，决定 OpenViking 网关为每个网关密钥如何召回和保存记忆。
---

# 管理网关上下文配置

在 Studio 中：**上下文配置**标签页。上下文配置决定 OpenViking 网关如何为使用它的网关密钥召回记忆、保存对话、处理长对话和提供 OpenViking 工具。本页按配置编辑页的分组逐一说明各项设置及默认值；修改配置需要写权限，见[谁能修改什么](06-manage-in-studio.md#who-can-change-what)。

## 什么是上下文配置 {#context-profiles}

[上下文配置](../guides/15-gateway.md#key-terms)是一组有名字的记忆设置。每个[网关密钥](09-gateway-keys.md#gateway-keys)在签发时选定一份配置，一份配置可以供多个密钥使用。[直接使用 OpenViking API 密钥](09-gateway-keys.md#openviking-keys)的客户端使用账号中 ID 为 `default` 的配置（快速模式创建的那份），没有时使用部署的 `default_profile`；它们不计入使用这份配置的密钥。比如准备一份“Coding”配置，召回记忆、资源和技能；再准备一份“Chat”配置，只召回记忆，预算也小一些。

嵌入式 dev 模式在启动时将 `default_profile` 一次性写入 `default` 账号；之后修改 `ov.conf` 不会改变已保存的配置，请在 Studio 中修改。

`host_routing: true` 时，网关前面的服务还可以在 `X-OpenViking-Profile` 请求头中发送配置字段，在本次请求中替换请求所用配置的同名字段。见[宿主下发的上游和配置](../guides/22-gateway-operations.md#host-routing)。

除了名称、[允许客户端覆盖设置](#client-overrides)开关和它下方的两个[封存密钥](#seal-secrets)开关，一份配置分为四个部分，下表中的默认值也就是推荐设置：

| 部分 | 作用 | 主要设置和默认值 |
| --- | --- | --- |
| 召回记忆 | 用每条新的用户消息检索 OpenViking，把相关内容附加到这条消息上。 | 检索范围：记忆、资源、技能 · 单条消息预算：1,600 token · 单个上下文窗口预算：30,000 token · 相关度阈值：0.35 · 超时时间：2 秒 |
| 保存对话 | 把完成的轮次写入 OpenViking 会话并提交，供 OpenViking 提取记忆。 | 空闲提交时间：1800 秒 · 提交阈值：100,000 token · 保留最近消息：10 |
| 长对话 | 对话接近上下文窗口时，让同一个模型写摘要，替换之前的消息。 | 压缩：开启 · 压缩时机：窗口的 0.9 · 摘要长度上限：8,000 token · Agent 自管上下文窗口：关闭 |
| OpenViking 工具 | 让模型在回答时使用 OpenViking 的工具。 | 开启 · 勾选全部工具，见 [OpenViking 工具](04-openviking-tools.md) |

每个部分都有自己的开关，长对话部分的压缩和 Agent 自管上下文窗口各有一个。召回和保存相互独立，只召回不保存、只保存不召回都可以。

保存后的修改只对之后开始的对话生效，见[修改何时生效](06-manage-in-studio.md#when-changes-take-effect)。

### 创建、复制或删除配置 {#manage-profiles}

1. 打开 **上下文配置** 标签页。标签页为空时，选择**使用推荐设置创建**可一键创建一份名为“默认”的配置，选择**自定义**则先打开编辑页。已有配置后，改用**新建配置**。
2. 在编辑页填写**名称**，为网关密钥选择配置时会显示这个名称。名称下方的**允许客户端覆盖设置**默认开启，见[允许客户端覆盖设置](#client-overrides)。再按本页的说明调整各部分。
3. 选择**创建配置**；编辑已有配置时选择**保存**。之后能看到这份配置的卡片，上面概括了各部分的设置和使用它的密钥数（刚创建时显示**没有密钥在用**）。

其他操作：

- **复制一份**：在卡片上或编辑页的**更多操作**（⋯）菜单中，打开一份名为“… 副本”的拷贝。想做一份变体，这样最快。
- **恢复推荐设置**：在同一个菜单中，把四个部分恢复为推荐设置，名称和**允许客户端覆盖设置**保持不变，保存后生效。
- 有密钥在用的配置不能删除。先吊销这些密钥；如果还需要它们，先签发使用其他配置的新密钥来替换。
- Studio 处于只读状态时，卡片上显示**查看**而不是**编辑**，也不能创建、复制或删除配置，见[解锁编辑](06-manage-in-studio.md#unlock-editing)。

## 召回记忆 {#recall-memory}

**召回记忆**部分（默认开启）控制[召回](../guides/15-gateway.md#key-terms)：每收到一条新的用户消息，网关就用它检索 OpenViking，把相关内容附加到这条消息上。模型最终收到什么，见[模型看到什么](01-how-it-works.md#what-the-model-sees)。各项设置按编辑页中的顺序排列：

| 设置 | 默认值 | 控制什么 |
| --- | --- | --- |
| **会话开头提供用户画像** | 开启 | 新对话开始时，向模型提供你的 OpenViking 用户画像。 |
| **会话开头提供 soul.md** | 开启 | 新对话开始时，向模型提供你保存在 OpenViking 的 `soul.md`，也就是你给模型的长期指令，并告诉模型遵循它。soul 全文提供。 |
| **开头内容预算** | 4,000 token | 开头的用户画像、记忆目录和技能目录最多占用多少。soul 不计入。 |
| **显示召回摘要** | 关闭 | 在回复开头加一行摘要，见[召回摘要](#recall-summary)。 |
| **检索范围** | 记忆、资源、技能 | 召回时检索哪些内容。 |
| **单条消息预算** | 1,600 token | 一条消息最多附加多少记忆。 |
| **单个上下文窗口预算** | 30,000 token | 一个上下文窗口内累计最多附加多少记忆。 |
| **相关度阈值** | 0.35 | 只附加相关度不低于该值的结果，取值 0 到 1。值越高，附加的内容越少、越贴切。 |
| **超时时间** | 2 秒 | 一次检索最多等多久。 |
| **检索文本长度**（在**高级设置**中） | 8,000 个字符 | 取消息的多少字符作为检索文本。 |
| **Peer 范围**（在**高级设置**中） | 所有 Peer，当前 Peer 优先 | 除用户自己的记忆外，召回和 OpenViking 工具能看到哪些 Peer 的记忆。 |
| **按分类限量**（在**高级设置**中） | 关闭 | 每个分类最多附加多少条。 |

这些设置如何配合：

- **开头内容。** **会话开头提供用户画像**和**会话开头提供 soul.md** 独立于召回，彼此也互不影响。提供 OpenViking 的 `read` 工具（`openviking_read`）时，开头还会提供记忆目录和技能目录。技能最多占**开头内容预算**的四分之一，预算设为 0 时省略画像和目录。soul 全文提供，不计入这份预算，只有它自己的开关能关掉它。这份预算不占召回预算，见[对话开头的内容](01-how-it-works.md#the-opening-context)。
- **补充什么。** 召回内容由 OpenViking 在预算内选取和排版，也可能只给出 URI，供模型之后读取。
- **检索文本。** 检索文本是去掉客户端噪声后的用户消息，最多取**检索文本长度**个字符。少于 3 个字符的消息不检索。
- **预算。** 每条消息最多补充**单条消息预算**和**单个上下文窗口预算**剩余额度中较小的那个；剩余额度不足 64 token 时跳过检索。无论是网关还是客户端压缩了对话，单个上下文窗口预算都重新计算。这里的 token 数是偏保守的估算，不是服务商的计费数。
- **关闭召回。** 把**单个上下文窗口预算**设为 0 就等于关闭召回；**单条消息预算**最小为 64。
- **超时。** OpenViking 在**超时时间**内没有返回时，这条消息不带记忆发给模型，之后也不会补上，客户端重试也一样。
- **Peer 范围。** 主要用于请求会带 [Peer](03-connect-clients.md#peer) 的密钥。**所有 Peer，当前 Peer 优先**在用户自己的记忆之外加上这个请求的 Peer 的记忆，其他 Peer 的记忆仍可能被召回，只是分数略有扣减。**仅当前 Peer**让召回和 OpenViking 工具都查不到、读不到其他 Peer 的记忆；不带 Peer 的请求与默认值相同。见[只召回当前 Peer](03-connect-clients.md#peer-scope)。
- **按分类限量。** 可以给事件、实体、偏好、经验、资源和技能六类分别设条数上限，只检索上限大于 0 的类别。关闭时，所有来源放在一起排序。

### 召回摘要 {#recall-summary}

召回摘要是回复开头的一段简短说明，写明 OpenViking 为这条新用户消息补充了什么，或者召回为什么失败。它默认关闭，在[上下文配置](#context-profiles)的**召回记忆**部分开启**显示召回摘要**即可。模型看不到摘要。示例：

```text
> OpenViking context: soul, user profile, memory index, skill list, earlier sessions
> OpenViking recall: 4 items (3 memories, 1 resource) — booking_duplicate_handling, user_lang_pref, +2 more
```

- `context` 行只出现在对话的第一条回复里，列出开头实际提供的内容：soul、用户画像、记忆目录、技能目录，以及这段对话较早部分在 OpenViking 中的位置。
- `recall` 行按类别统计召回条数，最多列出三个条目名。检索失败时改为说明原因，例如 `> OpenViking recall failed: OpenViking unavailable`。没有找到内容、召回已关闭或预算用完时不显示这一行，所以第一条回复之后，这类消息没有摘要。
- 工具步骤等后续请求不显示摘要；客户端重试同一条消息时，摘要和第一次相同。
- 摘要在 Anthropic Messages 中单独占一个文本块，在 Responses 中单独占一条助手消息，在 Chat Completions 中位于回复文本开头。要求结构化输出的请求，以及 `n` 大于 1 的 Chat Completions 请求，不显示摘要。
- 客户端随下一条消息把回复发回来时，网关先删掉摘要再转发，也不会把它保存到 OpenViking。

## 保存对话 {#save-conversations}

**保存对话**部分（默认开启）控制[保存](../guides/15-gateway.md#key-terms)：每一轮结束时，网关把它写入 OpenViking 会话，再按下面的设置提交会话，供 OpenViking 归档已保存的消息并从中提取记忆。网关什么时候写入，见[对话什么时候保存](01-how-it-works.md#when-conversations-are-saved)。

| 设置 | 默认值 | 控制什么 |
| --- | --- | --- |
| **空闲提交时间** | 1800 秒 | 最后一轮结束后多久没有新的一轮结束，就提交剩下的全部消息。 |
| **提交阈值** | 100,000 token | 一轮结束时，待提交的内容达到多少 token 就提交一次。 |
| **保留最近消息** | 10 | 按提交阈值提交时，会话中留下最近多少条消息。 |

- 默认由网关提交，任何 OpenViking Server 都适用。网关创建 OpenViking 会话时关闭 OpenViking 自己的自动提交，在每一轮结束时检查**提交阈值**，并为每段对话计时**空闲提交时间**；更新的一轮结束时重新计时，一轮中间的截断保存和失败的保存不影响正在等待的提交。每次提交后，OpenViking 在后台提取记忆。
- 空闲提交归档全部消息，不保留最近消息；按提交阈值提交时，**保留最近消息**按消息条数计算。
- 空闲提交失败时，到期时间保留，网关每分钟再试一次，直到成功；OpenViking 被标记为不可用期间暂停重试。被 OpenViking 拒绝的空闲提交（密钥被拒绝，或会话已不存在，即 HTTP 401、403、404）不再重试，等这段对话的下一轮结束后重新计时。按提交阈值提交失败时不单独重试，由之后的空闲提交或下一轮的阈值检查补上。提交失败只记在网关日志里（`could not commit`），不改变请求记录。
- 空闲提交的到期时间和要使用的密钥记录 ID 随保存进度记在网关存储里，不含对话文本，所以网关重启、崩溃或 Pod 被终止都不会丢掉等待中的提交：每个网关进程每分钟检查一次，把到期已满一分钟、还没有提交的补上，因此这类提交会比到期时间晚一两分钟。空闲提交总是在执行时才从这份密钥记录里取 OpenViking 密钥：到那时记录已不存在（密钥被吊销或过期）的，这次提交不再执行，等这段对话的下一轮结束后重新计时。停机时网关不执行、也不等待空闲提交。
- 会话已经存在时（例如由更早版本的网关或另一种提交方式创建），网关在这段对话第一次写入前，以及修改 `openviking_auto_commit` 之后的第一次写入前，把它的自动提交策略（`auto_commit_policy`）改成当前方式的设置。
- OpenViking Server 0.5.0 及以上版本默认继承用户的记忆策略，包括[记忆类型](../api/16-memory.md)限制，网关的提交不生成 Working Memory；更早版本的 Server 上，网关创建会话时关闭 Working Memory。要为会话策略指定类型，用管理 API 或 `X-OpenViking-Context` 请求头把 `capture_memory_types` 设为这些类型的名称，例如 `["preferences","events"]`；设为空列表时只保存对话，不提取记忆。Studio 中没有这项设置，在 Studio 中保存配置时保留原值。OpenViking 不认识的名称会使这段对话的每次保存都失败，见[配置参考](13-configuration.md#profile-saving)。

**交给 OpenViking 提交。** 网关配置 `openviking_auto_commit: true`（见[网关字段](13-configuration.md#gateway-fields)）时，网关不提交，也不计时，而是把这三项写入会话的 `auto_commit_policy`，由 OpenViking 的会话自动提交完成，适合开启了会话自动提交的 OpenViking Server。唯一的例外是刚打开这项设置时：之前已经在等待的空闲提交仍由网关执行，因为这些会话要等对话再保存一轮之后，OpenViking 才会自动提交。这类提交只在密钥记录里还有密钥时执行：这种方式下，直接使用的 OpenViking 密钥的记录不存密钥，原有记录在下次续期时去掉密钥，记录里没有密钥的提交不再执行。三项设置的含义不变，与默认方式的区别如下：

- 按提交阈值提交在任何 Server 上都有效；如果之前的一次提交还在提取记忆，OpenViking 跳过这次提交，由之后的写入或空闲提交补上。
- 空闲提交只在 OpenViking Server 开启 `memory.session_auto_commit.enabled`（0.4.x 版本为 `memory.session_auto_commit.idle_enabled`）时发生，开源版 Server 默认关闭，见[配置指南](../guides/01-configuration.md#session-auto-commit-配置)。没有开启时，达不到提交阈值的对话只保存为消息，不会归档，也不会提取记忆。
- OpenViking 要求空闲提交时间至少 300 秒，低于 300 秒的值按 300 秒处理。Server 使用默认的本地扫描（`idle_backend: local`）时，每隔 `check_interval_seconds`（默认 600 秒）检查一次，提交最多再晚一个间隔；`redis` 后端按时提交。
- OpenViking Server 0.5.0 及以上版本按用户自己的记忆策略决定是否生成 Working Memory（默认关闭）；默认方式下网关的每次提交都不生成 Working Memory。

## 长对话和 OpenViking 工具 {#long-conversations-and-tools}

编辑页的最后两个部分各有专门的页面：

- **长对话**部分包括**压缩**及其**压缩时机**和**摘要长度上限**、实验性的 **Agent 自管上下文窗口**及其**软提醒时机**和**硬提醒时机**，以及**高级设置**中的**默认上下文窗口**。详见[网关中的长对话](05-long-conversations.md#long-conversations)；窗口较小的模型需要设置窗口大小，见[设置模型的上下文窗口](05-long-conversations.md#context-window)。
- **OpenViking 工具**部分包括**工具**清单和**显示工具调用**，**高级设置**中还有**每次请求的工具轮数**、**单次调用超时**、**结果大小上限**、**总时长**和 **Token 预算**。详见[选择工具](04-openviking-tools.md#choose-tools)和[上限](04-openviking-tools.md#limits)。网关执行所选工具时不经过客户端的权限确认，决定让模型使用会修改数据的工具之前，请先阅读[风险和控制点](04-openviking-tools.md#risks-and-controls)。

每项设置的 API 名称和取值范围见[配置参考](13-configuration.md#context-profile-settings)。

## 允许客户端覆盖设置 {#client-overrides}

**允许客户端覆盖设置**位于配置的**名称**下方，默认开启。开启后，客户端可以为对话修改这份配置的设置：在 `X-OpenViking-Context` 请求头里用 JSON 对象传入要修改的字段，字段名使用[配置参考](13-configuration.md#context-profile-settings)中的 API 名称。例如：

```text
X-OpenViking-Context: {"recall":false,"max_tokens":800,"context_types":["memory"]}
```

- **能改什么。** 除 `name`、`client_overrides`、`seal_secrets` 和 `enroll_tool_secrets` 以外的所有设置。请求头没有给出的字段沿用配置中的值。工具权限只能收窄：请求头里的 `disabled_tools` 会追加到配置已取消勾选的工具上，`gateway_tools` 只能关闭 OpenViking 工具、不能重新打开，`tools_read_only` 只能打开、不能关闭，所以 `{"disabled_tools":[]}`、`{"gateway_tools":true}` 或 `{"tools_read_only":false}` 不会提供配置不提供的工具。
- **何时生效。** 与保存配置的修改一样，对话会沿用开始时的设置：只有对话第一个请求里的请求头决定设置。之后的请求头仍会校验，所以无效的请求头，或开关关闭后的任何请求头，仍会报错。
- **错误。** 开关关闭时，带这个请求头的请求一律返回 403 `context_override_not_allowed`，而不是按已保存的设置处理。开关开启时，请求头有下列情况之一会返回 400 `context_override_invalid`：
  - 不是 JSON 对象；
  - 出现未知字段或 `name`、`client_overrides`、`seal_secrets`、`enroll_tool_secrets`；
  - 取值越界。
- **请求日志。** [请求详情](10-overview-and-requests.md#request-details)中列出客户端在请求头里传入了哪些字段，只记名称，不记取值。

这个开关默认开启，所以持有使用这份配置的密钥的人可以修改任意字段，包括预算，也可以再排除更多工具。对 `default` 配置来说，这也包括所有[直接使用 OpenViking API 密钥](09-gateway-keys.md#openviking-keys)的客户端。需要锁定的配置请关闭它。各客户端如何发送这个请求头，见[覆盖上下文配置](03-connect-clients.md#override-profile-settings)。

## 封存密钥 {#seal-secrets}

**允许客户端覆盖设置**下方有两个开关，默认都关闭，用来让用户已登记的密钥和用户新输入的 token 不发给模型服务商：网关在请求发给模型之前把它们换成引用，并让客户端工具拿到真值。封存需要 OpenViking Server 0.5.7 或更高版本。打开后，无法封存的请求会被拒绝，不会未经封存发出。

- **封存密钥**（`seal_secrets`）：打开封存。
- **同时登记工具输出中的密钥**（`enroll_tool_secrets`）：工具结果和附带内容块中的新 token 也会登记。

第二个开关只在**封存密钥**打开时生效。两个开关都读取配置的当前值，对之前开始的对话同样生效，`X-OpenViking-Context` 无法修改它们。

封存如何工作、覆盖哪些内容、无法封存时会怎样，见[网关中的密钥封存](14-seal-secrets.md)。

## 下一步 {#next-steps}

- [签发一个网关密钥](09-gateway-keys.md#issue-a-key)，让它使用这份配置。
- 在[请求日志](10-overview-and-requests.md#requests)中逐条查看召回和保存情况。
- 始终没有补充记忆时，见[没有补充记忆](12-troubleshooting.md#no-memory-is-added)。
- 在[OpenViking 网关的工作原理](01-how-it-works.md#what-happens-once-you-connect)中完整走一遍一轮对话。
