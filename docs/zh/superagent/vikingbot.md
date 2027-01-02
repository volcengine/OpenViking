---
description: 运行 OpenViking 内置多渠道 AI Agent（VikingBot）：支持随服务一体启动、本地调试对话或作为独立 Gateway 接入聊天平台与 Web Studio 管理。
---

# VikingBot

**VikingBot** 是 OpenViking 内置的多渠道 AI Agent。OpenViking 负责统一管理长期上下文（Resource、Memory、Skill、Session 与检索）；VikingBot 负责接收来自命令行、聊天平台或 HTTP 的任务，执行推理与工具调用循环，并把新产生的记忆和经验回流到 OpenViking。

| 组件 | 核心职责 | 典型能力 |
| --- | --- | --- |
| **OpenViking** | 上下文存储、组织与检索 | Resource、Memory、Skill、Session、语义检索、记忆与经验提取 |
| **VikingBot** | Agent 运行时与多端交互 | 多渠道消息、模型推理、工具调用、Skill 执行、沙箱隔离、Cron/Heartbeat |

## 系统概览

<VikingBotOverviewDiagram />

所有入口最终汇入同一套 **AgentLoop**：不同渠道事件转换为统一消息后，加载工作区规则、渐进式 Skill、会话历史与 OpenViking 上下文，通过 `ToolRegistry` / `SandboxManager` 执行工具调用，并将结果投递回原渠道。

核心能力一览：
- **多入口与多渠道**：`ov chat` / `vikingbot chat`、聊天平台（飞书、Slack、Telegram、Discord、WhatsApp、钉钉、QQ、Email、MoChat，按 `type + channel_id + chat_id` 隔离会话），以及 `/bot/v1` HTTP 与 SSE 流式接口。
- **工具、Skill、MCP 与子 Agent**：内置文件、Shell、Web、图片、定时任务与 OpenViking 工具（含 Beta 阶段 `openviking_rule_search`），支持外部 MCP Server、渐进式加载 Skill 及后台 Subagent。
- **沙箱隔离**：支持 `direct`、`srt`、`opensandbox` 与 `aio`。`direct` 直接继承 Bot 进程权限、**非强隔离**，面向不可信用户时必须切换为隔离沙箱并收紧策略。
- **主动任务**：**Cron**（一次性、固定间隔或 cron 表达式）与 **Heartbeat**（周期读取工作区 `HEARTBEAT.md`）。
- **OpenViking 上下文增强**：召回 Resource、Peer Profile（基于可信 `actor_peer_id`）、`events`/`entities`/`preferences` 与可复用 Experience，并将本地会话增量同步至 OpenViking Session 提取长期记忆。注意：`actor_peer_id` 仅限制同一用户下的 peer 集合，真正的多用户隔离需要独立的 OpenViking 用户身份。

> **两个 Gateway 的区别**：**VikingBot Gateway** 承接 Bot 对话与聊天渠道；为 OpenAI/Anthropic 兼容客户端提供带上下文的模型请求代理见 [OpenViking 上下文 API](../agents/gateway/overview.md)。

## 安装与共享配置

推荐使用 Python 3.11 及以上版本（`uv` 示例推荐 Python 3.13）：

::: code-group

```bash [uv（推荐）]
uv tool install "openviking[bot]" --upgrade
```

```bash [pip]
pip install "openviking[bot]" --upgrade
```

```bash [pipx]
pipx install "openviking[bot]"
```

:::

源码安装可在虚拟环境中执行 `uv pip install -e ".[bot]"`（构建依赖见 [CONTRIBUTING.md](https://github.com/volcengine/OpenViking/blob/main/CONTRIBUTING.md)）。安装后运行 `vikingbot --version` 验证。

VikingBot 与 OpenViking 共用 `~/.openviking/ov.conf`（可通过 `export OPENVIKING_CONFIG_FILE=/path/to/ov.conf` 覆盖）。修改配置后需重启进程生效。

## 三种运行模式

| 模式 | 适用场景 | 启动命令 | OpenViking 连接 |
| --- | --- | --- | --- |
| **A. 服务 + Bot 一体启动** | 本地完整体验（同时提供 Compile Runtime） | `openviking-server --with-bot` | 固定连接当前启动的 Server |
| **B. 本地调试 Agent** | 快速试用、开发 Tool 或 Skill | `vikingbot chat` | 可选（未配置时可降级为独立模式（standalone）） |
| **C. 独立 Gateway** | 长期服务、远程访问或接入聊天平台 | `vikingbot gateway` | 连接已有 Server 或以独立模式（standalone）运行 |

### 模式 A：随 OpenViking Server 一体启动

推荐用于本地完整体验与教程演练（`ov chat → OpenViking Server → VikingBot Gateway → Agent`）：

```bash
openviking-server init
openviking-server doctor
openviking-server --with-bot
```

若服务端启用了 `api_key` 模式，启动前须注册 User 或 Admin Key 并填入 `bot.ov_server.api_key`——Root Key 不能作为 Bot 用户密钥使用（见[身份认证](../operate/security/authentication.md)）。在 `--with-bot` 模式下，Bot 固定连接同进程启动的服务，忽略 `bot.ov_server.server_url`。

另开终端安装并配置 `ov` CLI，依次检查服务与 Bot 健康状态：

```bash
npm install -g @openviking/cli
ov config                       # 地址填写 http://127.0.0.1:1933
ov health
curl -f http://127.0.0.1:1933/bot/v1/health
```

在同一会话中验证多轮上下文连续性：

```bash
ov chat --session bot-review-v1 -m "以下是虚构任务清单：资料导入已完成，来源核对待完成，演示排练待完成。请整理为简短的已完成和待完成清单。"
ov chat --session bot-review-v1 -m "沿用刚才的清单，建议先完成哪一步，并用一句话说明理由。"
```

第二轮追问应直接沿用上一轮待办项而无需重复清单。如需跨**不同会话**复用偏好与项目背景，继续阅读[记忆与会话](../features/memory-and-sessions.md)（记忆提取在 commit 后异步执行）。

### 模式 B：使用 `vikingbot chat` 本地调试

`vikingbot chat` 直接在当前进程运行 AgentLoop，无需先启 Gateway：

```bash
vikingbot chat -m "帮我总结当前目录的项目结构"
vikingbot chat --session my-session
```

`ov.conf` 中的模型优先级：
- 当 `bot.agents.model` 与 `bot.agents.credentials` 均未配置时，完整继承根级 `vlm` 配置（包含主备故障转移与自动恢复策略）。
- 只要配置了其中任意一项，就仅使用 Bot 自身的模型配置（不会与根级 `vlm` 的凭据链混用）。如果只配置 `credentials` 列表而省略外层 `model`，列表中的每条凭据都必须显式声明 `model`；凭据级别的 `max_tokens` 会覆盖 `bot.agents.max_tokens`。

```json
{
  "bot": {
    "agents": {
      "max_tokens": 8192,
      "credentials": [
        {
          "id": "bot-primary",
          "provider": "volcengine",
          "model": "bot-primary-model",
          "api_key": "${BOT_PRIMARY_API_KEY}",
          "max_tokens": 4096
        },
        {
          "id": "bot-backup",
          "provider": "openai",
          "model": "bot-backup-model",
          "api_key": "${BOT_BACKUP_API_KEY}"
        }
      ],
      "failback_timeout_seconds": 600,
      "failback_request_count": 50
    }
  }
}
```

未显式设置 `bot.ov_server.server_url` 时，继承的服务不可达会降级为独立模式（standalone）（保留本地文件、Shell、Web 与 Skill，禁用 OpenViking 检索与长期记忆）；显式配置的服务不可达、认证模式不匹配或鉴权失败都会中止启动。

### 模式 C：运行独立 Gateway（`vikingbot gateway`）

适用于长期运行、远程访问与接入飞书/Slack/Telegram 等聊天平台，同时代理 `/bot/v1/*` 与 `/api/v1/*`：

```json
{
  "bot": {
    "agents": {
      "provider": "openai",
      "model": "gpt-4o-mini",
      "api_key": "<your-model-api-key>"
    },
    "gateway": {
      "host": "127.0.0.1",
      "port": 18790
    },
    "ov_server": {
      "server_url": "https://openviking.example.com",
      "api_key_type": "user",
      "api_key": "<bot-openviking-user-api-key>"
    }
  }
}
```

启动 `vikingbot gateway` 后，将 `~/.openviking/ovcli.conf` 指向同一地址即可同时运行 `ov chat` 与 `ov find`/`ov ls`：

```json
{
  "url": "http://127.0.0.1:18790",
  "api_key": "<caller-openviking-user-or-admin-api-key>",
  "actor_peer_id": "cli"
}
```

安全边界：
- 将 `bot.gateway.host` 设为 `0.0.0.0` 或非 localhost 地址时，必须配置 `bot.gateway.token`（客户端同步配置 `gateway_token`）。Gateway Token 仅保护入口，**不能**替代 OpenViking 用户身份认证。
- 对外暴露前请配置渠道 `allow_from` 白名单与隔离沙箱，详见[聊天渠道配置](https://github.com/volcengine/OpenViking/blob/main/bot/docs/zh/concepts/05-channel.md)。

## 通过 Web Studio 管理飞书连接

打开 Studio 的 `/vikingbot` 页面可在网页对话或管理由 Server 托管的 Bot 的飞书连接。渠道管理与飞书历史仅允许 **ROOT** 访问（按所选账号隔离，账号 ADMIN Key 无权操作）。

飞书扫码接入三步：
1. 选择同账号下的普通用户作为连接运行身份（服务端绑定凭据，浏览器不接触该用户 API Key）。
2. 扫码创建飞书应用、配置权限与事件并提交发布（已有应用可改用手动配置凭据）。
3. 将机器人拉入群聊并验证收发消息（API 接受回复不代表群内可见，须在群内确认）。

运维注意点：
- 连接信息与捕获消息存于 Bot 数据目录的 `studio.sqlite3`（权限 `0600`），含应用与绑定用户凭据，备份请参照 `ov.conf` 妥善保护。
- Studio 管理的飞书会话**仅开放**绑定身份允许的 OpenViking 查询与记忆工具，禁用 Shell、本地文件、定时任务与未批准 MCP 工具。
- 暂停连接保留历史与上下文；删除连接仅移除本地记录（不删飞书应用或群消息）；删除重建会生成新上下文。既有 `ov.conf` 渠道不会自动迁入。

## 用 Langfuse 追踪一次回复 {#langfuse}

追踪记录可能包含消息正文、工具参数和执行结果。要启用追踪，在 [`ov.conf` 的 `bot.langfuse` 配置](https://github.com/volcengine/OpenViking/blob/main/bot/README_CN.md#运维命令) 中将 `enabled` 设为 `true`，填入项目的 `public_key`、`secret_key` 和 `base_url`。

重启 `vikingbot gateway`，确认启动日志中出现 `Langfuse: enabled`。发送一条测试消息，在 Langfuse 中查看模型调用的元数据，用其中的 `response_id` 查找这次回复涉及的工具调用。

## 常见问题

| 现象 | 排查方向 |
| --- | --- |
| 端口已被占用 | 先停止已有 `openviking-server` 进程，再带 `--with-bot` 启动 |
| `/bot/v1/health` 返回 `503` | 确认启动参数带 `--with-bot`，查看服务日志中的 Bot 启动报错 |
| 健康检查通过但模型调用失败 | 检查模型名、端点、API Key 以及模型是否支持工具调用 |
| 追问未沿用上一轮内容 | 核对两次命令的 `--session` 与 CLI 身份一致，且首轮已完整返回 |

## 相关文档

- [Agent 与 Bot API](../reference/api/agents-and-bot.md) — `/bot/v1` HTTP 与 SSE 接口参考
- [资源导入与组织](../features/resources.md)、[记忆与会话](../features/memory-and-sessions.md)、[技能管理](../features/skills.md) 与 [上下文编译](../features/context-compilation.md) — 结合 OpenViking 上下文使用 VikingBot
- [服务端配置](../reference/config/server.md) — `bot` 与 `vlm` 配置段参考
- [VikingBot 完整中文文档](https://github.com/volcengine/OpenViking/blob/main/bot/README_CN.md) — 完整架构、渠道与工具说明
