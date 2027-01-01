---
description: 对比 OpenViking 各类 Agent 接入方案，涵盖编程 Agent、Agent 框架、MCP 客户端、OpenViking 上下文 API 与 OpenViking Helper。
---

# 选择 Agent 接入方式

OpenViking 可以作为编程 Agent、Agent 框架和聊天客户端的统一上下文后端（记忆、资源与技能）。接入有两条路径：

1. **安装 Agent 插件或扩展**：由编程 Agent 生命周期自动完成会话初始上下文注入、每轮召回、对话捕获和提交，同时暴露 OpenViking 工具。
2. **零插件接入**：通过 [OpenViking 上下文 API](gateway/overview.md)、直连 [MCP](mcp.md) 或[本地日志导入](log-ingestion.md)接入，无需改动客户端。

所有集成都需要连接一个正在运行的 OpenViking 服务。如果尚未部署，请先参考[快速开始](../getting-started/quickstart.md)。本地默认端点为 `http://localhost:1933`，远程部署需要 API Key（见[身份认证](../operate/security/authentication.md)）。

## 选择集成方式

### 编程 Agent（共享流程）

以下编程 Agent 运行同一套 OpenViking 插件流程，并由[统一安装器](#install-the-plugins)部署。装好后自动召回、捕获与提交，并提供服务端 MCP 工具和内置 skill。

| 你在用… | 对应文档 | 核心特性 |
|---|---|---|
| **Claude Code** | [Claude Code](claude-code.md) | 市场插件、状态行、`/openviking-memory:ov`、来源卡片、密钥封存 |
| **Codex / TraeCode CLI 2.0** | [Codex](codex.md) | 市场插件与 Hook 信任机制；TraeCode CLI 2.0 共用同一插件 |
| **Cursor** | [Cursor](cursor.md) | Hook、MCP 工具、常驻 Rule 与内置 skills |
| **TRAE / TRAE CN** | [TRAE](trae.md) | 同一安装器同时支持国际版与国内版 |
| **OpenCode** | [OpenCode](opencode.md) | OpenCode 2 进程内 npm 插件 |
| **DeepSeek Harness（`dsh` / Desktop）** | [DeepSeek Harness](dsh.md) | CLI 与桌面端共用的进程内 Cordis 插件 |
| **CodeBuddy Code** | [CodeBuddy Code](codebuddy.md) | 原生本地插件市场插件 |
| **Qoder CLI（`qodercli` / `qoderclicn`）** | [Qoder CLI](qoder.md) | 原生本地插件市场插件，同时覆盖国内版 |
| **GitHub Copilot** | [GitHub Copilot](copilot.md) | 写入 `$COPILOT_HOME` 下的用户 Hook、MCP 配置与 skills |
| **ZCode** | [ZCode](zcode.md) | 合并写入 `~/.zcode/cli/config.json` |
| **Kimi Code** | [Kimi Code](kimicode.md) | `$KIMI_CODE_HOME` 下的原生托管插件 |
| **Antigravity（`agy` / Desktop）** | [Antigravity](antigravity.md) | 桌面应用与 `agy` CLI 共用一个插件 |
| **MiniMax Code（`mcode`）** | [MiniMax Code](mcode.md) | 合并进 MiniMax Code 用户 Hooks 与 MCP |

### Agent 框架与独立运行时

| 你在用… | 对应文档 | 核心特性 |
|---|---|---|
| **OpenClaw** | [OpenClaw](openclaw.md) | 共享流程上下文，历史与压缩由 OpenClaw 原生管理 |
| **Hermes Agent** | [Hermes](hermes.md) | 共享流程提供方，支持 HTTP MCP 工具与 Quick Local（旧版含内置提供方） |
| **QwenPaw** | [QwenPaw](qwenpaw.md) | 长期记忆后端插件，支持自动召回、`memory_search` 工具和两种提交策略 |
| **pi** | [pi](pi.md) | 原生扩展，支持 `/viking`、可选压缩接管与密钥封存 |
| **LangChain / LangGraph** | [LangChain / LangGraph](langchain-langgraph.md) | `langchain-openviking` 检索器、工具、Store、中间件与会话记录器 |
| **VikingBot** | [VikingBot](../superagent/vikingbot.md) | OpenViking 内置 Agent，提供 `openviking_rule_search` 等工具 |
| **AstrBot / Open WebUI 等** | [社区插件](community-plugins.md) | 社区维护的集成和独立工具服务示例 |

### 零插件与辅助工具

| 你在用… | 对应文档 | 核心特性 |
|---|---|---|
| **直接在飞书 / Slack 等群聊中协作的团队 Agent** | [OpenViking SuperAgent](../superagent/overview.md) | OpenViking 自研团队 Agent：把本机 Claude Code/Codex 接入群聊并将全部记忆留在 OpenViking，免装插件 |
| **任何可填模型 Base URL 的客户端** | [OpenViking 上下文 API](gateway/overview.md) | 客户端免安装，由网关自动召回上下文、保存对话并压缩长会话 |
| **Claude Desktop / ChatGPT / Manus 等 MCP 客户端** | [MCP 集成](mcp.md) | 通过 Streamable HTTP 直连 `/mcp`（API Key 或 OAuth 2.1），由模型主动调工具 |
| **任意 Agent Plugins 1.0 客户端** | [Agent Plugins 1.0](plugin-development.md#agent-plugins) | 可移植 `plugin.json` + stdio MCP 代理 + skills（不含生命周期 Hook） |
| **离线或只读导入本地 Agent 日志** | [本地日志导入](log-ingestion.md) | 使用 `openviking-server ingest` 回填历史或增量监听日志，不改动原 Agent |
| **多本地编程 Agent 的桌面可视化管理** | [OpenViking Desktop](openviking-desktop.md) | 桌面端应用，整合上下文工作台、可视化 Agent 接入、实时召回追踪与本地资产同步 |

支持安装插件的 Agent 同样可以通过网关接入，两种方式的取舍见 [OpenViking 上下文 API](gateway/overview.md)。

## 集成机制与对比

上述编程 Agent 以及 [OpenClaw](openclaw.md)、[Hermes](hermes.md)、[pi](pi.md) 与 [magpie](plugin-development.md#magpie) 共用同一套 OpenViking 插件流程，统一处理召回、会话初始上下文、捕获、提交和离线重试。各 Agent 客户端只负责桥接自身事件，并在工具 Hook 支持时启用共享的 `viking://` URI 防护。安装方式、身份归属、工具形态与可用生命周期事件仍因客户端而异，完整基线与差异见[插件架构与开发规范](plugin-development.md#capability-baseline)及[宿主差异](plugin-development.md#host-differences)。

完成接入并验证后，可在[检索与召回调优](../features/retrieval.md)中进一步配置查询扩展、结果压缩与超时策略。

## 安装插件 {#install-the-plugins}

一个安装器即可接入 Claude Code、Codex、Cursor、TRAE、CodeBuddy Code、Qoder CLI、GitHub Copilot、MiniMax Code、DeepSeek Harness、OpenCode、pi、ZCode、Kimi Code 和 Antigravity。它会自动检测本机已有的 Agent，引导配置 OpenViking 连接信息，并在修改前列出每一项改动：

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash
```

```powershell [Windows PowerShell (Beta)]
irm https://openviking.ai/install.ps1 | iex
```

:::

卸载用同一个安装器，加上 `--uninstall` 即可（`curl -fsSL https://openviking.ai/install | bash -s -- --uninstall`）：它会预先勾选已安装 OpenViking 的 Agent，列出将移除的内容，确认后执行。各 Agent 页面给出了无需交互的卸载命令。

Windows（Beta）上直接使用系统自带的 PowerShell 即可运行，无需 WSL 或 Git for Windows。如果希望通过桌面界面统一管理工作台、多个编程 Agent 与实时召回轨迹，请查看 [OpenViking Desktop](openviking-desktop.md)。

### 缺少依赖时 {#missing-dependencies}

安装器需要 Node.js 18+（Windows 上为 22+）。缺少或版本过低时，安装器会列出将要执行的安装命令，确认后再执行。加上 `--with-dependencies` 则不询问，直接安装；使用 `--yes` 或没有终端时，只有加上这个选项才会安装依赖。

| 平台 | 依赖的安装方式 |
|---|---|
| macOS | 使用 Homebrew；没有 Homebrew 时安装 Node.js 官方安装包，需要输入管理员密码（没有终端时由系统对话框询问） |
| Linux | 使用系统包管理器（`apt-get`、`dnf`、`pacman` 或 `apk`）安装 Node.js 和 `unzip`；没有终端时需要 root 或免密 `sudo` |
| Windows | 为当前用户安装 Node.js LTS，不需要管理员权限 |
