---
description: OpenViking Agent 插件的共享能力基线、Agent Plugins 1.0 可移植包规范，以及 Hook + MCP 插件开发与维护标准。
---

# 插件架构与开发规范

本页汇总 OpenViking Agent 集成的共享能力基线、可移植的 [Agent Plugins 1.0](#agent-plugins) 插件包，以及新增和维护 Hook + MCP 插件的工程规范。下文中涉及插件契约时，将接入 OpenViking 插件的编程 Agent 统称为**宿主（Agent 客户端）**。

## 共享能力基线 {#capability-baseline}

所有共享流程的编程 Agent（Claude Code、Codex、Cursor、TRAE、OpenCode、DSH、CodeBuddy Code、Qoder CLI、GitHub Copilot、ZCode、Kimi Code、Antigravity 与 pi）均运行 `examples/agent-hook-plugin/lib/flow/` 中的同一套流水线：

| 生命周期阶段 | 共享行为 | 默认值 |
|---|---|---|
| 会话开始 | 注入 `<openviking-context>`（用户画像、`preferences/` 与 `entities/` 索引、`<available-skills>` 目录）并重放离线队列 | 开启（`profileTokenBudget` 10,000；`skillCatalogTokenBudget` 1,200） |
| 每次提问 | 触发 context 模式召回并随提问注入（捕获前剥离，防止回流） | 开启；`dedup_turns=5`（服务端默认 `0`） |
| 每轮结束 | 按游标增量批量捕获新轮次（每批 ≤ 100 条消息） | 开启 |
| 会话进行中 | 首次写入后注册一次服务端自动提交策略（需服务端 ≥ 0.4.14） | 待提交 100,000 tokens 或空闲 1,800 秒（空闲提交需服务端开启 `memory.session_auto_commit.enabled=true`） |
| 压缩前 | 捕获并提交；压缩或恢复后注入 `session_history` 提示 | 开启（`autoCommitOnCompact`） |
| 会话结束 | 捕获并提交 | 开启（宿主支持会话结束事件时） |
| 写入失败 | 将可重试失败（`408`/`429`/`5xx`/网络异常）写入 `~/.openviking/pending`，下次会话启动重放 | 保留 7 天（每次启动最多 50 条，Kimi Code 为 2 条；单条最多重试 3 次） |
| 文件/Shell 访问 `viking://` | 拦截本地文件工具并引导改用 OpenViking 工具；Shell 命令附带提示放行 | 开启 |
| 工具与诊断 | 透传服务端 `tools/list` 全部 MCP 工具 + 5 个内置 skill + `ov-memory-doctor` | 共享 `ovcli.conf` |

### 宿主差异 {#host-differences}

空白表示与基线相同。本表由各宿主模块及其 hook 清单生成（`node examples/memory-plugin-shared/host-table.mjs --deltas --lang zh`）：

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

表格补充说明：Codex 的 `SessionEnd` 需 ≥ 0.145；Cursor 的 `sessionEnd` 仅在关闭窗口且停止执行 Hook 后触发；CodeBuddy 的 headless `-p` 不触发 `SessionEnd`；Copilot `--acp` 每次提问后都触发 `sessionEnd`；仅 Claude Code、OpenCode 和 DSH 捕获子 Agent（可用 `skipSubagentSessions` 关闭）。无会话结束提交的宿主由服务端空闲提交（`memory.session_auto_commit.enabled=true`）兜底。

### 非共享流程集成一览

| 集成 | 工具 | 召回与会话初始上下文 | 提交与客户端压缩 |
|---|---|---|---|
| [OpenClaw](./frameworks.md#openclaw) | 16 个原生工具（默认启用 15 个，含 `ov_rule_search`） | 每轮召回（`before_prompt_build` 或 system prompt）；每轮放入 profile | 达到 `tokenBudget * 0.5`（默认 64k）、`/new`、`/reset`；插件接管压缩（`compact()` 最长等待 5 分钟）；无离线队列 |
| [Hermes](./frameworks.md#hermes) | 外部插件 7 个 `viking_*` 工具（旧内置版 6 个） | 每次模型调用前（4 秒预算）；加载 profile 与记忆索引 | 会话边界提交；外部插件另在 20,000 待提交 tokens 时提交 |
| [OpenViking 网关](../gateway/overview.md) | 服务端 MCP 工具（`openviking_<tool>`） | 每条新消息（2 秒预算）；会话开始注入 soul 与 profile | 100k tokens 或空闲 30 分钟；上下文达 90% 时由网关摘要压缩 |
| [LangChain / LangGraph](./frameworks.md#langchain-langgraph) | 12 个 `viking_*` 工具（`viking_forget` 需显式开启） | `OpenVikingContextMiddleware` 在模型调用前注入 | 由 `CommitPolicy` 控制（默认 `never`）；部分写入抛 `OpenVikingPartialWriteError` |
| [MCP 客户端](./mcp.md) / [Agent Plugins](#agent-plugins) | 服务端 MCP 工具 | 仅模型主动调用 | 仅 `remember` 一次性会话 |
| [ov CLI](../../reference/cli/ov.md) | 显式子命令 | 无 | `ov session commit` / `ov add-memory` |

### 核心行为契约

- **召回降级与摘要压缩**：共享流程依次尝试 `POST /api/v1/search/search`（`mode="context"`、`purpose="coding"`，默认 1,600 tokens 预算）、`/api/v1/search/recall`，最后回退到 `viking://~/memories` 与 `viking://~/skills` 上的 `find`。`recallCompress`（`OPENVIKING_RECALL_COMPRESS`，默认 `off`）支持 `off`、`server`（`rewrite: true`）、`client`（Claude Code、Codex、DSH 本地压缩）或 `auto`。服务端返回 `no_relevant` 时本轮不注入。详见[检索与召回调优](../features/retrieval.md)。
- **超时与锁**：共享 HTTP 超时 15 秒（开启查询扩展至少 15 秒，开启摘要改写至少 45 秒）。同一事件内所有请求共享 `budgets` 总截止时间（Claude Code 20 秒、Codex 125 秒、pi 25 秒、其余 Hook 宿主 17 秒）。单会话文件锁等待 5 秒（超过 60 秒视为过期锁）。`sessionStartMaxBytes` 限制会话初始上下文大小（Claude Code/Codex 为 9,500 字节，ZCode 为 20,000 字节）。所有 Hook 异常时均采用失败放行（fail-open）策略，不阻塞主对话。
- **读写、删除与规则边界**：`write`/`edit` 仅限 `viking://resources`、`viking://user`、`viking://agent` 下的文本扩展名（`.md`、`.txt`、`.json`、`.yaml`、`.yml`、`.toml`、`.py`、`.js`、`.ts`），禁止直写用户只读子树（`skills/`、`peers/`、`privacy/`、`sessions/`）。技能统一用 `add_skill` 与 `DELETE /api/v1/skills/{name}` 维护。服务端保护根命名空间，客户端各自约束删除范围；`rule_search` 为只读按需查询（见 [MCP 集成](./mcp.md#available-mcp-tools)）。

## Agent Plugins 1.0 插件包 {#agent-plugins}

[Agent Plugins 1.0](https://agent-plugins.org/specification) 是跨厂商的标准插件打包格式（`plugin.json` + `skills/` + `mcp.json`），仓库位于 [`agent-plugins/`](https://github.com/volcengine/OpenViking/tree/main/agent-plugins)，零 npm 依赖（需 Node.js 18+）：

```text
agent-plugins/
├── plugin.json                              # Agent Plugins 1.0 清单（name: openviking）
├── mcp.json                                 # stdio MCP 服务："openviking"
├── servers/mcp-proxy.mjs                    # stdio -> streamable-HTTP 代理（转至 /mcp）
├── servers/shared/                          # 由 examples/agent-hook-plugin/lib 生成
├── skills/{openviking-memory,ov-experience-memory,ov-memory-troubleshoot,openviking-skills}/SKILL.md
└── plugin.test.mjs                          # node --test 规范一致性测试
```

- **为何采用 stdio 代理**：`mcp.json` 中静态 `streamable-http` 条目无法携带每台机器不同的 URL 或凭据。`mcp-proxy.mjs` 在运行时动态解析凭据（修改 `ovcli.conf` 无需重启）并将 JSON-RPC 转发到 `/mcp`。
- **凭据解析优先级**（从高到低，可通过 `OPENVIKING_CREDENTIAL_SOURCE=auto|cli|env` 锁定来源）：
  1. 环境变量：`OPENVIKING_URL`（`OPENVIKING_BASE_URL`）、`OPENVIKING_MCP_URL`、`OPENVIKING_API_KEY`（`OPENVIKING_BEARER_TOKEN`）、`OPENVIKING_ACCOUNT`、`OPENVIKING_USER`、`OPENVIKING_PEER_ID`、`OPENVIKING_AUTH_MODE`。
  2. `~/.openviking/ovcli.conf`（`OPENVIKING_CLI_CONFIG_FILE`），再读取其中的 `plugin.agent_plugins` 与 `plugin` 段。
  3. `~/.openviking/ov.conf`（`OPENVIKING_CONFIG_FILE`）的 `agent_plugins` 段，再回退到 `server` 段。
  4. 默认 `http://127.0.0.1:1933`（本地无鉴权）。访问 `/mcp` 必须使用 User/Admin Key（Root Key 返回 403）。
- **定位与边界**：仅包含技能与 MCP 工具，不含生命周期 Hook；由内置 `openviking-memory` skill 指导模型通过 `search(mode="context")` 召回并用 `remember` 保存。若宿主支持 Hook，请优先使用专用插件。调试设置 `OPENVIKING_DEBUG=1`（日志位于 `~/.openviking/logs/agent-plugins.log`），一致性验证运行 `node --test agent-plugins/plugin.test.mjs`。

## Hook + MCP 插件架构与宿主契约 {#host-contract}

### 使用 AI 编程助手开发插件

使用 AI 编程助手新增、修复或重构插件时，务必先让它通读本页并核验宿主契约：

```text
修改任何 OpenViking Agent 插件前，请先阅读并遵循
docs/zh/guides/agents/plugin-development.md
（英文版：docs/en/guides/agents/plugin-development.md）。

先查看 examples/agent-hook-plugin/lib/flow/host.d.mts（宿主契约）、
lib/flow/index.mjs 以及 examples/agent-hook-plugin/hosts/ 下的两个现有宿主，
核实目标宿主的事件、载荷、输出 schema、超时限制与安装契约。

宿主模块只描述事实、不做业务决策：禁止发网络请求、操作队列或写状态文件；
不要直接编辑生成的 shared/ 副本。按需覆盖配置、Hook/MCP 身份一致、
fixtures、安装脚本、版本号与中英文文档。

完成前对照合入前检查清单，逐项汇报改动、验证结果与遗留限制。

任务：<描述插件新增、修复或维护需求>
```

### 设计原则与形态选型

1. **同一行为只保留一个权威实现**：各阶段决策全部在 `lib/flow/` 完成，宿主只提供事实。
2. **在执行路径中复用**：配置与凭据通过共享加载器解析，禁止复制默认值表。
3. **清单尽量自动生成**：配置键派生自 `config-schema.mjs`，同步文件由模块导入依赖自动推导（`sync.mjs`），宿主表派生自 `host-table.mjs`。
4. **差异表达为数据**：缺失事件、严格输出校验或极短的退出超时预算通过 `events`、`facts`、`budgets`、`emit` 声明，共享代码禁止按宿主 ID 分支。
5. **分发形态决定生成时机**：仓库直装插件提交生成的 `shared/` 副本；发包类插件在打包阶段生成。
6. **控制维护范围**：只有当前契约无法表达的已核实宿主事实，才允许扩展 `host.d.mts`。

| 宿主条件 | 推荐形态 | 参考实现 |
|---|---|---|
| Hook 通过配置文件执行命令 | `examples/agent-hook-plugin/hosts/<id>/` 子目录 | [`examples/agent-hook-plugin`](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin) |
| 宿主提供进程内 SDK 回调 | 独立扩展包，内置 `host.mjs` 调用 `runStage()` | OpenCode、DSH、pi |
| 仅支持原生工具、无 MCP 客户端 | 使用官方 MCP 客户端将 `tools/list` 注册为 `openviking_*` | [`examples/pi-coding-agent-extension`](https://github.com/volcengine/OpenViking/tree/main/examples/pi-coding-agent-extension) |
| 仅支持 MCP、无可用 Hook | 可移植插件包并明示边界 | [`agent-plugins/`](https://github.com/volcengine/OpenViking/tree/main/agent-plugins) |

### 代码布局与宿主契约（`host.d.mts`）

```text
examples/agent-hook-plugin/
├── .claude-plugin/plugin.json   # Claude Code 清单及默认 hooks/commands/statusline
├── .codex-plugin/plugin.json    # Codex 清单 -> hosts/codex/{hooks.json,.mcp.json}
├── lib/                         # 共享配置、凭据、HTTP、召回、队列与 MCP 核心
├── lib/flow/                    # host.d.mts、index.mjs（runStage）与各阶段模块
├── scripts/{hook.mjs,uri-guard.mjs}  # 唯一 Hook 入口与 URI 防护入口
├── servers/mcp-proxy.mjs        # 唯一 stdio-to-HTTP MCP 代理
├── skills/                      # Hook 宿主共享技能副本
└── hosts/{index.mjs,<host>/}    # host.mjs、decode.mjs、注册文件与 fixtures/
examples/memory-plugin-shared/   # install.sh、sync.mjs、host-table.mjs、发布脚本与测试
```

`hook.mjs <event> <host>` 通过 `hosts/index.mjs` 加载宿主模块、解析配置、调用 `runStage(host, event, payload, { detached, cfg, outcome })` 并打印 `host.emit(...)`。进程内插件（OpenCode、DSH、pi）直接从生成的 `shared/` 调用 `runStage`。

[`lib/flow/host.d.mts`](https://github.com/volcengine/OpenViking/blob/main/examples/agent-hook-plugin/lib/flow/host.d.mts) 核心字段：

| 字段 | 职责 |
|---|---|
| `id`、`sessionPrefix` | 客户端 ID 与会话前缀（数据兼容契约；变更前缀须配合 `legacyCursor`） |
| `events` | 将宿主事件映射到阶段：`start`、`prompt`、`turnEnd`、`compactSoon`、`end`、`compacted`、`toolCall`、`toolResult` |
| `budgets`、`canDetach`、`syncEvents`、`detachEvents` | 单事件总预算（毫秒）以及同步执行或分离进程写入规则 |
| `facts`、`config`、`toolHints` | 声明式事实（`profileAt`、`compactionDropsProfile`、`resumeDropsStart`、`historySession`、`transcript`、`replayLimit`）、日志文件名与 URI 防护提示 |
| `read(event, payload, io)`、`locate(ref)`、`decode(input)` | 纯函数载荷与 transcript 解析器（仅通过 `io.text` 读文件，零网络/队列/状态 I/O） |
| `emit(event, output, payload)` | 按宿主格式封装 `{ context }`、`{ deny }`、`{ notice }`、`{ input }` 或空输出 |
| `tool`、`mcpSession`、`compress`、`observe` | 工具载荷结构、`_meta` 会话提取、可选本地压缩器与仅限 UI 的副作用（如状态行） |

### 宿主事件参考 {#host-events}

本表由各宿主模块生成（`node examples/memory-plugin-shared/host-table.mjs --lang zh`）：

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

## 配置、凭据与 MCP 一致性

- **单一配置声明（`config-schema.mjs`）**：所有行为开关集中声明类型、默认值、范围、环境变量及 `sendOnlyWhenConfigured` 语义，并在 `HARNESS_KEYS` 注册宿主 ID。通过 `buildPluginConfig()` / `loadAgentHookConfig()` 按以下 8 层优先级解析（从高到低）：(1) `OPENVIKING_*` 环境变量、(2) 本机工作区注册表、(3) `.openviking/config.local.json`、(4) `.openviking/config.json`、(5) `ovcli.conf` `plugin.<harness>`、(6) `ovcli.conf` `plugin`、(7) 旧版 `ov.conf` 宿主段、(8) schema 默认值。

```json
{
  "plugin": {
    "autoRecall": true,
    "codex": {
      "autoCapture": false
    }
  }
}
```

- **凭据与 MCP 对齐**：统一经 `credentials.mjs` 的 `resolveConnection()` 解析连接、经 `buildOvHeaders()` 构造请求头（仅发送 `Authorization: Bearer`；仅在 `sendIdentityHeaders` 为真时发租户头）。所有 MCP 代理须导出 `readProxyConfig(env)`、经 `toMcpProxyConfig()` 转换、放行 `MCP_PROXY_ENV_VARS`（或用 `forwardConnectionEnv()` 透传），并在 `mcp-hook-parity.test.mjs` 登记。工作区文件禁止写入 URL 与密钥（由 `workspace-config.mjs` 强制拦截），安装器禁止把明文密钥写入 `.mcp.json`。常驻代理通过 `resolveMcpActorPeerId()` 解析 peer。
- **URI 防护、技能与诊断**：复用 `scripts/uri-guard.mjs`（`isSkillUri()` 将技能写入引导至 `add_skill`）。共享技能仅修改 `examples/skills/`，再经 `sync.mjs` 的 `SKILL_TARGETS` 分发。宿主 doctor 基于 `doctor-core.mjs` 的 `runDoctor(hostSpec)` 实现，默认禁止打印 API Key 或完整对话记录。

## 新增宿主、测试与发布

### 标准流程

1. **固化宿主契约**：在 `hosts/<id>/DESIGN.md` 记录实测版本、安装目录、事件可用性、输入输出格式、超时上限、transcript 格式、MCP 与恢复语义；绝不注册宿主不发出的事件。
2. **实现与测试夹具**：编写 `hosts/<id>/host.mjs`、`decode.mjs`、Hook/MCP 注册文件以及来自真实载荷的 `fixtures/`（`read`、`decode`、`emit`、`tool`、`mcp` JSON 用例）。
3. **注册与同步**：接入 `hosts/index.mjs`、`install.sh`（幂等合并、`.bak` 备份、原子 `0600` 写入、精准卸载）、`sync.mjs`、`host-table.mjs`、版本检查脚本与中英文文档（[编程 Agent 集成](./coding-agents.md)与上方宿主表）。执行：

```bash
# 同步生成的 shared/ 与 skills（仓库直装插件 committed: true；发包插件在打包时生成）
node examples/memory-plugin-shared/sync.mjs

# 运行共享流程测试与单宿主 fixtures 测试
node --test examples/memory-plugin-shared/flow.test.mjs
OV_TEST_HOST=zcode node --test examples/memory-plugin-shared/hosts.test.mjs

# 事件或事实变更后重新生成宿主表
node examples/memory-plugin-shared/host-table.mjs --lang zh
node examples/memory-plugin-shared/host-table.mjs --deltas --lang zh

# 串行运行安装器与市场包测试
node --test --test-concurrency=1 \
  examples/memory-plugin-shared/install-agent-hooks.test.mjs \
  examples/memory-plugin-shared/release-marketplace.test.mjs

# 合并前相对基线分支检查版本号递增
bash .github/scripts/check-plugin-version-bumps.sh origin/main
```

### 合入前检查清单

- [ ] 宿主版本、输入输出 schema、超时、transcript 格式与退出语义均有实测依据，未支持能力明确写出。
- [ ] 宿主模块无网络、队列和状态文件 I/O，`read` 与 `decode` 均为纯函数。
- [ ] `events` 中每个事件均注册到 `scripts/hook.mjs <event> <host>`，无无效处理器。
- [ ] 真实载荷 fixtures 通过 `hosts.test.mjs`，且 `mcp-hook-parity.test.mjs` 已覆盖该代理。
- [ ] 配置项集中声明在 `config-schema.mjs`，开关实际生效，且实测 Hook 与 MCP 身份一致。
- [ ] 中英文文档中的 `host-deltas` 与 `host-table` 区块与 `host-table.mjs` 输出完全一致。
- [ ] `sync.mjs`、安装卸载、插件市场归档包校验（`stage-memory-plugin-marketplace.sh` / `check-marketplace-archive.mjs`）及版本号递增检查均通过。
- [ ] 中英文文档同步更新并如实说明未测平台。
