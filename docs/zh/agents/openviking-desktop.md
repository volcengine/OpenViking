---
description: OpenViking 官方桌面端应用，将上下文工作台、本地目录同步、多 Agent 接入管理、实时召回追踪与资产同步整合在同一界面。
---

# OpenViking Desktop

OpenViking Desktop 是 OpenViking 的桌面端应用，把上下文工作台、多 Agent 接入管理与实时运行动态整合在一个界面里。

它不会替代各编程 Agent 本身的集成，而是复用同一套 OpenViking 配置，帮你管理服务连接与知识库内容、一键接入本机或远端开发机上的多个 Agent、批量同步历史会话与本地资产，并直观核对每一轮对话中的记忆召回与提炼结果。如果更习惯在终端操作，也可以在 macOS、Linux 或 Windows 上用[统一安装器](./overview.md#install-the-plugins)完成接入。

OpenViking Desktop 支持 macOS（Apple Silicon / Intel）、Windows（x64）与 Linux（x64 / arm64），提供简体中文与 English 界面及浅色/深色/跟随系统主题，内置自动更新，可在 **设置** 中随时切换。

## 下载

页面打开后会自动拉取最新发布版本；也可以直接使用下方对应平台的安装包。

<DesktopDownloads>

| 平台 | 架构 | 下载（v1.0.47） |
|------|------|-----------------|
| macOS | Apple Silicon（arm64） | [下载 DMG](https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo/7717986537966672170/619557828/1.0.47/darwin-arm64/OpenViking-1.0.47-mac-arm64.dmg) |
| macOS | Intel（x64） | [下载 DMG](https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo/7717986537966672170/619557828/1.0.47/darwin-x64/OpenViking-1.0.47-mac-x64.dmg) |
| Windows | x64 | [下载安装程序（.exe）](https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo/7717986537966672170/619557828/1.0.47/win32-x64/OpenViking-1.0.47-win-x64.exe) |
| Linux | x64 | [下载 AppImage](https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo/7717986537966672170/619557828/1.0.47/linux-x64/OpenViking-1.0.47-linux-x86_64.AppImage) · [下载 .deb](https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo/7717986537966672170/619557828/1.0.47/linux-x64/OpenViking-1.0.47-linux-amd64.deb) |
| Linux | arm64 | [下载 AppImage](https://lf3-cdn-tos.bytegoofy.com/obj/tron-demo/7717986537966672170/619557828/1.0.47/linux-arm64/OpenViking-1.0.47-linux-arm64.AppImage) |

</DesktopDownloads>

## 开始使用

1. 下载并启动与你平台和架构匹配的安装包。
2. 首次启动向导中选择界面语言与外观主题。
3. 连接 OpenViking 服务：支持使用 OpenViking 邮箱账号登录托管工作台，或填写服务地址与 API Key 连接自托管 OpenViking 服务（也可直接导入本机已有的 `~/.openviking/ovcli.conf`），并支持保存多个连接随时切换。
4. 在 **Agent** 页面查看自动发现的本机或远端 SSH 机器上的 AI 工具，一键安装或更新对应集成，然后按提示重启 Agent。
5. 使用左侧导航在 **工作台**、**动态** 和 **Agent** 之间切换，浏览上下文、核对召回与提交记录并同步本地资产。

## 上下文工作台与本地目录同步

**工作台** 提供与 OpenViking 一致的虚拟文件系统视图，你可以直接浏览 `user`、`agent`、`resources`、`system` 目录，在线预览和编辑文档内容，并在顶栏随时切换服务连接、账号与用户作用域。

- 支持导入本地文件与目录到知识库，并可绑定本地目录监听变化自动同步；
- 右侧面板集成 **VikingBot** 与内置 **OpenViking CLI 终端**，可围绕当前目录直接问答或执行 `add-resource`、`add-memory`、`find` 等常用命令。

![OpenViking Desktop 工作台界面](../../images/openviking-desktop/workspace-zh.webp)

## 统一 Agent 接入与资产同步

**Agent** 页面自动检测本机（及已配置的远端 SSH 开发机）上安装的编程工具与智能体，涵盖 Claude Code、Codex、Cursor、TRAE / TRAE CN、Antigravity、OpenCode、GitHub Copilot、pi Coding Agent、DeepSeek Harness、OpenViking CLI 等。

- 一键完成插件、Hook 或 MCP 接入与配置同步，检查当前安装状态和版本更新；
- 按 Agent 分页管理本地 **会话**、**记忆**、**技能（`SKILL.md`）** 以及各工具专属的工程指令与规则文件（如 Codex 的 `AGENTS.md`、Claude Code 的 `.claude/rules` 与自定义命令、Antigravity 工作流等）；
- 按当前连接与作用域隔离同步状态，支持单条同步、勾选近 7 天批量同步或一键全量同步。

![OpenViking Desktop 的 Agent 接入与资产管理页面](../../images/openviking-desktop/agent-hub-zh.webp)

各 Agent 的具体生命周期 Hook、MCP 工具与自动召回行为，仍以对应的集成文档为准。

## 实时动态与记忆影响追踪

**动态** 页面采用双栏链路视图：左侧展示 Agent 的对话轮次，中间展示 Hook 与 OpenViking API 的调用轨迹，右侧呈现 OpenViking 记忆引擎的实际命中与提炼结果。

- 查看每次提问前 `UserPromptSubmit` 召回了哪些记忆与知识资源、注入了多少上下文；
- 查看会话结束或压缩前是否触发 `commit`，以及归档提炼涉及的记忆类型（用户画像 Profile、实体、事件、偏好、案例、轨迹经验）；
- 适合用来确认插件接入是否真实生效，并快速定位配置、Hook 或连接问题。

![OpenViking Desktop 的动态与记忆召回追踪页面](../../images/openviking-desktop/activity-zh.webp)

## 本地数据与隐私

为展示接入状态、会话轨迹与本地资产，OpenViking Desktop 会读取本机（或你显式添加的远端 SSH 机器上）对应 Agent 的配置、日志与记忆文件。OpenViking Desktop 会对其自身连接存储中保存的 API Key 副本进行本地加密；但当你将 API Key 连接同步到 Agent 或 CLI 时，同时会在本机或所选 SSH 机器的 `~/.openviking/ovcli.conf` 中以明文 JSON 字段写入该 Key，供 CLI 与 Agent 插件读取。请妥善保护 `~/.openviking/ovcli.conf` 的文件权限，在共享文件或备份目录时注意排除该配置文件。只有当你主动执行同步或使用服务端能力时，选中内容才会发送到当前激活的 OpenViking 服务。同步前请确认目标服务地址，并检查待同步内容是否包含敏感信息。

## 相关文档

- [集成能力参考](./plugin-development.md)
- [选择 Agent 接入方式](./overview.md)
- [Claude Code 插件](./claude-code.md)
- [Codex 插件](./codex.md)
- [Cursor 集成](./cursor.md)
- [TRAE 集成](./trae.md)
- [Antigravity 集成](./antigravity.md)
- [OpenCode 插件](./opencode.md)
