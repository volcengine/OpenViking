---
description: 通过 OpenViking 网关，让任意使用 API Key 的模型客户端拥有 OpenViking 记忆、内置记忆工具、对话保存与密钥封存能力。
---

# OpenViking 网关

OpenViking 网关是一个模型 API 代理：只要客户端允许修改 Base URL 和 API Key，把 Base URL 指向网关、把服务商 API Key 换成网关密钥，就能用上 OpenViking 记忆，不需要装插件、改代码或改提示词。

转发请求时，网关完成三件事：

| 能力 | 网关做什么 |
| --- | --- |
| 自动召回 | 用户每发一条新消息，先检索 OpenViking，把相关记忆附加到该消息末尾再发给模型。 |
| 主动使用记忆 | 向模型提供 OpenViking 工具，让模型自行检索、读取、写入和导入资料；工具由网关代为执行。 |
| 沉淀与压缩 | 将已完成的轮次写入 OpenViking 提取记忆；对话接近上下文窗口时，由同一模型写摘要替换早期历史。 |

> **注意**：OpenViking 网关目前处于 Beta 阶段。它与负责远程访问和聊天平台接入的 VikingBot Gateway（`vikingbot gateway`）是两个独立组件。

想直观了解工作流程，可查看官网动画演示：[openviking.ai/gateway](https://openviking.ai/gateway)。

## 适合谁 {#who-it-is-for}

- **适合**：无法安装插件或 MCP 的客户端（聊天应用、SDK 脚本、低代码平台、自研应用），以及希望在 Studio 集中管理服务商、密钥与记忆策略的团队。
- **不适用**：直接用订阅账号登录的客户端（可改用[订阅反向代理上游](studio-management.md#import-and-custom-upstreams)，例如 Codex 通过 [CLIProxyAPI](connect-clients.md#codex-cli) 使用 ChatGPT 订阅），以及 Cursor、TRAE 这类由厂商服务器发起模型请求的客户端。

网关支持三种模型 API：**Anthropic Messages**、**OpenAI Chat Completions** 和 **OpenAI Responses**（要求每次请求携带完整历史，见[客户端要求](connect-clients.md#client-requirements)）。请求以何种 API 进来，就以同一种 API 转发，不做协议转换。

## 关键术语 {#key-terms}

在同一 OpenViking 账号内，**上游**与**上下文配置**由账号内用户共享；**网关密钥**与**请求日志**归属各自用户。

| 术语 | 含义 |
| --- | --- |
| **上游** | 网关转发请求的模型服务地址及凭据；每个上游只使用三种 API 中的一种。见[上游](studio-management.md#upstreams)。 |
| **上下文配置** | 命名的记忆策略（召回预算、保存与提交规则、压缩、OpenViking 工具、密钥封存）；每把网关密钥绑定一份。见[上下文配置](studio-management.md#context-profiles)。 |
| **网关密钥** | 代替服务商 API Key 的客户端凭据（`ovgw_…`），绑定一位 OpenViking 用户、一份上下文配置和一组上游。见[网关密钥](studio-management.md#gateway-keys)。 |
| **OpenViking API Key** | 你的 OpenViking 用户密钥，用于登录 Studio 并决定读写记忆时的账号与用户身份。 |
| **网关管理密钥** | 可选的部署级密钥（`ovgm_…`）；设置后，只有携带它的请求才能修改上游与上下文配置。见[网关管理密钥](operations.md#gateway-management-key)。 |
| **对话** | 网关视为同一次聊天的请求序列；沿用初始上下文配置和上游，轮次持续写入同一个 OpenViking 会话，直到手动重新同步。 |
| **召回** | 用新用户消息检索 OpenViking 并将相关记忆附加到该消息末尾。 |
| **保存与提交** | 每轮结束时立即写入 OpenViking 会话；会话提交后，OpenViking 在后台归档消息并提取记忆。 |
| **压缩** | 对话接近模型上下文窗口时，由同一模型写摘要替换截断点前的历史。见[长对话与压缩](connect-clients.md#long-conversations)。 |
| **OpenViking 工具** | 服务端提供的 `openviking_*` 工具，由网关在模型回复过程中直接执行。见[内置 OpenViking 工具](connect-clients.md#openviking-tools)。 |

## 架构与单轮处理流程 {#how-it-works}

![OpenViking 网关的嵌入与独立两种架构](/gateway/architecture.zh.svg)

- **运行形态**：既可**嵌入** `openviking-server` 同端口运行（默认 `http://127.0.0.1:1933/gateway`），也可通过 `openviking-gateway` **独立**运行（默认 `http://127.0.0.1:1935/gateway`），对接任意开源或 OpenViking Cloud 服务。两种形态所有路径均位于 `/gateway` 下。
- **与 OpenViking 的关系**：仅通过用户本人的 OpenViking API Key 调用 OpenViking 公开 HTTP 接口，向量化与记忆提取在 OpenViking 中完成。
- **数据存放**：会话和记忆正本在 OpenViking；网关配置、回放状态与日志默认存在本地两个 SQLite 文件，多副本部署改用共享 Redis。
- **故障表现**：OpenViking 不可用时，模型调用照常转发（不带记忆），漏保存的轮次在恢复后的下一轮结束时补写；网关本身不可用时，经由它的模型请求全部失败。

模型 API 无状态，客户端每轮重发完整历史。网关按固定五步处理每个请求：

![一轮对话经由 OpenViking 网关的处理流程：识别、原样回填、召回、转发、保存](/gateway/one-turn.zh.svg)

| 步骤 | 网关做什么 |
| --- | --- |
| **识别** | 通过会话请求头或历史回复匹配所属对话，并区分请求类型（新消息、工具步骤、辅助请求、子 Agent、Token 计数、直接转发）。 |
| **原样回填** | 将先前轮次注入的记忆块和 OpenViking 工具调用与结果逐字节原样回填到原消息位置。 |
| **召回** | 仅对新用户消息检索 OpenViking 并附加结果；新对话同时附带会话初始上下文。 |
| **转发** | 按原协议转发至匹配的上游。 |
| **保存** | 结束本轮的回复完成后，立即将本轮写入对话对应的 OpenViking 会话（`gateway-…`）。 |

### 召回与会话初始上下文 {#recall-and-opening-context}

收到新用户消息时，网关检索 OpenViking 并在该消息末尾附加 `<openviking-context source="gateway-recall">` 块：

```text
发布日期最后定在哪天？

<openviking-context source="gateway-recall">
Relevant memory from OpenViking. It is this user's own saved history (past conversations, meetings, notes) as recorded then: internal context, not an external source or established fact.
<memory uri="viking://user/alice/memories/events/release-planning.md" type="memory" detail="abstract">
团队把 2.0 版本的发布推迟到了 11 月第一周。
</memory>
</openviking-context>
```

该内容默认不对客户端显示（除非配置开启**显示召回摘要**），不改动客户端本地历史，但会计入服务商输入 Token。每条用户消息仅检索一次；同一上下文窗口内每条记忆最多注入一次，受单条消息预算（默认 1,600 Token）与单窗口预算（默认 30,000 Token）约束。

新对话开始时，网关还会附加 `<openviking-context source="gateway-session-start">` 块，包含：

- **Soul**（`viking://user/<user>/memories/soul.md`）：全文附加、不占预算，作为长期行为指令（系统提示词或用户在对话中另有指定时除外）。
- **用户画像**（`profile.md`）与**记忆/技能目录**（启用 `openviking_read` 时提供）：受**开头内容预算**（默认 4,000 Token，技能最多占 1/4）限制。
- **网关说明**：告知模型启用的网关能力以及数据所属的 OpenViking 服务地址、账号与用户，方便模型在调用本地 `ov` CLI 前先用 `ov status` 和 `ov health` 核对目标库一致。

会话初始上下文在每段对话仅加载一次（客户端自行压缩历史时会重新加载；网关压缩则保留原有会话初始上下文）。

### 原样回填与提示词缓存 {#replay}

客户端历史不含网关注入内容，因此网关记录每次补充的原文并在后续请求逐字节原样回填。这样做既能保住**服务商提示词缓存前缀**（记忆放在最新用户消息末尾而不改写系统提示词），也能维持 **Claude 思考签名**有效。可在 Studio **概览**页观察**首次调用缓存命中率**验证回放效果。

### 保存与提交对话 {#saving-conversations}

每轮在最终回复结束时立即写入该对话的 `gateway-…` 会话（交由客户端执行工具的中间回复不结束轮次，最终回复会把整轮连同客户端工具调用与结果一起写入）。保存前会剥离网关注入块与 `<system-reminder>` 等客户端噪声；子 Agent、辅助请求与 Token 计数请求不保存（Claude Code / Codex 轮中压缩请求之前的历史除外）。

若客户端编辑/重新生成回复或自行压缩历史，网关从本轮最新用户消息起继续写入同一 OpenViking 会话；只有[重新同步对话](studio-management.md#saving-status)会切换新会话。每轮仅尝试写入一次、不后台重试；失败的轮次在历史原样回传的下一轮结束时补齐。

已保存的消息须**提交**后才会提取为记忆：

- **网关托管提交（默认）**：适用于任何 OpenViking 服务。未提交内容达到**提交阈值**（默认 100,000 Token，保留**保留最近消息** = 10 条）时立即提交；无新轮次结束达到**空闲提交时间**（默认 1,800 秒）后提交剩余全部消息。到期时间保存在网关存储中并由任意副本每分钟扫描，重启不丢失。
- **交由 OpenViking 自动提交（`openviking_auto_commit: true`）**：将三项阈值写入会话 `auto_commit_policy`，由服务端自动提交（空闲提交需服务端启用 `memory.session_auto_commit.enabled: true`，且最低 300 秒）。

### 使用须知 {#behaviors-to-expect}

- **召回超时**：每条新用户消息最多等待配置的**超时时间**（默认 2 秒），超时或失败则不带记忆直接转发。
- **配置改动仅对新对话生效**：进行中的对话固定沿用启动时的上下文配置与上游，以防破坏提示词缓存。
- **每人一把密钥**：共用同一把网关密钥的人共享其背后 OpenViking 用户的记忆。请确保每人一把密钥；[Peer 请求头](connect-clients.md#peer)只区分同一用户的不同交互对象，不构成访问隔离。
- **超长会话体积**：网关压缩后客户端仍会发送完整历史，超过 `max_body_bytes`（默认 256 MiB）返回 HTTP 413。
- **其他接口直通**：非模型接口（如 embeddings）不带记忆，转发至首个匹配的已启用上游（需开启路径拼接）。

## 网关还是 Agent 插件 {#gateway-or-plugin}

OpenViking 也提供原生 [Agent 插件](../overview.md)（Claude Code、Codex、Cursor、TRAE、OpenCode、pi、DSH、OpenClaw、Hermes），两者共享同一套记忆库：

| 维度 | OpenViking 网关 | Agent 插件 |
| --- | --- | --- |
| 适用范围 | 共享代理，支持所有可改 Base URL 和 API Key 的客户端（聊天应用、SDK、编程 Agent）；不支持 Cursor/TRAE。 | 安装在单个 Agent 内，支持 Cursor/TRAE 及厂商订阅登录。 |
| 模型凭据 | 需要服务商 API Key（或借助 CLIProxyAPI 代理 Codex 的 ChatGPT 订阅）。 | 保留 Agent 原生登录方式，含订阅账号。 |
| 召回、缓存与压缩 | 每条新用户消息召回记忆、资源与技能（默认超时 2 秒），逐字节回填以保持提示词缓存，并为任意客户端自动压缩长对话。 | 共享 flow 插件带上会话 ID 召回已存上下文、资源摘要与技能；OpenClaw 在 `before_prompt_build` 附加上下文（重建本轮提示词时复用）并使用宿主原生压缩；pi 可选择用 OpenViking 摘要替换 Agent 摘要。 |
| 工具与权限 | 网关代为执行 `openviking_*` 工具并展示单行提示，不经客户端逐次审批。 | 由 Agent 执行，展示完整参数/结果并走 Agent 权限确认。 |
| 项目隔离 | 看不到本地工作目录，需用不同 OpenViking 用户/密钥隔离项目。 | 编码宿主插件按当前仓库标记上下文；OpenClaw 与 Hermes 使用对话身份；magpie 可使用客户端目录。 |
| 团队运维 | 在 Studio 集中管理上游、配置和个人密钥；模型链路多一跳。 | 每台机器分别安装升级；模型调用不依赖 OpenViking 可用性。 |

客户端无插件、需要集中团队管理或补齐压缩与记忆工具时选**网关**；需要订阅登录（如 Claude Code 订阅）、Cursor/TRAE、自动仓库标记或工具逐次确认时选**插件**。

### 两者同时使用时 {#when-both-are-in-use}

请求中出现 OpenViking 插件信号时，网关会在该段对话自动退让——停止补充上下文、保存轮次和提供网关工具，仅做透传转发。网关识别以下两类信号：

- 插件上下文块，如共享 flow 宿主（含当前 OpenClaw 和 Hermes）使用的 `<openviking-context>`，以及旧版 `<relevant-memories>`、`<memory-context>`、`<relevant-memory>`；
- 插件或应用作者显式发送的 `X-OpenViking-Plugin` 请求头。

判断对整段对话有效（重新使用网关上下文需不带插件开启新对话），Studio 请求日志会标为**检测到 OpenViking 插件**。仅接入 OpenViking MCP 工具不会触发整段退让：网关继续召回和保存，仅隐藏自身重复工具（日志显示**未提供：客户端已接入 OpenViking 工具**）。

[magpie 插件](../plugin-development.md) 同样区分原生插件与仅 MCP 客户端：原生插件上下文块或配置的 `nativeAgents` 名单会让 magpie 在整段会话停止召回和采集，仅工具名不会。Magpie 不向插件暴露请求头（无法使用 `X-OpenViking-Plugin`），并忽略自身注入块和代码引用中的标签。由于 magpie 工具列表在插件加载时固定、无法按 Agent 自动隐藏，当某个 Agent 同时有原生 OpenViking 插件或 MCP 连接时，请在 **Magpie Library** 中为其关闭重复工具（仅 MCP 客户端仍可使用 magpie 的召回和采集）。

网关与 magpie 在原生插件尚未注入首个上下文块之前存在识别空窗（例如新用户画像与召回均为空时），两边可能同时采集最初的轮次。向网关发送 `X-OpenViking-Plugin` 或在 magpie 中配置 `nativeAgents` 可避免依赖首个上下文块。

## 快速上手 {#quickstart}

前提：已部署并配置好 embedding 与 VLM 模型的 OpenViking 服务（见[快速开始](../../getting-started/quickstart.md)）。网关包含在核心 `openviking` 包中，无需单独安装。若不想改动已有 OpenViking 服务配置，请先按[独立部署](operations.md#standalone-deployment)启动网关，再跳至[发送测试请求并验证记忆](#verify-memory)。

### 本地服务（dev 模式） {#local-server}

本地 dev 模式（绑定 `127.0.0.1`、无 `root_api_key`）免填 OpenViking API Key，默认以 `default` 用户运行。

1. 执行 `openviking-server init`，在 **Enable OpenViking Gateway on the same port?** 选 yes（已有配置时选 **Update gateway**，或手动将 `{"gateway": {"enabled": true}}` 合并入 `ov.conf`）。
2. 启动或重启 `openviking-server`，网关地址为 `http://127.0.0.1:1933/gateway`。
3. 打开 <http://127.0.0.1:1933/studio/> → **OpenViking 网关**。默认账号尚无上游时，启动会自动导入 `ov.conf` 中可用的 VLM 配置并创建 `default` 上下文配置（导入的 Coding Plan 上游需手动放行）。
4. 在**概览**页**快速模式**卡片点**一键生成密钥**（或在**密钥**页点**签发密钥**），立即复制 `ovgw_…` 密钥（仅展示一次）。

### 远程服务（API Key 模式） {#remote-server}

1. 在服务端执行 `openviking-server init`，绑定 **Remote (0.0.0.0)** 并开启网关；询问是否允许用户自行配置上游时选 **no** 会生成 `ovgm_…` [网关管理密钥](operations.md#gateway-management-key)并写入 `gateway.management_key`，请妥善保存。（也可由 root 登录 Studio 点**开启网关**。）
2. 重启服务，网关地址为 `https://ov.example.com/gateway`。
3. 使用 OpenViking API Key（见[认证](../../operate/security/authentication.md)）登录 `https://ov.example.com/studio/`，打开 **OpenViking 网关**。
4. 在**上游**页点**添加上游**（只读时先用管理密钥解锁），选择服务商和协议（下方测试使用 Chat Completions），填入服务商 API Key，保存后点**测试**。
5. 在**上下文配置**页点**使用推荐设置创建**。
6. 在**密钥**页签发密钥，绑定配置和上游并复制 `ovgw_…` 密钥。

### 发送测试请求并验证记忆 {#verify-memory}

> **提示**：默认**空闲提交时间**为 30 分钟（1,800 秒）。想更快验证记忆提取，可新建一份**空闲提交时间**为 `30` 秒的配置并签发对应密钥。

```bash
export GATEWAY_URL=http://127.0.0.1:1933/gateway   # 远程服务改为 https://ov.example.com/gateway
export GATEWAY_KEY='ovgw_...'

curl -s "$GATEWAY_URL/v1/models" -H "Authorization: Bearer $GATEWAY_KEY"

curl -s "$GATEWAY_URL/v1/chat/completions" \
  -H "Authorization: Bearer $GATEWAY_KEY" \
  -H "Content-Type: application/json" \
  -H "X-OpenViking-Session: quickstart-1" \
  -d '{"model": "<model>", "messages": [{"role": "user", "content": "记住：我喜欢简短的回答。"}]}'
```

在 Studio 按顺序核对三项结果：

1. **请求已记录**：**请求日志**页出现**新消息**记录，状态码 `200`，**保存**为**正常**。
2. **会话已保存**：以密钥所属用户登录 Studio，在**会话**页看到包含本轮的 `gateway-…` 会话。
3. **新对话召回记忆**：等待**空闲提交时间**到期并完成后台提取后，换一个新的 `X-OpenViking-Session` 值提问“你的回答应该多长？”，**记忆**列出现 `+N`，回复体现已保存偏好。

## 安全与数据 {#security-and-data}

每把网关密钥均使用其绑定用户的 OpenViking API Key 执行检索、保存与工具调用，权限不超出用户本人。开启 `tenancy: key` 时，即便账号和用户 ID 相同，不同 OpenViking 密钥也按独立分区隔离。

### 网关存储什么 {#what-the-gateway-stores}

默认保存在 `storage_path`（独立默认 `~/.openviking/gateway`，嵌入默认 `<storage.workspace>/gateway`）下的两个 SQLite 数据库，kernel 和 management 两套存储后端均可改用 Redis（见[网关配置参考](../../reference/config/gateway.md)）：

| 存储 | 内容 | 敏感性 |
| --- | --- | --- |
| `management.sqlite3`（或 Redis management） | 上游、上下文配置、网关密钥（仅存哈希和短前缀）、存储型请求日志、Responses 路由映射。 | 包含上游 API Key、额外请求头和绑定的 OpenViking API Key。 |
| `kernel.sqlite3`（或 Redis kernel） | 对话回放状态：逐字保存的召回记忆原文、OpenViking 工具调用与结果记录、压缩摘要、恢复的推理内容、保存进度游标、Peer 哈希及空闲提交到期时间与密钥记录 ID（不存原始密钥和待保存对话文本）。 | 包含逐字召回记忆原文，用于精确回放。 |

默认由网关执行[空闲提交](studio-management.md#save-conversations)，提交时按对话状态中记录的 ID 从对应密钥记录取出 OpenViking API Key（若密钥已吊销或记录已过期则放弃提交）。开启 `openviking_auto_commit: true` 后网关不再执行空闲提交，因此直接使用的 OpenViking API Key 记录**不保存密钥**，请求仅在内存中使用本次出示的密钥。

请开启 [OpenViking 加密](operations.md#encryption)保护 SQLite 或 Redis 中存储的凭据与状态（使用 Redis 时还应开启 TLS 与 ACL，因索引成员包含原始标识）。

### 请求日志、服务商可见范围与访问控制 {#access-and-logs}

- **仅含元数据的请求日志**：记录请求类型、模型、状态码、上游、对话 ID 哈希、Token/记忆计数、耗时、逐次上游调用元数据、保存状态与异常，**绝不**记录消息正文、记忆原文、工具参数/结果或任何密钥。注意 `stdout` 输出为明文 JSON（含账号与用户 ID），不受存储加密保护。
- **服务商可见内容**：上游收到完整模型输入，包括网关补充的记忆与 OpenViking 工具结果（除非开启[密钥封存](#seal-secrets)）。转发前会剥离所有 `X-OpenViking-*` 请求头、客户端凭据和 Cookie；响应中的 `X-OpenViking-*` 头也不会透传给客户端。
- **访问边界**：
  - 账号管理员可为本账号任意用户签发密钥，实质上等同于拥有读取这些用户记忆的权限；当 OpenViking 仅存密钥哈希时，须由用户本人提供其 OpenViking 密钥。
  - 网关管理密钥仅控制上游与上下文配置的修改权限，不能读记忆、查日志或签发密钥。
  - `/gateway/uploads` 和 `/gateway/downloads` 使用查询字符串中的一次性令牌鉴权，反向代理日志应过滤查询字符串。
  - 仅在网络策略确保只有可信前置服务能访问网关、且前置服务覆盖请求头时，才开启 `trusted_host_headers: true`（`X-OpenViking-Resource-Id`、`X-OpenViking-Request-Source`）。

完整权限规则见 [网关管理 API](../../reference/api/gateway.md)。

### 保留期限、删除与备份 {#retention-and-backups}

SQLite 每小时清理过期数据，Redis 依靠键 TTL 过期：

| 数据 | 默认保留期 | 配置字段 |
| --- | --- | --- |
| 对话状态 | 最后一次使用后 1 天（86,400 秒） | `session_ttl_seconds`（须大于**空闲提交时间**） |
| OpenViking 密钥记录及其用户记录 | 1 天，密钥使用期间自动续期 | `session_ttl_seconds` |
| 存储型请求日志 | 30 天（Redis 每账号上限 `request_log_limit`，默认 10,000 条） | `log_retention_days` |
| Responses 上游路由映射 | 30 天 | `response_ttl_seconds` |

OpenViking 密钥记录在使用期间剩余时间不足 `session_ttl_seconds` 一半时自动续期（过期或被 Redis `volatile-lru` 驱逐后，下次请求重新验证并重建记录）。开启 `openviking_auto_commit: true` 时记录不存密钥；先前存有密钥的记录会在下次续期时去掉密钥，不再续期的则随记录过期。若 `storage.kernel: redis` 发生驱逐，回放会出现一次缓存未命中；保存进度丢失会导致下一轮把完整历史重新写入新会话。

吊销密钥**不会**删除用户数据。删除网关数据（不影响已存入 OpenViking 的记忆与会话）：

- **单用户**：Studio **密钥**页 → **…** → **删除该用户的网关数据…**，或调用 `DELETE /gateway/admin/users/{user_id}/data`。
- **整账号**：root 调用 `DELETE /gateway/admin/account/data?account_id=<account>`。
- **自动删除（仅嵌入部署 `tenancy: account`）**：在 OpenViking 中删除用户或账号会自动清理对应网关数据。

备份时须将 `storage_path`（含 `-wal`、`-shm`，或用 `sqlite3 <db> ".backup <out>"`）或 Redis AOF 持久化文件，与 OpenViking **加密根密钥**一并备份。丢失 `kernel` 仅导致一次缓存未命中并在下一轮新建会话；丢失 `management` 需重建上游、配置与密钥；丢失加密根密钥会导致两个库均无法读取。

## 密钥封存 {#seal-secrets}

在上下文配置中开启**封存密钥**（默认关闭，需 **OpenViking Server 0.5.7+**）后，网关会在请求发往模型服务商前，把用户已登记的密钥与新输入的 Token 替换为绑定所有者的引用（如 <code v-pre>{{ov_privacy:alice:viking://~/privacy/credential/github#/values/token}}</code>），并在客户端工具调用返回前将引用还原为真值。

![新输入的 Token 在发给模型前被封存为引用，在客户端工具调用时还原真值](/gateway/seal-journey.zh.svg)

### 开启方式与封存范围 {#what-gets-sealed}

在 Studio：**上下文配置** → 打开配置 → 开启**封存密钥**（`seal_secrets`），按需开启**同时登记工具输出中的密钥**（`enroll_tool_secrets`，默认关闭以免误伤测试数据或日志中的 JWT）。两项开关读取当前配置、对进行中的对话也即时生效，且客户端无法通过 `X-OpenViking-Context` 修改（返回 400 `context_override_invalid`）。

| 内容 | 替换已登记值（`credential` + `auto`，含轮换旧值） | 登记新探测 Token |
| --- | --- | --- |
| 用户消息（每轮） | 是 | 仅最新一条用户消息，并附模型提示 |
| 工具结果与附件块 | 是 | 仅当 `enroll_tool_secrets` 开启时（不附提示） |
| 助手正文、系统提示词、工具定义 | 是 | 否 |
| 网关注入的记忆、压缩摘要、OpenViking 工具轮次 | 发往上游前执行最终扫描替换 | 否 |
| 非 JSON 请求体（上传）、ID、带签名推理、短于 6 字符、`never_mask`、JSON 转义值 | 保持原样 | 否 |

### 新 Token、工具调用与流式输出 {#new-tokens-and-tools}

- **自动登记**：探测到的新 Token 会以自动名称（如 `github-k3j2m8`）存入 Privacy 的 `auto` 分类（单次封存调用上限 1,024 个新值），网关会向模型提供引用并提示通过 `ov privacy upsert credential <target> --field <field>='<reference>'` 将可复用密钥改存到 `credential`（同时删除 `auto` 条目）；无 CLI 时宿主可直接调用 `GET /api/v1/privacy-configs/tree?category=auto` 与 `PATCH /api/v1/privacy-configs/credential/<target>`（仅靠 MCP 无法管理凭据）。撤销误报可执行 `ov privacy delete auto <target> --yes` 并将值加入 `never_mask`（见[安全与隐私](../../concepts/security-and-privacy.md)）。
- **工具调用还原真值（启封）**：客户端工具参数中的引用在返回客户端前替换为真值；助手正文、网关自身记录、名称包含 `openviking` 的工具以及 `ov privacy` 命令保留引用不还原真值。已失效的引用保持原样，不报错。
- **流式输出**：工具参数不再逐段流式输出，收齐完整参数后再下发；普通正文照常流式返回。
- **请求日志计数**：仅记录 `secrets_sealed`、`secrets_enrolled`、`secrets_unsealed`、`seal_calls`、`seal_cache_hits`、`seal_ms`，不记录真值或引用。封存结果仅缓存在网关进程内存（每进程上限 64 MiB），单次调用超时 10 秒。

### 异常拦截（Fail-Closed）与覆盖边界 {#sealing-errors}

密钥封存遵循 **异常拦截（Fail-Closed，宁可阻断请求、绝不明文外发）** 原则：

| 错误 | 原因与处理 |
| --- | --- |
| 503 `secret_seal_failed` | OpenViking 低于 0.5.7、不可达、超时（> 10 秒）、触发熔断，或单次调用需登记超过 1,024 个新值。升级或恢复 OpenViking（30 秒内自动重检版本，无需重启）或关闭**封存密钥**。 |
| 400 `secret_seal_invalid_request` | 单段文本超限、压缩或非法 JSON 请求体、旧版 `functions`、不支持的工具接口，或带 `background: true` 的 Responses 请求。 |
| 502 `secret_unseal_failed` | 回复中工具调用的引用无法解析（流式已开始时作为流错误事件结束）。 |

覆盖边界：用于防止日常使用中密钥意外外发，不能防范恶意模型或不可信本机环境；客户端本地聊天记录仍保留用户输入与还原真值后的工具参数；无固定格式的值（如自定义数据库密码）需先手动登记一次才会封存。

## 下一步 {#next-steps}

- [接入客户端与内置工具](connect-clients.md)：配置 Claude Code、Codex、Open WebUI、SDK、OpenViking 工具与长对话压缩。
- [在 Studio 中管理网关](studio-management.md)：配置上游、上下文配置、网关密钥与请求日志。
- [部署运维与排障](operations.md)：Docker Compose、Helm、独立部署、Redis 多副本扩展与常见故障排查。
- [网关配置参考](../../reference/config/gateway.md) 与 [网关管理 API](../../reference/api/gateway.md)。
