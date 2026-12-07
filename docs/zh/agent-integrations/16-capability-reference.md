<a id="compare-agent-integration-capabilities"></a>

# Agent 集成能力

本页说明各 OpenViking Agent 集成装好之后实际会做什么：Agent 能调用哪些工具，哪些事情会自动发生，退出、压缩或连不上服务端时哪些内容会保留。

用的是 Claude Code、Codex、Cursor 这类共享流程的宿主？看[基线](#shared-baseline)和[你的宿主与基线的差异](#host-differences)就够了。安装请从[选择 Agent 接入方式](./01-overview.md)开始。

<a id="integration-kinds"></a><a id="_1-3-grouping-by-form"></a>

## 三种集成方式

**共享流程的宿主**。OpenViking 只有一套插件流程，每个宿主只是把自己的事件接到这套流程上。下面这些宿主都运行它：[Claude Code](./02-claude-code.md)、[Codex 与 TraeCode CLI 2.0](./04-codex.md)、[Cursor](./12-cursor.md)、[TRAE 与 TRAE CN](./13-trae.md)、[ZCode](./23-zcode.md)、[Kimi Code](./24-kimicode.md)、[CodeBuddy Code](./20-codebuddy.md)、[Qoder CLI](./21-qoder.md)、[GitHub Copilot](./22-copilot.md)、[Antigravity](./25-antigravity.md)、[OpenCode](./10-opencode.md)、[DSH](./17-dsh.md) 和 [pi](./11-pi.md)。

**自带实现的集成**。[OpenClaw](./03-openclaw.md)、[Hermes](./05-hermes.md)、[VikingBot](../guides/17-vikingbot.md) 和 [LangChain / LangGraph](./07-langchain-langgraph.md) 有各自的代码和生命周期，行为分别说明。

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
| 随时可用 | 服务端全部 MCP 工具、5 个 skill、`ov-memory-doctor` 体检、一份共享配置 | — |

会话中的自动提交依赖服务端版本和一项服务端配置，见[服务端会话与提交机制](#服务端会话与提交机制)。

<a id="host-differences"></a>

### 宿主差异

空白表示与基线相同。本表由各宿主模块及其 hook 清单生成（`node examples/memory-plugin-shared/host-table.mjs --deltas --lang zh`）。

<!-- host-deltas:start -->
| 宿主 | 会话结束时提交 | 压缩前提交 | profile 注入 | `session_history` | `viking://` 防护 |
| --- | --- | --- | --- | --- | --- |
| Claude Code |  |  |  |  |  |
| Codex |  |  |  |  | 无 |
| Cursor | 实际不触发 |  |  |  | 仅拦读取 |
| TRAE | 无结束事件 | 无，只有压缩后事件 |  | 需指定会话 | 不拦写入 |
| TRAE CN | 无结束事件 | 无，只有压缩后事件 |  | 需指定会话 | 不拦写入 |
| Antigravity | 无结束事件 | 无压缩事件 |  |  | 无 shell 提示 |
| ZCode | 无结束事件 | 无压缩事件 |  |  | 仅拦读取 |
| Kimi Code |  |  | 首次提问时 | 需指定会话 | 仅拦读取 |
| CodeBuddy Code |  |  |  |  | 无 shell 提示 |
| Qoder CLI |  |  |  |  |  |
| GitHub Copilot |  |  |  | 需指定会话 |  |
| OpenCode |  |  | 首次提问时 |  | 不拦写入 |
| DSH |  |  |  |  |  |
| pi |  |  |  |  |  |
<!-- host-deltas:end -->

表格表达不了的差异：

- **Codex**：`SessionEnd` 需要 Codex 0.145 或更高版本。**TraeCode CLI 2.0** 运行 Codex 的宿主，版本不带 `SessionEnd` 时同样没有会话结束提交。
- **Cursor**：`sessionEnd` 只在关闭窗口时触发，那时 Cursor 已经不再运行 hook。
- **CodeBuddy Code**：headless `-p` 运行不触发 `SessionEnd`。
- **GitHub Copilot**：`--acp` 下每次提问后都触发 `sessionEnd`，所以每次提问都会提交。
- **OpenCode**：关闭插件自己的 MCP 服务时，`session_history` 也需指定会话。
- **子代理**：只有 Claude Code、OpenCode 和 DSH 捕获子代理，见[子代理](#子代理)。

会话结束或压缩前不提交的宿主由服务端的空闲提交兜底，见[退出时会发生什么](#退出时会发生什么)。

<a id="other-integrations-at-a-glance"></a>

### 不运行共享流程的集成

| 集成 | 工具 | 召回 | 开场上下文 | 提交 | 宿主压缩 |
|---|---|---|---|---|---|
| [OpenClaw](#openclaw) | 16 个原生工具，默认启用 15 个 | 每轮，放进 system prompt | 每轮放入 profile | 达到 token 预算的一半（默认 64,000）；`/new`、`/reset` | 插件接管 |
| [Hermes](#hermes) | 7 个 `viking_*` 工具 | 每次模型调用前 | profile 与记忆清单 | 会话边界；外部插件另在 20,000 token 时提交 | 压缩时提交 |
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

所有基于 MCP 的集成都暴露同一组由服务端定义的工具，自己不维护工具目录。本地代理（pi 则是内置 MCP 客户端）读取 `~/.openviking/ovcli.conf`，连接服务端的 `/mcp`，原样转发 `tools/list` 的结果。服务端升级可以直接增加工具，不需要插件发版；客户端重新连接后即可看到。当前服务端有 28 个工具，各工具的参数见 [MCP 工具与协议](../guides/06-mcp-integration.md#可用的-mcp-工具)。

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
| [OpenClaw](#openclaw-工具) | 16 个原生工具，默认启用 15 个 |
| [Hermes](#hermes-工具) | 外部插件 7 个 `viking_*` 工具；旧版内置 provider 6 个 |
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
| OpenClaw、Open WebUI | `ov_rule_search` |
| Hermes 外部插件、LangChain / LangGraph | `viking_rule_search` |
| Magpie | `magpie-plugin_rule_search`，源码安装使用目录名前缀 |

先升级到会发布 `rule_search` 的服务端版本，再重连 MCP 客户端。使用独立 REST 工具的接入端需要升级插件。共享 `openviking-rule-search` skill 随每个共享流程的宿主、OpenClaw 和 Agent Plugins 分发；没有附带 skill 的宿主仍可发现工具。沿用现有 MCP 开关与工具白名单。新增的是按需查询入口，没有增加每轮自动检查或强制拦截 hook。

Hermes 的 catalog 安装固定在指定 commit，需要更新 catalog pin 才能收到新插件；旧版内置 provider 保留原工具集。

### OpenClaw 工具

OpenClaw 注册自己的工具，不转发 MCP 工具。

| 分组 | 工具 | 说明 |
|---|---|---|
| 记忆 | `memory_recall`、`memory_store`、`memory_forget` | `memory_recall` 检索记忆；`memory_store` 通过临时会话提交 |
| Rule | `ov_rule_search` | 返回完整适用约束；默认启用，也可用 `rules` 分组选择 |
| 资源与 skill | `ov_search`、`ov_read`、`ov_multi_read`、`ov_list`、`add_skill`、`add_resource` | `ov_search` 默认检索资源和用户的 skill。`add_resource` 默认关闭，还需要开启 `enableAddResourceTool` |
| 会话归档 | `ov_archive_search`、`ov_archive_expand` | 检索并展开已归档的历史 |
| 大块工具输出 | `openviking_tool_result_read`、`openviking_tool_result_search`、`openviking_tool_result_list` | 读取服务端单独存放的工具输出 |
| 诊断 | `ov_recall_trace` | 查看自动召回是如何构建的 |

### Hermes 工具

更新后的 Hermes 外部插件有 7 个工具：`viking_search`、`viking_rule_search`、`viking_read`、`viking_browse`、`viking_remember`、`viking_forget` 和 `viking_add_resource`，没有 skill 安装工具。`viking_remember` 通过独立会话提交一条事实，在抽取完成前就返回；抽取可能新增、合并或跳过这条事实。旧版内置 provider 保留原来的 6 个工具。分发方式的区别见 [Hermes](#hermes)。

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
| OpenClaw `memory_forget` | 只能删记忆文件 | 不递归；按搜索删除需唯一高分候选 |
| Hermes `viking_forget` | 一个用户记忆 `.md` 文件 | 拒绝目录和自动生成的摘要文件 |
| LangChain `viking_forget` | 任意 URI | 默认不提供 |
| Open WebUI | 无 | 没有删除工具 |

- **OpenClaw `memory_forget`**：URI 必须匹配用户、peer 或 agent 的记忆路径。按搜索删除时，只有唯一候选且分数不低于 0.85 才执行，否则列出候选。
- **Hermes `viking_forget`**：拒绝目录、非 `.md` 文件、自动生成的 `.abstract.md` 和 `.overview.md`，以及带 query 或 fragment 的 URI。
- **LangChain `viking_forget`**：只在 `profile="admin"` 或 `allow_forget=True` 时提供；`recursive` 由模型决定。

skill 走单独的路径。创建、安装或替换 skill 用 MCP `add_skill` 工具、OpenClaw 的 `add_skill`、`ov add-skill` 或 `POST /api/v1/skills`；`add_resource` 拒绝 skill URI。删除 skill 用 `ov skills remove` 或 `DELETE /api/v1/skills/{name}`。MCP `forget` 和 `ov rm` 也能删掉 skill 目录，但会留下该 skill 的 privacy 配置。见[技能](../api/04-skills.md)。

<a id="_3-dimensions-in-detail"></a><a id="_3-2-automatic-recall-and-injection"></a>

## 自动召回与会话开场上下文

<a id="_3-2-1-mechanism-foundation-one-shared-pipeline-two-server-side-paths"></a>

### 召回请求如何到达服务端

共享流程的宿主最多依次尝试三种请求：

1. **context 检索**。`POST /api/v1/search/search`，带 `mode: "context"`、`purpose: "coding"` 和会话 ID。预算、配额、查询扩写和摘要选项只在你配置后才发送；否则使用服务端默认值，包括 1,600 token 的注入预算（`max_tokens`）。
2. **旧版 recall**。Context 检索不可用时，插件可回退到 `/api/v1/search/recall`。Context 请求返回 HTTP `400` 或 `422` 时，本轮召回结束。Codex 和 Claude Code 会在 hook 提示中显示服务端错误，其他宿主将错误写入 stderr。
3. **普通 find**。最后一步，插件对 `viking://~/memories` 和 `viking://~/skills` 执行 `find`，在本地排序，并按自己的 token 预算装填。`recallTokenBudget`、`recallMaxContentChars` 和 `recallPreferAbstract` 只在这一步生效。

共享流程默认的 context 检索返回记忆、资源和 skill，资源只给摘要，需要全文时由模型自己读取；旧版 recall 只返回记忆，普通 find 只查记忆和 skill。Hermes 开启资源召回选项后可以包含资源，网关默认检索记忆、资源和 skill。

服务端对会话 ID 有两种处理方式：

- **context 模式**（context 检索和旧版 recall）根据对话扩写查询，并为每个会话维护一份已注入记忆的台账。扩写需要同时满足：`retrieval.enable_intent` 开启（默认开启）、会话中已有消息、存在归档概览或当前消息。原始查询始终排第一，后面最多追加三条规划出的查询。
- **list 模式**（不传 `mode` 时的默认值）由意图分析替换查询，原始查询不一定保留，也不使用台账。Hermes 的 `viking_search(mode="deep")` 以及 Hermes 召回的首选路径都走这里。它们会发送会话 ID，但得不到扩写和去重。

跨轮去重（`dedup_turns`）：

- 服务端在 context 模式下的默认值是 **0**，即关闭。共享流程发送 5（`recallDedupTurns`）。直接调用 API 时必须自己发送 `dedup_turns`，只带会话 ID 不会开启去重。
- 窗口按消息条数计算，不按对话轮。同时捕获用户和助手消息时，5 大约覆盖两轮。
- 关闭自动捕获但开启召回时，消息数不会增长，已注入过的记忆会在整个会话里一直被抑制。设置 `OPENVIKING_RECALL_DEDUP_TURNS=0` 可以关闭去重。
- OpenClaw 用 context 检索并发送会话 ID，但在上下文组装时关闭去重，因为它注入的上下文每轮重建，不写入历史。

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
| OpenClaw | 每次上下文组装 | system prompt 中的 `<relevant-memories>`，每轮重建；提问截到 4,000 字符 |
| Hermes | 每次模型调用前，5 个字符及以上的输入 | `<memory-context>`，只追加到本次请求中的当前用户消息，不写入存储 |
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

会话开始的答复到不了模型的宿主（Kimi Code、OpenCode）改在首次提问时注入。压缩或恢复会话丢掉了这个块时，下一次提问会重新发送。pi 把它放进 system prompt，pi 每轮重建 system prompt。OpenClaw 每轮把 `<user-profile>` 放进 system prompt，不注入记忆索引和 skill 清单。Hermes 用自己的读取逻辑加载 profile 及 preferences、entities 清单，默认预算 6,000 token。网关在新对话开头放入 soul（`soul.md`）和 profile。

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

OpenClaw 的 context search 默认 15 秒（`autoRecallTimeoutMs`），之前有一次 500 ms 健康检查。Hermes 总计 4 秒，单请求 3 秒。两者都把注入的召回内容限制在 4,000 字符，放不下的条目整条跳过，不截断。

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

所有集成默认 `off`。每个共享流程的宿主、OpenClaw 和 Hermes 外部插件都支持服务端摘要，且需要服务端支持 context-search rewrite。Hermes 内置 provider 不支持召回摘要。旧值 `1` 和 `0` 分别等同于 `auto` 和 `off`。`no_relevant` 结果会取消本轮注入，插件不能回退到原始块。

本地压缩器（`client` 和 `auto` 使用）：

- **Claude Code** 用 `claude --version` 检测 `claude`（结果缓存 7 天），执行 `claude -p --model sonnet --effort low --strict-mcp-config`。子进程超时默认 110 秒（`recallCompressTimeoutMs`），但提问 hook 的预算可能更早结束它。少于 1,500 字符的输入不压缩。引用的 URI 按编辑距离匹配回真实的结果 URI，无法匹配的要点会被丢弃。失败时注入本地格式化的结果，或注入渲染好的块。
- **Codex** 从 `~/.codex/models_cache.json` 选择模型（优先 `gpt-5.3-codex-spark`，其次低 effort 的 `gpt-5.6-luna`；缓存 7 天），在只读的临时沙箱中执行 `codex exec`，默认超时 110 秒。运行失败一次后，本地压缩停用到下一次 `SessionStart`。输出上限 4,000 字符；失败时的回退方式与 Claude Code 相同。
- **DSH** 通过发起提问的 Agent 自己的 LLM 服务执行一次模型调用。

这些设置只作用于自动召回。模型显式调用 MCP `search` 时，使用它自己传入的参数。另见[调整召回延迟](./19-recall-tuning.md)。

<a id="_3-2-6-injection-backflow-protection"></a>

### 避免注入内容被重复捕获

注入的上下文用固定标签包裹，例如 `<openviking-context>`。捕获时先去掉这些块再发送，召回的记忆就不会被当成新对话再次存储。共享捕获代码还会去掉摘要块、元数据围栏和时间戳前缀。TRAE 和 ZCode 使用各自的清理函数，ZCode 的清理函数会去掉三类注入块。OpenClaw 在捕获一轮对话和构造下一次召回查询时都会去掉 `<relevant-memories>`。Hermes 从捕获批次中丢弃三个只读工具的调用和结果，保留写入类工具的调用。

<a id="_3-3-session-and-commit-lifecycle"></a>

## 捕获与提交

<a id="_2-3-server-side-session-and-commit-semantics"></a><a id="_3-3-1-mechanism-foundations"></a>

### 服务端会话与提交机制

- **会话隐式创建**。服务端收到某个会话的第一条消息时创建该会话；带该会话 ID 的第一次 context 模式召回也会创建。
- **提交分两个阶段**。`POST /api/v1/sessions/{id}/commit` 在第一阶段归档消息后返回。响应中带有第二阶段（记忆抽取）的 `task_id`，抽取在后台运行。提交请求成功不代表抽取已经完成。
- **`keep_recent_count`** 决定提交后会话中保留多少条最近的消息。服务端默认 0，即全部归档。共享流程和 Hermes 都发送 0，只有 takeover 模式下的 pi 发送最近 3 个用户轮对应的确切消息数；OpenClaw 在阈值提交时发送 10，在 reset、`memory_store` 和压缩时发送 0。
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
| OpenClaw | 每轮结束后达到 `tokenBudget × commitTokenThresholdRatio`（默认 128,000 × 0.5）。`/new`、`/reset` 和 `memory_store` 提交并等待。`compact()` 提交，并最多等待 5 分钟完成抽取 |
| Hermes（内置） | 会话中不提交。会话结束、会话切换（`/new`、`/resume`、`/branch`、fork 型压缩）、gateway 缓存驱逐，以及退出处理器会提交；`/undo` 和原地压缩不提交 |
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
| OpenClaw | `session_end` 处理器不提交。归档依赖 `/new`、`/reset` 和阈值 |
| Hermes（内置） | 退出处理器最多用 10 秒等待上传完成，然后提交；上传没有完成就跳过提交，不提交半个会话。SIGTERM 和 SIGHUP 默认有 1.5 秒宽限期，Hermes 的退出看门狗可能中断较慢的提交 |
| LangChain、Open WebUI、Agent Plugins、MCP 客户端 | 没有会话 hook。MCP 代理退出时发送的 `DELETE /mcp` 只关闭协议会话。LangChain 依赖调用方的 `close()` |

<a id="_3-3-4-pending-queue-offline-compensation-comparison"></a>

### 离线重试

| 集成 | 写入失败时 |
|---|---|
| 共享流程的宿主 | 磁盘队列，会话开始时重放，保留 7 天 |
| OpenClaw | 没有队列，失败的轮次不会重发 |
| Hermes（内置） | 上传在进程内线程中运行，不从磁盘重放。`$HERMES_HOME/openviking/pending_sessions/` 下的待提交标记让之后的启动能提交已退出进程留下的会话（仅 POSIX） |
| OpenViking 网关 | 不重试；结束的轮次保存失败时，由下一轮结束时补上 |
| LangChain | 提交失败时在下一次 record 时重试，只保存在内存中。部分写入会抛出 `OpenVikingPartialWriteError`，附带计数，调用方可据此重试剩余消息 |
| 日志导入 | SQLite 游标库，崩溃后核对服务端消息数 |

共享流程的离线队列：

- 队列在 `~/.openviking/pending`。每次会话开始最多重放 50 条（Kimi Code 为 2 条），每条最多试 3 次；某条重放失败时停止，以保证顺序。
- 网络错误、408、429、5xx，以及不是服务端应答的 2xx（如网关的登录页）入队；其他 4xx 不入队，服务端拒绝的内容不再发送。
- 因凭据被拒或无法入队的写入留给下一次捕获。

<a id="_3-3-5-subagent-session-comparison"></a>

### 子代理

| 集成 | 子代理处理 |
|---|---|
| Claude Code | 每个子代理有自己的会话 `cc-<id>__subagent-<agent_id>`。`SubagentStop` 发送它的 transcript 并提交 |
| OpenCode | 子代理使用 `oc-<parent>__subagent-<child>` 会话 |
| DSH | 子代理的事件进入它自己的子会话 |
| 其他共享流程的宿主 | 不捕获子代理；GitHub Copilot 也不给子代理注入召回 |
| Hermes | 委派任务以 `skip_memory=True` 运行，子代理没有 OpenViking 会话、召回或工具，输出也不会被捕获 |
| OpenClaw | 有独立会话 ID 的子代理有自己的会话。可以用 `bypassSessionPatterns` 排除会话 |
| 日志导入 | Claude Code 适配器跳过 sidechain 和 meta 记录，子代理对话不会导入 |

`skipSubagentSessions` 在支持子代理捕获的集成上关闭它。

<a id="_3-4-compaction-takeover"></a><a id="_3-4-1-decision-matrix"></a>

## 宿主压缩

宿主缩减上下文时，共享流程在压缩前捕获并提交，摘要由宿主生成；没有压缩前事件的宿主见[宿主差异](#host-differences)。压缩之后，会话历史提示把模型指向完整会话；压缩丢掉了开场上下文时，下一次提问重新发送 profile。pi 和 OpenClaw 可以用 OpenViking 的归档替换宿主的摘要，网关则自己写摘要。

| 集成 | 差异 |
|---|---|
| pi | 开启 takeover 时，提交并等待归档概览，用它替换 pi 的摘要；失败时 pi 照常压缩 |
| OpenClaw | 插件接管压缩：`compact()` 提交并等待，下一次上下文组装从服务端重建历史 |
| Hermes（内置） | fork 型压缩提交旧会话；原地压缩不做任何处理 |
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

- OpenClaw 把插件注册为上下文引擎，并设置 `ownsCompaction: true`，宿主不再自己生成摘要。
- 上下文组装分两部分。`transformContext` 只添加召回，前面有五道 passthrough 检查。主组装调用 `getSessionContext(tokenBudget)`，用服务端的返回替换宿主的实时历史，按四档预算切分，前面有三道 passthrough 检查和一个消息清洗步骤。
- `compact()` 以 `keep_recent_count` 0 提交，每 500 ms 轮询一次，最多 5 分钟，然后把归档概览作为摘要返回。
- `ingest()` 和 `ingestBatch()` 有意不做任何事；对话在每轮结束后捕获。
- 存在归档时，system prompt 会加入一段简短指引，要求模型在回答“没有相关信息”之前先重读摘要，并用 `ov_archive_search` 至少尝试两组关键词。

<a id="_3-4-4-pi-vs-openclaw-takeover"></a>

### pi 与 OpenClaw 接管对比

| | pi takeover | OpenClaw 上下文引擎 |
|---|---|---|
| 宿主契约 | 在 `context` 事件中改写消息 | 上下文引擎，`ownsCompaction: true` |
| 历史来源 | pi 本地的 branch | 服务端的会话上下文 |
| 触发 | 客户端 token 阈值（30,000，保留最近 3 个用户轮） | 宿主每次调用 assemble 或 compact |
| 结果 | 一条合成用户消息，最多 3,000 token | 重建的消息列表，加上压缩摘要 |
| 失败时 | 完整历史 | 宿主的实时消息 |
| 召回 | 带会话 ID 的 context 检索，跨轮去重 | 带会话 ID 的 context 检索，组装时不去重 |

<a id="_3-6-degradation-and-fault-tolerance"></a><a id="_3-6-1-decision-matrix"></a>

## 服务端不可用时

召回出错时，宿主可以在没有注入记忆的情况下继续。但请求仍可能让提问一直等到请求结束或到达截止时间；出错后能继续，不代表不用等待。

| 集成 | 服务端不可达 | 等待 |
|---|---|---|
| 共享流程的宿主 | 不注入，捕获进入离线队列 | 最多到事件预算 |
| OpenClaw | 500 ms 健康检查失败时跳过召回 | 只有 `memory_store` 的错误会返回给模型；`compact()` 最多可能等 5 分钟 |
| Hermes（内置） | 失败的连接在 30 秒内不重试，除非连接设置改变 | 召回在 4 秒总预算内等待，然后不带上下文继续 |
| OpenViking 网关 | 请求照常转发，只是不带记忆 | 召回最多等 2 秒 |
| ov CLI | 多数命令以状态码 1 退出；表格模式的 `ov status` 和 `ov health` 即使不健康也退出 0 | 不适用 |

共享流程的细节：

- 每个事件自己捕获错误，宿主照常继续。召回或捕获前不做健康检查。
- 召回等待自己的请求，最多到该事件的预算；不支持 context 检索的服务端会被记住，之后直接走回退路径。
- 安装后从未配置的插件（没有 `ovcli.conf`、没有 `ov.conf`，环境中也没有服务端）什么都不做。

<a id="_3-6-2-common-timeouts"></a>

### 共享超时与锁

共享流程的 HTTP 超时为 15 秒（最小 1 秒）。MCP 代理请求 15 秒超时，退出时发送的 `DELETE /mcp` 为 2 秒。每个会话一把锁，为同一会话的事件排序；它等待 5 秒，60 秒后视为过期，会话结束或压缩时的捕获会等它更久，以免丢掉最后一次提交。正在重放的队列条目 10 分钟后被回收。MCP 代理不处理 SIGHUP，关闭终端时不会发送 `DELETE /mcp`；服务端以无状态方式运行 MCP，不会留下残留状态。

<a id="_3-1-integration-forms-installation-and-configuration"></a><a id="_3-1-1-decision-matrix"></a>

## 安装、会话与配置

从会话 ID 前缀可以看出服务端上的会话由哪个集成写入。

| 集成 | 安装方式 | 会话 ID | 配置来源 |
|---|---|---|---|
| 共享流程的宿主 | [统一安装器](#统一安装器) | `<前缀><会话 id>`，前缀见下文 | 共享配置，`plugin.<宿主>` |
| Claude Code | 也可以用插件市场 | 子代理 `cc-<id>__subagent-<agent_id>` | |
| Codex、TraeCode CLI 2.0 | 也可以用 `codex plugin marketplace add`；TraeCode CLI 用 `--harness trae-cli` | TraeCode CLI 同 Codex | |
| OpenCode | 也可以用 npm（`@openviking/opencode-plugin`）或源码 | 子代理 `oc-<parent>__subagent-<child>` | |
| DSH | 也可以用 `dsh plugin add @openviking/dsh-memory-plugin` 或 Desktop 的插件页 | | 之后是 Cordis patch |
| OpenClaw | ClawHub、npm 安装器或离线包；之后运行 `openclaw openviking setup` | 会话 UUID，或会话 key 的 SHA-256 | `openclaw.json` 和少量环境变量 |
| Hermes（内置） | 随 Hermes 发布；运行 `hermes memory setup openviking` | Hermes 自己的会话 ID | `.env`、关联的 `ovcli.conf` 和 Hermes `config.yaml` |
| OpenViking 网关 | 不装客户端：改 Base URL 和 API Key | 网关识别出的每段对话一个会话 | Studio 中的上下文配置 |
| ov CLI | npm、`uv tool install`、cargo 或 GitHub Releases | 不管理 | `ovcli.conf` profile |

会话前缀：`cc-` Claude Code、`cx-` Codex 与 TraeCode CLI、`cu-` Cursor、`tr-` TRAE、`trcn-` TRAE CN、`zc-` ZCode、`kc-` Kimi Code、`cb-` CodeBuddy Code、`qd-` Qoder CLI、`cp-` GitHub Copilot、`ag-` Antigravity、`oc-` OpenCode、`dsh-` DSH、`pi-` pi。

“共享配置”指[配置与工作区文件](#配置与工作区文件)中分层的插件配置。

<a id="_3-1-2-unified-installer"></a>

### 统一安装器

安装器（macOS 和 Linux 上是 `examples/memory-plugin-shared/install.sh`，Windows 上是 `install.ps1`）安装全部共享流程的宿主：Claude Code、Codex、TraeCode CLI 2.0、Cursor、TRAE、TRAE CN、ZCode、Kimi Code、CodeBuddy Code、Qoder CLI、GitHub Copilot、Antigravity、OpenCode、pi 和 DSH，也可以安装 ov CLI。OpenClaw 和 Hermes 有各自的安装渠道。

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

需要知道的几点：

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

一共有四套凭据体系，各自使用不同的变量名和请求头。连接失败时，先确认集成用的是哪一套。

| 使用方 | 服务端 URL | API key | 身份 | 认证头 |
|---|---|---|---|---|
| 共享流程的宿主、Agent Plugins | `OPENVIKING_URL`，其次 `OPENVIKING_BASE_URL` | `OPENVIKING_BEARER_TOKEN`，其次 `OPENVIKING_API_KEY` | `OPENVIKING_ACCOUNT`、`OPENVIKING_USER`、`OPENVIKING_PEER_ID` | 只有 `Authorization: Bearer` |
| OpenClaw | `OPENVIKING_BASE_URL`，其次 `OPENVIKING_URL` | `OPENVIKING_API_KEY` 或 SecretRef | `OPENVIKING_ACCOUNT_ID`、`OPENVIKING_USER_ID` | `X-API-Key` |
| Hermes | `OPENVIKING_ENDPOINT` | `OPENVIKING_API_KEY` | `OPENVIKING_ACCOUNT`、`OPENVIKING_USER`、`OPENVIKING_AGENT` | 同时发送 `X-API-Key` 和 `Bearer`。有 key 时不发租户头，服务端要求时补发并重试一次 |
| ov CLI | `ovcli.conf` | `ovcli.conf` | `--account`、`--user`、`--actor-peer-id` | `X-API-Key`；按 `auth_mode` 使用 Basic 或 Bearer。含两个及以上点号的 key 也会以 Bearer 发送 |

共享流程的规则：

- `OPENVIKING_CREDENTIAL_SOURCE`（`env`、`cli` 或 `auto`，默认 `auto`）决定凭据来源。`auto` 下，环境中只要有任一凭据变量就以环境为准；只有一个都没设、且 `ovcli.conf` 中有凭据时，插件才改用该文件。`env` 不读任何文件，URL 默认为 `http://127.0.0.1:1933`。
- hook 和 MCP 代理用同一个函数解析连接，且都不读取工作目录，所以从插件目录启动的代理与 hook 连到同一个服务端，使用同一身份。
- `X-OpenViking-Account` 和 `X-OpenViking-User` 只在 trusted 模式下发送。使用 API key 时，服务端从 key 中读取身份。

完整的解析顺序见[客户端配置字段](../configuration/02-client.md#连接与鉴权)和[插件开发指南](./18-plugin-development.md#_4-2-凭据不是普通-workspace-配置)。

<a id="_3-1-4-configuration-layers"></a>

### 配置与工作区文件

共享流程的宿主按以下优先级（从高到低）读取行为配置：`OPENVIKING_*` 环境变量、每机工作区注册表、仓库的 `.openviking/config.local.json` 和 `.openviking/config.json`、`ovcli.conf` 的 `plugin.<harness>`、`ovcli.conf` 的 `plugin`，以及 `ov.conf` 中旧的 harness 段。工作区文件不能设置 URL、key 或其他凭据。见[插件配置](../configuration/02-client.md#插件配置)和[工作区配置](../configuration/02-client.md#工作区配置)。OpenClaw 读取 `openclaw.json`，Hermes 读取自己的 `.env` 和 `config.yaml`。

**工作区 peer**。共享流程默认用仓库规范化后的 `origin` URL 推导一个 peer 来标记记忆，所以同一仓库的所有 clone 共用一个 peer。不在仓库中时不发送 peer，记忆进入用户自己的空间。可以用 `peer.source` 和 `.openviking/config.json` 修改，见[工作区 peer](../configuration/02-client.md#工作区-peer)。OpenClaw 根据 `peer_role` 和 `peer_prefix` 推导 peer；`peer_role=sender` 时，如果宿主没有提供发送者，工具调用会失败。Hermes 默认不设助手 peer，除非由 `OPENVIKING_AGENT`、关联的 OpenViking peer 或 YAML 的 `agent` 键设置。Agent Plugins 不发送 peer。

只对部分集成生效的设置：

- `OPENVIKING_WRITE_PATH_ASYNC`：写入可以在后台完成的宿主，即[宿主事件参考](#host-events)中“写入可脱离进程”为“是”的宿主。
- `OPENVIKING_RECALL_COMPRESS=client`：Claude Code 和 Codex。`server` 和 `auto` 适用于[召回摘要](#召回摘要)中列出的所有集成。
- `OPENVIKING_SEAL_SECRETS`（`sealSecrets`）：Claude Code 和 pi，见 [Claude Code 的封存密钥](./02-claude-code.md#seal-secrets)和 [pi 的封存密钥](./11-pi.md#seal-secrets)。
- 工作区文件、`ovcli.conf` 的 `plugin` 段、`OPENVIKING_RECALL_DEDUP_TURNS`、`OPENVIKING_RECALL_QUERY_EXPANSION`、`OPENVIKING_PEER_SOURCE`、提交策略相关设置和 skill 清单相关设置：所有共享流程的宿主，不包括 OpenClaw 和 Hermes。

<a id="_3-7-additional-ux-comparison"></a>

## 其他宿主功能

| 集成 | 附带的 skill | 额外功能 |
|---|---|---|
| 共享流程的宿主 | 5 个：`openviking-memory`、`openviking-skills`、`ov-experience-memory`、`openviking-rule-search`、`ov-memory-doctor` | `viking://` 防护；`ov-memory-doctor` 体检 |
| Claude Code | 同上 | 状态栏；`/openviking-memory:ov` 显示服务端状态、身份和注入内容的来源；配置向导；本地召回压缩器；[封存密钥](./02-claude-code.md#seal-secrets)（`sealSecrets`） |
| Codex、TraeCode CLI 2.0 | 同上 | 配置向导；本地召回压缩器 |
| Cursor | 同上，外加一条常驻 rule | |
| Antigravity | 同上，每个也可以用 `/<name>` 调用 | |
| OpenCode、DSH | 同上；关闭插件自己的 MCP 服务时不提供 | |
| pi | 同上；`mcpEnabled` 为 `false` 时不提供 | 状态栏；`/viking`、`/viking commit`；[封存密钥](./11-pi.md#seal-secrets)（`sealSecrets`） |
| OpenClaw | 四个插件 skill，含 `openviking-rule-search` | `/add-resource`、`/add-skill`、`/ov-search`、`/ov-query-config`、`/ov-recall-trace`；配置向导检查 key 的角色和版本兼容性 |
| Hermes（内置） | 无 | 配置向导；`hermes memory status` 列出环境变量覆盖项 |
| ov CLI | 无 | CLI 本身；`ov config` |

`viking://` 防护：文件工具的路径是 `viking://` URI 时，调用被拒绝，并提示改用 OpenViking 工具；shell 命令中包含这种 URI 时照常执行，只附带一条提示。各宿主检查的范围见[宿主差异](#host-differences)中的“`viking://` 防护”一列。

<a id="_4-harness-profile-cards"></a>

## 各集成说明

共享流程的宿主都从 `examples/agent-hook-plugin/` 发布（插件版本均为 1.0.2），共用一个 hook 入口、一个 MCP 代理和同一组 skill。它们与基线的差异见[宿主差异](#host-differences)，差异的原因写在各自的页面上。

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

下面三个集成不运行共享流程，行为分别说明。

### OpenClaw

[OpenClaw 插件](./03-openclaw.md)。接管压缩的 context-engine 插件，包含 16 个工具（默认启用 15 个）、5 个斜杠命令、生命周期 hook、Gateway HTTP 路由，以及受功能开关控制的 RPC 方法。

- `memory_recall` 检索记忆，`ov_search` 检索资源和用户的 skill；通过显式参数，两个工具都能查另一类内容。
- 自动召回走带会话 ID 的 context 检索；上下文组装时不做跨轮去重，因为注入内容每轮重建。默认每条召回的记忆多一次 read（`recallPreferAbstract=false`）。
- 退出不提交。归档依赖 `/new`、`/reset` 和阈值。没有离线队列，失败的轮次不会重发。
- `compact()` 最多可能阻塞 5 分钟。
- 配置严格校验：有未知键或非法值时，插件进入 setup-only 模式。
- 提交阈值是 `tokenBudget`（默认 128,000）乘以 `commitTokenThresholdRatio`（默认 0.5）。

<a id="hermes-nous-research"></a>

### Hermes

[Hermes Agent](./05-hermes.md)。根据版本不同，Hermes 使用目录插件或名为 `openviking` 的内置 provider：

- **目录插件**在本仓库的 [`examples/hermes-plugin`](https://github.com/volcengine/OpenViking/tree/main/examples/hermes-plugin) 中维护。先运行 `hermes plugins install openviking --enable`，再运行 `hermes memory setup openviking`。
- **内置 provider** 存在于旧版 Hermes 的 `plugins/memory/openviking` 中，无需安装。本页的 Hermes（内置）行描述 [Hermes 提交 `989798c`](https://github.com/NousResearch/hermes-agent/tree/989798cd5e691230b54b2ea72e5937b68133014c/plugins/memory/openviking) 时的内置 provider。

仍包含内置 provider 的版本会优先加载内置副本。当更新从已配置 OpenViking 的 profile 中移除内置副本时，Hermes 会自动尝试安装目录插件。provider 名、配置和已存数据均保持不变。

两者是独立的代码库。行为差异如下：

| | 内置 provider（Hermes `989798c`） | 外部插件（本仓库） |
|---|---|---|
| 会话中的提交 | 只在会话边界 | 待提交 token 达到 20,000 时后台提交（`commit_token_threshold`） |
| 召回摘要 | 不支持 | 可选的服务端摘要（`recall_compress`） |
| 镜像 Hermes 内置记忆 | 只同步新增 | 同步新增、替换和删除，用 URI 注册表跟踪 |
| `viking_forget` | 带明确用户 ID 的用户记忆文件 | 还接受 `viking://~/`，拒绝不带用户 ID 的路径，删除前检查归属 |
| cron、子代理和 flush 上下文 | 该提交中没有说明 | 召回可用；跳过自动写入和镜像 |

上述固定提交中内置 provider 的行为：

- 每次模型调用前召回，走带会话的 `search/search`，以 `/find` 作为回退。默认值：6 条结果、分数阈值 0.15、4,000 字符、总计 4 秒、单请求 3 秒。
- `viking_remember` 把事实原样通过独立会话发送并提交，返回 `status: submitted`。
- 提交不保留消息（`keep_recent_count` 0）。上传不持久化，但在 POSIX 上，待提交标记让之后的启动能提交已退出进程留下的会话。
- 记忆写入 `viking://user/<uid>/memories/`；设置了 peer 时写入 `viking://user/<uid>/peers/<peer>/memories/`。
- 关联 OpenViking 的 `ovcli.conf` profile 会清除 Hermes `.env` 中的 5 个连接变量。`hermes backup` 会包含 `$HOME` 下默认或由环境变量指定的 `ovcli.conf`；通过 YAML 关联的文件需要单独备份。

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
| 宿主 | 会话开始 | 提问 | 轮次结束 | 压缩前 | 会话结束 | 工具调用 | 写入可脱离进程 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| claude-code | `SessionStart` | `UserPromptSubmit` | `Stop` | `PreCompact` | `SessionEnd`, `SubagentStop` | `PreToolUse` | 是 |
| codex | `SessionStart` | `UserPromptSubmit` | `Stop` | `PreCompact` | `SessionEnd` | — | 是 |
| cursor | `sessionStart` | `beforeSubmitPrompt` | `stop` | `preCompact` | `sessionEnd` | `beforeReadFile` | 否 |
| trae | `session-start` | `user-prompt-submit` | `stop` | `post-compact` (压缩后) | — | `PreToolUse` | 否 |
| trae-cn | `session-start` | `user-prompt-submit` | `stop` | `post-compact` (压缩后) | — | `PreToolUse` | 否 |
| antigravity | `session-start` | `pre-invocation` | `stop` | — | — | `PreToolUse` | 是 |
| zcode | `session-start` | `user-prompt-submit` | `stop` | — | — | `PreToolUse` | 是 |
| kimicode | `session-start` | `user-prompt-submit` | `stop` | `pre-compact` | `session-end`, `interrupt` | `PreToolUse` | 是 |
| codebuddy | `session-start` | `user-prompt-submit` | `stop` | `pre-compact` | `session-end` | `PreToolUse` | 是 |
| qoder | `session-start` | `user-prompt-submit` | `stop` | `pre-compact` | `session-end` | `PreToolUse` | 是 |
| copilot | `sessionStart` | `userPromptSubmitted` | `agentStop` | `preCompact` | `sessionEnd` | `preToolUse` | 是 |
| opencode | `session.created` | `prompt` | `execution.ended` | `compaction` | `session.deleted` | `execute.before` | 进程内 |
| dsh | `agent/created` | `agent/pre-step` | `session/event` | `compaction/start` | `session/dispose` | `tools/pre-execute` | 进程内 |
| pi | `session_start`, `session_compact` | `context` | `turn_end` | `session_before_compact` | `session_shutdown`, `viking_commit` | `tool_call` | 进程内 |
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
- OpenClaw 工具和生命周期 hook：`examples/openclaw-plugin/registries/openviking-tools.ts` 和 `examples/openclaw-plugin/plugin/openviking-lifecycle-hooks.ts`。
- Hermes：[Hermes](#hermes) 中链接的旧版内置 provider 固定提交，以及目录插件的 [README](https://github.com/volcengine/OpenViking/blob/main/examples/hermes-plugin/README.md)。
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
