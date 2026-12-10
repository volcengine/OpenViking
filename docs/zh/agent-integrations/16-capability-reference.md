<a id="compare-agent-integration-capabilities"></a>

# Agent 集成能力

本页说明各 OpenViking Agent 集成装好之后实际会做什么：Agent 能调用哪些工具，哪些事情会自动发生，退出、压缩或连不上服务端时哪些内容会保留。

用的是 Claude Code、Codex、Cursor 这类共享流程的宿主？看[基线](#shared-baseline)和[你的宿主与基线的差异](#host-differences)就够了。安装请从[选择 Agent 接入方式](./01-overview.md)开始。

<a id="integration-kinds"></a><a id="_1-3-grouping-by-form"></a>

## 三种集成方式

**共享流程的宿主**。一套 OpenViking flow 处理召回、profile、采集、提交和离线投递。编码宿主包括 [Claude Code](./02-claude-code.md)、[Codex 与 TraeCode CLI 2.0](./04-codex.md)、[Cursor](./12-cursor.md)、[TRAE 与 TRAE CN](./13-trae.md)、[ZCode](./23-zcode.md)、[Kimi Code](./24-kimicode.md)、[CodeBuddy Code](./20-codebuddy.md)、[Qoder CLI](./21-qoder.md)、[GitHub Copilot](./22-copilot.md)、[Antigravity](./25-antigravity.md)、[OpenCode](./10-opencode.md)、[DSH](./17-dsh.md) 和 [pi](./11-pi.md)。[OpenClaw](./03-openclaw.md)、[Hermes 目录插件](./05-hermes.md) 和 [magpie](#magpie) 也运行这套流程，保留各自的安装、身份和工具连接方式。

**自带实现的集成**。[VikingBot](../guides/17-vikingbot.md)、[LangChain / LangGraph](./07-langchain-langgraph.md) 和 OpenViking 网关使用独立实现。旧版 Hermes 内置 provider 保留旧行为；本页描述当前目录插件。

**只提供工具**。[MCP 客户端](./06-mcp-clients.md)、[Agent Plugins 插件包](./15-agent-plugins.md)和 [ov CLI](#ov-cli) 让模型或你自己调用 OpenViking，没有自动召回和捕获。

不想装任何东西时，还可以把客户端接到 [OpenViking 网关](../guides/15-gateway.md)：网关在模型请求链路上完成召回、保存和压缩，能填 Base URL 和 API Key 的客户端都能用。

<a id="reading-guide"></a><a id="_1-capability-overview"></a><a id="_1-2-automatic-hook-surface-driven-by-the-harness"></a>

## 一览

<a id="shared-baseline"></a><a id="自动行为"></a>

### 共享流程的基线

每个共享流程的宿主都这样工作：

| 时机 | 发生什么 | 默认 |
|---|---|---|
| 会话开始 | 注入开场上下文：用户 profile、记忆索引和 skill 清单；重放离线队列 | 开启 |
| 每次提问 | 召回相关上下文（记忆、资源和 skill），随这次提问交给模型 | 开启；带会话 ID，近 5 条消息内不重复注入 |
| 每轮结束 | 把新的对话捕获到 OpenViking 会话 | 开启 |
| 会话中 | 服务端按自动提交策略提交 | 待提交 100,000 token，或空闲 30 分钟 |
| 压缩前 | 捕获并提交 | 开启 |
| 压缩或恢复会话后 | 告诉模型完整会话保存在 OpenViking，可以用 `session_history` 查找 | 开启 |
| 会话结束 | 捕获并提交 | 开启 |
| 写入失败 | 存进本地离线队列，下次会话开始时重放 | 保留 7 天 |
| 文件工具访问 `viking://` | 拒绝，并提示改用 OpenViking 工具；shell 命令只附加提示 | 开启 |
| 工具与 skill | 服务端 MCP 工具；可用范围、随插件安装的 skill 和配置因宿主而异 | 见下文 |

会话中的自动提交依赖服务端版本和一项服务端配置，见[服务端会话与提交机制](#服务端会话与提交机制)。

<a id="host-differences"></a>

### 宿主差异

空白表示与基线相同。本表由各宿主模块及其 hook 清单生成（`node examples/memory-plugin-shared/host-table.mjs --deltas --lang zh`）。

<!-- host-deltas:start -->
| 宿主 | 会话结束时提交 | 压缩前提交 | profile 注入 | `session_history` | Peer | `viking://` 防护 |
| --- | --- | --- | --- | --- | --- | --- |
| Claude Code |  |  |  |  |  |  |
| Codex |  |  |  |  |  | 无 |
| Cursor | 实际不触发 |  |  |  |  | 仅拦读取 |
| TRAE | 无结束事件 | 无，只有压缩后事件 |  | 需指定会话 |  | 不拦写入 |
| TRAE CN | 无结束事件 | 无，只有压缩后事件 |  | 需指定会话 |  | 不拦写入 |
| Antigravity | 无结束事件 | 无压缩事件 |  |  |  | 无 shell 提示 |
| ZCode | 无结束事件 | 无压缩事件 |  |  |  | 仅拦读取 |
| Kimi Code |  |  | 首次提问时 | 需指定会话 |  | 仅拦读取 |
| CodeBuddy Code |  |  |  |  |  | 无 shell 提示 |
| Qoder CLI |  |  |  |  |  |  |
| GitHub Copilot |  |  |  | 需指定会话 |  |  |
| OpenCode |  |  | 首次提问时 |  |  | 不拦写入 |
| DSH |  |  |  |  |  |  |
| pi |  |  |  |  |  |  |
| Magpie | 无结束事件 | 无压缩事件 | 首次提问时 | 需指定会话 |  | 无 |
| OpenClaw |  |  | 首次提问时 | 需指定会话 | 对话对象 | 无 |
| Hermes |  |  | 首次提问时 | 需指定会话 | 对话对象 | 无 |
<!-- host-deltas:end -->

表格表达不了的差异：

- **Codex**：`SessionEnd` 需要 Codex 0.145 或更高版本。**TraeCode CLI 2.0** 运行 Codex 的宿主，版本不带 `SessionEnd` 时同样没有会话结束提交。
- **Cursor**：`sessionEnd` 只在关闭窗口时触发，那时 Cursor 已经不再运行 hook。
- **CodeBuddy Code**：headless `-p` 运行不触发 `SessionEnd`。
- **GitHub Copilot**：`--acp` 下每次提问后都触发 `sessionEnd`，所以每次提问都会提交。
- **OpenCode**：关闭插件自己的 MCP 服务时，`session_history` 也需指定会话。
- **OpenClaw** 召回需要对话访问授权；工具需要发送者，且 CLI 后端不可用。
- **Hermes** 自动行为需要 Node.js，HTTP MCP 工具无需 Node.js；服务端提交阈值默认 20,000 token。
- **magpie** 没有会话结束和压缩事件；工具在插件加载时发现，发现失败后需重载插件。
- **子代理** 因宿主而异，见[子代理](#子代理)。

会话结束或压缩前不提交的宿主由服务端的空闲提交兜底，见[退出时会发生什么](#退出时会发生什么)。

<a id="other-integrations-at-a-glance"></a>

### 不运行共享流程的集成

| 集成 | 工具 | 召回 | 开场上下文 | 提交 | 宿主压缩 |
|---|---|---|---|---|---|
| [OpenViking 网关](../guides/15-gateway.md) | 服务端 MCP 工具，名为 `openviking_<tool>` | 每条新消息 | soul 与 profile | 100,000 token 或空闲 30 分钟 | 网关写摘要 |
| [LangChain / LangGraph](./07-langchain-langgraph.md) | 默认 12 个 `viking_*` 工具 | middleware，每次模型调用前 | 无 | 按 `CommitPolicy`，默认不提交 | 不适用 |
| [MCP 客户端、Agent Plugins](#其他集成) | 服务端 MCP 工具 | 无 | 无 | 只有 `remember` | 不适用 |
| [ov CLI](#ov-cli) | 不经过 Agent，每个操作都是命令 | 无 | 无 | `ov session commit` | 不适用 |

## 两类能力

**Agent 可调用的工具**由模型决定是否调用，例如 `search`、`read`、`remember`。模型不调用，就不会发生任何事。只接 MCP 时，只有这一类能力。

**自动生命周期行为**由宿主事件触发，不需要模型请求，包括：提问到达模型前的召回、会话开场注入的 profile 和 skill 上下文、把每轮对话捕获到 OpenViking 会话，以及提交。hook、插件和原生扩展提供这类能力。

长期记忆只在**提交**（commit）之后才会从会话中抽取。已捕获但未提交的消息留在服务端会话里，要等之后的某次提交才会变成记忆。[捕获与提交](#捕获与提交)说明何时提交，以及退出时可能留下什么。

<a id="_1-1-active-tool-surface-agentic-calls"></a><a id="_2-shared-capability-core"></a>

## Agent 可调用的工具

<a id="_2-1-server-side-mcp-tool-surface"></a>

### 服务端 MCP 工具

所有 MCP 集成都使用服务端定义的工具，不再维护各自的工具列表。多数编码宿主通过本地代理读取 `~/.openviking/ovcli.conf`；OpenClaw 为每个请求者解析 HTTP 连接，Hermes 使用 profile 中的 HTTP MCP 配置，magpie 在加载时将服务端工具列表桥接为 Magpie 工具。服务端升级可增加工具，无需插件发版；重新连接或重载客户端即可发现。当前服务端有 28 个工具，参数见 [MCP 工具与协议](../guides/06-mcp-integration.md#可用的-mcp-工具)。

| 分组 | 工具 |
|---|---|
| 检索与浏览 | `find`、`search`、`rule_search`、`read`、`download`、`list`、`tree`、`grep`、`glob` |
| 会话历史 | `session_history` |
| 写入 | `remember`、`write`、`edit`、`add_resource`、`add_skill` |
| 删除 | `forget` |
| 隐私配置 | `privacy_tree`、`privacy_resolve`、`privacy_upsert` |
| 外部 MCP 工具 | `find_mcp_tools`、`invoke_mcp_tool` |
| 监听资源 | `list_watches`、`cancel_watch`（商业版暂不支持） |
| 账户与权限 | `list_users`、`list_groups`、`get_acl`、`set_acl` |
| 状态 | `health` |

使用前需要了解的行为：

- **`remember`** 会创建一个名为 `mcp-store-<id>` 的一次性会话，写入消息后立即提交。它是唯一会提交的 MCP 工具。提交被接受后它立刻返回，结果里带后台记忆提取任务的 `task_id`；提取过程再决定新建或更新哪些记忆。没有任何 MCP 工具会提交 Agent 当前的对话，那是自动 hook 的工作。
- **`find` 与 `search`**：`find` 是不带会话上下文的快速检索。`search` 可以传 `session_id`，并做意图分析（`retrieval.enable_intent`，默认开启）。`find` 传 `context_type="skill"` 时，每个 skill 包只返回一条命中，指向它的 `SKILL.md`，范围包括用户自己的和账户共享的 skill。
- **`session_history`** 在已保存的会话中查找和读取原始对话，压缩后的会话历史提示就指向它。
- **`privacy_*`** 查看和保存 API key、token 等隐私字段。`privacy_tree` 只返回 <code v-pre>{{ov_privacy:…}}</code> 引用，不返回明文；需要真实值时用 `privacy_resolve`。
- **`find_mcp_tools` 与 `invoke_mcp_tool`** 检索并调用在 OpenViking 中注册的外部 MCP 工具。上游工具可能有外部副作用，调用不重试。
- **`write` 与 `edit`** 只能写 `viking://resources`、`viking://user` 和 `viking://agent`。新文件的扩展名必须是 `.md`、`.txt`、`.json`、`.yaml`、`.yml`、`.toml`、`.py`、`.js` 或 `.ts`。用户的 `skills/`、`peers/`、`privacy/` 和 `sessions/` 目录只读。写入 `viking://agent/skills` 不会被拒绝，但会跳过 skill 安装流程，skill 请用 `add_skill`。
- **`add_resource` 传本地路径**时返回一个签名上传 URL（默认 600 秒有效）。模型需要把文件上传到这个 URL，例如用一条 shell 命令；上传后自动开始入库。远程 URL 会直接入库。
- **`forget`** 删除传入的任意 URI，默认不递归。它不检查 URI 是记忆、资源还是 skill，见[写入与删除限制](#写入与删除限制)。
- **Schema** 在服务端启动时被展平，只接受 OpenAPI 3.0 子集的客户端（如 Gemini）也能加载。校验仍按原始签名进行，例如 `read` 也接受单个字符串。所有客户端拿到的 schema 相同。
- **身份**的解析方式与 REST 请求相同，见[认证](../guides/04-authentication.md)。

<a id="可调用工具"></a>

### 各集成的工具

| 集成 | Agent 可调用的工具 |
|---|---|
| 共享流程的宿主 | 服务端 MCP 工具，带宿主自己的 MCP 命名空间 |
| OpenCode | 名为 `openviking_<tool>` |
| DSH | 名为 `mcp__openviking__<tool>` |
| pi | 名为 `openviking_<tool>`，MCP 握手成功后注册 |
| GitHub Copilot | 名为 `openviking-<tool>` |
| Qoder CLI | 通过 `mcp_call` 懒加载 |
| [OpenClaw](#openclaw-工具) | 服务端工具名为 `openviking__<tool>`；需要带发送者的请求者，CLI 后端不可用 |
| [Hermes](#hermes-工具) | 向导写入 MCP 连接后提供 `mcp__openviking__<tool>` 服务端工具 |
| [magpie](#magpie) | 插件加载时桥接服务端工具；前缀随安装方式变化 |
| OpenViking 网关 | 服务端 MCP 工具，名为 `openviking_<tool>`，由网关执行 |
| MCP 客户端、Agent Plugins | 服务端 MCP 工具 |
| ov CLI | 每个操作都是显式命令，不经过 Agent |

几处需要知道的细节：

- **DSH** 每个 DSH profile 只运行一个 MCP 代理，所以工具调用带的是进程级 actor peer，`remember` 也不绑定 DSH 会话。召回、捕获和提交仍按会话解析 peer。
- **pi** 只在会话未被 bypass、且 `/mcp` 握手返回了工具列表时注册工具。握手失败时，本次会话没有 OpenViking 工具，但召回、同步和 takeover 照常进行，后续轮次会重试握手。`mcpEnabled: false` 会关闭这条桥接。root API key 访问 `/mcp` 会得到 403，所以凭据链最终落到 `ov.conf` 的 `server.root_api_key` 时，会话里没有工具。
- **Codex** 只把 `.mcp.json` 的 `env_vars` 中列出的环境变量传给 MCP 服务。

### 各 Agent 的 Rule 检索

Rule Search 是执行受约束的操作或回复前，由模型按需调用的只读检查。`task_context` 应包含用户目标、计划操作与相关事实；`rule_probability_threshold` 默认 `0.65`。返回结果保留完整 Rule。调用方仍需逐条检查 `applies_when`、`exception` 和 `content`，并遵守所有适用 Rule。工具不可用或请求失败，不代表没有适用 Rule。

| 集成 | 注册的工具名 |
|---|---|
| 共享流程的宿主（下面单列的除外）、Agent Plugins、其他 MCP 客户端 | 服务端 `rule_search`，带宿主的 MCP 命名空间 |
| DSH / Desktop | `mcp__openviking__rule_search` |
| OpenCode、pi、VikingBot | `openviking_rule_search` |
| VikingBot 通过 MCP | `mcp_<server_name>_rule_search` |
| Microsoft Agent Framework 通过 MCP | 动态发现的 `rule_search`，可带配置的前缀 |
| OpenClaw | `openviking__rule_search` |
| Hermes 目录插件 | `mcp__openviking__rule_search` |
| Open WebUI | `ov_rule_search` |
| LangChain / LangGraph | `viking_rule_search` |
| Magpie | 服务端 `rule_search`，前缀随 Magpie 安装方式变化 |

升级到提供 `rule_search` 的服务端后，重新连接 MCP 客户端。编码宿主插件、OpenClaw 和 Agent Plugins 随包提供共享的 `openviking-rule-search` skill；没有随包 skill 的宿主仍能发现工具。宿主工具权限仍然生效。Rule search 是按需调用的工具，不会自动逐轮检查。

Hermes 的 catalog 安装固定在指定 commit，需要更新 catalog pin 才能收到新插件；旧版内置 provider 保留原工具集。

### OpenClaw 工具

OpenClaw 2026.8.1 或更高版本直接连接 `/mcp`，工具使用 `openviking__` 前缀。插件不再注册旧原生工具、归档工具或调试工具。通过 `openviking__session_history` 读取已存会话，通过宿主的 `tools.deny` 或 `mcp.servers.openviking.toolFilter` 控制工具列表。

连接解析器需要带发送者 ID 的请求者；无发送者的运行和 CLI 后端没有工具。`sender` 模式下工具带当前发送者 peer，`assistant` 和 `none` 模式下不带。见 [OpenClaw 升级说明](./03-openclaw.md#升级说明)。

### Hermes 工具

Hermes 目录插件使用当前 profile 的 `config.yaml` 中的 `mcp_servers.openviking`。升级后运行 `hermes memory setup openviking` 创建该连接。工具名为 `mcp__openviking__<tool>`，包括服务端写入和删除工具，在各平台、定时任务和子代理中都可用。HTTP MCP 不需要 Node.js，自动召回和采集需要。工具调用携带配置的 agent peer，与按 actor 限定召回时的当前发送者身份独立。见 [Hermes 迁移说明](./05-hermes.md#upgrade-notes)。

<a id="_3-5-type-boundaries-for-writes-and-deletes"></a><a id="_3-5-1-write-boundary"></a><a id="_3-5-2-delete-boundary"></a>

### 写入与删除限制

无论删除来自哪个工具或命令，服务端都做同样的检查：

- 调用方需要对该 URI 有 manage 权限；正在被删除的用户会被拒绝。
- `viking://` 和 `viking://user` 不能删除。删除 `viking://resources`、`viking://agent` 或整个用户根（如 `viking://user/<id>`）需要 ROOT 角色。非 root 调用方不能写 `viking://temp` 根。
- 调用方的 actor-peer 视图中不可见的 URI 会被拒绝。

这些检查保护的是命名空间，不区分内容类型。按类型的限制来自客户端：

| 入口 | 能删除 | 客户端限制 |
|---|---|---|
| MCP `forget`（所有 MCP 集成，包括共享流程的宿主） | 传入的任意 URI | 除非 `recursive=true`，否则不递归；不检查类型或分数 |
| `ov rm` | 任意 URI | 不确认；`-r` 递归删除 |
| `ov tui` 的 `d` 键 | 根目录和 scope 目录以外的任意 URI | 需要确认 |
| LangChain `viking_forget` | 任意 URI | 默认不提供 |
| Open WebUI | 无 | 没有删除工具 |

- **OpenClaw 和 Hermes** 现在使用服务端 MCP `forget`。旧客户端对特定上下文文件或高分搜索结果的限制不再适用；遵循宿主工具权限和服务端访问检查。
- **LangChain `viking_forget`**：只在 `profile="admin"` 或 `allow_forget=True` 时提供；`recursive` 由模型决定。

创建、安装或替换 skill 使用 MCP `add_skill`、`ov add-skill` 或 `POST /api/v1/skills`；`add_resource` 拒绝 skill URI。删除 skill 使用 `ov skills remove` 或 `DELETE /api/v1/skills/{name}`。MCP `forget` 和 `ov rm` 可以删除 skill 目录，但会留下其 privacy 配置。见[技能](../api/04-skills.md)。

<a id="_3-dimensions-in-detail"></a><a id="_3-2-automatic-recall-and-injection"></a>

## 自动召回与会话开场上下文

<a id="_3-2-1-mechanism-foundation-one-shared-pipeline-two-server-side-paths"></a>

### 召回请求如何到达服务端

共享流程的宿主依次尝试最多三种请求。对聊天对象类型的宿主（OpenClaw 和 Hermes），按 actor 限定的召回不会回退到更宽范围：任何限定请求失败，包括 400、422、404、服务端错误和超时，都返回空上下文。

1. **context 检索**。`POST /api/v1/search/search`，带 `mode: "context"`、`purpose: "coding"` 和会话 ID。预算、配额、查询扩写和摘要选项只在你配置后才发送；否则使用服务端默认值，包括 1,600 token 的注入预算（`max_tokens`）。
2. **旧版 recall**。Context 检索不可用时，插件可回退到 `/api/v1/search/recall`。Context 请求返回 HTTP `400` 或 `422` 时，本轮召回结束。Codex 和 Claude Code 会在 hook 提示中显示服务端错误，其他宿主将错误写入 stderr。
3. **普通 find**。最后一步，插件对 `viking://~/memories` 和 `viking://~/skills` 执行 `find`，在本地排序，并按自己的 token 预算装填。`recallTokenBudget`、`recallMaxContentChars` 和 `recallPreferAbstract` 只在这一步生效。

共享流程默认的 context 检索从已存事实、资源和 skill 中返回上下文；资源以摘要呈现，模型按需读取全文。OpenClaw、Hermes 和 magpie 同样如此。Hermes 已退役的 `recall_resources` 开关不再控制该范围，网关默认也检索这些类别。

服务端对会话 ID 有两种处理方式：

- **context 模式**（context 检索和旧版 recall）根据对话扩写查询，并为每个会话维护一份已注入记忆的台账。扩写需要同时满足：`retrieval.enable_intent` 开启（默认开启）、会话中已有消息、存在归档概览或当前消息。原始查询始终排第一，后面最多追加三条规划出的查询。
- **List 模式**（未传 `mode` 时的默认值）允许意图分析替换查询，不使用上下文注入账本。显式 MCP 搜索按工具参数执行；共享流程的自动召回使用 context 模式。

跨轮去重（`dedup_turns`）：

- 服务端在 context 模式下的默认值是 **0**，即关闭。共享流程发送 5（`recallDedupTurns`）。直接调用 API 时必须自己发送 `dedup_turns`，只带会话 ID 不会开启去重。
- 窗口按消息条数计算，不按对话轮。同时捕获用户和助手消息时，5 大约覆盖两轮。
- 关闭自动捕获但开启召回时，消息数不会增长，已注入过的记忆会在整个会话里一直被抑制。设置 `OPENVIKING_RECALL_DEDUP_TURNS=0` 可以关闭去重。
- OpenClaw 现在从 `before_prompt_build` 调用共享流程，使用相同的跨轮去重，并为本轮重试缓存已接纳的上下文块。聊天对象类型的宿主将当前 peer 纳入召回缓存和重复提问判定，不同发送者的相同提问会分别查询。

<a id="_3-2-2-decision-matrix"></a>

### 各集成的召回方式

下表是默认路径，开启[召回摘要](#召回摘要)后请求会有变化。查询内容是用户的提问，去掉集成自己之前注入的块；共享流程还会应用 `recallQueryFilters` 和 `minQueryLength`，同一个提问事件投递两次（事件 ID 相同，或 500 ms 内文本相同）时只答复一次。

| 集成 | 触发时机 | 上下文放在哪里 |
|---|---|---|
| 共享流程的宿主 | 每次提问 | 宿主提问 hook 的附加上下文（如 `additionalContext`），用 `<openviking-context>` 包裹 |
| Antigravity | 每个用户轮的第一次模型调用；工具循环中的后续调用和被动唤醒跳过 | `systemMessage` step，留在对话中 |
| OpenCode | 每次提问一次 | 存进消息 metadata，每个模型 step 复用，不发新请求 |
| DSH | 每个 `agent/pre-step` | 追加为一条用户消息 |
| pi | 每个 `context` 事件 | 前置到最后一条真实用户消息，本轮提问拿到本轮的记忆 |
| OpenClaw | `before_prompt_build`，每次提问一次 | 通过 `prependContext` 返回 `<openviking-context>`；重建本轮提示词时复用 |
| Hermes | `prefetch` | 将共享 `<openviking-context>` 返回给 Hermes，用于当前请求 |
| magpie | `onRequest` 中符合条件的新用户轮次 | 附加到用户消息，并在后续请求中于原位置重放 |
| OpenViking 网关 | 每条新的用户消息 | 附加在这条消息末尾 |

<a id="_3-2-3-profile-opening-injection"></a>

### 会话开场上下文

共享流程的宿主在会话开始时注入一个 `<openviking-context>` 块，包含用户 profile（`viking://user/<space>/memories/profile.md`）、`preferences/` 和 `entities/` 记忆的索引，以及 `<available-skills>` skill 清单。会话带有 actor peer 时，还会加入 `viking://user/<space>/peers/<peer>/memories/` 下的同名文件：profile、preferences 和 entities 没有消息范围，所以即使在 peer 会话中，抽取也会把用户本人的事实写到用户根目录。用户根目录在前；peer profile 是第二个 `<user-profile>` 元素，并去掉与用户 profile 相同的行；两个根目录共用同一份预算：

```text
<openviking-context source="session-start">
<user-profile uri="viking://user/default/memories/profile.md">...</user-profile>
<available-memories>...</available-memories>
<available-skills>
  OpenViking skills (stored in OpenViking, not local files). Before following one, read <dir>/<name>/SKILL.md with the OpenViking read tool.
  viking://user/default/skills/
    - pr-review — Review a pull request against the team checklist.
  viking://agent/skills/
    - deploy-runbook — Shared deployment runbook for the payments service.
</available-skills>
</openviking-context>
```

开始事件无法向模型传递上下文的宿主（Kimi Code、OpenCode、OpenClaw、Hermes 和 magpie）在首次提问时注入。压缩导致上下文丢失后，下次提问重新发送。聊天对象类型的宿主共享用户根目录上下文，每个 peer 首次出现时补充其 profile；压缩后清空已注入 peer 的记录。profile 和召回请求并发执行。pi 将 profile 放入 system prompt；网关在新对话开头放入 soul（`soul.md`）和 profile。

预算与限制：

- `profileTokenBudget`（默认 10,000 token）覆盖 profile 和记忆索引，profile 占一半：先放用户 profile，peer profile 使用剩余部分，剩余不足 200 token 时只放一行指向其 URI 的提示。两个根目录分摊索引预算。profile 超长时保留前 8 行和结尾；清单超长时以 `... +N more` 结尾。token 估算中，CJK 字符按 1.5 token 计，其他文本按每 4 个字符 1 token 计。
- `skillCatalogTokenBudget`（默认 1,200 token，`OPENVIKING_SKILL_CATALOG_TOKEN_BUDGET`）是 skill 清单的独立预算。`skillCatalog`（`OPENVIKING_SKILL_CATALOG`）或把预算设为 0 都会关闭清单。
- 清单来自一次 `GET /api/v1/skills` 请求。用户自己的 skill 排在前面，与用户 skill 同名的账户 skill 不再列出。每条描述截到约 40 token。描述放不下时只列名称；名称也放不下时以 `... +N more` 结尾，或缩成一行数量。服务端没有该接口时不注入清单。
- `sessionStartMaxBytes` 按 UTF-8 字节限制整个块：Claude Code 和 Codex 为 9,500，因为这两个宿主会把超过约 10,000 字符的 hook 输出存成文件，只显示预览；ZCode 为 20,000，因为它会丢弃超过 32 KB 的输出；其他宿主不设上限。超出上限时，先去掉记忆索引，再去掉 skill 清单。

恢复会话时，profile 没有变化就不会再次发送。开启 `resumeArchiveInject`（默认关闭）后，压缩或恢复会话时还会把该会话最近一次归档的概览加入这个块，最多占 `sessionStartMaxBytes` 的一半。压缩或恢复会话之后，会话历史提示（`sessionHistoryPointer`，默认开启）告诉模型 OpenViking 保存着完整会话以及如何在其中查找；第一个答复能到达模型的事件会送出它。

<a id="_3-2-4-timeout-and-budget-chain"></a>

### 超时与预算

服务端的查询扩写在 5 秒后停止（`retrieval.recall_intent_timeout_s`），摘要改写在 30 秒后停止（`retrieval.recall_rewrite_timeout_s`）。共享流程在开启扩写时把 context 请求超时提高到至少 15 秒，请求摘要时至少 45 秒，让客户端能等完服务端的每个阶段。修改这些值见[调整召回延迟](./19-recall-tuning.md#请求超时)。

同一个宿主事件的所有请求共用一个截止时间，它按事件写在宿主的 `host.mjs`（`budgets`）中，以落在宿主的 hook 超时之内，所以各请求的超时加起来不会超出它。提问事件的预算：Claude Code 20 秒，Codex 125 秒（包含本地压缩器），pi 25 秒，其他 hook 宿主 17 秒。

OpenClaw 将召回超时映射为 flow 的 prompt 预算。Hermes 保留 4 秒召回设置，并将每个 Node.js 事件进程的时限设在宿主 8 秒 prefetch 上限以内。magpie 将 prompt 工作限制在网关 hook 预算内（默认 1 秒），单次请求最低时限为 100 ms。这些宿主不再使用旧 OpenClaw/Hermes 的 4,000 字符注入上限。

<a id="_3-2-5-recall-digest"></a>

### 召回摘要

召回摘要让模型先把召回结果改写成一份带引用的简短要点，再交给 Agent。

**服务端**。context 检索接受 `rewrite`（`false`、`true` 或 `"auto"`，默认 `false`）和 `rewrite_max_bullets`（默认 6，范围 1–20）。服务端使用 `query_planner` 模型；`rewrite=true` 且未配置 `query_planner` 时回退到主 `vlm`，`"auto"` 只在配置了 `query_planner` 时执行。摘要以 `OpenViking memory digest:` 开头，每个要点一行 `- `。每个要点最多 500 字符，必须引用结果中的一个 `viking://` URI；没有有效引用的要点会被丢弃。模型判断没有相关内容时，服务端返回 `stats.rewrite="no_relevant"` 和空块，这一轮不记入去重台账。超过 30 秒时，服务端返回未改写的块。

**插件**。`OPENVIKING_RECALL_COMPRESS` 或共享配置中的 `recallCompress` 选择模式，`recallRewrite` 仍可作为别名使用。

| 模式 | 行为 |
| --- | --- |
| `off` | 不生成摘要 |
| `server` | 发送 `rewrite: true`，优先使用服务端摘要 |
| `client` | 使用本地压缩器；仅 Claude Code 和 Codex |
| `auto` | Claude Code 和 Codex 有本地压缩器时使用它，否则发送 `rewrite: "auto"`。其他集成发送 `rewrite: "auto"` |

所有集成默认 `off`。共享流程的宿主，包括 OpenClaw、Hermes 目录插件和 magpie，在服务端支持 context-search rewrite 且宿主预算允许时支持服务端摘要；旧 Hermes 内置 provider 不支持。旧值 `1` 和 `0` 分别等同于 `auto` 和 `off`。`no_relevant` 结果会取消注入，不回退到原始块。

本地压缩器（`client` 和 `auto` 使用）：

- **Claude Code** 用 `claude --version` 检测 `claude`（结果缓存 7 天），执行 `claude -p --model sonnet --effort low --strict-mcp-config`。子进程超时默认 110 秒（`recallCompressTimeoutMs`），但提问 hook 的预算可能更早结束它。少于 1,500 字符的输入不压缩。引用的 URI 按编辑距离匹配回真实的结果 URI，无法匹配的要点会被丢弃。失败时注入本地格式化的结果，或注入渲染好的块。
- **Codex** 从 `~/.codex/models_cache.json` 选择模型（优先 `gpt-5.3-codex-spark`，其次低 effort 的 `gpt-5.6-luna`；缓存 7 天），在只读的临时沙箱中执行 `codex exec`，默认超时 110 秒。运行失败一次后，本地压缩停用到下一次 `SessionStart`。输出上限 4,000 字符；失败时的回退方式与 Claude Code 相同。
- **DSH** 通过发起提问的 Agent 自己的 LLM 服务执行一次模型调用。

这些设置只作用于自动召回。模型显式调用 MCP `search` 时，使用它自己传入的参数。另见[调整召回延迟](./19-recall-tuning.md)。

<a id="_3-2-6-injection-backflow-protection"></a>

### 避免注入内容被重复捕获

注入上下文使用 `<openviking-context>` 等固定标签，共享采集在保存轮次前去掉这些块，也去掉摘要块、元数据围栏和时间戳前缀。OpenClaw 还清洗自己的发送者包装和压缩器消息。Hermes 现在与其他共享流程宿主一样采集自身工具调用和结果，旧的只读工具过滤已移除。

<a id="_3-3-session-and-commit-lifecycle"></a>

## 捕获与提交

<a id="_2-3-server-side-session-and-commit-semantics"></a><a id="_3-3-1-mechanism-foundations"></a>

### 服务端会话与提交机制

- **会话隐式创建**。服务端收到某个会话的第一条消息时创建该会话；带该会话 ID 的第一次 context 模式召回也会创建。
- **提交分两个阶段**。`POST /api/v1/sessions/{id}/commit` 在第一阶段归档消息后返回。响应中带有第二阶段（记忆抽取）的 `task_id`，抽取在后台运行。提交请求成功不代表抽取已经完成。
- **`keep_recent_count`** 控制提交后保留的近期消息数。服务端和共享流程默认 0，包括 OpenClaw、Hermes 和 magpie。pi takeover 发送最近 3 个用户轮对应的消息数。OpenClaw 原有的保留策略配置已退役。
- **自动提交策略**。会话可以带一个自动提交策略：服务端在每次写入消息时以及设置策略时检查的待提交 token 阈值，以及一个空闲超时。策略可以通过 `POST /api/v1/sessions`、`PATCH /api/v1/sessions/{id}/config`、SDK、`ov session new --auto-commit-policy-json` 与 `ov session config set` 设置，也可以通过 `server.user_config_defaults.auto_commit_policy` 为所有新会话设置。策略需要 OpenViking 服务端 0.4.13 或更高版本，为已有会话设置策略需要 0.4.14。共享流程在会话第一次写入后才设置策略，所以服务端早于 0.4.14 时，会话只在压缩或会话结束时提交。空闲超时还需要服务端开启 `memory.session_auto_commit.enabled=true`：它默认 `false`，关闭时空闲扫描器不会启动；火山引擎托管的 OpenViking 服务默认已开启。
- **批量写入**。共享流程每次 `POST /messages/batch` 最多发送 100 条消息，与服务端上限一致；批量接口返回 404 或 405 时改为逐条发送。
- **大块工具输出单独存放**。服务端把超过 20,000 字符的工具输出移到单独的记录中，留下 `tool_output_ref`。插件把自己的上限（`captureToolMaxChars`）提高到 1,000,000，只作为兜底。

<a id="_3-3-2-regular-commit-triggers"></a>

### 各集成何时提交

共享流程的规则：

- **轮次结束**时捕获宿主 transcript 中位于会话游标之后的轮次。游标只越过服务端已接受或离线队列已接收的消息。
- **会话中**由服务端提交。会话第一次写入后，插件为会话设置一次[自动提交策略](#服务端会话与提交机制)：`commitTokenThreshold` 个待提交 token（默认 100,000）和 `commitIdleSeconds` 秒空闲（默认 1,800；0 表示不设，低于 300 的值按 300 计）。插件自己从不检查阈值。
- **压缩前**插件捕获并提交，除非 `autoCommitOnCompact` 为 `false`。宿主可能还在写最后一条助手消息时，这条消息留给下一次捕获。
- **会话结束时**插件捕获并提交。
- **会话开始时**插件重放离线队列，除非捕获已关闭。

哪些宿主缺少会话结束或压缩前提交，见[宿主差异](#host-differences)。其他细节：

| 集成 | 细节 |
|---|---|
| Claude Code | `SubagentStop` 捕获并提交子代理自己的会话。`PreCompact` 始终在 hook 内运行，因为宿主紧接着就会重写 transcript |
| Codex、TraeCode CLI 2.0 | `SessionEnd` 始终在分离的 worker 中运行，Codex 默认只给它 1 秒，最多 3 秒。`PreCompact` 在 hook 内运行 |
| Kimi Code | `Interrupt`（Kimi Code 在取消的轮次后触发它而不是 `Stop`）像 `SessionEnd` 一样捕获并提交，在 hook 内运行，预算 2 秒 |
| GitHub Copilot | Copilot 在 `agentStop` 之后稍晚才把每一轮写进 transcript：交互式 TUI 中分离的捕获进程仍能读到它；headless `-p` 运行中回复随 `sessionEnd` 的捕获发出 |
| pi | `/viking commit` 立即提交。开启 takeover 时由 takeover 负责提交：插件不设服务端策略，takeover 按自己的 token 阈值提交 |
| OpenClaw | 会话中执行服务端策略；`before_compaction`、重置和 `session_end` 提交。压缩由 OpenClaw 管理。 |
| Hermes 目录插件 | 服务端策略默认阈值 20,000 token；压缩前和会话结束时提交；重置、分支和恢复会话时结束旧会话。非主上下文跳过自动写入。 |
| magpie | 仅服务端 token 和空闲策略；没有会话结束事件，不再每轮提交。短对话依赖服务端开启空闲提交。 |
| OpenViking 网关 | 待提交 100,000 token 时提交，保留最近 10 条消息；空闲 30 分钟提交。也可以改由服务端提交 |
| ov CLI | `ov session commit`；`ov add-memory` 会创建、写入并提交自己的会话 |

<a id="_3-3-3-shutdown-method-×-harness-outcome-matrix"></a>

### 退出时会发生什么

在有会话结束事件的宿主上，正常退出会捕获剩余内容并提交。[宿主差异](#host-differences)中“会话结束时提交”一列不为空的宿主（以及 0.145 之前的 Codex）不提交会话的最后一段：已捕获的消息留在服务端会话中，等服务端的[空闲提交](#服务端会话与提交机制)或同一会话之后的某次提交。插件已经随策略发送了空闲时间，客户端不需要额外设置。

`kill -9` 或崩溃之后没有任何集成会提交，空闲提交是唯一的兜底。各宿主特有的退出行为：

| 集成 | 退出时 |
|---|---|
| Claude Code | `SessionEnd` 把提交交给自成进程组的分离 worker，SIGHUP 不会终止它 |
| Codex | 连按两次 Ctrl+C 属于正常退出，会触发 `SessionEnd`；只按一次不会 |
| Qoder CLI | `SessionEnd` 在 `/exit` 和 headless `-p` 运行结束时触发 |
| GitHub Copilot | `sessionEnd` 在 `/exit` 和 headless `-p` 运行结束时触发；在第一次提问前就关闭的会话没有 `sessionEnd` |
| OpenCode | 删除会话时提交 |
| DSH | `session/dispose` 给每个会话一次 3 秒预算内的提交。第二次 Ctrl+C 会强制退出，跳过提交。Web 形态下关闭浏览器标签页不会触发 teardown |
| pi | `session_shutdown` 在 3 秒预算内提交，takeover 开启时除外 |
| OpenClaw | `session_end` 采集并提交；压缩由单独事件处理 |
| Hermes 目录插件 | 会话结束回调通过共享流程采集并提交 |
| magpie | 没有结束事件；已采集消息等待服务端策略 |
| LangChain、Open WebUI、Agent Plugins、MCP 客户端 | 没有会话 hook。MCP 代理退出时发送的 `DELETE /mcp` 只关闭协议会话。LangChain 依赖调用方的 `close()` |

<a id="_3-3-4-pending-queue-offline-compensation-comparison"></a>

### 离线重试

| 集成 | 写入失败时 |
|---|---|
| 共享流程的宿主 | 磁盘队列，会话开始时重放，保留 7 天 |
| OpenClaw | 插件独立离线队列；轮次既未发送也未持久化入队时，`commitTurn` 让宿主重试 |
| Hermes 目录插件 | `$HERMES_HOME/openviking/` 下按 profile 隔离的队列；保留一个迁移版本恢复旧待提交标记 |
| magpie | 独立离线队列；后续请求补采集漏掉的回复或重启前未完成的工作 |
| OpenViking 网关 | 不重试；结束的轮次保存失败时，由下一轮结束时补上 |
| LangChain | 提交失败时在下一次 record 时重试，只保存在内存中。部分写入会抛出 `OpenVikingPartialWriteError`，附带计数，调用方可据此重试剩余消息 |
| 日志导入 | SQLite 游标库，崩溃后核对服务端消息数 |

共享流程的离线队列：

- 编码宿主默认使用 `~/.openviking/pending`。OpenClaw、Hermes 和 magpie 使用各自的状态与队列目录，也隔离召回缓存。每次会话开始最多重放 50 条（Kimi Code 为 2 条），每条最多尝试 3 次；某条失败时停止重放以保证顺序。捕获新轮次前会先重放本会话已排队的条目，只有这些条目仍发不出去时，新轮次才排在其后进入队列。
- 投递保证为**至少一次**。服务端接受写入但确认丢失时，重试可能重复一条消息；稳定的 `turn_id` 元数据不提供服务端幂等保证。
- 网络错误、408、429、5xx，以及不是服务端应答的 2xx（如网关的登录页）入队；其他 4xx 不入队，服务端拒绝的内容不再发送。
- 因凭据被拒或无法入队的写入留给下一次捕获。

<a id="_3-3-5-subagent-session-comparison"></a>

### 子代理

| 集成 | 子代理处理 |
|---|---|
| Claude Code | 每个子代理有自己的会话 `cc-<id>__subagent-<agent_id>`。`SubagentStop` 发送它的 transcript 并提交 |
| OpenCode | 子代理使用 `oc-<parent>__subagent-<child>` 会话 |
| DSH | 子代理的事件进入它自己的子会话 |
| 其他编码宿主 | 不采集子代理；GitHub Copilot 也不给子代理注入召回 |
| Hermes 目录插件 | 定时任务、子代理和 flush 上下文可召回并使用已配置的 MCP 工具，包括写入；跳过自动采集、提交和原生上下文镜像 |
| OpenClaw | 独立会话 ID 使用独立 flow 状态，可通过 `bypassSessionPatterns` 排除；没有发送者的运行没有 MCP 工具 |
| 日志导入 | Claude Code 适配器跳过 sidechain 和 meta 记录，子代理对话不会导入 |

`skipSubagentSessions` 在支持子代理捕获的集成上关闭它。

<a id="_3-4-compaction-takeover"></a><a id="_3-4-1-decision-matrix"></a>

## 宿主压缩

宿主缩减上下文时，共享流程先采集并提交，由宿主生成摘要；缺少事件的情况见[宿主差异](#host-differences)。压缩后向模型提示 `session_history`，并按需重新注入 profile 上下文。OpenClaw 和 Hermes 使用该行为。pi 仍可通过可选 takeover 替换宿主摘要，网关则自己生成摘要。

| 集成 | 差异 |
|---|---|
| pi | 开启 takeover 时，提交并等待归档概览，用它替换 pi 的摘要；失败时 pi 照常压缩 |
| OpenClaw | 宿主原生压缩；之前由共享流程提交，之后重新注入 profile |
| Hermes 目录插件 | 压缩前提交；压缩后的会话携带恢复标记开始 |
| OpenViking 网关 | 对话用到模型上下文窗口的 90% 时，让同一个模型写摘要替换较早的内容，任何客户端都适用 |

<a id="_3-4-2-pi-takeover"></a>

### pi takeover

- **改变了什么**。pi 自己的历史不会被修改。扩展改写每次 `context` 事件中发送的消息：边界之前的内容合并成一条合成用户消息 `[OpenViking Session Context]`，内容是截到 3,000 token 的归档概览。它的时间戳取第一条保留消息之前的时刻，让发给 provider 的请求保持稳定，prompt 缓存继续生效。
- **何时运行**。由 token 压力触发，而不是 pi 的压缩事件：约 30,000 token，保留最近 3 个用户轮。提交时把这 3 轮对应的确切消息数作为 `keep_recent_count` 发送。
- **摘要来源**。该次提交产生的归档概览，每 2 秒轮询一次，最多 15 次。边界作为 `ov-takeover` 条目存在 pi 的 branch 中，重启后仍然有效。
- **何时回退**。指纹不匹配、历史短于边界或缺少概览时，pi 使用完整历史。如果概览一直为空，边界不移动，待提交计数归零，重新累积后再试。
- **pi 自己的压缩**。takeover 成功时，`session_before_compact` 把 OpenViking 摘要返回给 pi。没有 `firstKeptEntryId` 时，pi 执行默认压缩。

<a id="_3-4-3-openclaw-contextengine"></a>

### OpenClaw 上下文引擎

插件保留 context-engine 槽位以接收可靠的轮次投递。`assemble()` 原样返回 OpenClaw 消息，`compact()` 委托宿主。召回仅通过需要对话访问授权的 `before_prompt_build` 运行。`commitTurn` 确认成功发送或持久化入队的轮次，其他情况抛出以便 OpenClaw 重试。独立 runner 仍可使用 `afterTurn`。

迁移期间仍接受 `contextManagementMode=openviking`，但按 native 模式运行并提示。通过 `openviking__session_history` 读取已存会话；插件不再替换历史或轮询归档摘要。

<a id="_3-4-4-pi-vs-openclaw-takeover"></a>

### pi takeover 与 OpenClaw

pi 保留可选的归档接管功能。OpenClaw 将历史和压缩交给宿主，context-engine 注册用于可靠采集，不接管上下文。

<a id="_3-6-degradation-and-fault-tolerance"></a><a id="_3-6-1-decision-matrix"></a>

## 服务端不可用时

召回出错时，宿主可以在没有注入记忆的情况下继续。但请求仍可能让提问一直等到请求结束或到达截止时间；出错后能继续，不代表不用等待。

| 集成 | 服务端不可达 | 等待 |
|---|---|---|
| 共享流程的宿主 | 不注入，捕获进入离线队列 | 最多到事件预算 |
| OpenClaw | 召回返回空上下文；可重试写入进入离线队列 | 事件预算；宿主重试未确认的 `commitTurn` 投递 |
| Hermes 目录插件 | 召回返回空上下文；可重试写入进入 profile 队列 | 事件进程在宿主 8 秒 prefetch 上限前结束 |
| magpie | 模型请求继续；工具发现失败后需重载才重新获得工具 | prompt 工作受网关 hook 预算限制 |
| OpenViking 网关 | 请求照常转发，只是不带记忆 | 召回最多等 2 秒 |
| ov CLI | 多数命令以状态码 1 退出；表格模式的 `ov status` 和 `ov health` 即使不健康也退出 0 | 不适用 |

共享流程的细节：

- flow 报告错误而不阻断模型请求；OpenClaw 将未成功接收的采集转换为 `commitTurn` 错误，让宿主重试投递。召回不先执行健康检查。
- 召回等待自己的请求，最多到该事件的预算；不支持 context 检索的服务端会被记住，之后直接走回退路径。
- 安装后从未配置的插件（没有 `ovcli.conf`、没有 `ov.conf`，环境中也没有服务端）什么都不做。

<a id="_3-6-2-common-timeouts"></a>

### 共享超时与锁

共享 HTTP 超时默认 15 秒，最低 1 秒；宿主可调低最低值，例如 magpie 使用 100 ms。事件整体截止时间仍生效。每会话的锁为事件排序；采集拿不到锁时报告失败。MCP 代理请求 15 秒超时，退出时的 `DELETE /mcp` 为 2 秒，服务端以无状态方式运行 MCP。OpenClaw 和 Hermes 使用宿主管理的 HTTP MCP 连接，无需独立 stdio 代理。

<a id="_3-1-integration-forms-installation-and-configuration"></a><a id="_3-1-1-decision-matrix"></a>

## 安装、会话与配置

从会话 ID 前缀可以看出服务端上的会话由哪个集成写入。

| 集成 | 安装方式 | 会话 ID | 配置来源 |
|---|---|---|---|
| 共享流程的编码宿主 | [统一安装器](#统一安装器) | `<前缀><会话 id>`，前缀见下文 | 共享配置，`plugin.<宿主>` |
| Claude Code | 也可以用插件市场 | 子代理 `cc-<id>__subagent-<agent_id>` | |
| Codex、TraeCode CLI 2.0 | 也可以用 `codex plugin marketplace add`；TraeCode CLI 用 `--harness trae-cli` | TraeCode CLI 同 Codex | |
| OpenCode | 也可以用 npm（`@openviking/opencode-plugin`）或源码 | 子代理 `oc-<parent>__subagent-<child>` | |
| DSH | 也可以用 `dsh plugin add @openviking/dsh-memory-plugin` 或 Desktop 的插件页 | | 之后是 Cordis patch |
| OpenClaw | ClawHub、npm 安装器或离线包；之后运行 `openclaw openviking setup` | 会话 UUID，或会话 key 的 SHA-256 | `openclaw.json` 和少量环境变量 |
| Hermes 目录插件 | `hermes plugins install openviking --enable`，再运行 `hermes memory setup openviking` | Hermes 自身会话 ID，保持不变 | profile 的 `.env`、关联的 `ovcli.conf` 和 `config.yaml` |
| magpie | Magpie 插件安装 | `magpie-<scope>`，保留已有服务端会话 | Magpie 插件配置 |
| OpenViking 网关 | 不装客户端：改 Base URL 和 API Key | 网关识别出的每段对话一个会话 | Studio 中的上下文配置 |
| ov CLI | npm、`uv tool install`、cargo 或 GitHub Releases | 不管理 | `ovcli.conf` profile |

会话前缀：`cc-` Claude Code、`cx-` Codex 与 TraeCode CLI、`cu-` Cursor、`tr-` TRAE、`trcn-` TRAE CN、`zc-` ZCode、`kc-` Kimi Code、`cb-` CodeBuddy Code、`qd-` Qoder CLI、`cp-` GitHub Copilot、`ag-` Antigravity、`oc-` OpenCode、`dsh-` DSH、`pi-` pi。

“共享配置”指[配置与工作区文件](#配置与工作区文件)中分层的插件配置。

<a id="_3-1-2-unified-installer"></a>

### 统一安装器

安装器（macOS 和 Linux 上是 `examples/memory-plugin-shared/install.sh`，Windows 上是 `install.ps1`）安装共享流程的编码宿主：Claude Code、Codex、TraeCode CLI 2.0、Cursor、TRAE、TRAE CN、ZCode、Kimi Code、CodeBuddy Code、Qoder CLI、GitHub Copilot、Antigravity、OpenCode、pi 和 DSH，也可以安装 ov CLI。OpenClaw、Hermes 和 magpie 保留各自的安装渠道。

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash
# 带选项：
curl -fsSL https://openviking.ai/install | bash -s -- --yes --harness claude,codex --url <server-url> --api-key <api-key>
```

```powershell [Windows PowerShell (Beta)]
irm https://docs.openviking.ai/dl/memory-plugin-shared/install.ps1 | iex
# 带选项：
& ([scriptblock]::Create((irm https://docs.openviking.ai/dl/memory-plugin-shared/install.ps1))) --yes --harness claude,codex --url <server-url> --api-key <api-key>
```

:::

注意：

- 不带 `--harness` 时显示多选菜单。各插件自带的 setup 脚本会替你传入 `--harness`。通过 `curl` 管道执行时，从 `/dev/tty` 读取输入。
- 从文档站下载；在仓库 checkout 中运行时，使用本地 checkout。
- hook 和 MCP 条目带有 `OPENVIKING_INTEGRATION_ID` 标记，重新运行只替换自己的条目，不动其他工具的条目。每个被修改的文件先备份为 `.bak`，再以 `0600` 权限原子替换。
- 凭据步骤为本地服务端、OpenViking Service 或自定义 URL 写入 `~/.openviking/ovcli.conf`。已有配置会先显示当前值（API key 打码），再让你选择保留或修改。
- `--uninstall` 支持 Cursor、TRAE、TRAE CN、ZCode、Kimi Code、CodeBuddy Code、Qoder CLI、GitHub Copilot 和 Antigravity。其他集成通过宿主自己的插件管理卸载，安装结束时会打印对应命令。
- 需要 Node.js 18 或更高版本。

Windows 上（Beta）安装器接受同样的选项，支持的 Agent 也和 macOS、Linux 上一样。Windows 自带的 PowerShell 即可运行，不需要 WSL、Git for Windows 或管理员权限。有几处不同：

- 本文档中的 `~` 指 `%USERPROFILE%`，连接信息保存在 `%USERPROFILE%\.openviking\ovcli.conf`。在 PowerShell 命令中，把页面上的 `~` 换成 `$HOME`，例如 `node $HOME/.config/opencode/plugins/openviking/scripts/ov-memory-doctor.mjs`。
- Windows 文件没有 `0600` 权限位：安装器写入的文件沿用用户目录的权限，其他用户无法访问。
- 需要 Node.js 22 或更高版本。没有 Node.js 或版本过低时，安装器会提出安装最新 LTS：为当前用户装到 `%LOCALAPPDATA%\OpenViking\node`。带 `--yes` 或没有终端时，只有加上 `--install-node` 才会安装。装好 Node.js 后，先关闭并重新打开终端和编辑器，再重启 Agent，它们才能找到 `node`。
- 直接 `irm ... | iex` 无法带选项，可以先设置对应的环境变量：`OPENVIKING_YES=1`、`OPENVIKING_HARNESS`、`OPENVIKING_URL`、`OPENVIKING_API_KEY`、`OPENVIKING_LANG`、`OPENVIKING_INSTALL_NODE=1`。
- 如果某个 Agent 正开着并占用插件文件，安装器会提示；退出该 Agent 后重新运行安装器即可。
- 在 Windows on Arm 上会跳过 ov CLI，它暂无该平台的版本。各 Agent 不依赖它。

<a id="_3-1-3-credential-systems"></a>

### 凭据来源

生命周期使用共享流程后，凭据来源仍由宿主决定。排查连接时，应检查对应集成的配置。

| 使用方 | 服务端 URL | API key | 身份 | 认证头 |
|---|---|---|---|---|
| 共享流程的编码宿主、Agent Plugins | `OPENVIKING_URL`，其次 `OPENVIKING_BASE_URL` | `OPENVIKING_BEARER_TOKEN`，其次 `OPENVIKING_API_KEY` | `OPENVIKING_ACCOUNT`、`OPENVIKING_USER`、`OPENVIKING_PEER_ID` | 共享 Bearer 请求头 |
| OpenClaw | `openclaw.json`、`OPENVIKING_BASE_URL`、`OPENVIKING_URL` | 配置的 key、`OPENVIKING_API_KEY` 或 SecretRef | 配置的账号和用户；peer 来自宿主事件或请求者 | flow 和 MCP 使用共享请求头构造器 |
| Hermes | `OPENVIKING_ENDPOINT` 或关联配置 | `OPENVIKING_API_KEY` 或关联配置；MCP 引用 profile `.env` | 受信模式下的账号和用户；MCP 用配置的 agent，按 actor 召回用发送者 | 向导写入 HTTP MCP 请求头 |
| magpie | 插件配置 | API Key 或配置的 authorization | 配置的身份和额外请求头 | 配置的 LDAP/OIDC authorization 优先于 API Key |
| ov CLI | `ovcli.conf` | `ovcli.conf` | `--account`、`--user`、`--actor-peer-id` | `X-API-Key`；按 `auth_mode` 使用 Basic 或 Bearer。含两个及以上点号的 key 也会以 Bearer 发送 |

使用共享配置加载器的编码宿主遵循：

- `OPENVIKING_CREDENTIAL_SOURCE`（`env`、`cli` 或 `auto`，默认 `auto`）决定凭据来源。`auto` 下，环境中只要有任一凭据变量就以环境为准；只有一个都没设、且 `ovcli.conf` 中有凭据时，插件才改用该文件。`env` 不读任何文件，URL 默认为 `http://127.0.0.1:1933`。
- hook 和 MCP 代理用同一个函数解析连接，且都不读取工作目录，所以从插件目录启动的代理与 hook 连到同一个服务端，使用同一身份。
- `X-OpenViking-Account` 和 `X-OpenViking-User` 只在 trusted 模式下发送。使用 API key 时，服务端从 key 中读取身份。

完整的解析顺序见[客户端配置字段](../configuration/02-client.md#连接与鉴权)和[插件开发指南](./18-plugin-development.md#_4-2-凭据不是普通-workspace-配置)。

<a id="_3-1-4-configuration-layers"></a>

### 配置与工作区文件

编码宿主按以下优先级（从高到低）读取行为配置：`OPENVIKING_*` 环境变量、每机工作区注册表、`.openviking/config.local.json` 和 `.openviking/config.json`、`ovcli.conf` 的 `plugin.<harness>`、`ovcli.conf` 的 `plugin`，以及 `ov.conf` 旧 harness 段。工作区文件不能设置凭据。见[插件配置](../configuration/02-client.md#插件配置)。

OpenClaw 保留 `openclaw.json` 及自身环境变量，不读取 `ovcli.conf` 的 plugin 配置或工作区层。Hermes 保留 profile 配置，将解析好的连接传给 flow，不提供工作区目录。magpie 保留自身配置。它们的状态、队列和缓存目录与编码宿主默认目录分开。

**工作区 peer**。编码宿主及拿到可用客户端目录的 magpie 从仓库规范化的 `origin` URL 推导 peer。显式配置的 peer 优先；目录缺失时不推导。见[工作区 peer](../configuration/02-client.md#工作区-peer)。

**聊天对象 peer**。OpenClaw 和 Hermes 从对话获取身份，不从插件进程目录推导。采集使用每条消息的 peer，按 actor 限定的召回使用当前请求者。OpenClaw 默认 `sender`，主人也一样，助手和工具消息不带 peer；不同渠道的发送者 ID 保持分离。`assistant` 模式下召回和采集使用 agent peer，工具不带。Hermes 平台用户使用 `<平台>.<发送者>`，助手使用配置的 agent peer，CLI 轮次不带。`recall_scope: peer` 为按 actor 限定召回，`shared` 或未设置时跨 peer 检索。peer 用于组织同一已认证用户内的上下文，不承担用户间授权。

只对部分集成生效的设置：

- `OPENVIKING_WRITE_PATH_ASYNC`：写入可以在后台完成的宿主，即[宿主事件参考](#host-events)中“写入可脱离进程”为“是”的宿主。
- `OPENVIKING_RECALL_COMPRESS=client`：Claude Code 和 Codex。`server` 和 `auto` 适用于[召回摘要](#召回摘要)中列出的所有集成。
- `OPENVIKING_SEAL_SECRETS`（`sealSecrets`）：Claude Code 和 pi，见 [Claude Code 的封存密钥](./02-claude-code.md#seal-secrets)和 [pi 的封存密钥](./11-pi.md#seal-secrets)。
- 额外召回目录相关设置（`OPENVIKING_RECALL_EXTRA_SCOPE_URI`、`OPENVIKING_RECALL_EXTRA_SCOPE_LIMIT`、`OPENVIKING_RECALL_EXTRA_SCOPE_MIN_SCORE`）：所有基于共享插件代码的集成，以及 Hermes 外部插件；见[调整召回延迟](./19-recall-tuning.md#从额外目录召回)。
- 工作区及 `ovcli.conf` plugin 配置层适用于编码宿主。OpenClaw、Hermes 和 magpie 将自身设置映射到 flow；共享生命周期不意味着宿主支持所有共享环境变量。

<a id="_3-7-additional-ux-comparison"></a>

## 其他宿主功能

| 集成 | 附带的 skill | 额外功能 |
|---|---|---|
| 共享流程的编码宿主 | 5 个：`openviking-memory`、`openviking-skills`、`ov-experience-memory`、`openviking-rule-search`、`ov-memory-doctor` | 宿主支持的 `viking://` guard；`ov-memory-doctor` 体检 |
| Claude Code | 同上 | 状态栏；`/openviking-memory:ov` 显示服务端状态、身份和注入内容的来源；配置向导；本地召回压缩器；[封存密钥](./02-claude-code.md#seal-secrets)（`sealSecrets`） |
| Codex、TraeCode CLI 2.0 | 同上 | 配置向导；本地召回压缩器 |
| Cursor | 同上，外加一条常驻 rule | |
| Antigravity | 同上，每个也可以用 `/<name>` 调用 | |
| OpenCode、DSH | 同上；关闭插件自己的 MCP 服务时不提供 | |
| pi | 同上；`mcpEnabled` 为 `false` 时不提供 | 状态栏；`/viking`、`/viking commit`；[封存密钥](./11-pi.md#seal-secrets)（`sealSecrets`） |
| OpenClaw | 插件 skill 已更新为服务端 MCP 名称 | setup 和 status 命令；使用 `debug` 日志替代已删除的召回 trace 和 query-config 功能 |
| Hermes 目录插件 | 无本地随包 skill 清单；flow 可读取服务端清单 | 向导、原生上下文镜像、Quick Local、`hermes memory status` |
| magpie | 从服务端发现工具 | 在原位置重放上下文；Magpie Library 按 agent 控制工具 |
| ov CLI | 无 | CLI 本身；`ov config` |

`viking://` 防护：文件工具的路径是 `viking://` URI 时，调用被拒绝，并提示改用 OpenViking 工具；shell 命令中包含这种 URI 时照常执行，只附带一条提示。各宿主检查的范围见[宿主差异](#host-differences)中的“`viking://` 防护”一列。

<a id="_4-harness-profile-cards"></a>

## 各集成说明

编码 hook 宿主从 `examples/agent-hook-plugin/` 发布，共用 hook 入口、MCP 代理和 skill。进程内宿主、OpenClaw、Hermes 和 magpie 通过各自的打包方式将事件接入同一 flow。宿主限制见[宿主差异](#host-differences)。

<a id="claude-code"></a><a id="codex"></a><a id="codex-与-traecode-cli-2-0"></a><a id="trae-cli-traecode-cli-2-0"></a><a id="cursor"></a><a id="trae-与-trae-cn"></a><a id="trae-trae-cn-ide-editions"></a><a id="zcode"></a><a id="kimi-code"></a><a id="kimicode"></a><a id="codebuddy-code"></a><a id="qoder-cli"></a><a id="github-copilot"></a><a id="antigravity"></a><a id="opencode"></a><a id="dsh-deepseek-harness"></a><a id="dsh"></a><a id="pi-pi-coding-agent-extension"></a><a id="pi"></a>

| 宿主 | 安装形式 |
|---|---|
| [Claude Code](./02-claude-code.md) | 插件市场插件 |
| [Codex 与 TraeCode CLI 2.0](./04-codex.md) | 插件市场插件 |
| [Cursor](./12-cursor.md) | hook 与 MCP 配置，外加一条常驻 rule |
| [TRAE 与 TRAE CN](./13-trae.md) | hook 与 MCP 配置 |
| [ZCode](./23-zcode.md) | 合并进 `~/.zcode/cli/config.json` |
| [Kimi Code](./24-kimicode.md) | Kimi Code 托管插件 |
| [CodeBuddy Code](./20-codebuddy.md) | 本地 marketplace 插件 |
| [Qoder CLI](./21-qoder.md) | 本地 marketplace 插件 |
| [GitHub Copilot](./22-copilot.md) | 写入 `$COPILOT_HOME` 的 hook 与 MCP 配置 |
| [Antigravity](./25-antigravity.md) | 桌面应用与 `agy` CLI 共用的插件 |
| [OpenCode](./10-opencode.md) | npm 插件，在 OpenCode 进程内运行 |
| [DSH](./17-dsh.md) | 同进程 Cordis 插件 |
| [pi](./11-pi.md) | 原生扩展 |

以下集成保留各自的安装方式和身份行为。

### OpenClaw

[OpenClaw 插件](./03-openclaw.md) 要求 OpenClaw 2026.8.1 或更高版本。context-engine 槽位提供可靠投递，历史和压缩由 OpenClaw 原生管理。共享 flow 召回需要 setup 写入的对话访问授权。

服务端 MCP 工具使用 `openviking__<tool>`，需要发送者；CLI 后端和无发送者运行不可用。`peer_role` 默认 `sender`，主人也一样，跨渠道发送者 ID 保持分离。`assistant` 模式下工具不带 agent peer。

会话 ID 保持稳定。写入使用独立离线队列，投递为至少一次，确认丢失可能造成重复。[升级说明](./03-openclaw.md#升级说明) 列出已退役的工具控制、托管上下文模式、提交保留设置、trace/query-config 功能和客户端本地上传打包。

<a id="hermes-nous-research"></a>

### Hermes

[Hermes Agent](./05-hermes.md) 使用 [`examples/hermes-plugin`](https://github.com/volcengine/OpenViking/tree/main/examples/hermes-plugin) 目录插件。Python provider 负责向导、回调和原生上下文镜像，Node.js 为每个事件运行共享 flow。HTTP MCP 工具不依赖 Node.js。

升级到 3.0 后，重新运行 `hermes memory setup openviking` 创建 `mcp_servers.openviking`，Quick Local 也一样。在此之前没有工具，插件会注入运行向导的提示。工具名从 `viking_*` 改为 `mcp__openviking__*`，服务端提供完整列表，包括定时任务和子代理中的写入工具；这些上下文的自动写入仍关闭。

Quick Local 保留服务管理。启动期间的写入可排队到之后的会话；服务就绪后可能需要 `/reload-mcp`，本地端口变化后需要重跑向导。插件保留原生上下文镜像，并用一个版本恢复旧待提交标记。[迁移说明](./05-hermes.md#upgrade-notes) 列出退役的召回控制项、未设置 `recall_scope` 的含义变化和本地上传移除。

旧版 Hermes 如果包含内置 provider，会优先加载内置副本。Hermes 移除该副本时，会为已有 OpenViking profile 尝试安装目录插件。本页的共享 flow 行为不描述旧内置副本。

### magpie

[magpie 插件](https://github.com/volcengine/OpenViking/tree/main/examples/magpie-memory-plugin) 在 Magpie 模型请求链路中运行共享 flow 的召回和采集。保留位置账本，后续请求在原位置重放先前上下文。工作区 peer 来自可用的客户端目录；工具拿不到客户端目录，只使用显式配置的 peer。

- 工具**默认开启**，在插件加载时通过服务端 MCP 发现。`status`、`ls` 改为 `health`、`list`，参数和新增的写入工具均来自服务端。发现失败不影响 hook，但需重载插件才能恢复工具。
- 不再每轮提交，而是设置服务端 token/空闲策略；短对话需要 `memory.session_auto_commit.enabled=true`，自托管服务默认关闭。
- 投递为至少一次，确认丢失可能产生重复。接管已有采集游标并移除旧待发送快照；此后不再收到请求的对话可能丢失最后一个待发送轮次。召回账本格式保留。
- 原生插件上下文块或 `nativeAgents` 名单会让插件在该会话停止召回和采集；只有 OpenViking MCP 工具不触发避让。Magpie 不提供请求头，所以无法使用 `X-OpenViking-Plugin` 信号。
- 工具列表在加载时固定，插件不能按 agent 隐藏工具。某个 agent 还装有原生 OpenViking 插件或 MCP 连接时，应在 **Magpie Library** 中为它关闭重复工具。原生插件首次注入上下文块前，两边可能采集同一轮。见[网关与插件并用](../guides/15-gateway.md#when-both-are-in-use)。

<a id="_5-ov-cli-command-reference"></a><a id="_5-1-command-tree"></a><a id="_5-2-global-options-and-unique-mechanisms"></a><a id="_5-3-capabilities-only-the-cli-has"></a>

### ov CLI

[安装与使用 CLI](../getting-started/05-cli-setup.md)。`ov` 是 REST API 的 Rust 客户端，没有宿主事件、自动召回或压缩处理；每个动作都是由你或脚本执行的命令。运行 `ov --help` 查看命令列表，JSON 输出见 [CLI 输出格式](../api/01-overview.md#cli-输出格式)。

CLI 提供而插件没有的能力：多个 `ovcli.conf` profile、账户与用户管理（`ov admin`）、用 `--sudo` 执行 root 操作、隐私策略管理（`ov privacy`）、快照、备份与恢复、导出与导入、`ov reindex`、在本地生成 root key（`ov system crypto init-key`）、`ov tui` 文件浏览器，以及会话自动提交策略（`ov session new --auto-commit-policy-json`、`ov session config set`）。其中的服务端操作也可以通过 HTTP API 和 SDK 完成。

在脚本中需要注意：

- `ov rm` 不确认就删除；`-r` 递归删除。
- 服务端报告不健康时 `ov health` 仍退出 0，表格模式的 `ov status` 始终退出 0。
- `echo_command` 开启时（默认开启），`find`、`search`、`ls`、`tree`、`grep` 和 `glob` 会先在标准输出打印一行 `cmd: …` 再输出结果，使用 `-o json` 时也是如此。
- 大多数命令在 compact JSON 模式下输出 `{"ok": true, "result": …}` 或 `{"ok": false, "error": …}`；`ov config` 系列命令输出 `{"status": "ok", "result": …}`。
- 运行命令前必须配置显示语言；在非交互 shell 中未配置时，CLI 以状态码 2 退出。
- `ov doctor` 只存在于用 `uv tool install openviking` 安装的 Python 包中，用于检查服务端的 `ov.conf`。npm 和 cargo 安装的二进制不包含它。

<a id="_6-custom-agent-integration-guide"></a><a id="_6-1-integration-path-×-capabilities-you-get"></a>

## 自建集成

如果你的 Agent 不在上面的列表中，按需要的行为选择工作量最小的方式：

| 方式 | 工作量 | Agent 可用的工具 | 自动召回与捕获 | 提交 |
|---|---|---|---|---|
| [OpenViking 网关](../guides/15-gateway.md) | 几分钟 | 服务端 MCP 工具，由网关执行 | 网关完成 | 网关完成 |
| [通过 MCP 连接](#通过-mcp-连接) | 几分钟 | 服务端 MCP 工具 | 无；由模型自己调用工具 | 只有 `remember`，在它自己的会话中 |
| [Agent Plugins 插件包](./15-agent-plugins.md) | 几分钟 | 服务端 MCP 工具，外加教模型使用这些工具的 skill | 无 | 只有 `remember` |
| [HTTP API、SDK 或 LangChain](#调用-http-api-或-sdk) | 几小时 | 取决于你调用的接口 | 自己实现，或使用 LangChain 中间件 | 由你决定 |
| [新增一个共享流程的宿主](#复用共享插件代码) | 几天 | 通过代理使用服务端 MCP 工具 | 继承整条[基线](#shared-baseline) | 取决于你接入的宿主事件 |

<a id="_6-2-path-1-direct-mcp-connection-recommended-starting-point"></a>

### 通过 MCP 连接

支持 Streamable HTTP 的客户端可以连接服务端的 `/mcp`。下面的示例使用常见的 `mcpServers` 格式；其他客户端的字段见 [MCP 客户端](./06-mcp-clients.md)。

```json
{
  "mcpServers": {
    "openviking": {
      "url": "http://127.0.0.1:1933/mcp",
      "headers": {
        "Authorization": "Bearer <api_key>"
      }
    }
  }
}
```

使用用户或管理员 API key，服务端从 key 中读取账户和用户。`X-OpenViking-Account` 和 `X-OpenViking-User` 只在 trusted 身份模式下生效，不能覆盖普通 key 的身份。需要工作区 peer 上下文时，添加 `X-OpenViking-Actor-Peer`，见[认证](../guides/04-authentication.md)。只支持 stdio 的客户端可以使用 [Agent Plugins 代理](./15-agent-plugins.md)。直接通过 MCP 连接没有自动召回、捕获或提交。

<a id="_6-3-path-2-programmatic-integration"></a>

### 调用 HTTP API 或 SDK

- **REST**。召回用 `POST /api/v1/search/search`；查询扩写和去重需要 `mode: "context"`、`session_id` 和 `dedup_turns`（见[召回请求如何到达服务端](#召回请求如何到达服务端)），`rewrite` 用于请求[召回摘要](#召回摘要)。写入用 `POST /api/v1/sessions/{id}/messages/batch`（最多 100 条，会自动创建会话），提交用 `POST /api/v1/sessions/{id}/commit`，读取用 `GET /api/v1/content/read`。见[会话](../api/05-sessions.md)和[检索](../api/06-retrieval.md)。服务端自动提交见[服务端会话与提交机制](#服务端会话与提交机制)。
- **LangChain 与 LangGraph**（`pip install langchain-openviking`）。`OpenVikingContextMiddleware` 在模型调用前把召回内容注入 `<openviking_context>`，在 Agent 运行后按 `CommitPolicy`（默认 `never`）捕获并提交。只读调用重试一次，写入从不重试。部分写入会抛出 `OpenVikingPartialWriteError`，附带重试剩余部分所需的计数。见 [LangChain / LangGraph](./07-langchain-langgraph.md)。
- **Open WebUI**。`python -m openviking_openwebui` 启动一个独立的 OpenAPI 工具服务器，没有删除工具和 hook。见[其他集成](#其他集成)。

<a id="_6-4-path-3-reuse-a-reference-implementation-for-automatic-hooks"></a><a id="_2-2-the-memory-plugin-shared-layer"></a>

### 复用共享插件代码

需要自动召回、捕获、提交和离线重试时，复用现有代码，不必重写：

- **`examples/agent-hook-plugin/`**（Node.js）在 `lib/` 中包含共享库，在 `lib/flow/` 中包含每个宿主运行的流程：带回退的召回、会话开场上下文、捕获、提交、离线队列、MCP 代理、会话 ID 和凭据。一个宿主就是 `hosts/` 下的一个目录，其中的 `host.mjs` 把宿主事件映射到流程的各阶段，并解码宿主的载荷和 transcript；同进程插件用 `runStage` 把事件交给同一套流程。新宿主自动继承整条基线，只需要声明自己的事件和限制。
- **Agent Plugins 插件包**（`agent-plugins/`）由可移植的 `plugin.json`、`skills/` 和 `mcp.json` 组成，带 stdio 到 HTTP 的代理，没有 hook。它的 `plugin.test.mjs` 检查是否符合 Agent Plugins 规范，可以作为你自己插件包的 lint 基线。

[插件开发指南](./18-plugin-development.md)介绍模块职责、配置、生成副本、安装器和测试。无论构建什么，都遵守以下三条规则，让它的行为与现有集成一致：

1. 使用带会话 ID 和 `dedup_turns` 的 context 模式召回，让服务端能扩写查询并跨轮去重。
2. 不要让适配器自己的超时截断共享代码计算出的截止时间。
3. 在关闭时提交，或给会话设置带空闲超时的[服务端自动提交策略](#服务端会话与提交机制)。否则对话尾部会一直未提交，直到其他事件触发提交。完成后，在真实宿主中检查退出事件和写入是否完成。

<a id="_7-appendix-non-coding-integrations-at-a-glance"></a>

## 其他集成

| 集成 | 是什么 | 工具 | 会话与提交 | 失败处理 | 何时生效 |
|---|---|---|---|---|---|
| [Open WebUI](./08-community-plugins.md#open-webui-tool-server) | 独立的 OpenAPI 工具服务器 | 8 个：`ov_search`、`ov_rule_search`、`ov_recall_memories`、`ov_add_memory`、`ov_list_memories`、`ov_read_resource`、`ov_add_resource`、`ov_session_status`；没有删除工具 | 没有会话 | 不重试，不缓存失败。它的 `/health` 只回显配置，不连接 OpenViking | 你启动进程后 |
| [LangChain 与 LangGraph](./07-langchain-langgraph.md) | Python SDK 适配层：retriever、tools、store、middleware、recorder | `create_openviking_tools()` 提供 12 个工具；`viking_forget` 不在默认 agent profile 中 | 会话 ID 和 thread ID 由调用方提供；`CommitPolicy` 默认 `never` | 读取重试一次，写入不重试；部分写入抛出结构化错误 | 你构造它之后 |
| [Agent Plugins](./15-agent-plugins.md) | 带 stdio 到 HTTP MCP 代理的可移植插件包 | 服务端 MCP 工具；没有 hook，由 skill 告诉模型何时调用 | 只有 `remember` | 代理在 401 或 403 后用新凭据重试一次，在 400 或 404 后用新 MCP 会话重试一次 | 客户端加载后 |
| [MCP 客户端](./06-mcp-clients.md) | 直连 `/mcp` | 服务端 MCP 工具 | 只有 `remember` | 由客户端决定 | 服务端始终提供 |
| [日志导入](./09-log-ingestion.md) | `openviking-server ingest`，在日志所在的机器上运行 | 无，只导入 | 会话 ID `{prefix}__{harness}__{id}`；待提交 token 达到 6,000 或空闲 5 秒时提交，`keep_recent_count` 0 | 游标库、单实例锁，崩溃后核对服务端消息数 | 默认关闭 |
| [OpenViking Helper](./14-openviking-helper.md) | 闭源桌面应用 | 本页不涉及 | 本页不涉及 | 本页不涉及 | 本页不涉及 |

日志导入需要同时开启 `ingest.enabled` 和各适配器的 `enabled`。适配器有 Claude Code、Codex、Hermes、OpenCode、OpenClaw 和 Cursor。

<a id="host-events"></a><a id="宿主事件"></a>

## 宿主事件参考

排查问题或开发宿主时需要知道：每个阶段由宿主的哪个事件启动。本表由各宿主模块生成（`node examples/memory-plugin-shared/host-table.mjs --lang zh`）。

<!-- host-table:start -->
| 宿主 | 会话开始 | 提问 | 轮次结束 | 压缩前 | 会话结束 | 工具调用 | Peer | 写入可脱离进程 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| claude-code | `SessionStart` | `UserPromptSubmit` | `Stop` | `PreCompact` | `SessionEnd`, `SubagentStop` | `PreToolUse` | 工作区 | 是 |
| codex | `SessionStart` | `UserPromptSubmit` | `Stop` | `PreCompact` | `SessionEnd` | — | 工作区 | 是 |
| cursor | `sessionStart` | `beforeSubmitPrompt` | `stop` | `preCompact` | `sessionEnd` | `beforeReadFile` | 工作区 | 否 |
| trae | `session-start` | `user-prompt-submit` | `stop` | `post-compact` (压缩后) | — | `PreToolUse` | 工作区 | 否 |
| trae-cn | `session-start` | `user-prompt-submit` | `stop` | `post-compact` (压缩后) | — | `PreToolUse` | 工作区 | 否 |
| antigravity | `session-start` | `pre-invocation` | `stop` | — | — | `PreToolUse` | 工作区 | 是 |
| zcode | `session-start` | `user-prompt-submit` | `stop` | — | — | `PreToolUse` | 工作区 | 是 |
| kimicode | `session-start` | `user-prompt-submit` | `stop` | `pre-compact` | `session-end`, `interrupt` | `PreToolUse` | 工作区 | 是 |
| codebuddy | `session-start` | `user-prompt-submit` | `stop` | `pre-compact` | `session-end` | `PreToolUse` | 工作区 | 是 |
| qoder | `session-start` | `user-prompt-submit` | `stop` | `pre-compact` | `session-end` | `PreToolUse` | 工作区 | 是 |
| copilot | `sessionStart` | `userPromptSubmitted` | `agentStop` | `preCompact` | `sessionEnd` | `preToolUse` | 工作区 | 是 |
| opencode | `session.created` | `prompt` | `execution.ended` | `compaction` | `session.deleted` | `execute.before` | 工作区 | 进程内 |
| dsh | `agent/created` | `agent/pre-step` | `session/event` | `compaction/start` | `session/dispose` | `tools/pre-execute` | 工作区 | 进程内 |
| pi | `session_start`, `session_compact` | `context` | `turn_end` | `session_before_compact` | `session_shutdown`, `viking_commit` | `tool_call` | 工作区 | 进程内 |
| magpie | `open` | `prompt` | `reply` | — | — | — | 工作区 | 进程内 |
| openclaw | `session_start` | `before_prompt_build` | `commitTurn`, `afterTurn` | `before_compaction` | `before_reset`, `session_end` | — | 对话对象 | 进程内 |
| hermes | `start` | `prompt` | `turnEnd` | `compactSoon` | `end` | — | 对话对象 | 否 |
<!-- host-table:end -->

- “工具调用”列是实际运行 `viking://` 防护的事件。
- “写入可脱离进程”指轮次结束、压缩和会话结束的写入可以先答复宿主，再在分离的进程中完成（`writePathAsync`，默认开启）。Claude Code 和 Codex 的 `PreCompact` 始终在 hook 内运行；Codex 的 `SessionEnd` 始终分离运行。“进程内”指插件在 Agent 进程内运行，写入不经过 hook。

## 源码依据

以上内容依据以下位置核对。需要确认某项限制在你的版本中是否成立时，可以查看这些位置。

- 服务端 MCP 工具：`openviking/server/mcp_endpoint.py`，以其中的 `@mcp.tool` 注册为准。
- 写入与删除检查：`openviking/storage/content_write.py` 和 `openviking/storage/viking_fs/_access.py`。
- 服务端自动提交：`openviking_cli/utils/config/memory_config.py` 和 `openviking/session/auto_commit_policy.py`。
- 插件配置与默认值：`examples/agent-hook-plugin/lib/config-schema.mjs`。
- 每个共享流程的宿主运行的流程：`examples/agent-hook-plugin/lib/flow/`，宿主契约在 `host.d.mts` 中。
- 宿主：hook 宿主为 `examples/agent-hook-plugin/hosts/<host>/host.mjs` 及其 hook 清单，另有 `examples/opencode-plugin/`、`examples/dsh-memory-plugin/` 和 `examples/pi-coding-agent-extension/` 中的 `host.mjs`。[宿主差异](#host-differences)和[宿主事件参考](#host-events)两张表由 `examples/memory-plugin-shared/host-table.mjs` 根据它们生成。
- pi takeover：`examples/pi-coding-agent-extension/lib/takeover-core.mjs`。
- OpenClaw：`examples/openclaw-plugin/context-engine.ts`、宿主适配器和 `mcp-connection.ts`。
- Hermes：`examples/hermes-plugin/__init__.py`、`_flow.py`、`node/` 和配置向导。
- magpie：`examples/magpie-memory-plugin/host.mjs`、`decode.mjs` 和 MCP 工具桥接。
- OpenViking 网关：`openviking_gateway/`，用户文档见 [OpenViking 网关](../guides/15-gateway.md)。

## 参见

- [选择 Agent 接入方式](./01-overview.md)
- [OpenViking 网关](../guides/15-gateway.md)
- [调整召回延迟](./19-recall-tuning.md)
- [开发与维护 Agent 插件](./18-plugin-development.md)
- [MCP 客户端](./06-mcp-clients.md)
- [MCP 工具与协议](../guides/06-mcp-integration.md)
- [客户端配置字段](../configuration/02-client.md)
- [检索 API](../api/06-retrieval.md)
- [会话 API](../api/05-sessions.md)
- [认证](../guides/04-authentication.md)
