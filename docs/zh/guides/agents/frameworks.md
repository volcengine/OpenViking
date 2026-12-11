---
description: 将 OpenViking 接入 OpenClaw、Hermes Agent、pi、LangChain / LangGraph 以及 AstrBot、Open WebUI 等社区插件。
---

# Agent 框架与扩展

本页介绍拥有独立生命周期、插件格式或 Python SDK 适配层的 Agent 框架与扩展集成。

## OpenClaw {#openclaw}

> **替代方案**：也可免装插件直接通过 [OpenViking 网关](../gateway/overview.md) 接入 OpenClaw——关闭下方插件，将模型 Base URL 指向网关并替换为网关密钥（上游需使用服务商 API Key，不支持订阅登录）。配置见[连接客户端](../gateway/connect-clients.md)。

源码：[`examples/openclaw-plugin`](https://github.com/volcengine/OpenViking/tree/main/examples/openclaw-plugin)。要求 Node.js >= 22、OpenClaw >= 2026.5.27，以及运行中的 OpenViking 服务（见[自建部署](../../operate/deployment/self-hosted.md)）。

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

ClawHub 不可用时可使用 npm 安装助手：`npm install -g openclaw-openviking-setup-helper && ov-install --base-url https://openviking.example.com`（支持 `--workdir`、`--plugin-version`、`--api-key`、`--peer-role`、`--uninstall`，完整参数见 [INSTALL.md](https://github.com/volcengine/OpenViking/blob/main/examples/openclaw-plugin/INSTALL.md)）。

验证插件注册、服务连通性与 `contextEngine` 接管状态：

```bash
openclaw openviking status --json
openclaw config get plugins.slots.contextEngine   # 预期输出：openviking
```

卸载脚本见 [`uninstall-openclaw-plugin.sh`](https://github.com/volcengine/OpenViking/blob/main/examples/openclaw-plugin/upgrade_scripts/uninstall-openclaw-plugin.sh)。

### 记忆作用域（`peer_role`）与上下文引擎

在初始化时通过 `--peer-role`（或 `plugins.entries.openviking.config`）选择作用域：

| `peer_role` | 记忆路径 | 适用场景 |
|---|---|---|
| `none`（默认） | `viking://user/<user_id>/memories/...` | 同一 OpenViking 用户下的对话共享用户级记忆 |
| `assistant` | `viking://user/<user_id>/peers/<assistant_id>/memories/...` | 人类作为 OpenViking 用户，按助手（`main`、`research` 等）隔离 peer 记忆 |
| `sender` | `viking://user/<user_id>/peers/<sender_id>/memories/...` | Agent 作为 OpenViking 用户，按人类发送者隔离 peer 记忆（旧值 `person` 等同 `sender`） |

关键运行机制：

- **上下文组装（`assemble()`）**：用 `latest_archive_overview` 构造 `[Session History Summary]` 并拼接活跃消息，将 Session Context Guide 和用户画像放入 `systemPromptAddition`。若具备 `plugins.entries.openviking.hooks.allowConversationAccess` 授权（`setup` 自动写入），`before_prompt_build` 每轮以 `prependContext` 召回一次，保持提示词前缀缓存稳定；未授权时则附加到 `systemPromptAddition`。服务不可用时回退至客户端原生消息。
- **捕获与压缩**：`ingest()` / `ingestBatch()` 为空操作；完整轮次由 `afterTurn`（OpenClaw >= 2026.9.3 同时支持 `commitTurn`）捕获。`pending_tokens >= tokenBudget * commitTokenThresholdRatio`（默认 `0.5`，保留最近 `10` 条消息）时触发异步提交。`ownsCompaction: true` 接管压缩，`compact()` 以 `wait=true` 且保留数 `0` 提交并返回归档概览。会话提交不同于资源[快照提交](../features/snapshots.md)。
- **常用配置**（`plugins.entries.openviking.config`）：`baseUrl`（默认 `http://127.0.0.1:1933`）、`apiKey`、`peer_role`（`none`）、`peer_prefix`、`autoRecallTimeoutMs`（默认 `5000`，范围 `1000–300000`）。旧版 `agentExperience` 字段仅为兼容保留，当前组装路径不消费它们，统一走 `searchContext` 与通用召回参数。

## Hermes {#hermes}

> **替代方案**：同样推荐通过 [OpenViking 网关](../gateway/overview.md)免插件接入 Hermes，配置见[连接客户端](../gateway/connect-clients.md)。

为 [Hermes Agent](https://hermes-agent.nousresearch.com/) 接入 OpenViking 长期记忆。

### 安装与配置

在目标 Hermes profile 中执行（若当前 Hermes 版本仍内置 OpenViking 记忆提供方（provider），可跳过 `hermes plugins install`，内置副本不含 Quick Local）：

```bash
hermes plugins install openviking --enable
hermes memory setup openviking
hermes
```

配置向导包含两步选择：

1. **记忆模式**：**Personal Agent** 召回公共记忆与当前发送者记忆；**Shared Agent** 在群组/话题内共享对话历史并召回同一 OpenViking 用户下所有发送者的记忆。
2. **服务连接**：
   - **OpenViking Managed Service**：选择 **Volcengine** 或 **BytePlus** 并填入 API Key（见[云服务商接入](../../operate/deployment/cloud-providers.md)；旧版插件连 BytePlus 需选 **Custom**）。
   - **Custom**：填写自建服务地址与凭据，或关联已有 `ovcli.conf`。
   - **Quick Local**：在本地部署 OpenViking 服务与 embedding 模型，复用受支持的 Hermes LLM 做记忆抽取；Hermes 退出后本地服务继续运行。

外部插件默认在待提交内容达 20,000 tokens、会话结束或切换会话时提交。状态检查与更新：

```bash
hermes memory status              # 输出 available 仅代表已配置，不代表服务健康
hermes plugins update openviking  # 更新后重启 Hermes 或 gateway
```

Quick Local 服务控制与支持模型见 [Hermes OpenViking 插件指南](https://hermes-agent.nousresearch.com/docs/plugins/openviking)。

## pi {#pi}

[pi](https://github.com/earendil-works/pi) 的原生扩展（`examples/pi-coding-agent-extension`），要求 Node.js >= 22.19.0、`npm i -g @earendil-works/pi-coding-agent` 与运行中的 OpenViking 服务。

### 安装与验证

通过统一安装器安装到 pi 自动发现目录 `~/.pi/agent/extensions/openviking` 并配置 `~/.openviking/ovcli.conf`（切勿对该路径再执行 `pi install`，否则扩展会加载两次）：

```bash
curl -fsSL https://openviking.ai/install | bash
```

从源码手动安装时，先运行 `node examples/memory-plugin-shared/sync.mjs` 生成 `shared/`，复制到 `~/.pi/agent/extensions/openviking/` 后执行 `npm ci --prefix ~/.pi/agent/extensions/openviking --omit=dev --ignore-scripts`。`ovcli.conf` 中 `plugin.pi` 覆盖共享 `plugin` 键。

启动 `pi` 后底栏应显示 `OV ✓`。使用 `/viking` 查看状态与注册工具数，`/viking commit` 立即提交，排障运行 `node ~/.pi/agent/extensions/openviking/scripts/ov-memory-doctor.mjs`。

### 客户端特性与密钥封存

- **原生 MCP 工具**：将 `/mcp` `tools/list` 返回的全部工具以 `openviking_` 前缀注册为原生工具（0.3.x 从 `viking_*` 更名且无别名过渡，请更新 `--tools` / `--exclude-tools`）。`mcpEnabled: false` 关闭工具与内置 skill 但保留召回捕获；单次工具调用超时 15 秒（`OPENVIKING_TIMEOUT_MS`）。
- **事件与 URI 防护**：`turn_end` 捕获，`session_before_compact` 与 `session_shutdown`（3 秒预算）提交。拦截 `read`/`grep`/`find`/`ls`/`write`/`edit` 对 `viking://` 的调用并对 `bash` 附带提示。支持 `bypassSessionPatterns`。
- **压缩接管**（`takeoverEnabled` / `OPENVIKING_TAKEOVER`，默认关闭）：在 pi 的 `context` hook 中按 token 压力（约 30,000 tokens，保留最近 3 轮用户输入）将边界前历史替换为单条 `[OpenViking Session Context]` 归档概览（上限 3,000 tokens），兼顾提示词缓存；失败时自动降级，回退至 pi 完整历史或原生压缩。
- **密钥封存**：要求 OpenViking 服务端 >= 0.5.7。开启 `sealSecrets`（`OPENVIKING_SEAL_SECRETS`，默认 `false`）可遮蔽用户输入与工具结果中的已知密钥；开启 `enrollToolSecrets`（`OPENVIKING_ENROLL_TOOL_SECRETS`，默认 `false`）同时登记工具结果中的新密钥。两项均禁止写入工作区配置文件，异常时阻断请求（Fail-Closed），且不覆盖系统提示词、skill/模板文本、召回块、压缩摘要与开启前历史。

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

> **说明**：**ZCode**、**Kimi Code** 与 **Antigravity** 已由 OpenViking 官方维护并迁至[编程 Agent 集成](./coding-agents.md)（[ZCode](./coding-agents.md#zcode)、[Kimi Code](./coding-agents.md#kimicode)、[Antigravity](./coding-agents.md#antigravity)）。

### AstrBot 插件

[AstrBot](https://github.com/AstrBotDevs/AstrBot) 是支持 QQ、Telegram、Discord、飞书等 20+ 平台的多端 IM Bot 框架。

- **源码**：[`astrbot_plugin_openviking_memory`](https://github.com/t0saki/astrbot_plugin_openviking_memory)（要求 AstrBot >= 4.23.1）。
- **安装**：在 AstrBot WebUI 插件市场搜索 **OpenViking Memory**，或从 `https://github.com/t0saki/astrbot_plugin_openviking_memory.git` 安装。
- **核心能力**：基于 Hook 的群聊/私聊自动召回与捕获，按消息数/token/空闲自动提交，首次接入群聊历史回填，支持 `self_scope=global`（共用 Bot 身份，需 User Key）与 `self_scope=venue`（按群/私聊创建独立用户，需 Admin Key）。

### Open WebUI Tool Server

[Open WebUI](https://github.com/open-webui/open-webui) 集成位于 [`examples/openwebui-plugin`](https://github.com/volcengine/OpenViking/tree/main/examples/openwebui-plugin)：独立 FastAPI 服务（`python -m openviking_openwebui`），以 OpenAPI 工具暴露常用接口（`ov_search`、`ov_rule_search`、`ov_recall_memories`、`ov_add_memory`、`ov_list_memories`、`ov_read_resource`、`ov_add_resource`、`ov_session_status`，不含删除工具）。

### 更多示例

[`examples/`](https://github.com/volcengine/OpenViking/tree/main/examples) 目录还包含 Grafana 监控面板、Kubernetes Helm chart、多租户配置、快照工作流与各语言 SDK 示例。
