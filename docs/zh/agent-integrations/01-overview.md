# 选择 Agent 接入方式

OpenViking 可以作为多种 Agent 运行时的上下文后端（记忆、资源与技能）。接入有两条路：在 Agent 里装 OpenViking 插件，或者把客户端接到 [OpenViking 网关](../guides/15-gateway.md)，客户端里什么都不用装。按你的运行时挑选即可。

## 该用哪个集成？

### 编程 Agent：共享流程的宿主

这些宿主运行同一套 OpenViking 插件流程，装好后都会自动召回、捕获和提交，并提供 OpenViking 工具与 skill。

| 你在用… | 选这个 |
|---------|---------|
| **Claude Code** | [Claude Code 插件](./02-claude-code.md) — 插件市场安装，外加状态栏和 `/openviking-memory:ov` 命令 |
| **Codex / TraeCode CLI 2.0** | [Codex 插件](./04-codex.md) — Codex 插件市场安装，TraeCode CLI 共用同一个插件 |
| **Cursor** | [Cursor 集成](./12-cursor.md) — 一条命令装好 Hook、MCP 工具、Rule 与 Skill |
| **TRAE / TRAE CN** | [TRAE 集成](./13-trae.md) — 一个安装器同时支持国际版和国内版 |
| **CodeBuddy Code** | [CodeBuddy Code 集成](./20-codebuddy.md) — 以原生插件形式安装 |
| **Qoder CLI** | [Qoder CLI 集成](./21-qoder.md) — 以原生插件形式安装，支持国内版 `qoderclicn` |
| **GitHub Copilot** | [GitHub Copilot 集成](./22-copilot.md) — 写好 Copilot 的用户 Hook、MCP 配置与 Skill |
| **ZCode** | [ZCode 集成](./23-zcode.md) — 合并进 ZCode 的配置文件 |
| **Kimi Code** | [Kimi Code 集成](./24-kimicode.md) — Kimi Code 原生托管插件 |
| **Antigravity** | [Antigravity 集成](./25-antigravity.md) — 桌面应用和 `agy` CLI 共用一个插件 |
| **MiniMax Code** | [MiniMax Code 集成](./26-minimax-code.md) — 合并进 MiniMax Code 用户 Hooks 与 MCP |
| **OpenCode** | [OpenCode 插件](./10-opencode.md) — 在 OpenCode 进程内运行的 npm 插件 |
| **DeepSeek Harness（`dsh`）/ DeepSeek Harness Desktop** | [DeepSeek Harness 插件](./17-dsh.md) — 进程内 Cordis 插件 |
| **pi** | [pi Coding Agent 扩展](./11-pi.md) — 原生扩展，带 `/viking` 命令，可选 takeover |

### 其他 Agent 与框架

| 你在用… | 选这个 |
|---------|---------|
| **OpenClaw** | [OpenClaw 插件](./03-openclaw.md) — 共享 flow 上下文，历史和压缩由 OpenClaw 原生管理 |
| **Hermes Agent** | [Hermes Agent](./05-hermes.md) — 共享 flow provider，提供 HTTP MCP 工具和 Quick Local |
| **LangChain / LangGraph** | [LangChain 和 LangGraph](./07-langchain-langgraph.md) — retriever、tools、context backend、store 和 middleware |
| **VikingBot** | [VikingBot 安装与配置](../guides/17-vikingbot.md) — OpenViking 自带的 Agent，提供 `openviking_rule_search` 规则搜索工具（Beta） |
| **AstrBot / Open WebUI / …** | [社区插件](./08-community-plugins.md) — 社区维护的集成和更多示例 |

### 不装插件

| 你在用… | 选这个 |
|---------|---------|
| **想要一个直接在飞书、Slack 等群聊里干活的 Agent** | [OpenViking SuperAgent](../superagent/01-overview.md) — OpenViking 自己的团队 Agent，把你本机的 Claude Code、Codex 等接进聊天，记忆统一存进 OpenViking，不用自己接插件 |
| **聊天客户端 / SDK 与 API 应用 / 任何能填 Base URL 的客户端** | [OpenViking 网关](../guides/15-gateway.md) — 客户端里不用装任何东西，由网关召回上下文、保存对话、压缩长对话 |
| **Manus / Claude Desktop / ChatGPT / 其他 MCP 客户端** | [MCP 客户端](./06-mcp-clients.md) — 直接对接内置 `/mcp` 端点，由模型自己调用工具 |
| **任意支持 Agent Plugins 1.0 的客户端** | [Agent Plugins 1.0 插件包](./15-agent-plugins.md) — 一个可移植的包：OpenViking MCP 工具与 skill |
| **多个本地开发 Agent / 希望使用桌面界面** | [OpenViking Desktop](./14-openviking-desktop.md) — 统一工作台、可视化 Agent 接入、会话召回追踪与本地资产同步 |

能装插件的 Agent 也可以接入网关。两者怎么选，见[网关还是插件](../guides/15-gateway.md#gateway-or-plugin)。

## 集成是怎么工作的

上述编码宿主、OpenClaw、Hermes 和 [magpie](./16-capability-reference.md#magpie) 共用一套插件流程，处理召回、开场上下文、采集、提交和离线重试。每个宿主接入自己的事件，并在工具 hook 支持时使用共享的 `viking://` 防护。安装、身份、工具和可用生命周期事件仍因宿主而异，见[宿主差异](./16-capability-reference.md#host-differences)。

## 安装插件 {#install-the-plugins}

一个安装器即可接入 Claude Code、Codex、Cursor、TRAE、CodeBuddy Code、Qoder CLI、GitHub Copilot、MiniMax Code（macOS 和 Linux）、DeepSeek Harness、OpenCode、pi、ZCode、Kimi Code 和 Antigravity。它会找出本机已有的 Agent，询问 OpenViking 连接信息，并在动手前列出每一项改动：

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash
```

```powershell [Windows PowerShell (Beta)]
irm https://openviking.ai/install.ps1 | iex
```

:::

Windows 上用系统自带的 PowerShell 即可运行，不需要 WSL 或 Git for Windows；没有 Node.js 时会提出帮你安装。选项和细节见[统一安装器](./16-capability-reference.md#_3-1-2-unified-installer)。

## 横向对比各集成能力

共享流程的基线、各宿主的差异，以及其他集成在工具、召回、提交、压缩和降级上的区别，见[集成能力参考](./16-capability-reference.md)。

## 开发与维护插件

新增宿主或维护集成时，请遵循 [Hook + MCP Agent 插件开发与维护规范](./18-plugin-development.md)，其中说明了共享流程和宿主模块的分工。使用 VibeCoding 时，务必让 coding agent 在修改前阅读并遵循该规范；实现可以参考 Claude Code、Codex 和其他现有插件。

## 所有集成的共同前置

本页所有集成都需要连接到一个正在运行的 OpenViking 服务。如果你还没有，请先按 [快速开始](../getting-started/02-quickstart.md) 部署。默认端点是 `http://localhost:1933`；远程使用需要 API Key（参见 [鉴权](../guides/04-authentication.md)）。

## 低延迟召回

接入并验证插件后，可按[调整召回延迟](19-recall-tuning.md)配置查询扩展、结果压缩与超时。
