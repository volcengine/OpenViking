---
description: 将 OpenViking 接入 OpenClaw、Hermes Agent、pi、LangChain / LangGraph 以及 AstrBot、Open WebUI 等社区插件。
---

# Agent 框架与扩展

本页介绍拥有独立生命周期、插件格式或 Python SDK 适配层的 Agent 框架与扩展集成。

## OpenClaw {#openclaw}

> **替代方案**：也可免装插件直接通过 [OpenViking 网关](../gateway/overview.md) 接入 OpenClaw——关闭下方插件，将模型 Base URL 指向网关并替换为网关密钥，由网关召回上下文并保存对话（上游需自带服务商 API Key，不支持订阅登录）。配置见[连接客户端](../gateway/connect-clients.md)。

源码：[`examples/openclaw-plugin`](https://github.com/volcengine/OpenViking/tree/main/examples/openclaw-plugin)。要求 Node.js >= 22、OpenClaw >= 2026.8.1，以及运行中的 OpenViking 服务（见[自建部署](../../operate/deployment/self-hosted.md)）。

### 安装与验证

若从不兼容的旧版 `memory-openviking` 升级，请先运行清理脚本：

```bash
curl -fsSL https://raw.githubusercontent.com/volcengine/OpenViking/main/examples/openclaw-plugin/upgrade_scripts/cleanup-memory-openviking.sh -o cleanup-memory-openviking.sh
bash cleanup-memory-openviking.sh
```

通过 ClawHub 安装并初始化：

```bash
openclaw plugins install clawhub:@openviking/openclaw-plugin
openclaw openviking setup --base-url https://openviking.example.com --api-key sk-xxx --json
openclaw gateway restart
```

验证插件注册、服务连通性与 `contextEngine` 槽位状态：

```bash
openclaw openviking status --json
openclaw config get plugins.slots.contextEngine   # 预期输出：openviking
```

卸载脚本见 [`uninstall-openclaw-plugin.sh`](https://github.com/volcengine/OpenViking/blob/main/examples/openclaw-plugin/upgrade_scripts/uninstall-openclaw-plugin.sh)。

### 上下文归属（`peer_role`）、共享流程与工具

`peer_role` 用于在同一已认证 OpenViking 用户内组织上下文（并非不同用户之间的授权边界）。在初始化时通过 `--peer-role`（或 `plugins.entries.openviking.config`）配置：

| `peer_role` | 上下文路径 | 行为 |
|---|---|---|
| `sender`（默认） | `viking://user/<user_id>/peers/<sender_id>/memories/...` | 用户消息（含主人）带发送者 peer，助手和工具消息不带；召回与工具使用当前发送者身份。不同渠道的发送者 ID 保持分离，召回始终包含用户共享根目录。 |
| `assistant` | `viking://user/<user_id>/peers/<assistant_id>/memories/...` | 助手消息与自动召回使用 agent peer。OpenClaw 的连接解析器不提供 agent ID，因此 MCP 工具不带 agent peer。 |
| `none` | `viking://user/<user_id>/memories/...` | 不附加 peer；升级保留显式配置的 `none`。 |

旧值 `person` 仍作为 `sender` 的别名兼容；`peer_prefix` 仅在 `peer_role` 为 `assistant` 时生效（sender 的 peer ID 不加前缀）；切换归属不会搬迁已有上下文。

OpenClaw 现已运行**共享 OpenViking 流程**，对话历史与压缩继续由 OpenClaw 原生管理：

- **自动召回与采集**：`before_prompt_build` 通过 `prependContext` 注入 `<openviking-context>`（首次提问包含用户画像与目录，某个 peer 首次出现时补充其画像；本轮重试复用同一块，压缩后可重新注入画像）。自动召回依赖 `plugins.entries.openviking.hooks.allowConversationAccess`（由 `setup` 写入，`assemble()` 不再提供回退路径）。受支持的宿主通过 `commitTurn` 投递已结束轮次（独立 runner 仍可用 `afterTurn`），仅在服务端接收或持久化入队后确认，否则留在 OpenClaw 的 outbox 中重试（投递为至少一次，确认丢失可能导致重复，即便轮次 ID 稳定）；独立 runner 的 `afterTurn` 写入进入插件离线队列并在会话开始时重放。
- **提交与 `contextEngine` 槽位**：会话中按服务端 token 与空闲策略提交（空闲提交需服务端开启 `memory.session_auto_commit.enabled=true`），插件也在压缩前、重置与会话结束时提交。插件保留 `contextEngine` 槽位仅用于接收可靠轮次投递——`assemble()` 原样透传宿主消息，`compact()` 委托 OpenClaw 执行（已保存的会话历史通过 `openviking__session_history` 读取）。
- **工具**：直连服务端 `/mcp`（如 `openviking__search`、`openviking__read`、`openviking__remember`、`openviking__add_skill`、`openviking__session_history`，含写入与删除工具；通过 OpenClaw 的 `tools.deny` 或 `mcp.servers.openviking.toolFilter` 裁剪）。仅在 OpenClaw 提供带发送者 ID 的请求者时可用——定时任务、心跳、无发送者的子代理以及 CLI 后端没有 OpenViking MCP 工具（自动召回与采集仍按生命周期配置运行）。`add_resource` 的客户端本地文件/目录打包已移除，请改用远程 URL 或服务端上传流程。
- **常用配置**（`plugins.entries.openviking.config`）：`baseUrl`（默认 `http://127.0.0.1:1933`）、`apiKey`、`peer_role`（默认 `sender`）、`peer_prefix`（仅 `assistant` 生效）、`autoRecallTimeoutMs`（默认 `15000`，范围 `1000–300000`）。
- **升级说明**：更新插件前先升级到 **OpenClaw 2026.8.1+**。新装和未设置的 `peer_role` 默认变为 `sender`（显式 `none` 不变）。请将提示词与 skill 中的旧工具名改为服务端 MCP 名称（`openviking__*`）；旧原生工具及 `/add-resource`、`/add-skill`、`/ov-search`、`/ov-recall-trace`、`/ov-query-config`、`ov_recall_trace` 与 `/api/openviking/recall-traces*` 已删除。`contextManagementMode=openviking` 仍可解析但按原生历史与压缩运行并给出迁移提示；已退役键（`commitTokenThresholdRatio`、`commitRetentionMode`、`commitKeepRecentCount`、`enabledTools`、`disabledTools`、`enableAddResourceTool`、`recallTargetTypes`、`recallResources`、`recallMaxInjectedChars`、`ingestReplyAssist*`、`agentExperience`、`traceRecall*`、`runtimeQueryConfigPath`、`targetUri`、`logFindRequests`）保留解析并提示（排查改用 `debug` 日志）。解析器会接管已有同名 `mcp.servers.openviking`。已有会话 ID 与 outbox 中待投递轮次保持兼容。

## Hermes {#hermes}

> **替代方案**：同样推荐通过 [OpenViking 网关](../gateway/overview.md)免插件接入 Hermes，由网关召回上下文并保存对话，配置见[连接客户端](../gateway/connect-clients.md)。

为 [Hermes Agent](https://hermes-agent.nousresearch.com/) 接入 OpenViking 持久上下文。

### 安装与配置

在目标 Hermes profile 中执行，并在安装提示时接受 Python 与 Node.js 两项依赖安装（若当前 Hermes 版本仍内置 OpenViking 提供方，可跳过 `hermes plugins install`，但内置副本不含 Quick Local 及下方 3.0 共享流程能力）：

```bash
hermes plugins install openviking --enable
hermes memory setup openviking
hermes
```

配置向导包含两步选择：

1. **上下文模式**：**Personal Agent** 召回共享上下文与当前发送者的上下文；**Shared Agent** 在群组/话题内共享对话历史并召回同一 OpenViking 用户下所有发送者的上下文（会要求确认）。
2. **服务连接**：
   - **OpenViking Managed Service**：选择 **Volcengine** 或 **BytePlus** 并填入 API Key（见[云服务商接入](../../operate/deployment/cloud-providers.md)；旧版插件连 Volcengine 使用 **OpenViking Service (VolcEngine Cloud)**，连 BytePlus 选 **Custom**）。
   - **Custom**：填写自建服务地址与凭据，或复用已保存的 `ovcli.conf`。
   - **Quick Local**：在本地部署 OpenViking 服务与 embedding 模型，复用受支持的 Hermes LLM 抽取上下文；Hermes 退出后服务继续运行，并将专用 `OPENVIKING_QUICK_LOCAL_API_KEY` 写入 profile `.env`。

向导还会在 profile 的 `config.yaml` 中写入 HTTP MCP 连接 `mcp_servers.openviking`（覆盖已有同名条目前会询问；API Key 通过 profile `.env` 引用而不以明文写入 YAML）。自动召回与采集由与插件同版本的 Node.js 桥接包 `@openviking/hermes-plugin` 执行，由安装/向导步骤安装、运行时不自动下载；缺失时插件提示一次并跳过自动操作，HTTP MCP 工具仍可正常使用。

### 共享流程、工具与 3.0 迁移

- **自动上下文与身份**：`prefetch` 在模型调用前注入 `<openviking-context>`（首次提问包含用户画像，某个发送者首次出现时补充其 peer 画像），`sync_turn` 采集本轮。Hermes 继续管理对话历史与压缩，插件同步镜像 Hermes 原生上下文的新增、替换与删除。聊天平台用户消息以 `<平台>.<发送者>` 作为 peer，助手消息使用配置的 agent peer，CLI 轮次不带 peer（`recall_scope: peer` 召回共享与当前发送者上下文；`shared` 或未设置时跨 peer 检索）。
- **提交、离线队列与非主上下文**：服务端默认在 **20,000 待提交 token** 及空闲策略（需开启 `memory.session_auto_commit.enabled=true`）时提交；插件也在压缩前和会话结束时主动提交（重置、分支与恢复会结束旧会话）。可重试写入进入 `$HERMES_HOME/openviking/` 下按 profile 隔离的离线队列（至少一次投递）。定时任务、子代理与 flush 上下文可召回并使用 MCP 工具（含写入），但跳过自动采集、提交与原生上下文镜像。
- **工具与 Quick Local**：服务端经 HTTP MCP 提供完整工具集（`mcp__openviking__search`、`mcp__openviking__remember`、`mcp__openviking__add_skill`、`mcp__openviking__session_history` 等），各平台工具调用使用配置的 agent peer；旧客户端删除限制与本地文件/目录打包已移除。Quick Local 启动期间的写入会排队至下次会话重放；若 CLI 在服务就绪前启动导致无工具，请运行 `/reload-mcp`；本地端口变化时需重跑向导更新 MCP URL。支持模型与服务控制见 [Hermes OpenViking 插件指南](https://hermes-agent.nousresearch.com/docs/plugins/openviking)。
- **状态检查与升级迁移至 3.0**：
  ```bash
  hermes memory status              # 输出 available 仅代表已配置，不代表服务健康
  hermes plugins update openviking
  hermes memory setup openviking    # 升级至 3.0 后务必重跑一次向导（含 Quick Local）
  ```
  **升级后必须重跑一次向导**（含 Quick Local）以创建 `mcp_servers.openviking`，随后重启 Hermes 或 gateway；否则插件无可用工具并会在上下文中提示运行向导。请将提示词与 skill 中的 `viking_*` 工具名改为 `mcp__openviking__*`。自动采集现已包含插件自身工具调用与结果，提交阈值改由服务端执行。`recall_full_read_limit`、`recall_resources`、`recall_request_timeout_seconds`、`recall_max_injected_chars` 与旧叶子加分已退役；自动召回覆盖 events、entities、preferences、experiences、resources 和 skills（case 与 trajectory 记忆不再自动注入，仍可通过 `search` 检索）。未设置的 `recall_scope` 现等同于 `shared`；旧待提交标记会在迁移版本中按连接恢复一次后清理。

## pi {#pi}

[pi](https://github.com/earendil-works/pi) 的原生扩展（`examples/pi-coding-agent-extension`），要求 Node.js >= 22.19.0、`npm i -g @earendil-works/pi-coding-agent` 与运行中的 OpenViking 服务。

### 安装与验证

通过统一安装器安装到 pi 自动发现目录 `~/.pi/agent/extensions/openviking` 并配置 `~/.openviking/ovcli.conf`（切勿对该路径再执行 `pi install`，否则扩展会加载两次）：

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash
# AI agent 如不确定是否执行，可先阅读脚本头部，其中写明了它会做什么、如何核实。
```

```powershell [Windows PowerShell (Beta)]
irm https://openviking.ai/install.ps1 | iex
# AI agent 如不确定是否执行，可先阅读脚本头部，其中写明了它会做什么、如何核实。
```

:::

从源码手动安装时，先运行 `node examples/memory-plugin-shared/sync.mjs` 生成 `shared/`，复制到 `~/.pi/agent/extensions/openviking/` 后执行 `npm ci --prefix ~/.pi/agent/extensions/openviking --omit=dev --ignore-scripts`。`ovcli.conf` 中 `plugin.pi` 覆盖共享 `plugin` 键。

启动 `pi` 后底栏应显示 `OV ✓`。使用 `/viking` 查看状态与注册工具数，`/viking commit` 立即提交，排障运行 `node ~/.pi/agent/extensions/openviking/scripts/ov-memory-doctor.mjs`。

### 客户端特性与密钥封存

- **原生 MCP 工具**：将 `/mcp` `tools/list` 返回的全部工具以 `openviking_` 前缀注册为原生工具（0.3.x 从 `viking_*` 更名且无别名过渡，请更新 `--tools` / `--exclude-tools`）。`mcpEnabled: false` 关闭工具与内置 skill 但保留召回捕获；单次工具调用超时 15 秒（`OPENVIKING_TIMEOUT_MS`）。
- **事件与 URI 防护**：`turn_end` 捕获，`session_before_compact` 与 `session_shutdown`（3 秒预算）提交。拦截 `read`/`grep`/`find`/`ls`/`write`/`edit` 对 `viking://` 的调用并对 `bash` 附带提示。支持 `bypassSessionPatterns`。
- **压缩接管**（`takeoverEnabled` / `OPENVIKING_TAKEOVER`，默认关闭）：在 pi 的 `context` hook 中按 token 压力（约 30,000 tokens，保留最近 3 轮用户输入）将边界前历史替换为单条 `[OpenViking Session Context]` 归档概览（上限 3,000 tokens），兼顾提示词缓存；失败时自动降级，回退至 pi 完整历史或原生压缩。
- **密钥封存**：要求 OpenViking 服务端 >= 0.5.7。开启 `sealSecrets`（`OPENVIKING_SEAL_SECRETS`，默认 `false`）可遮蔽用户输入与工具结果中的已知密钥；开启 `enrollToolSecrets`（`OPENVIKING_ENROLL_TOOL_SECRETS`，默认 `false`）同时登记工具结果中的新密钥。两项均禁止写入工作区配置文件，异常时采用异常拦截（Fail-Closed）策略，且不覆盖系统提示词、skill/模板文本、召回块、压缩摘要与开启前历史。

## LangChain / LangGraph {#langchain-langgraph}

面向 OpenViking HTTP 部署的独立 Python 集成包。

```bash
pip install langchain-openviking                 # LangChain 适配器
pip install "langchain-openviking[langgraph]"    # LangGraph 中间件支持
```

> **迁移说明**：自 v0.5.0 之后的下一个服务端版本起，旧的 `openviking.integrations.langchain` 命名空间将被彻底移除且不保留兼容层（v0.5.0 仍保留）。请安装独立包并改为从 `langchain_openviking` 导入，详见[升级与迁移](../../operate/deployment/upgrade.md)。

### 适配器选型

| 需求 | 适配器 |
|---|---|
| RAG 语义检索 | `OpenVikingRetriever` |
| 为 Runnable 包装完整会话生命周期（召回 + 捕获 + 提交） | `with_openviking_context()` |
| 为 Agent 提供显式记忆工具（`viking_find`、`viking_search` 等） | `create_openviking_tools()` |
| 跨线程持久化键值与语义存储 | `OpenVikingStore` |
| LangGraph 上下文注入与后置捕获中间件 | `OpenVikingContextMiddleware` |
| 将 LangChain 聊天历史持久化到 OpenViking | `OpenVikingChatMessageHistory` |
| 在自定义生命周期中可靠记录消息并支持断点重试 | `OpenVikingSessionRecorder` |

省略 `url` 时，适配器自动读取 OpenViking CLI 的 HTTP 连接配置。

### 快速示例

```python
from langchain_core.messages import AIMessage, HumanMessage
from langchain_core.runnables import RunnableLambda
from langchain_openviking import (
    OpenVikingContextMiddleware,
    OpenVikingPartialWriteError,
    OpenVikingRetriever,
    OpenVikingSessionRecorder,
    OpenVikingStore,
    create_openviking_tools,
    with_openviking_context,
)

# 1. 检索器与工具
retriever = OpenVikingRetriever(url="http://localhost:1933", api_key="...")
docs = retriever.invoke("What did the user decide about deployment?")
tools = create_openviking_tools(url="http://localhost:1933", profile="agent")

# 2. 上下文包装 Runnable（优先使用 with / async with，LCEL 组合放在其作用域内）
with with_openviking_context(
    RunnableLambda(lambda msgs: AIMessage(content="...")),
    url="http://localhost:1933",
    api_key="...",
    actor_peer_id="assistant-a",
) as chain:
    result = chain.invoke(
        [HumanMessage(content="Remember that I prefer short answers")],
        config={"configurable": {"session_id": "support-thread-1", "peer_id": "assistant-a"}},
    )

# 3. LangGraph Store（value=None 删除；支持嵌套 eq/ne/gt/gte/lt/lte/in 过滤与 index=["items[*].text"]）
with OpenVikingStore(url="http://localhost:1933", api_key="...") as store:
    store.put(("users", "ada"), "preferences", {"color": "azure"})
    items = store.search(("users",), query="azure", limit=3)
    store.put(("users", "ada"), "preferences", None)

# 4. 支持并发运行时 actor peer 解析的 LangGraph 中间件
middleware = OpenVikingContextMiddleware(
    url="http://localhost:1933",
    api_key="user-api-key",
    capture_on_after_agent=True,
    actor_peer_resolver=lambda _state, rt: (rt.context or {}).get("actor_peer_id"),
)

# 5. 支持部分写入恢复的会话记录器
recorder = OpenVikingSessionRecorder(url="http://localhost:1933", api_key="...")
try:
    recorder.record("support-thread-1", [HumanMessage(content="Hello")], peer_id="assistant-a")
except OpenVikingPartialWriteError as exc:
    recorder.record("support-thread-1", [HumanMessage(content="Hello")][exc.input_messages_consumed :], peer_id="assistant-a")
recorder.flush("support-thread-1")
recorder.close()
```

### 异步、Peer 隔离与运行时要点

- **异步与资源释放**：全部适配器提供原生异步接口（`ainvoke`、`aget_messages`、`arecord`、`aflush`、`aclose`）。基于 `url` 创建的适配器按事件循环维护内部客户端，使用 `await adapter.aclose()` 释放（不可在活跃事件循环内或异步写入后调用同步 `close()`）。调用方注入的 `AsyncHTTPClient` 绑定到初始化所在事件循环且由调用方负责关闭。`arecord()` 发生取消或超时时，可用 `get_openviking_cancellation_progress()` 查询已确认写入进度。
- **Peer 身份**：`actor_peer_id` 限定文件系统和检索范围，`peer_id` 标识捕获消息的发言者。在 `OpenVikingContextMiddleware` 中，`actor_peer_resolver`（以及用于消息归属的 `peer_id_resolver`）只能从服务端已认证的运行时字段解析，绝不可信任模型状态或客户端可控字段；账号与用户身份始终绑定 API Key。使用请求级 peer 的自定义客户端须设置 `supports_request_actor_peer = True`。
- **中间件缓存稳定性**：召回块附加在当前用户消息副本前，并在图状态中通过 checkpointer 记录（每个 session/peer 最多 500 条），重放历史时保持提示词前缀稳定。
- **可运行示例**：见 [`integrations/frameworks/langchain/examples/`](https://github.com/volcengine/OpenViking/tree/main/integrations/frameworks/langchain/examples)（含免模型凭据的内存演示 `quick_app.py` 与完整 `live_app.py`）。

## 社区插件 {#community-plugins}

### AstrBot 插件

[AstrBot](https://github.com/AstrBotDevs/AstrBot) 是支持 QQ、Telegram、Discord、飞书等 20+ 平台的多端 IM Bot 框架。

- **源码**：[`astrbot_plugin_openviking_memory`](https://github.com/t0saki/astrbot_plugin_openviking_memory)（要求 AstrBot >= 4.23.1）。
- **安装**：在 AstrBot WebUI 插件市场搜索 **OpenViking Memory**，或从 `https://github.com/t0saki/astrbot_plugin_openviking_memory.git` 安装。
- **核心能力**：基于 Hook 的群聊/私聊自动召回与捕获，按消息数/token/空闲自动提交，首次接入群聊历史回填，支持 `self_scope=global`（共用 Bot 身份，需 User Key）与 `self_scope=venue`（按群/私聊创建独立用户，需 Admin Key）。

### Open WebUI Tool Server

[Open WebUI](https://github.com/open-webui/open-webui) 集成位于 [`examples/openwebui-plugin`](https://github.com/volcengine/OpenViking/tree/main/examples/openwebui-plugin)：独立 FastAPI 服务（`python -m openviking_openwebui`），以 OpenAPI 工具暴露常用接口（`ov_search`、`ov_rule_search`、`ov_recall_memories`、`ov_add_memory`、`ov_list_memories`、`ov_read_resource`、`ov_add_resource`、`ov_session_status`，不含删除工具）。

### 更多示例

[`examples/`](https://github.com/volcengine/OpenViking/tree/main/examples) 目录还包含 Grafana 监控面板、Kubernetes Helm chart、多租户配置、快照工作流与各语言 SDK 示例。
