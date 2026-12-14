---
description: 对比 OpenViking 各类 Agent 接入方案，涵盖编程 Agent、Agent 框架、MCP 客户端、OpenViking 网关与 OpenViking Helper。
---

# 选择 Agent 接入方式

OpenViking 可以作为编程 Agent、Agent 框架和聊天客户端的统一上下文后端（记忆、资源与技能）。接入有两条路径：

1. **安装 Agent 插件或扩展**：由编程 Agent 生命周期自动完成会话初始上下文注入、每轮召回、对话捕获和提交，同时暴露 OpenViking 工具。
2. **零插件接入**：通过 [OpenViking 网关](gateway/overview.md)、直连 [MCP](mcp.md) 或[本地日志导入](log-ingestion.md)接入，无需改动客户端。

所有集成都需要连接一个正在运行的 OpenViking 服务。如果尚未部署，请先参考[快速开始](../getting-started/quickstart.md)。本地默认端点为 `http://localhost:1933`，远程部署需要 API Key（见[身份认证](../operate/security/authentication.md)）。

## 选择集成方式

### 编程 Agent（共享流程）

以下编程 Agent 运行同一套 OpenViking 插件流程，并由[统一安装器](#install-the-plugins)部署。装好后自动召回、捕获与提交，并提供服务端 MCP 工具和内置 skill。

| 你在用… | 对应文档 | 核心特性 |
|---|---|---|
| **Claude Code** | [Claude Code](coding-agents.md#claude-code) | 市场插件、状态行、`/openviking-memory:ov`、来源卡片、密钥封存 |
| **Codex / TraeCode CLI 2.0** | [Codex](coding-agents.md#codex) | 市场插件与 Hook 信任机制；TraeCode CLI 2.0 共用同一插件 |
| **Cursor** | [Cursor](coding-agents.md#cursor) | Hook、MCP 工具、常驻 Rule 与内置 skills |
| **TRAE / TRAE CN** | [TRAE](coding-agents.md#trae) | 同一安装器同时支持国际版与国内版 |
| **OpenCode** | [OpenCode](coding-agents.md#opencode) | OpenCode 2 进程内 npm 插件 |
| **DeepSeek Harness（`dsh` / Desktop）** | [DeepSeek Harness](coding-agents.md#dsh) | CLI 与桌面端共用的进程内 Cordis 插件 |
| **CodeBuddy Code** | [CodeBuddy Code](coding-agents.md#codebuddy) | 原生本地插件市场插件 |
| **Qoder CLI（`qodercli` / `qoderclicn`）** | [Qoder CLI](coding-agents.md#qoder) | 原生本地插件市场插件，同时覆盖国内版 |
| **GitHub Copilot** | [GitHub Copilot](coding-agents.md#copilot) | 写入 `$COPILOT_HOME` 下的用户 Hook、MCP 配置与 skills |
| **ZCode** | [ZCode](coding-agents.md#zcode) | 合并写入 `~/.zcode/cli/config.json` |
| **Kimi Code** | [Kimi Code](coding-agents.md#kimicode) | `$KIMI_CODE_HOME` 下的原生托管插件 |
| **Antigravity（`agy` / Desktop）** | [Antigravity](coding-agents.md#antigravity) | 桌面应用与 `agy` CLI 共用一个插件 |

### Agent 框架与独立运行时

| 你在用… | 对应文档 | 核心特性 |
|---|---|---|
| **OpenClaw** | [OpenClaw](frameworks.md#openclaw) | 共享流程上下文，历史与压缩由 OpenClaw 原生管理 |
| **Hermes Agent** | [Hermes](frameworks.md#hermes) | 共享流程提供方，支持 HTTP MCP 工具与 Quick Local（旧版含内置提供方） |
| **pi** | [pi](frameworks.md#pi) | 原生扩展，支持 `/viking`、可选压缩接管与密钥封存 |
| **LangChain / LangGraph** | [LangChain / LangGraph](frameworks.md#langchain-langgraph) | `langchain-openviking` 检索器、工具、Store、中间件与会话记录器 |
| **VikingBot** | [VikingBot](vikingbot.md) | OpenViking 内置 Agent，提供 `openviking_rule_search` 等工具 |
| **AstrBot / Open WebUI 等** | [社区插件](frameworks.md#community-plugins) | 社区维护的集成和独立工具服务示例 |

### 零插件与辅助工具

| 你在用… | 对应文档 | 核心特性 |
|---|---|---|
| **直接在飞书 / Slack 等群聊中协作的团队 Agent** | [OpenViking SuperAgent](superagent/overview.md) | OpenViking 自研团队 Agent：把本机 Claude Code/Codex 接入群聊并将全部记忆留在 OpenViking，免装插件 |
| **任何可填模型 Base URL 的客户端** | [OpenViking 网关](gateway/overview.md) | 客户端免安装，由网关自动召回上下文、保存对话并压缩长会话 |
| **Claude Desktop / ChatGPT / Manus 等 MCP 客户端** | [MCP 集成](mcp.md) | 通过 Streamable HTTP 直连 `/mcp`（API Key 或 OAuth 2.1），由模型主动调工具 |
| **任意 Agent Plugins 1.0 客户端** | [Agent Plugins 1.0](plugin-development.md#agent-plugins) | 可移植 `plugin.json` + stdio MCP 代理 + skills（不含生命周期 Hook） |
| **离线或只读导入本地 Agent 日志** | [本地日志导入](log-ingestion.md) | 使用 `openviking-server ingest` 回填历史或增量监听日志，不改动原 Agent |
| **多本地编程 Agent 的桌面可视化管理** | [OpenViking Helper](#openviking-helper) | 桌面控制台，一站式完成接入配置、会话轨迹排查与记忆/技能同步 |

支持安装插件的 Agent 同样可以通过网关接入，两种方式的取舍见 [OpenViking 网关](gateway/overview.md)。

## 集成机制与对比

上述编程 Agent 以及 [OpenClaw](frameworks.md#openclaw)、[Hermes](frameworks.md#hermes)、[pi](frameworks.md#pi) 与 [magpie](plugin-development.md#magpie) 共用同一套 OpenViking 插件流程，统一处理召回、会话初始上下文、捕获、提交和离线重试。各 Agent 客户端只负责桥接自身事件，并在工具 Hook 支持时启用共享的 `viking://` URI 防护。安装方式、身份归属、工具形态与可用生命周期事件仍因客户端而异，完整基线与差异见[插件架构与开发规范](plugin-development.md#capability-baseline)及[宿主差异](plugin-development.md#host-differences)。

完成接入并验证后，可在[检索与召回调优](../guides/retrieval.md)中进一步配置查询扩展、结果压缩与超时策略。

## 安装插件 {#install-the-plugins}

一个安装器即可接入 Claude Code、Codex、Cursor、TRAE、CodeBuddy Code、Qoder CLI、GitHub Copilot、DeepSeek Harness、OpenCode、pi、ZCode、Kimi Code 和 Antigravity。它会自动检测本机已有的 Agent，引导配置 OpenViking 连接信息，并在修改前列出每一项改动：

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash
```

```powershell [Windows PowerShell (Beta)]
irm https://openviking.ai/install.ps1 | iex
```

:::

Windows（Beta）上直接使用系统自带的 PowerShell 即可运行，无需 WSL 或 Git for Windows；缺少 Node.js 22+ 时会主动提示安装。参数选项、卸载命令与 Windows 注意事项见[编程 Agent 集成](coding-agents.md#install)。

## OpenViking Helper {#openviking-helper}

OpenViking Helper（Beta）是面向本地编程 Agent 的桌面控制台，支持 macOS 与 Windows x64。它不会替代 Claude Code、Codex、Cursor、TRAE 或 OpenCode 的原生集成，而是复用同一份 `~/.openviking/ovcli.conf` 配置，提供可视化接入、状态诊断、会话轨迹回放以及本地记忆与技能同步。如果更习惯在终端操作，也可以在 macOS、Linux 或 Windows 上使用[统一安装器](#install-the-plugins)完成同样的接入。

应用界面支持中文与英文，可在 **设置 → 通用 → 界面语言** 随时切换。

### 下载安装

| 平台 | 架构 | 下载链接 |
|---|---|---|
| macOS | Apple Silicon（`arm64`） | [下载 DMG](https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo/7654844610543360265/420238785/0.0.19/darwin-arm64/openviking-helper-0.0.19-arm64.dmg) |
| macOS | Intel（`x64`） | [下载 DMG](https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo/7654844610543360265/420238785/0.0.19/darwin-x64/openviking-helper-0.0.19-x64.dmg) |
| Windows | `x64` | [下载安装程序](https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo/7654844610543360265/420238785/0.0.19/win32-x64/openviking-helper-0.0.19-x64.exe) |

### 快速上手

1. 启动 Helper 后打开 **设置 → 配置**，选择火山引擎托管服务或自建 OpenViking 服务，填写连接信息并测试连通性。
2. 打开 **设置 → Agent 接入**，Helper 会自动检测本机的 OpenViking CLI、Claude Code、Codex、Cursor、TRAE 和 OpenCode。
3. 按需为各 Agent 安装或修复对应的插件、MCP、Hook 或 CLI 集成，并按提示重启 Agent。

![OpenViking Helper 的 Agent 接入页面](/openviking-helper/agent-access.webp)

### 查看会话轨迹与同步记忆

- **会话轨迹**：Helper 可解析 Claude Code、Codex 与 TRAE 的本地会话并按 Agent 和项目展示时间线，用于确认提示词前是否发生召回注入、本轮调用了哪些 MCP 工具、是否完成轮次捕获以及压缩/会话结束提交是否触发。

![OpenViking Helper 的会话时间线](/openviking-helper/session-timeline.webp)

- **记忆与技能管理**：按 Agent 和项目汇总本地 memory、rule 文件与 `SKILL.md` 技能，支持查看路径与同步状态、按需同步到当前 OpenViking 服务，并直接浏览服务端的记忆分类。

![OpenViking Helper 的本地记忆管理页面](/openviking-helper/memory-overview.webp)

> **隐私提示**：Helper 仅在本地读取相关 Agent 配置与会话数据以展示状态和轨迹；只有执行同步或使用服务端能力时，选中内容才会发送到当前激活的 OpenViking 服务。同步前请确认服务地址并检查是否包含敏感信息。
