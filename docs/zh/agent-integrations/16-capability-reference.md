<a id="compare-agent-integration-capabilities"></a>

# Agent 集成能力

本页汇总各 OpenViking 集成装好后的实际行为：Agent 可调用的工具、自动生命周期行为、压缩、退出提交、离线重试与配置层次。使用共享流程宿主（Claude Code、Codex、Cursor 等）时，看[基线](#shared-baseline)与[宿主差异](#host-differences)即可掌握主体能力；安装请从[选择 Agent 接入方式](./01-overview.md)开始。

<a id="integration-kinds"></a><a id="_1-3-grouping-by-form"></a>

## 三种集成方式

- **共享流程的宿主**：一套 OpenViking flow 统一处理召回、开场上下文、捕获、提交和离线重试。编码宿主包括 [Claude Code](./02-claude-code.md)、[Codex 与 TraeCode CLI 2.0](./04-codex.md)、[Cursor](./12-cursor.md)、[TRAE 与 TRAE CN](./13-trae.md)、[ZCode](./23-zcode.md)、[Kimi Code](./24-kimicode.md)、[CodeBuddy Code](./20-codebuddy.md)、[Qoder CLI](./21-qoder.md)、[GitHub Copilot](./22-copilot.md)、[Antigravity](./25-antigravity.md)、[OpenCode](./10-opencode.md)、[DSH](./17-dsh.md) 和 [pi](./11-pi.md)；[OpenClaw](./03-openclaw.md)、[Hermes 目录插件](./05-hermes.md) 和 [magpie](#magpie) 运行同一套流程，保留各自的安装、身份和工具连接方式。
- **自带实现的集成**：[VikingBot](../guides/17-vikingbot.md)、[LangChain / LangGraph](./07-langchain-langgraph.md) 和 [OpenViking 网关](../guides/15-gateway.md) 采用独立实现。无需安装客户端时，将任意支持 Base URL 与 API Key 的客户端指向网关即可获得自动召回、捕获与压缩。旧版 Hermes 内置 provider 保留旧行为，本页描述当前目录插件。
- **只提供工具**：[MCP 客户端](./06-mcp-clients.md)、[Agent Plugins 插件包](./15-agent-plugins.md) 和 [ov CLI](#ov-cli) 仅提供显式操作，没有自动召回或捕获。

<a id="两类能力"></a>**Agent 可调用的工具**只在被调用时运行；**自动生命周期行为**由宿主事件触发。长期记忆仅在**提交**（commit）后才从会话中提取——已捕获但未提交的消息会留在服务端会话中，等待后续提交。

<a id="reading-guide"></a><a id="_1-capability-overview"></a><a id="_1-2-automatic-hook-surface-driven-by-the-harness"></a>

## 一览

<a id="shared-baseline"></a><a id="自动行为"></a>

### 共享流程的基线

| 时机 | 发生什么 | 默认 |
|---|---|---|
| 会话开始 | 注入用户 profile、记忆索引和 skill 清单；重放离线队列 | 开启 |
| 每次提问 | 召回相关记忆、资源和 skill，随本次提问交给模型 | 开启；带会话 ID，5 轮去重 |
| 每轮结束 | 把新对话捕获到 OpenViking 会话 | 开启 |
| 会话中 | 服务端按自动提交策略提交（依赖服务端配置，见[提交机制](#服务端会话与提交机制)） | 待提交 100,000 token 或空闲 30 分钟 |
| 压缩前 | 捕获并提交 | 开启 |
| 压缩或恢复后 | 提示模型完整会话可用 `session_history` 查找 | 开启 |
| 会话结束 | 捕获并提交 | 开启 |
| 写入失败 | 存入本地离线队列，下次会话开始时重放 | 保留 7 天 |
| 文件工具访问 `viking://` | 拒绝并提示改用 OpenViking 工具；shell 命令附加提示 | 开启 |
| 工具与 skill | 服务端 MCP 工具；命名空间、随包 skill 与配置因宿主而异 | 见下文 |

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

表格未覆盖的差异（缺少会话结束或压缩前提交的宿主由服务端空闲提交兜底，见[退出时会发生什么](#退出时会发生什么)）：

- **Codex / TraeCode CLI 2.0**：`SessionEnd` 需要 Codex 0.145+；TraeCode CLI 2.0 共用 Codex 宿主。
- **Cursor / CodeBuddy / Copilot**：Cursor 的 `sessionEnd` 在关闭窗口停止执行 hook 后才触发；CodeBuddy headless `-p` 不触发 `SessionEnd`；Copilot `--acp` 每次提问后都触发 `sessionEnd` 并提交。
- **OpenCode / OpenClaw / Hermes / magpie**：关闭 OpenCode 自带 MCP 服务后 `session_history` 需指定会话；OpenClaw 召回需对话访问授权、工具需发送者且不支持 CLI 后端；Hermes 自动行为需要 Node.js（HTTP MCP 无需）且默认提交阈值为 20,000 token；magpie 加载时发现工具，失败后需重载插件。子代理差异见[子代理](#子代理)，非共享流程客户端见[其他集成](#其他集成)。

<a id="_1-1-active-tool-surface-agentic-calls"></a><a id="_2-shared-capability-core"></a><a id="_2-1-server-side-mcp-tool-surface"></a>

## Agent 可调用的工具

### 服务端 MCP 工具

所有 MCP 集成均直接暴露服务端动态定义的 28 个工具（客户端不维护工具清单；服务端升级后重连或重载即可发现）。多数编码宿主通过读取 `~/.openviking/ovcli.conf` 的本地 stdio-to-HTTP 代理连接；OpenClaw 按请求者解析 HTTP 连接，Hermes 使用 profile 中的 HTTP MCP 配置，magpie 在加载时桥接工具。参数见 [MCP 工具与协议](../guides/06-mcp-integration.md#可用的-mcp-工具)。

| 分组 | 工具 |
|---|---|
| 检索与浏览 | `find`、`search`、`rule_search`、`read`、`download`、`list`、`tree`、`grep`、`glob` |
| 会话与状态 | `session_history`、`health` |
| 写入与删除 | `remember`、`write`、`edit`、`add_resource`、`add_skill`、`forget` |
| 隐私与外部 MCP | `privacy_tree`、`privacy_resolve`、`privacy_upsert`、`find_mcp_tools`、`invoke_mcp_tool` |
| 监听与权限 | `list_watches`、`cancel_watch`（商业版暂不支持）、`list_users`、`list_groups`、`get_acl`、`set_acl` |

- **`remember`** 是唯一会提交的 MCP 工具：创建一次性 `mcp-store-<id>` 会话、写入消息并立即提交，返回后台记忆提取的 `task_id`（当前对话提交由自动 hook 负责）。
- **`find`、`search`、`session_history`**：`find` 为无会话快速检索（`context_type="skill"` 在用户与账号共享 skill 中按包返回指向 `SKILL.md` 的单条命中）；`search` 支持 `session_id` 与意图分析（`retrieval.enable_intent` 默认开启）；`session_history` 检索并读取已保存的原始对话。
- **`rule_search`**：按需调用的只读约束检查（非每轮自动触发）。传入 `task_context`（目标、计划操作与事实），`rule_probability_threshold` 默认 `0.65`。返回完整 Rule，由调用方逐条评估 `applies_when`、`exception` 和 `content`；请求失败不代表无适用 Rule。编码插件、OpenClaw 和 Agent Plugins 随包提供 `openviking-rule-search` skill；Hermes catalog 安装需更新 commit pin 以获取新插件。
- **`privacy_*` 与外部 MCP**：`privacy_tree` 只返回 <code v-pre>{{ov_privacy:…}}</code> 引用（需明文时调用 `privacy_resolve`）；`invoke_mcp_tool` 调用已注册的外部 MCP 工具，因可能有副作用而不重试。
- **`write`、`edit`、`add_resource`**：仅允许写入 `viking://resources`、`viking://user` 和 `viking://agent`（新建文件扩展名限 `.md`、`.txt`、`.json`、`.yaml`、`.yml`、`.toml`、`.py`、`.js`、`.ts`）；用户下 `skills/`、`peers/`、`privacy/`、`sessions/` 只读；skill 请用 `add_skill` 而非写入 `viking://agent/skills`。本地路径 `add_resource` 返回签名上传 URL（默认 600 秒有效），上传后自动入库；远程 URL 直接入库。
- **Schema 与身份**：服务端启动时展平 schema 以兼容 OpenAPI 3.0 子集客户端（如 Gemini），同时保留完整校验（如 `read` 接受单个字符串）。身份解析与 REST 一致，见[认证](../guides/04-authentication.md)。

<a id="可调用工具"></a><a id="各-agent-的-rule-检索"></a><a id="openclaw-工具"></a><a id="hermes-工具"></a>

### 各集成的工具

| 集成 | 工具命名 | `rule_search` 与细节 |
|---|---|---|
| 编码共享流程宿主（默认）、Agent Plugins、MCP 客户端 | 宿主 MCP 命名空间 | 服务端 `rule_search` |
| OpenCode、pi、网关、VikingBot | `openviking_<tool>` | `openviking_rule_search`（VikingBot 经 MCP：`mcp_<server>_rule_search`） |
| DSH / Desktop | `mcp__openviking__<tool>` | `mcp__openviking__rule_search`；每个 profile 一个代理（进程级 actor peer，`remember` 不绑定会话） |
| GitHub Copilot / Qoder CLI | `openviking-<tool>` / 懒加载 `mcp_call` | 服务端 `rule_search` |
| [OpenClaw](#openclaw) | `openviking__<tool>` | `openviking__rule_search`；需 OpenClaw 2026.8.1+ 且请求者带发送者 ID（无 CLI 后端）；用 `tools.deny` 或 `mcp.servers.openviking.toolFilter` 过滤；`sender` 模式带发送者 peer，`assistant`/`none` 不带（[升级说明](./03-openclaw.md#升级说明)） |
| [Hermes](#hermes) | `mcp__openviking__<tool>` | `mcp__openviking__rule_search`；通过 `hermes memory setup openviking` 写入 `config.yaml` 的 `mcp_servers.openviking`；HTTP MCP 无需 Node.js，跨平台/定时任务/子代理均带配置的 agent peer（[迁移说明](./05-hermes.md#upgrade-notes)） |
| [magpie](#magpie) | 加载时桥接（前缀随安装方式变化） | 带 Magpie 前缀的服务端 `rule_search` |
| LangChain / Open WebUI / MS Agent Framework | `viking_*` / `ov_*` / 动态 MCP | `viking_rule_search` / `ov_rule_search` / `rule_search`（可带前缀） |

其他细节：**pi** 仅在未被 bypass 且 `/mcp` 握手成功时注册工具（失败后续轮次重试；`mcpEnabled: false` 关闭；root API Key 访问 `/mcp` 返回 403，会话无工具）。**Codex** 只向 MCP 服务传递 `.mcp.json` `env_vars` 列出的环境变量。

<a id="_3-5-type-boundaries-for-writes-and-deletes"></a><a id="_3-5-1-write-boundary"></a><a id="_3-5-2-delete-boundary"></a>

### 写入与删除限制

服务端对所有删除执行统一命名空间检查：调用方需有 manage 权限（正在被删除的用户会被拒绝）；`viking://` 和 `viking://user` 不可删除；删除 `viking://resources`、`viking://agent` 或完整用户根 `viking://user/<id>` 需要 `ROOT` 角色；非 root 不可写入 `viking://temp` 根；actor-peer 视图中不可见的 URI 会被拒绝。按类型的限制由客户端控制：

| 入口 | 范围 | 客户端限制 |
|---|---|---|
| MCP `forget`（含 OpenClaw、Hermes 等所有 MCP 宿主） | 任意 URI | 默认不递归（需 `recursive=true`）；不检查类型或分数（遵循宿主权限与服务端 ACL） |
| `ov rm` / `ov tui`（`d` 键） | 任意 URI / 非根 URI | `ov rm` 不确认（`-r` 递归）；`ov tui` 需确认 |
| LangChain `viking_forget` / Open WebUI | 任意 URI / 无 | LangChain 需 `profile="admin"` 或 `allow_forget=True`；Open WebUI 无删除工具 |

管理 skill 请使用 `add_skill`、`ov add-skill`、`POST /api/v1/skills`、`ov skills remove` 或 `DELETE /api/v1/skills/{name}`（`add_resource` 拒绝 skill URI；`forget`/`ov rm` 会遗留 privacy 配置；见[技能](../api/04-skills.md)）。

<a id="_3-dimensions-in-detail"></a><a id="_3-2-automatic-recall-and-injection"></a><a id="_3-2-1-mechanism-foundation-one-shared-pipeline-two-server-side-paths"></a>

## 自动召回与会话开场上下文

### 召回请求如何到达服务端

共享流程宿主按序尝试最多三条路径（对话对象类宿主 OpenClaw、Hermes 在按 actor 限定召回出错时快速失败——400、422、404、5xx 或超时均返回空上下文，绝不扩大范围回退）：

1. **context 检索**：`POST /api/v1/search/search`，携带 `mode: "context"`、`purpose: "coding"` 和会话 ID。未配置的预算、配额、扩写和摘要选项沿用服务端默认值（含 1,600 token `max_tokens`）。默认返回已存事实、资源摘要和 skill（OpenClaw、Hermes、magpie 与网关一致；Hermes 已退役的 `recall_resources` 不再生效）。
2. **旧版 recall**：context 检索不可用时回退至 `/api/v1/search/recall`。返回 HTTP `400`/`422` 即终止本轮召回（Codex、Claude Code 显示 hook 提示，其他宿主写入 stderr）。
3. **普通 `find`**：兜底检索 `viking://~/memories` 与 `viking://~/skills` 并在本地排序（`recallTokenBudget`、`recallMaxContentChars`、`recallPreferAbstract` 仅在此步生效）。

- **context 模式与 list 模式**：context 模式在 `retrieval.enable_intent` 开启（默认）且会话已有消息或归档概览时扩写查询（原查询排第一 + 最多 3 条规划查询），并维护已注入记忆台账；list 模式（未传 `mode`）允许意图分析替换查询且跳过台账。
- **跨轮去重（`dedup_turns`）**：服务端默认 **0**（关闭）；共享流程发送 **5**（`recallDedupTurns`，设 `OPENVIKING_RECALL_DEDUP_TURNS=0` 可关闭）。窗口按会话召回次数而非消息条数计算。对话对象类宿主将当前 peer 纳入召回缓存与重复提问键。

<a id="_3-2-2-decision-matrix"></a>

### 各集成的召回方式

查询为去掉先前注入块的用户提问，经 `recallQueryFilters` 与 `minQueryLength` 过滤，并对相同事件 ID 或 500 ms 内相同文本去重。

| 集成 | 触发时机 | 注入位置 |
|---|---|---|
| 共享流程 hook 宿主 | 每次提问 | 提问 hook 附加上下文（如 `additionalContext`），`<openviking-context>` 包裹 |
| Antigravity / OpenCode | 每用户轮首次模型调用 / 每提问一次 | 持久 `systemMessage` step / 存消息 metadata 跨步复用 |
| DSH / pi | 每个 `agent/pre-step` / `context` | 追加为用户消息（DSH）/ 前置到最后一条真实用户消息（pi） |
| OpenClaw / Hermes | `before_prompt_build` / `prefetch` | `prependContext`（本轮重试复用）/ 返回 `<openviking-context>` |
| magpie / 网关 | `onRequest`（新轮次）/ 每条新用户消息 | 附加并按原位置重放（magpie）/ 附加在消息末尾（网关） |

<a id="_3-2-3-profile-opening-injection"></a><a id="会话开场上下文"></a><a id="_3-2-4-timeout-and-budget-chain"></a><a id="超时与预算"></a>

### 会话开场上下文与预算

共享流程宿主在会话开始注入一个 `<openviking-context source="session-start">` 块，含 `<user-profile>`（`viking://user/<space>/memories/profile.md`）、`<available-memories>`（`preferences/` 与 `entities/` 索引）及 `<available-skills>`（`GET /api/v1/skills`）。带 actor peer 时追加 `viking://user/<space>/peers/<peer>/memories/` 并去除与用户 profile 重复的行。开始事件不能传递上下文的宿主（见[宿主差异](#host-differences)）在首次提问时与召回并发注入，并在压缩后重发；对话对象类宿主在各 peer 首次出现时补充其 profile。pi 将 profile 放入 system prompt；网关在新对话开头注入 `soul.md` 与 profile。

- **预算**：`profileTokenBudget`（默认 10,000；CJK 按 1.5 token、其他按 4 字符 1 token 估算）一半给 profile（用户优先，peer 用余量，不足 200 token 时放单行 URI 提示；超长保留前 8 行与结尾），一半由索引分摊（`... +N more`）。`skillCatalogTokenBudget`（默认 1,200，`OPENVIKING_SKILL_CATALOG_TOKEN_BUDGET`；用 `skillCatalog` / `OPENVIKING_SKILL_CATALOG` 或 `0` 关闭）优先列出用户 skill 并剔除同名账号 skill（约 40 token 描述，放不下依次退化为名称、数量）。`sessionStartMaxBytes` 限制 UTF-8 字节上限：Claude Code/Codex 为 9,500（避开约 10k 文件落盘）、ZCode 为 20,000（32 KB 丢弃上限），超出时先裁索引再裁 skill 清单。
- **恢复与压缩**：profile 未变时恢复不重发。`resumeArchiveInject`（默认关闭）附加最近归档概览（最多占 `sessionStartMaxBytes` 一半）。`sessionHistoryPointer`（默认开启）在下一个模型可见事件提示调用 `session_history`。
- **超时与截止时间**：服务端在 5 秒截断查询扩写（`retrieval.recall_intent_timeout_s`）、30 秒截断摘要改写（`retrieval.recall_rewrite_timeout_s`）；共享流程将 context 请求下限分别提至 >= 15 秒与 >= 45 秒（[调整召回延迟](./19-recall-tuning.md#请求超时)）。单事件内所有请求共用一个 `budgets` 截止时间：Claude Code 20 秒、Codex 125 秒（含本地压缩器）、pi 25 秒、其他 hook 宿主 17 秒、OpenClaw 映射召回超时、Hermes 4 秒召回 / <8 秒进程上限、magpie 默认 1 秒 / 单请求最低 100 ms；旧 OpenClaw/Hermes 4,000 字符上限已移除。

<a id="_3-2-5-recall-digest"></a><a id="_3-2-6-injection-backflow-protection"></a><a id="避免注入内容被重复捕获"></a>

### 召回摘要

服务端 context 检索支持 `rewrite`（`false`/`true`/`"auto"`，默认 `false`）与 `rewrite_max_bullets`（默认 6，范围 1–20），由 `query_planner` 执行（`true` 无 `query_planner` 时回退主 `vlm`；`"auto"` 仅在配置 `query_planner` 时运行）。摘要以 `OpenViking memory digest:` 开头，每条 `- ` 要点 <= 500 字符且必须引用结果中的 `viking://` URI（无有效引用则丢弃）；无相关内容时返回 `stats.rewrite="no_relevant"` 与空块且不记入去重台账；超 30 秒回退原始块。仅作用于自动召回（[调整召回延迟](./19-recall-tuning.md)）。

插件通过 `OPENVIKING_RECALL_COMPRESS`（`recallCompress`，别名 `recallRewrite`；默认 `off`；旧值 `1`/`0` 等同 `auto`/`off`）配置模式。所有共享流程宿主（不含旧 Hermes 内置 provider）支持服务端摘要；`no_relevant` 取消注入：

| 模式 | 行为 |
|---|---|
| `off` / `server` | 不生成摘要 / 发送 `rewrite: true` 优先用服务端摘要 |
| `client` / `auto` | 仅本地压缩器（Claude Code、Codex）/ Claude Code 与 Codex 优先本地压缩器，否则发 `rewrite: "auto"`（其他宿主均发 `rewrite: "auto"`） |

- **本地压缩器**：**Claude Code** 运行 `claude -p --model sonnet --effort low --strict-mcp-config`（探测缓存 7 天，超时 `recallCompressTimeoutMs` 默认 110 秒受提问预算约束，少于 1,500 字符不压缩，按编辑距离匹配 URI，失败回退原始块）。**Codex** 从 `~/.codex/models_cache.json` 选模型（优先 `gpt-5.3-codex-spark`，次选低 effort `gpt-5.6-luna`；缓存 7 天），在只读临时沙箱跑 `codex exec`（超时 110 秒，上限 4,000 字符；失败一次停用至下次 `SessionStart`）。**DSH** 调用提问 Agent 自身 LLM 服务。
- **防回流清洗**：共享捕获在保存前剥离 `<openviking-context>`、摘要块、元数据围栏与时间戳前缀；OpenClaw 另清洗发送者包装和压缩器消息；Hermes 照常捕获自身工具调用与结果。

<a id="_3-3-session-and-commit-lifecycle"></a><a id="_2-3-server-side-session-and-commit-semantics"></a><a id="_3-3-1-mechanism-foundations"></a>

## 捕获与提交

### 服务端会话与提交机制

- **隐式创建与两阶段提交**：首条消息写入或 context 模式召回自动创建会话。`POST /api/v1/sessions/{id}/commit` 在第一阶段同步归档消息后即返回，响应附后台记忆提取的 `task_id`（第二阶段）。
- **`keep_recent_count`**：服务端与共享流程（含 OpenClaw、Hermes、magpie）默认 `0`（OpenClaw 旧保留配置已退役）；pi takeover 传入最近 3 个用户轮对应的消息数。
- **自动提交策略**：通过 `POST /api/v1/sessions`、`PATCH /api/v1/sessions/{id}/config`、SDK、`ov session new --auto-commit-policy-json` / `ov session config set` 或 `server.user_config_defaults.auto_commit_policy` 配置待提交 token 阈值与空闲超时。需服务端 >= 0.4.13（为已有会话补设需 >= 0.4.14，共享流程在首次写入后设置）。空闲提交需服务端开启 `memory.session_auto_commit.enabled=true`（自托管默认 `false`，火山引擎托管服务默认开启）。
- **批量写入与大块工具输出**：共享流程每次 `POST /messages/batch` 最多发 100 条（404/405 回退逐条写入）。服务端将超过 20,000 字符的工具输出外置为 `tool_output_ref`；插件仅以 `captureToolMaxChars` 1,000,000 兜底。

<a id="_3-3-2-regular-commit-triggers"></a>

### 各集成何时提交

共享流程基线：轮次结束推进游标越过已接受或入队的 transcript 轮次；首次写入后设置服务端策略（`commitTokenThreshold` 100,000、`commitIdleSeconds` 1,800 [0 关闭，<300 按 300 计]）；压缩前（`autoCommitOnCompact`）与会话结束捕获并提交；会话开始重放离线队列。缺失事件见[宿主差异](#host-differences)，宿主特有规则如下：

| 集成 | 提交细节 |
|---|---|
| Claude Code / Codex | Claude：`SubagentStop` 提交子代理会话，`PreCompact` 在 hook 内运行；Codex / TraeCode CLI 2.0：`SessionEnd` 始终分离运行（默认 1 秒 / 最多 3 秒），`PreCompact` 在 hook 内运行 |
| Kimi Code / Copilot | Kimi `Interrupt` 在 hook 内提交（2 秒预算）；Copilot transcript 晚于 `agentStop` 落盘（交互 TUI 分离捕获能读到，`-p` 随 `sessionEnd` 发出） |
| pi | `/viking commit` 立即提交；开启 takeover 时由 takeover 接管提交，不设服务端策略 |
| OpenClaw / Hermes | OpenClaw：服务端策略 + `before_compaction`、重置、`session_end`；Hermes：20,000 token 策略 + 压缩前、会话结束及重置/分支/恢复（非主上下文跳过自动写入） |
| magpie / 网关 / ov CLI | magpie：仅服务端策略（短对话依赖空闲提交）；网关：100k token（保留 10 条）或空闲 30 分钟（也可交服务端）；CLI：`ov session commit`、`ov add-memory` |

<a id="_3-3-3-shutdown-method-×-harness-outcome-matrix"></a>

### 退出时会发生什么

具备可用会话结束事件的宿主在正常退出时捕获剩余内容并提交。[宿主差异](#host-differences)“会话结束时提交”非空的宿主、0.145 之前的 Codex，以及任何 `kill -9` 或崩溃均依赖服务端[空闲提交](#服务端会话与提交机制)（策略已附带空闲超时）。各宿主退出细节：

| 集成 | 退出行为 |
|---|---|
| Claude Code / Codex | Claude 将 `SessionEnd` 交由独立进程组分离 worker（不受 SIGHUP 终止）；Codex 连按两次 `Ctrl+C` 触发 `SessionEnd`（单次不触发） |
| Qoder CLI / Copilot | `/exit` 与 headless `-p` 结束时触发；Copilot 跳过首次提问前关闭的会话 |
| OpenCode / DSH / pi | OpenCode 删除会话时提交；DSH `session/dispose`（3 秒，第二次 `Ctrl+C` 或关浏览器标签页跳过）；pi `session_shutdown`（3 秒，takeover 开启除外） |
| OpenClaw / Hermes / magpie | OpenClaw `session_end` 与 Hermes 回调经共享流程提交；magpie 等待服务端策略 |
| LangChain / Open WebUI / MCP | 无会话 hook（`DELETE /mcp` 只关协议会话）；LangChain 依赖调用方 `close()` |

<a id="_3-3-4-pending-queue-offline-compensation-comparison"></a>

### 离线重试

| 集成 | 写入失败处理 |
|---|---|
| 编码共享流程宿主 | `~/.openviking/pending` 磁盘队列，会话开始重放，保留 7 天 |
| OpenClaw / Hermes / magpie | 独立状态/队列/缓存目录；OpenClaw 未持久化入队时 `commitTurn` 抛错促宿主重试；Hermes 用 `$HERMES_HOME/openviking/`（保留 1 个迁移版本恢复旧标记）；magpie 后续请求补采 |
| 网关 / LangChain / 日志导入 | 网关下一轮结束补采；LangChain 内存重试提交，部分写入抛含计数的 `OpenVikingPartialWriteError`；日志导入核对 SQLite 游标与服务端消息数 |

共享队列规则：每次会话开始最多重放 50 条（Kimi Code 为 2 条），每条最多 3 次，失败即停以保序（新捕获先重放本会话队列）。投递为**至少一次**（确认丢失可能重复；`turn_id` 无服务端幂等保证）。网络错误、408、429、5xx 及非服务端 2xx（如登录跳转页）入队；其他 4xx 丢弃；凭据拒绝或入队失败留待下次捕获。

<a id="_3-3-5-subagent-session-comparison"></a>

### 子代理

| 集成 | 子代理处理（支持的集成可用 `skipSubagentSessions` 关闭捕获） |
|---|---|
| Claude Code / OpenCode / DSH | 独立会话：`cc-<id>__subagent-<agent_id>`（`SubagentStop` 提交）、`oc-<parent>__subagent-<child>`、DSH 子会话 |
| 其他编码宿主 / 日志导入 | 不捕获（GitHub Copilot 也不注入召回）；Claude Code 日志适配器跳过 sidechain/meta 记录 |
| OpenClaw / Hermes | OpenClaw 按会话 ID 隔离 flow 状态（`bypassSessionPatterns`，无发送者无 MCP 工具）；Hermes 定时任务/子代理/flush 可召回并调 MCP 工具（含写入），跳过自动捕获/提交/镜像 |

<a id="_3-4-compaction-takeover"></a><a id="_3-4-1-decision-matrix"></a>

## 宿主压缩

共享流程宿主（含 OpenClaw 与 Hermes）在压缩前先捕获并提交（具备事件时，见[宿主差异](#host-differences)），由宿主生成摘要，随后发出 `session_history` 提示并按需重注 profile。**OpenViking 网关**在对话达模型上下文窗口 90% 时由同模型生成摘要；**pi** 支持可选的归档接管。

<a id="_3-4-2-pi-takeover"></a>

### pi takeover

- **行为与触发**：不修改 pi 本地历史，改写每次 `context` 事件：边界前消息合为一条合成用户消息 `[OpenViking Session Context]`（归档概览截断至 3,000 token，时间戳置于首条保留消息前以维持 prompt 缓存稳定）。约 30,000 token 时触发，保留最近 3 个用户轮（`keep_recent_count`）。
- **概览与回退**：每 2 秒轮询归档概览最多 15 次，边界作为 `ov-takeover` 存入 pi branch。指纹不匹配、历史短于边界或概览为空时回退完整历史（边界不动并重置待提交计数）。生效时 `session_before_compact` 返回 OpenViking 摘要，缺少 `firstKeptEntryId` 时执行 pi 默认压缩。

<a id="_3-4-3-openclaw-contextengine"></a><a id="_3-4-4-pi-vs-openclaw-takeover"></a><a id="pi-takeover-与-openclaw"></a>

### OpenClaw 上下文引擎

与 pi 的可选归档接管不同，OpenClaw 将历史与压缩完全委托给宿主，context-engine 槽位仅用于可靠轮次投递：`assemble()` 原样透传、`compact()` 委托宿主、召回只在 `before_prompt_build` 运行（需对话访问授权）、`commitTurn` 未发送且未持久化入队即抛错以触发重试（独立 runner 可用 `afterTurn`）。迁移期接受 `contextManagementMode=openviking` 但按 native 模式运行并提示，历史对话请用 `openviking__session_history` 读取。

<a id="_3-6-degradation-and-fault-tolerance"></a><a id="_3-6-1-decision-matrix"></a><a id="_3-6-2-common-timeouts"></a><a id="共享超时与锁"></a>

## 服务端不可用时

召回失败自动放行以保障模型请求继续，但请求仍可能等待至截止时间。

| 集成 | 不可达行为 | 等待上限 |
|---|---|---|
| 共享流程宿主 / OpenClaw / Hermes | 不注入召回；可重试写入入队（OpenClaw 重试未确认 `commitTurn`） | 事件预算（Hermes < 8 秒 prefetch） |
| magpie / 网关 / ov CLI | 流量继续（magpie 工具发现失败需重载）/ 网关无记忆转发 / `ov` 退出 1（`ov health` 与表格 `ov status` 退出 0） | 网关 hook 预算 / 召回 2 秒 / 不适用 |

共享流程保障：召回前不做健康检查；不支持 context 检索的服务端会被缓存，后续直走回退；未配置插件（无 `ovcli.conf`、`ov.conf` 及环境 URL）不做任何操作。共享 HTTP 超时默认 15 秒（最低 1 秒，magpie 降至 100 ms），受事件截止时间约束。每会话锁为事件排序（拿不到锁时捕获报失败）。MCP 代理请求超时 15 秒（退出 `DELETE /mcp` 为 2 秒）；服务端 MCP 无状态（OpenClaw/Hermes 使用宿主托管 HTTP MCP）。

<a id="_3-1-integration-forms-installation-and-configuration"></a><a id="_3-1-1-decision-matrix"></a><a id="claude-code"></a><a id="codex"></a><a id="codex-与-traecode-cli-2-0"></a><a id="trae-cli-traecode-cli-2-0"></a><a id="cursor"></a><a id="trae-与-trae-cn"></a><a id="trae-trae-cn-ide-editions"></a><a id="zcode"></a><a id="kimi-code"></a><a id="kimicode"></a><a id="codebuddy-code"></a><a id="qoder-cli"></a><a id="github-copilot"></a><a id="antigravity"></a><a id="opencode"></a><a id="dsh-deepseek-harness"></a><a id="dsh"></a><a id="pi-pi-coding-agent-extension"></a><a id="pi"></a>

## 安装、会话与配置

| 集成 | 安装方式 | 会话 ID | 配置来源 |
|---|---|---|---|
| 编码共享流程宿主 | [统一安装器](#统一安装器)（Claude/Codex 另支持市场；OpenCode npm；DSH `dsh plugin add` / Desktop；TraeCode CLI `--harness trae-cli`） | `<前缀><id>`（前缀见下；子代理 `cc-...`、`oc-...`） | [共享配置](#配置与工作区文件)（`plugin.<宿主>`；DSH 其次 Cordis patch） |
| OpenClaw | ClawHub、npm 或离线包 + `openclaw openviking setup` | 会话 UUID 或会话 key 的 SHA-256 | `openclaw.json` + 环境变量 |
| Hermes 目录插件 | `hermes plugins install openviking --enable` + `hermes memory setup openviking` | Hermes 自身会话 ID | profile `.env`、关联 `ovcli.conf`、`config.yaml` |
| magpie / 网关 / ov CLI | Magpie 插件 / Base URL + API Key / npm、`uv`、cargo、Releases | `magpie-<scope>` / 按对话 / 无 | Magpie 配置 / Studio / `ovcli.conf` profile |

编码宿主会话前缀：`cc-` Claude Code、`cx-` Codex 与 TraeCode CLI、`cu-` Cursor、`tr-` TRAE、`trcn-` TRAE CN、`zc-` ZCode、`kc-` Kimi Code、`cb-` CodeBuddy Code、`qd-` Qoder CLI、`cp-` GitHub Copilot、`ag-` Antigravity、`oc-` OpenCode、`dsh-` DSH、`pi-` pi。

<a id="_3-1-2-unified-installer"></a>

### 统一安装器

`examples/memory-plugin-shared/install.sh`（macOS/Linux）与 `install.ps1`（Windows）安装全部 15 个编码宿主及可选 `ov` CLI（OpenClaw、Hermes、magpie 保留各自渠道）：

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash
# 带选项：
curl -fsSL https://openviking.ai/install | bash -s -- --yes --harness claude,codex --url <server-url> --api-key <api-key>
```

```powershell [Windows PowerShell (Beta)]
irm https://openviking.ai/install.ps1 | iex
# 带选项：
& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --yes --harness claude,codex --url <server-url> --api-key <api-key>
```

:::

- **通用行为**：未传 `--harness` 时弹出多选菜单（管道执行读 `/dev/tty`），在仓库内优先用本地 checkout，为 hook/MCP 条目标记 `OPENVIKING_INTEGRATION_ID`，修改文件先备份 `.bak`（Unix `0600` 原子替换），并写入 `~/.openviking/ovcli.conf`（已有 API Key 打码展示）。`--uninstall` 支持卸载 Cursor、TRAE、TRAE CN、ZCode、Kimi Code、CodeBuddy Code、Qoder CLI、Copilot 和 Antigravity；其余通过宿主插件管理卸载。
- **Node.js 与 Windows（Beta）**：macOS/Linux 需 Node.js 18+，Windows 需 22+。Windows 使用系统自带 PowerShell，无需 WSL、Git for Windows 或管理员权限（`~` 指 `%USERPROFILE%`，PowerShell 命令请用 `$HOME`；沿用用户目录权限）。缺少 Node 时可为用户安装 LTS 至 `%LOCALAPPDATA%\OpenViking\node`（`--yes` 或非交互下需加 `--install-node`，装完重开终端/编辑器）。直接 `irm ... | iex` 可通过环境变量传参：`OPENVIKING_YES=1`、`OPENVIKING_HARNESS`、`OPENVIKING_URL`、`OPENVIKING_API_KEY`、`OPENVIKING_LANG`、`OPENVIKING_INSTALL_NODE=1`。文件被占用时先退出对应 Agent；Windows on Arm 跳过 `ov` CLI。

<a id="_3-1-3-credential-systems"></a>

### 凭据来源

| 使用方 | 服务端 URL | API Key | 身份 | 认证头 |
|---|---|---|---|---|
| 编码宿主、Agent Plugins | `OPENVIKING_URL`，其次 `OPENVIKING_BASE_URL` | `OPENVIKING_BEARER_TOKEN`，其次 `OPENVIKING_API_KEY` | `OPENVIKING_ACCOUNT`、`OPENVIKING_USER`、`OPENVIKING_PEER_ID` | 共享 Bearer 请求头 |
| OpenClaw | `openclaw.json`、`OPENVIKING_BASE_URL`、`OPENVIKING_URL` | 配置 key、`OPENVIKING_API_KEY` 或 SecretRef | 配置账号/用户；事件或请求者 peer | 共享请求头构造器 |
| Hermes | `OPENVIKING_ENDPOINT` 或关联配置 | `OPENVIKING_API_KEY` 或关联配置（MCP 引用 `.env`） | 受信账号/用户；MCP 用 agent，召回用发送者 | 向导 HTTP MCP 请求头 |
| magpie / ov CLI | 插件配置 / `ovcli.conf` | API Key 或 LDAP/OIDC authorization（优先）/ `ovcli.conf` | 配置 + 额外头 / `--account`、`--user`、`--actor-peer-id` | authorization 优先 / `X-API-Key`、Basic 或 Bearer（含 2+ 点号走 Bearer） |

编码宿主遵循：`OPENVIKING_CREDENTIAL_SOURCE`（默认 `auto`，可选 `env`/`cli`）控制来源——`auto` 下任意环境凭据变量覆盖 `ovcli.conf`；`env` 不读文件且 URL 默认 `http://127.0.0.1:1933`。hook 与 MCP 代理共用解析函数且不读工作目录。`X-OpenViking-Account` 和 `X-OpenViking-User` 仅在 trusted 模式发送。完整顺序见[客户端配置字段](../configuration/02-client.md#连接与鉴权)和[插件开发指南](./18-plugin-development.md#_4-2-凭据不是普通-workspace-配置)。

<a id="_3-1-4-configuration-layers"></a>

### 配置与工作区文件

编码宿主按优先级（从高到低）读取行为配置：`OPENVIKING_*` 环境变量 > 每机工作区注册表 > `.openviking/config.local.json` 与 `.openviking/config.json` > `ovcli.conf` `plugin.<harness>` > `ovcli.conf` `plugin` > `ov.conf` 旧 harness 段。工作区文件不能设置凭据（见[插件配置](../configuration/02-client.md#插件配置)）。OpenClaw（`openclaw.json`）、Hermes（profile 配置，无工作区目录）和 magpie 维护各自配置与状态/队列/缓存目录。

- **高频环境变量覆盖**：`OPENVIKING_AUTO_RECALL`（`autoRecall`，默认 `true`）、`OPENVIKING_AUTO_CAPTURE`（`autoCapture`，默认 `true`，别名 `syncTurns`）、`OPENVIKING_DEBUG_LOG`（`debugLogPath`，覆盖宿主默认调试日志路径）。
- **工作区 peer 与对话对象 peer**：编码宿主及拿到客户端目录的 magpie 从规范化 git `origin` URL 推导工作区 peer（显式配置优先，目录缺失不推导；见[工作区 peer](../configuration/02-client.md#工作区-peer)）。OpenClaw（默认 `sender` 含主人，助手/工具不带，跨渠道发送者 ID 分离；`assistant` 仅用于召回和捕获）与 Hermes（平台用户 `<平台>.<发送者>`，助手用配置 agent peer，CLI 不带；`recall_scope: peer` 限定 actor，`shared`/未设跨 peer）从对话身份推导，绝不读工作目录。peer 仅用于同一已认证用户内分区上下文，不承担授权边界。
- **宿主特有配置**：`OPENVIKING_WRITE_PATH_ASYNC` 适用于[宿主事件参考](#host-events)中“写入可脱离进程”为“是”的宿主；`OPENVIKING_RECALL_COMPRESS=client` 仅用于 Claude Code 与 Codex；`OPENVIKING_SEAL_SECRETS`（`sealSecrets`）用于 [Claude Code](./02-claude-code.md#seal-secrets) 与 [pi](./11-pi.md#seal-secrets)。

<a id="_3-7-additional-ux-comparison"></a><a id="其他宿主功能"></a><a id="_4-harness-profile-cards"></a><a id="各集成说明"></a>

## 宿主功能与集成说明

编码 hook 宿主由 `examples/agent-hook-plugin/` 发布，随包附带 5 个 skill（`openviking-memory`、`openviking-skills`、`ov-experience-memory`、`openviking-rule-search`、`ov-memory-doctor`）、`ov-memory-doctor` 体检及宿主支持的 `viking://` 防护（拦截文件工具的 `viking://` 路径，shell 命令附加提示；范围见[宿主差异](#host-differences)）。常见额外能力：**Claude Code / Codex** 提供配置向导和本地压缩器（Claude Code 另有状态栏、`/openviking-memory:ov`、[封存密钥](./02-claude-code.md#seal-secrets)）；**Cursor** 附常驻 rule；**Antigravity** 支持 `/<name>` 调用 skill；**OpenCode / DSH / pi** 关闭插件 MCP 时不提供随包 skill（pi 另有状态栏、`/viking`、`/viking commit`、[封存密钥](./11-pi.md#seal-secrets)）。

- <a id="openclaw"></a>**OpenClaw**（2026.8.1+）：setup 写入召回所需的对话访问授权；会话 ID 升级保持稳定；附更新后的 MCP skill、setup/status 命令与 `debug` 日志（已退役的工具控制、托管上下文、保留策略、trace/query-config 及本地上传见[升级说明](./03-openclaw.md#升级说明)）。
- <a id="hermes-nous-research"></a><a id="hermes"></a>**Hermes**（[`examples/hermes-plugin`](https://github.com/volcengine/OpenViking/tree/main/examples/hermes-plugin)，Python + Node.js）：升级 3.0 后重跑 `hermes memory setup openviking`（含 Quick Local）以创建 `mcp_servers.openviking`；Quick Local 启动后可能需 `/reload-mcp`，端口变化需重跑向导；保留原生上下文镜像与 `hermes memory status`。旧版内置 provider 会优先加载直至迁移（[迁移说明](./05-hermes.md#upgrade-notes)）。
- <a id="magpie"></a>**magpie**（[`examples/magpie-memory-plugin`](https://github.com/volcengine/OpenViking/tree/main/examples/magpie-memory-plugin)）：加载时通过服务端 MCP 发现工具（默认开启；`status`/`ls` 改为 `health`/`list`），原位重放上下文，接管已有捕获游标并移除旧快照，遇到原生插件上下文块或 `nativeAgents` 时停止召回与捕获（仅 MCP 工具不触发；无法获取 `X-OpenViking-Plugin` 头）。与原生插件并用时在 **Magpie Library** 中按 agent 关闭重复工具（[并用说明](../guides/15-gateway.md#when-both-are-in-use)）。
- <a id="ov-cli"></a><a id="_5-ov-cli-command-reference"></a><a id="_5-1-command-tree"></a><a id="_5-2-global-options-and-unique-mechanisms"></a><a id="_5-3-capabilities-only-the-cli-has"></a>**ov CLI**（[安装与使用 CLI](../getting-started/05-cli-setup.md)、[CLI 输出格式](../api/01-overview.md#cli-输出格式)）：Rust REST 客户端，独有多 `ovcli.conf` profile、`ov admin`、`--sudo`、`ov privacy`、快照/备份恢复/导入导出、`ov reindex`、`ov system crypto init-key`、`ov tui` 及自动提交策略参数。脚本注意事项：`ov rm` 不确认即删（`-r` 递归）；服务端不健康时 `ov health` 与表格 `ov status` 仍退出 `0`；默认开启 `echo_command` 会在检索/浏览命令前输出 `cmd: …`（含 `-o json`）；compact JSON 多为 `{"ok": true, "result": …}`，而 `ov config` 为 `{"status": "ok", "result": …}`；未配置显示语言在非交互 shell 退出 `2`；`ov doctor` 仅存在于 Python 包（`uv tool install openviking`）。

<a id="_6-custom-agent-integration-guide"></a><a id="_6-1-integration-path-×-capabilities-you-get"></a><a id="_6-2-path-1-direct-mcp-connection-recommended-starting-point"></a><a id="_6-3-path-2-programmatic-integration"></a><a id="_6-4-path-3-reuse-a-reference-implementation-for-automatic-hooks"></a><a id="_2-2-the-memory-plugin-shared-layer"></a>

## 自建集成

| 方式 | 工作量 | 工具 | 自动召回与捕获 | 提交 |
|---|---|---|---|---|
| [OpenViking 网关](../guides/15-gateway.md) | 几分钟 | 服务端 MCP（网关执行） | 网关完成 | 网关完成 |
| [通过 MCP 连接](#通过-mcp-连接) / [Agent Plugins](./15-agent-plugins.md) | 几分钟 | 服务端 MCP（Agent Plugins 另带 skill） | 无 | 仅 `remember` |
| [HTTP API、SDK 或 LangChain](#调用-http-api-或-sdk) | 几小时 | 调用方决定 | 自建或 LangChain 中间件 | 调用方决定 |
| [新增共享流程宿主](#复用共享插件代码) | 几天 | 经代理使用服务端 MCP | 完整[基线](#shared-baseline) | 取决于接入的事件 |

### 通过 MCP 连接

支持 Streamable HTTP 的客户端直连 `/mcp`（其他格式见 [MCP 客户端](./06-mcp-clients.md)；仅支持 stdio 可用 [Agent Plugins 代理](./15-agent-plugins.md)）。使用用户或管理员 API Key（`X-OpenViking-Account`/`X-OpenViking-User` 仅在 trusted 模式生效），需要工作区 peer 时加 `X-OpenViking-Actor-Peer`（见[认证](../guides/04-authentication.md)）：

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

- <a id="调用-http-api-或-sdk"></a>**HTTP API / SDK**：召回调 `POST /api/v1/search/search`（`mode: "context"`、`session_id`、`dedup_turns`、可选 `rewrite`），写入调 `POST /api/v1/sessions/{id}/messages/batch`（<= 100 条），提交调 `POST /api/v1/sessions/{id}/commit`，读取调 `GET /api/v1/content/read`（[会话](../api/05-sessions.md)、[检索](../api/06-retrieval.md)）。**LangChain / LangGraph**（`pip install langchain-openviking`）提供 `OpenVikingContextMiddleware`（`<openviking_context>`、`CommitPolicy` 默认 `never`、只读重试一次、`OpenVikingPartialWriteError`；[指南](./07-langchain-langgraph.md)）；**Open WebUI** 通过 `python -m openviking_openwebui` 启动独立 OpenAPI 工具服务端。
- <a id="复用共享插件代码"></a>**复用共享插件代码**：复用 `examples/agent-hook-plugin/`（`lib/` + `lib/flow/`；新增 `hosts/<host>/host.mjs` 或进程内调 `runStage`）继承完整基线，或基于 `agent-plugins/`（`plugin.json`、`skills/`、`mcp.json`、`plugin.test.mjs`）构建纯工具包（见[插件开发指南](./18-plugin-development.md)）。遵守三条规则：（1）context 模式召回带 `session_id` 与 `dedup_turns`；（2）适配器超时不要截断共享截止时间；（3）关闭时提交或配置带空闲超时的[服务端自动提交策略](#服务端会话与提交机制)，并在真实宿主验证。

<a id="other-integrations-at-a-glance"></a><a id="不运行共享流程的集成"></a><a id="_7-appendix-non-coding-integrations-at-a-glance"></a>

## 其他集成

| 集成 | 形态 | 工具 | 召回 / 会话与提交 | 失败处理 |
|---|---|---|---|---|
| [OpenViking 网关](../guides/15-gateway.md) | 请求链路代理 | 服务端 MCP（`openviking_<tool>`） | 每条新消息 + soul/profile；100k token 或空闲 30 分钟提交；90% 窗口摘要 | 无记忆转发（召回上限 2 秒）；下轮补采 |
| [Open WebUI](./08-community-plugins.md#open-webui-tool-server) | 独立 OpenAPI 工具服务端 | 8 个（`ov_search`、`ov_rule_search`、`ov_recall_memories`、`ov_add_memory`、`ov_list_memories`、`ov_read_resource`、`ov_add_resource`、`ov_session_status`）；无删除 | 无召回 / 无会话 | 不重试；`/health` 只回显配置，不连服务端 |
| [LangChain / LangGraph](./07-langchain-langgraph.md) | Python SDK 适配层 | `create_openviking_tools()` 12 个（默认无 `viking_forget`） | 模型调用前中间件召回；调用方会话/thread ID；`CommitPolicy` 默认 `never` | 读取重试一次；部分写入抛 `OpenVikingPartialWriteError` |
| [Agent Plugins](./15-agent-plugins.md) | stdio-to-HTTP 可移植包 | 服务端 MCP + skill；无 hook | 无召回；仅 `remember` | 代理在 401/403（刷新凭据）和 400/404（新会话）各重试一次 |
| [MCP 客户端](./06-mcp-clients.md) | 直连 `/mcp` | 服务端 MCP | 无召回；仅 `remember` | 由客户端管理 |
| [日志导入](./09-log-ingestion.md) | `openviking-server ingest`（默认关闭，需开 `ingest.enabled` 与适配器） | 无（仅导入） | `{prefix}__{harness}__{id}`；6,000 token 或空闲 5 秒提交（`keep_recent_count` 0） | SQLite 游标、单实例锁、崩溃核对消息数；适配器含 Claude Code、Codex、Hermes、OpenCode、OpenClaw、Cursor |
| [OpenViking Helper](./14-openviking-helper.md) | 闭源桌面应用 | 本页不涉及 | 本页不涉及 | 本页不涉及 |

<a id="host-events"></a><a id="宿主事件"></a>

## 宿主事件参考

本表由各宿主模块生成（`node examples/memory-plugin-shared/host-table.mjs --lang zh`）。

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

- **工具调用**为实际运行 `viking://` 防护的事件。**写入可脱离进程**指轮次结束、压缩和会话结束写入可先答复宿主再由分离进程完成（`writePathAsync` 默认开启；Claude Code/Codex `PreCompact` 在 hook 内运行，Codex `SessionEnd` 始终分离运行；“进程内”指在 Agent 进程内执行）。

## 源码依据

- **服务端**：MCP 工具（`openviking/server/mcp_endpoint.py`，`@mcp.tool`）、写入与删除检查（`openviking/storage/content_write.py`、`openviking/storage/viking_fs/_access.py`）、自动提交（`openviking_cli/utils/config/memory_config.py`、`openviking/session/auto_commit_policy.py`）、网关（`openviking_gateway/`）。
- **共享流程与宿主**：配置（`examples/agent-hook-plugin/lib/config-schema.mjs`）、流程（`examples/agent-hook-plugin/lib/flow/`、`host.d.mts`）、表格生成器（`examples/memory-plugin-shared/host-table.mjs`）、hook 宿主（`examples/agent-hook-plugin/hosts/<host>/host.mjs`）、进程内宿主（`examples/{opencode-plugin,dsh-memory-plugin,pi-coding-agent-extension}/host.mjs`、`examples/pi-coding-agent-extension/lib/takeover-core.mjs`）。
- **渠道插件**：OpenClaw（`examples/openclaw-plugin/{context-engine.ts,mcp-connection.ts}`）、Hermes（`examples/hermes-plugin/{__init__.py,_flow.py,node/}`）、magpie（`examples/magpie-memory-plugin/{host.mjs,decode.mjs}`）。

<a id="参见"></a>

## 相关文档

- [选择 Agent 接入方式](./01-overview.md) · [OpenViking 网关](../guides/15-gateway.md) · [调整召回延迟](./19-recall-tuning.md) · [开发与维护 Agent 插件](./18-plugin-development.md)
- [MCP 客户端](./06-mcp-clients.md) · [MCP 工具与协议](../guides/06-mcp-integration.md) · [客户端配置字段](../configuration/02-client.md)
- [检索 API](../api/06-retrieval.md) · [会话 API](../api/05-sessions.md) · [认证](../guides/04-authentication.md)
