---
description: OpenViking SuperAgent 把你电脑上的编程 Agent 带进飞书、Slack 等团队聊天，记忆存进 OpenViking，群里知道什么时候该开口。
---

# OpenViking SuperAgent

OpenViking SuperAgent（命令 `ovsa`）是 OpenViking 自己的团队 Agent：记得住团队的事，也懂得何时开口。它跑在你自己的电脑或云主机上，把本机已经登录好的 Claude Code、Codex 等编程 Agent 接进飞书、Slack、微信等聊天。有人在群里或私聊里提需求，它在你的工作区里干活，结果回到同一个对话。

分工很简单：OpenViking 管记，SuperAgent 管说。所有聊天、邮件和会议纪要都存进同一个 OpenViking，换会话、换 runtime、重启之后都接得上；SuperAgent 负责判断每条消息要不要回、交给谁做、什么时候发出去。

## 它和别的聊天机器人有什么不同 {#what-is-different}

把本机 Agent 接进聊天工具，已经有不少工具能做到。SuperAgent 多做了下面这些：

| 能力 | 具体是怎么回事 |
| --- | --- |
| 跨对话的记忆 | 每个群、私聊、邮件和会议纪要都同步进实例自己的 OpenViking。周一在 A 群讨论的结论，周三在 B 群被问到时它能接上。 |
| 按人记偏好 | 谁说“以后回我用英文”，就记在这个人名下，只对这个人生效。主人（owner）的偏好是它的常驻规则。见[记忆](./05-memory.md)。 |
| 知道什么时候开口 | 每条消息都要有一个决定：回复、交给后台任务，或者不回。别人已经答了、两个人在聊天、只是道谢，它都不出声。发送前再看一眼会话，有新消息就重新判断。 |
| 每个群单独设叫醒方式 | 有的群只在被 @ 时叫醒它，有的群让一个小模型判断相关才叫醒，有的群每条都看。没叫醒它的消息也存进记忆，开口时接得上前面的讨论。见[群聊行为与边界](./04-groups-and-boundaries.md)。 |
| 几个人同时问，一个不漏 | 前台的 router 对每条消息逐一做决定，能直接答的马上答，要查、要写代码的交给后台 worker 并行去做，做完各自回给提问的人。 |
| 机器在你手里 | 代码、凭证和本地工具都留在你的机器上，只有聊天消息进出。 |

## 一次对话里发生了什么 {#how-it-works}

1. **Connector 收消息**：每个渠道一个子进程，把飞书、Slack、微信、邮件等来的消息统一成一条输入。
2. **Core 把关**：daemon 校验身份和权限、去重、记下每条输入，决定一条群消息要不要叫醒模型，把对话同步进 OpenViking，并附上发送人和主人的偏好。
3. **Router 做决定**：前台会话逐条处理，能直接答的直接答，需要动手的创建任务。
4. **Worker 干活**：后台会话（默认 3 个并行）在工作区里干活，把结果交回 Router。
5. **Core 发出回复**：Router 的回复经过 Core 发出，权限、新鲜度和防重复的检查都在这一步。

只有 Router 跟人说话，worker 只交报告。所以不管结果来自哪个 worker，发送前的检查都一样：消息是不是发给对的人、会话里有没有更新的消息、有没有重复发送。

## 支持的 runtime 和渠道 {#runtimes-and-channels}

**Runtime**（真正干活的编程 Agent）：Claude Code、Codex、TRAE CLI（TraeX）、Pi（随安装包附带）、OpenCode、Antigravity、GitHub Copilot CLI、Factory Droid、Qoder、DeepSeek Harness。用哪个由你在 setup 里选，之后可以在私聊里用 `/runtime` 切换，回消息和后台干活也可以用不同的 runtime。

**渠道**：飞书 / Lark、Slack、微信、QQ（官方机器人，或通过 OneBot 用个人号）、Telegram、钉钉群、邮件。一个实例可以同时接多个渠道，共用一份记忆。各渠道的差别见[聊天渠道](./03-channels.md)。

**系统**：macOS、Linux、WSL2（x64 或 arm64），Windows 10/11 x64（预览版）。

## SuperAgent、Agent 插件和网关怎么选 {#superagent-plugin-or-gateway}

三者读写的都是 OpenViking 记忆，差别在于你要的是什么：

| | SuperAgent | [Agent 插件](../agent-integrations/01-overview.md) | [OpenViking 网关](../guides/15-gateway.md) |
| --- | --- | --- | --- |
| 你得到什么 | 一个在聊天里干活的团队 Agent | 给你在终端里用的 Agent 加上记忆 | 给任何能填 Base URL 的客户端加上记忆 |
| 谁在用 | 群里和私聊里的所有人 | 你自己 | 接入网关的客户端 |
| 记忆怎么写 | SuperAgent 统一写，按说话人记录，按人存偏好 | 插件跟随 Agent 的事件写 | 网关在每轮结束时写 |
| 和已装插件的关系 | 它启动的 runtime 不加载 runtime 自己的 OpenViking 插件，避免重复读写 | — | 可以和插件混用 |

已经在终端里用 Claude Code 加 OpenViking 插件，又想让同事在群里也能找它干活，就用 SuperAgent。两者可以装在同一台机器上：SuperAgent 启动 Claude Code 时会关掉这个插件，你在终端里照常用。

## 开始之前 {#before-you-start}

- **一个可用的 OpenViking 服务**：本地或远程都行，setup 会检测本机已有的配置（例如 `~/.openviking/ovcli.conf`）。还没有的话，先按[快速开始](../getting-started/02-quickstart.md)部署，或者用火山引擎托管的 OpenViking。这一步不能跳过。
- **一个登录好的 runtime**：例如已经登录的 Claude Code 或 Codex。都没有的话，可以用随包附带的 Pi 配一个模型。
- **一个聊天账号**：飞书需要手机号注册的账号或企业账号，其他渠道按 setup 的提示准备机器人凭证。

准备好以后看[安装与配置](./02-install.md)。

> **注意**：接进来的聊天都能让它在你的工作区里读写文件、运行命令。只接你信任的私聊和群。
