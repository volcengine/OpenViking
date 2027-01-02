---
description: "安装 OpenViking SuperAgent，了解本机目录结构、Runtime 准备条件、用 ovsa setup 三步接好、常用私聊命令与排障方式。"
---

# 安装与配置

完成本页步骤后，你的机器上会运行一个 SuperAgent 实例，它有自己的名字（例如 Bob）。在飞书、微信或 Slack 里给它发消息，它会在自己的工作区里干活，并把结果发回对话。

## 准备 {#prerequisites}

| 项目 | 要求 |
| --- | --- |
| **操作系统与基础依赖** | macOS / Linux / WSL2（x64 或 arm64），需具备 `sh`、`curl`、`tar` 和 `sha256sum`（或 `shasum`），暂不支持 musl / Alpine。Windows 10/11 x64（预览版）需 PowerShell 5.1 或 7，普通用户权限即可，不需要管理员权限。Node、npm、PM2 和 lark-cli 均随安装包附带，无需单独安装。 |
| **OpenViking** | 火山引擎 OpenViking 的一个 API Key，或者自己部署的 OpenViking 的地址。这台机器上已有连接时会直接沿用。想自己部署见 [快速开始](../getting-started/quickstart.md)。 |
| **编程 Agent（Runtime）** | 至少一个装好并登录的编程 Agent，见下表。有多个时 setup 自己选，之后用 `/runtime` 随时换。 |
| **聊天账号** | 飞书需使用手机号注册账号或企业账号；通过豆包账号登录的飞书无法获取应用凭证（`tenant_access_token`）。其他渠道按 `ovsa setup` 提示准备凭证。 |

各 Runtime 需要提前完成的准备：

| Runtime | 安装与登录要求 |
| --- | --- |
| **Claude Code** | 安装并完成登录。最低 2.1.259，建议用最新版 |
| **Codex** | 安装 Codex CLI 并登录。建议用最新版，旧版本可能无法使用新模型。Windows 也可使用 Microsoft Store 版 Codex 自带的 CLI。要跟随桌面版更新，请将 `config.json` 中的 `env.CODEX_BIN` 设为 `codex:windows-app`。 |
| **TRAE CLI（TraeX）** | 安装支持 `app-server` 的版本并完成登录 |
| **Pi** | 随安装包附带，直接复用 `~/.pi/agent` 下的模型配置；如尚未配置，安装后运行 `ovsa pi` 并执行 `/login` |
| **OpenCode** | 安装 1.x（1.15.7 或更新版本）并登录，暂不支持 2.x |
| **Antigravity** | 安装 `agy` CLI 并完成登录。在 Windows 上，安装或卸载 CLI 后请刷新实例设置，重新检测本机命令。检测到命令后仍需确认登录状态。 |
| **GitHub Copilot** | 安装 `copilot` CLI 并执行 `copilot login`，需登录 GitHub 账号 |
| **Factory Droid** | 安装 `droid` 并登录，或配置环境变量 `FACTORY_API_KEY` |
| **Qoder** | 安装 `qoderclicn`（国际版为 `qodercli`）并完成登录 |
| **DeepSeek Harness** | 自行安装 `dsh` 0.2.x（需要 Node 24.9+），模型路由在 `ovsa setup` 里添加 |

setup 和 `ovsa upgrade` 不会更新 Codex 和 Claude Code。不是最新版时效果会差一些，setup 会提示，请自己更新（`codex update`、`claude update`，或用安装它的包管理器）。

不要把 API Key 直接写进 `config.json`，也不要提交到代码仓库。

![多 Runtime 驱动与前后台引擎分工：左侧为主人私聊中的 /runtime、/model、/effort 等控制命令，中间为 Core 驱动层将前台 Router 会话与后台 Worker 池分开并自动关闭各 CLI 自带的 OpenViking 插件，右侧列出本机支持的 10 种 Coding Agent](/superagent/13-runtime-adapter-topology.zh.svg)

## 安装 {#install}

::: code-group

```bash [macOS / Linux / WSL2]
curl -fsSL https://openviking.ai/superagent/install | sh
```

```powershell [Windows PowerShell（预览）]
irm https://openviking.ai/superagent/install.ps1 | iex
```

:::

安装包同时发布在北京 TOS 和 [GitHub Releases](https://github.com/volcengine/OpenViking/releases)。安装脚本并发请求两处下载源并选用先响应的一方，下载后校验 SHA-256，解压安装到 `~/.ov-superagent/releases/`。如果需要直接从 TOS 安装或固定版本：

```bash
curl -fsSL https://ovrelease.tos-cn-beijing.volces.com/superagent/install.sh | sh
# 安装指定版本
curl -fsSL https://ovrelease.tos-cn-beijing.volces.com/superagent/releases/<version>/install.sh | sh -s -- --version <version>
```

首次交互式安装结束后会自动进入 `ovsa setup`。如果当前终端找不到 `ovsa` 命令，重开一个终端窗口，或直接执行 `~/.ov-superagent/bin/ovsa`（`ov-superagent` 是同一命令的别名）。

![安装链路、本地目录结构与首次配置：上半部分展示双源下载、SHA-256 校验、~/.ov-superagent 目录布局与独立工作区隔离；下半部分展示 ovsa setup 要你选的三步，以及它自己做完的事](/superagent/12-install-and-setup-flow.zh.svg)

## 用 setup 配置第一个实例 {#setup}

```bash
ovsa setup
```

向导一般只问三件事，其余都有默认值，之后随时能改。按左方向键或 `Esc` 返回上一步。

1. **记忆存在哪个 OpenViking**：这台机器上已有能用的连接，回车就沿用。没有的话选“火山引擎 OpenViking”，到[控制台](https://console.volcengine.com/vikingdb/openviking/)的“用户管理”复制 API Key 贴进来，屏幕上只显示最后几位供你核对。自己部署的填地址，服务需要 Key 时才会再问。
2. **在哪里和它聊天**：默认飞书，也可以选微信、Slack、Telegram 或 QQ。先接一个，其他渠道和邮箱以后再加。
3. **同不同意它用你的身份读写飞书**，只有飞书会问。同意，它能读你能访问的所有数据，也能替你改；不同意，它只能读机器人自己有权访问的数据。这一步要你自己选，直接回车不算同意。每块权限用来做什么、以后怎么改，见 [飞书权限](./lark-permissions.md)。

选好之后浏览器依次打开两个飞书页面：第一个创建机器人，名字和头像在页面上就能改；第二个授权它用你的身份读写飞书，不同意就没有这一个。浏览器打不开时，比如在 ssh 里，终端会给出完整链接，可以直接点，也可以按 `c` 复制。窗口有 150 列、80 行那么大的话，还能按 `q` 显示二维码用手机扫。

剩下的 setup 自己完成：选一个已登录的 Runtime ，启动实例，设为开机自动启动（`ovsa autostart disable` 可以关掉），再等机器人在飞书里跟你打招呼。你回一句，它就知道收发都通了。

没有问你的设置和它们的默认值：

| 设置 | 默认值 | 在哪里改 |
| --- | --- | --- |
| 名字 | Bob、Ken、Alice 这样的名字。OpenViking 里的角色设定写了名字的话用那个 | 创建飞书机器人的页面上直接改。以后先在[开放平台](https://open.feishu.cn/app)的应用里改名字和头像，发布新版本，再用 `ovsa setup` 把这个实例改成一样的名字 |
| 角色 | OpenViking 里已有 `SOUL.md` 就用它，没有就按第 3 问来：同意是 AI 同事，不同意是答疑助手；其他渠道是 AI 同事 | 改 [`SOUL.md`](./memory.md#soul)，或者在私聊里让它改 |
| 工作目录 | `~/superagent-workspace/<实例名>` | `ovsa setup` |
| Runtime 和模型 | 第一个能用的，先看 Codex，再看 Claude Code | 私聊里发 `/runtime`，换了就一直用新的，重启也不变 |
| OpenViking 里的身份 | 你给的 API Key 属于谁就是谁，所以用同一个 Key 打开 OpenViking 就能看到它的记忆。不支持 Root Key，要用普通用户的 API Key | `ovsa setup`，管理员 Key 可以给它单独新建用户 |

其余渠道（Slack、微信、QQ、OneBot、Telegram、钉钉、邮件）的接入方式见 [聊天渠道](./channels.md)。

## 确认它在工作 {#verify}

不要只看进程是否在线，直接在私聊里给它发一个会在工作区里产生实际动作的任务，例如：

> 看一下你工作区里的项目，说说怎么启动，再跑一下测试看能不能过。

收到准确回复、并且工作区里确实执行了相应检查，才算端到端接通。

在终端里可以随时检查实例状态和实时日志：

```bash
ovsa status          # 查看所有实例状态
ovsa logs            # 跟踪日志，有多个实例时在后面写实例名
```

浏览器打开 `http://127.0.0.1:3737` 可进入本机控制台，查看每条消息的处理过程、后台任务进度、记忆同步和定时器状态（详见 [运维](./operations.md#console)）。

## 聊天里的常用命令 {#chat-commands}

在主人与它的私聊里直接发送：

| 命令 | 作用 |
| --- | --- |
| `/help` | 列出可用命令 |
| `/status` | 查看当前 Runtime、模型、会话、群门控与后台任务状态 |
| `/runtime` | 查看或切换 Runtime（可在卡片上把前台回消息与后台干活设为不同引擎） |
| `/model`、`/effort` | 查看或切换当前 Runtime 的模型和推理强度，从下一轮生效，不重建会话 |
| `/new` | 开启新会话，历史记忆仍保留在 OpenViking 中 |
| `/tasks` | 查看后台任务列表；`/tasks t12` 查看详情，`/tasks stop t12` 停止指定任务 |
| `/primary` | 将当前聊天渠道设为主渠道 |

飞书上的命令回复以交互卡片呈现，其他渠道回复纯文本。在飞书群里 `@` 它可以使用只读的 `/help`、`/status`、`/tasks` 和 `/task`；涉及切换引擎、新建会话等变更命令只在主人私聊中生效。Slack 客户端会拦截斜杠命令，发送时在斜杠前加一个空格（例如 ` /new`）。

## 常见问题 {#troubleshooting}

| 现象 | 排查项 |
| --- | --- |
| OpenViking 验证失败 | 检查服务地址、网络连通性与凭证；若 OpenViking 部署在私有网络，需确保运行 SuperAgent 的机器能直接访问 |
| setup 说这台机器上的 agent 都用不了 | 确认对应 CLI 已在当前机器完成登录；或按提示登录随包附带的 Pi |
| 提示某个模型需要更新版本的 Codex | 更新 Codex（`codex update`，或用安装它的包管理器），再运行 `ovsa restart <实例>` |
| Codex 提示 hook 没有 review，担心记忆没存 | 不影响。对话由 SuperAgent 自己写进 OpenViking，不经过 Codex 的 hook |
| 飞书收不到消息 | 核对应用是否启用长连接、是否已订阅消息事件、应用版本是否发布或通过审批，以及是否有其他机器人服务在监听同一应用 |
| 能收消息但调用飞书工具报权限错误 | 检查应用权限与个人授权，执行 `ovsa login lark` 会检测并补齐。飞书不开放的权限补不上，它会列出是哪些，见 [飞书权限](./lark-permissions.md#missing) |
| 服务启动或附件处理报错 | 查看 `ovsa logs` 定位具体错误 |

## 从旧版本迁移 {#migrate-from-pre-release}

早期预览版安装在 `~/.vika`、`~/.ovsa` 或 `~/.superagent`，不支持原地自动迁移。安装脚本会自动停掉旧版进程并移除旧开机自启项，再全新安装到 `~/.ov-superagent`；旧目录保持不动，确认不再需要后手动删除即可。
