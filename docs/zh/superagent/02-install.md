---
description: 安装 OpenViking SuperAgent，用 ovsa setup 连上 OpenViking、选 runtime、接入聊天渠道，并确认它能收发消息。
---

# 安装与配置

装好以后，你会有一个跑在本机的 SuperAgent 实例（第一个实例叫 `primary`），在飞书等聊天里给它发消息，它会在你指定的工作区里干活并回复。

## 准备 {#prerequisites}

| 项目 | 要求 |
| --- | --- |
| 系统 | macOS / Linux / WSL2（x64 或 arm64），需要 `sh`、`curl`、`tar` 和 `sha256sum`（或 `shasum`），不支持 musl / Alpine。Windows 10/11 x64（预览版）需要 PowerShell 5.1 或 7，普通用户账号即可，不需要管理员权限。Node、npm、PM2 和 lark-cli 都随安装包附带。 |
| OpenViking | 一个能访问的 OpenViking 服务，本地或远程都行。准备好地址和凭证，或者在 setup 里导入已有配置。没有的话先看[快速开始](../getting-started/02-quickstart.md)。 |
| Runtime | 至少一个能用的编程 Agent，见下表。 |
| 聊天账号 | 飞书需要手机号注册的账号或企业账号，用豆包账号登录的飞书拿不到应用凭证（`tenant_access_token`）。其他渠道按 setup 的提示准备机器人凭证。 |

各 runtime 要提前做的事：

| Runtime | 准备 |
| --- | --- |
| Claude Code | 安装 2.1.259 或更新的版本并登录 |
| Codex | 安装 Codex CLI 并登录 |
| TRAE CLI（TraeX） | 安装支持 `app-server` 的版本并登录 |
| Pi | 随安装包附带；会复用 `~/.pi/agent` 里的模型配置。没有配置的话，装完运行 `ovsa pi`，在里面 `/login` |
| OpenCode | 安装 1.x（1.15.7 或更新）并登录，暂不支持 2.x |
| Antigravity | 安装 `agy` CLI 并登录 |
| GitHub Copilot | 安装 `copilot` CLI 并运行 `copilot login`，需要登录 GitHub 账号 |
| Factory Droid | 安装 `droid` 并登录，或设置 `FACTORY_API_KEY` |
| Qoder | 安装 `qoderclicn`（国际版是 `qodercli`）并登录 |
| DeepSeek Harness | 自行安装 `dsh` 0.2.x（Node 24.9+），模型路由用 `ovsa dsh model` 管理 |

API Key 不要写进 `config.json`，也不要提交到代码仓库。

## 安装 {#install}

::: code-group

```bash [macOS / Linux / WSL2]
curl -fsSL https://openviking.ai/superagent/install | sh
```

```powershell [Windows PowerShell（预览）]
irm https://openviking.ai/superagent/install.ps1 | iex
```

:::

安装包同时发布在北京的 TOS 和 [GitHub Releases](https://github.com/volcengine/OpenViking/releases)，安装脚本两边一起请求，用先响应的那个，下载后校验 SHA-256，装到 `~/.ov-superagent/releases/`。也可以直接用 TOS 上的安装脚本：

```bash
curl -fsSL https://ovrelease.tos-cn-beijing.volces.com/superagent/install.sh | sh
# 指定版本
curl -fsSL https://ovrelease.tos-cn-beijing.volces.com/superagent/releases/<version>/install.sh | sh -s -- --version <version>
```

第一次交互式安装会直接进入 `ovsa setup`。如果终端找不到 `ovsa`，重开一个终端，或者直接用 `~/.ov-superagent/bin/ovsa`。`ov-superagent` 是 `ovsa` 的别名，两个都能用。

## 用 setup 配置第一个实例 {#setup}

```bash
ovsa setup
```

向导分四步。任何一步按左方向键或 Esc 可以回到上一步，之前的答案会保留。

1. **连接 OpenViking**：选一个检测到的配置，或者填本地 / 远程的地址和凭证，验证通过才能继续。每个实例会在 OpenViking 里有自己的用户身份。
2. **配置 Agent**：设名字和工作区，选一个可用的 runtime。工作区就是它干活的目录，建议单独建一个，不要指向 SuperAgent 自己的安装目录。
3. **接入聊天**：选一个或多个渠道并授权。接了多个渠道时，再选一个主渠道，主动通知和邮件审批都发到这里。邮件不能单独用，必须搭配一个聊天渠道。
4. **确认能收发**：保存后服务启动，飞书机器人会先打个招呼，你回一句，确认收消息也正常。

飞书有两次扫码：第一次创建或选择一个应用，SuperAgent 会按需申请权限、订阅长连接事件；第二次是你本人授权。也可以手动填 App ID 和 App Secret。已有的应用必须用长连接接收事件，而且不能同时被另一个机器人服务监听，否则消息会被随机分走。

setup 还会问两件事：

- **是否允许它以你的身份搜索和读取飞书消息**：允许后，它能搜到你所在、但机器人没加入的群。不允许的话，它只能看到机器人自己加入的群和私聊。授权之前先想清楚范围。
- **隐私确认**：列出它可能以你的身份读写哪些数据（文档、日历、聊天记录等），你勾选允许的项，再输入“同意”。之后可以在 setup 的“其他设置”里改。

其他渠道的接入步骤见[聊天渠道](./03-channels.md)。

## 确认它在工作 {#verify}

在私聊里给它发一个具体的任务，例如：

> 看一下你工作区里的项目，说说怎么启动，再跑一下测试看能不能过。

收到回复、并且工作区里确实有对应的结果，才算接通。进程在线不代表消息能收发。

终端里可以看状态和日志：

```bash
ovsa status          # 所有实例的状态
ovsa logs primary    # 跟踪 primary 实例的日志
```

浏览器打开 `http://127.0.0.1:3737` 是本地控制台，能看到每条消息的处理过程、后台任务、记忆和定时器，见[运维](./07-operations.md#console)。

## 聊天里的常用命令 {#chat-commands}

在和它的私聊里发：

| 命令 | 作用 |
| --- | --- |
| `/help` | 列出可用命令 |
| `/status` | 当前 runtime、模型、会话和后台任务的状态 |
| `/runtime` | 查看或切换 runtime（前台回消息和后台干活可以分开选） |
| `/model`、`/effort` | 查看或切换当前 runtime 的模型和推理强度，下一轮生效 |
| `/new` | 开一个新会话，记忆还在 OpenViking 里 |
| `/tasks` | 后台任务列表；`/tasks t12` 看某个任务的详情，`/tasks stop t12` 停掉它 |
| `/primary` | 把当前渠道设为主渠道 |

飞书上命令的回复是卡片，其他渠道回文本。在飞书群里 @ 它，可以用只读的 `/help`、`/status`、`/tasks` 和 `/task`；其他命令只在主人的私聊里有效。Slack 会拦截斜杠命令，要在前面加一个空格，例如 ` /new`。

## 常见问题 {#troubleshooting}

| 现象 | 检查 |
| --- | --- |
| OpenViking 验证失败 | 地址、网络和凭证；私有服务要能从运行 SuperAgent 的机器访问到 |
| 没有可选的 runtime | 对应 CLI 是否已登录；或者运行 `ovsa pi` 给附带的 Pi 配一个模型 |
| 飞书收不到消息 | 是否用长连接、是否订阅了消息事件、应用版本是否已发布或审批、是否有别的机器人服务在监听同一个应用 |
| 能收消息但工具报权限错误 | 应用权限和你本人的授权，运行 `ovsa login lark` 可以检查并补齐 |
| 启动或附件处理失败 | 看 `ovsa logs primary` |

## 从旧版本迁移 {#migrate-from-pre-release}

早期预览版装在 `~/.vika`、`~/.ovsa` 或 `~/.superagent`，不会自动迁移。安装脚本会停掉它们的进程和开机自启，再全新安装到 `~/.ov-superagent`；旧目录保留，确认不需要以后自己删掉。
