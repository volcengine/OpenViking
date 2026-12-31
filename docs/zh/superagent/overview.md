---
description: "介绍 OpenViking SuperAgent 的定位、整体架构、消息处理流程、支持的 Runtime 与渠道，以及与 Agent 插件和 OpenViking 上下文 API 的选型对比。"
---

# OpenViking SuperAgent

OpenViking SuperAgent（命令 `ovsa`）是 OpenViking 面向团队协作场景的本地 Agent 运行框架：它跑在你自己的电脑或云主机上，把本机已经登录好的 Claude Code、Codex 等编程 Agent 接入飞书、Slack、微信等聊天工具。团队成员在群聊或私聊里提出需求，它在你指定的工作区里读代码、跑测试、写文档，再把结果发回原来的对话。

系统职责拆得很清楚：**OpenViking 负责记，SuperAgent 负责说和调度。** 所有群聊、私聊、邮件与会议纪要都同步存进实例自己的 OpenViking 用户空间，切换会话、更换编程 Agent 或重启进程后上下文都能接上；SuperAgent 负责判断每条群消息要不要唤醒模型、该不该开口、哪些活交给后台并行执行，以及发送前的权限与新鲜度检查。

## 它和别的聊天机器人有什么不同 {#what-is-different}

把本地编程 Agent 接到聊天工具里的方案并不少见。面向真实的多人团队群聊，SuperAgent 额外解决了下面六个问题：

| 能力 | 具体表现与机制 |
| --- | --- |
| **跨群与跨平台记忆连续** | 所有群聊、私聊、邮件与会议纪要同步进实例专属的 OpenViking 空间。周一在飞书研发群里定下来的方案，周三在微信私聊里追问进度，它能直接接上。详见 [记忆](./memory.md) 与 [记忆与上下文连续性](./memory-continuity.md)。 |
| **按人隔离偏好** | 群里有人说“以后用英文回我”，偏好记在这个人的渠道身份哈希下，只对他本人生效；主人（owner）的偏好作为全局常驻规则在所有渠道生效。 |
| **知道什么时候开口，也不发过时回复** | 进入模型的每条消息都要有明确结果：回复、派后台任务，或显式沉默（`stay_silent`）。别人已经答了、两人私下对话、纯道谢都不出声；发送前还会再查一次当前会话，刚出现新消息就拦下重想。详见 [Freshness Fence 与逐条决策](./freshness-and-decisions.md)。 |
| **按群设置叫醒方式** | 公告大群可以只在被 `@` 时叫醒，核心业务群交给小模型判断相关再叫醒，答疑群每条都看。没叫醒主模型的消息仍然存进 OpenViking，下次开口时自动带入最近讨论。详见 [群聊消息门控](./message-gating.md)。 |
| **多人同时提问，并行干活不漏人** | 前台 Router 保持轻量，能快速答的当场回复，查日志、改代码等耗时任务派给后台 Worker 并行执行（默认 3 个常规槽 + 1 个追问预留槽），做完各自回给提问者。详见 [Router 与 Worker 调度架构](./router-and-workers.md)。 |
| **代码与凭证留在本机** | 仓库代码、内网工具、CLI 登录态全部留在你自己的机器上，只有标准化后的聊天消息进出。 |

## 一次对话里发生了什么 {#how-it-works}

![OpenViking SuperAgent 整体架构：左侧多渠道 Connector 子进程将消息标准化接入，中间 Core 守护进程负责入站账本、门控、收件箱、全局 Router 与 ActionService 唯一出口，底部 OpenViking 托管长期记忆，右侧后台 Worker 池并行执行任务](/superagent/01-overall-architecture.zh.svg)

以研发群里的一个常见场景为例：小陈在群里 `@bot` 说“帮我查下这个 PR 的 CI 为什么挂了”。这条消息在系统里按五步流转：

1. **Connector 收消息**：每个聊天渠道运行在独立的子进程里，把飞书、Slack、微信、邮件等不同平台的事件转换成统一格式交给 Core；单个渠道断线重连不影响其他渠道。
2. **Core 入账与把关**：Core 守护进程校验发送者身份与会话类型，去重并记录每条输入，按该群配置决定是否唤醒主模型，把对话异步同步进 OpenViking，并在送入模型前附上主人与发言人的偏好。
3. **Router 做决定**：前台全局 Router 会话逐条处理输入。简单问题当场回复；查 CI 需要切分支、看日志、跑测试，Router 创建后台任务并发出简短回执，立刻腾出手继续响应其他群的消息。
4. **Worker 隔离干活**：后台 Worker 在独立目录和独立 CLI 会话中完成排查，把结论、草稿和产物路径通过结构化报告交回 Router。
5. **Core 统一发出回复**：只有 Router 能对外发言，Worker 没有发消息权限。无论结果来自哪个后台 Worker，最终回复都经过 Core 的同一个出口（ActionService），统一完成权限检查、发送前新鲜度核对以及防重发占位。

想了解整体架构与 DeepSeek Super-agent 原型的详细对比，见 [与 DeepSeek Super-agent 原型的对比](./deepseek-comparison.md)。

## 支持的 runtime 和渠道 {#runtimes-and-channels}

- **Runtime（实际执行任务的编程 Agent）**：Claude Code、Codex、TRAE CLI（TraeX）、Pi（随安装包附带）、OpenCode、Antigravity、GitHub Copilot CLI、Factory Droid、Qoder、DeepSeek Harness。在 `ovsa setup` 中任选其一，运行后随时可在主人私聊里用 `/runtime` 切换，前台回消息和后台干活也可以分别指定不同 Runtime 和模型。
- **聊天渠道**：飞书 / Lark、Slack、微信、QQ（官方机器人，或通过 OneBot 接入个人号）、Telegram、钉钉群、邮件，并支持通过外部 Connector 接入其他聊天工具。同一个实例可同时连多个渠道并共享记忆，详细差异见 [聊天渠道](./channels.md)。
- **运行平台**：macOS、Linux、WSL2（x64 或 arm64），以及 Windows 10/11 x64（预览版）。

## SuperAgent、Agent 插件和网关怎么选 {#superagent-plugin-or-gateway}

![三种接入方式对比：SuperAgent 面向团队聊天协作并由 Core 统一写入带说话人的记忆；Agent 插件面向个人终端编程会话；OpenViking 上下文 API 为任何支持 Base URL 的客户端提供代理记忆；SuperAgent 与终端插件可在同一台机器共存](/superagent/11-integration-modes.zh.svg)

三者底层读写的都是 OpenViking，选哪一种取决于使用人群和入口：

| 对比项 | SuperAgent | [Agent 插件](../agents/overview.md) | [OpenViking 上下文 API](../agents/gateway/overview.md) |
| --- | --- | --- | --- |
| **适用形态** | 在团队聊天工具里干活的协作 Agent | 给你自己在终端里用的编程 Agent 加记忆 | 给任何可配置 Base URL 的客户端加记忆 |
| **谁在使用** | 接入的私聊与群聊里的团队成员 | 本机终端里的你本人 | 接入网关的各类客户端 |
| **记忆怎么写** | 由 SuperAgent 统一写入，区分说话人并按人存偏好 | 插件跟随终端 Agent 的生命周期写入 | 网关在每轮调用结束后自动写入 |
| **和已装插件的关系** | 启动外部 CLI 时自动关闭其自带的 OpenViking 插件，避免重复读写 | 仅作用于终端会话 | 可与插件按需组合使用 |

如果你已经在终端里配合 OpenViking 插件使用 Claude Code，同时希望同事在飞书或 Slack 群里也能找它协作，直接安装 SuperAgent 即可。两者可以装在同一台机器上：SuperAgent 拉起 Claude Code 时会临时关闭它的 OpenViking 插件，而你自己开终端用 Claude Code 时插件不受影响。

## 开始之前 {#before-you-start}

安装前先准备好三样东西：

- **一个可访问的 OpenViking 服务**：本地或远端均可，`ovsa setup` 会自动检测本机已有配置（如 `~/.openviking/ovcli.conf`）。尚未部署的话，先按 [快速开始](../getting-started/quickstart.md) 搭建，或使用[火山引擎或 BytePlus 托管的 OpenViking](../operate/deployment/cloud-providers.md)。
- **至少一个已登录的 Runtime**：例如已登录的 Claude Code 或 Codex。本机暂未安装其他编程 Agent 时，也可以直接使用随安装包附带的 Pi 配置模型。
- **一个聊天账号或机器人凭证**：飞书需要手机号注册账号或企业账号；其他渠道按 `ovsa setup` 引导准备凭证。

准备就绪后继续阅读 [安装与配置](./install.md)。

> **注意**：任何接入的聊天会话都可以让 SuperAgent 在你指定的工作区里读写文件和执行命令，只接入你信任的私聊和群。
