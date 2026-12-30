---
description: "安装 OpenViking SuperAgent，了解本机目录结构、Runtime 准备条件、ovsa setup 四步接入向导、常用私聊命令与排障方式。"
---

# 安装与配置

完成本页步骤后，你的机器上会运行一个名为 `primary` 的 SuperAgent 实例。在飞书、Slack 或微信里给它发消息，它会在你指定的工作区中执行任务并把结果发回对话。

## 准备 {#prerequisites}

| 项目 | 要求 |
| --- | --- |
| **操作系统与基础依赖** | macOS / Linux / WSL2（x64 或 arm64），需具备 `sh`、`curl`、`tar` 和 `sha256sum`（或 `shasum`），暂不支持 musl / Alpine。Windows 10/11 x64（预览版）需 PowerShell 5.1 或 7，普通用户权限即可，不需要管理员权限。Node、npm、PM2 和 lark-cli 均随安装包附带，无需单独安装。 |
| **OpenViking 服务** | 一个当前机器可访问的本地或远端 OpenViking 服务，准备好地址与凭证（或由向导导入已有配置）。尚未部署见 [快速开始](../getting-started/quickstart.md)。 |
| **编程 Agent（Runtime）** | 至少准备一个可用的编程 Agent，具体前置条件见下表。 |
| **聊天账号** | 飞书需使用手机号注册账号或企业账号；通过豆包账号登录的飞书无法获取应用凭证（`tenant_access_token`）。其他渠道按 `ovsa setup` 提示准备凭证。 |

各 Runtime 需要提前完成的准备：

| Runtime | 安装与登录要求 |
| --- | --- |
| **Claude Code** | 安装 2.1.259 或更新版本并完成登录 |
| **Codex** | 安装 Codex CLI 并登录。Windows 也可直接使用 Microsoft Store 版 Codex 自带的 CLI。已有配置如需跟随桌面版升级，可把 `config.json` 中带版本号的 WindowsApps 路径改为 `"CODEX_BIN": "codex:windows-app"`（位于 `env` 下）。 |
| **TRAE CLI（TraeX）** | 安装支持 `app-server` 的版本并完成登录 |
| **Pi** | 随安装包附带，直接复用 `~/.pi/agent` 下的模型配置；如尚未配置，安装后运行 `ovsa pi` 并执行 `/login` |
| **OpenCode** | 安装 1.x（1.15.7 或更新版本）并登录，暂不支持 2.x |
| **Antigravity** | 安装 `agy` CLI 并完成登录。在 Windows 上，安装或卸载 CLI 后请刷新实例设置，重新检测本机命令。检测到命令后仍需确认登录状态。 |
| **GitHub Copilot** | 安装 `copilot` CLI 并执行 `copilot login`，需登录 GitHub 账号 |
| **Factory Droid** | 安装 `droid` 并登录，或配置环境变量 `FACTORY_API_KEY` |
| **Qoder** | 安装 `qoderclicn`（国际版为 `qodercli`）并完成登录 |
| **DeepSeek Harness** | 自行安装 `dsh` 0.2.x（需要 Node 24.9+），模型路由通过 `ovsa dsh model` 管理 |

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

![安装链路、本地目录结构与四步配置向导：上半部分展示双源下载、SHA-256 校验、~/.ov-superagent 目录布局与独立工作区隔离；下半部分展示 ovsa setup 的四步配置与收发验证流程](/superagent/12-install-and-setup-flow.zh.svg)

## 用 setup 配置第一个实例 {#setup}

```bash
ovsa setup
```

配置向导包含四个步骤。在任意一步按左方向键或 `Esc` 都可以返回上一步修改，此前填写的内容会自动保留：

1. **连接 OpenViking**：选择自动检测到的本机配置，或手动填写本地 / 远端地址与凭证，校验通过后继续。每个实例会在 OpenViking 里拥有独立的用户身份。
2. **配置 Agent**：设置实例名称、工作区路径和默认 Runtime。工作区用于存放代码仓库与后台任务目录，建议单独新建一个目录，不要指向 `~/.ov-superagent/` 安装目录。
3. **接入聊天渠道**：勾选并授权一个或多个聊天渠道。同时接入多个渠道时需指定一个主渠道，用于接收主动通知和外发邮件审批；邮件不能单独启用，必须搭配一个聊天渠道。
4. **验证收发**：保存配置后守护进程启动。飞书机器人会先主动发一条问候消息，你在聊天里回复一句即可确认双向收发正常。

接入飞书时需要扫码两次：第一次创建或选择飞书应用，SuperAgent 会按需申请权限并配置长连接事件订阅；第二次是你本人身份授权。也可以改为手动填写 App ID 与 App Secret。若复用已有飞书应用，必须启用长连接模式，且不能同时被另一套机器人服务监听，否则平台会把消息随机分流到不同服务。

向导还会明确询问两项授权边界：

- **是否允许以你的身份搜索和读取飞书消息**：开启后，它能搜索你所在但机器人未加入的群；关闭时，它只能看到机器人自己加入的群和私聊。授权前先确定你希望开放的范围。
- **隐私确认**：逐项列出它可能以你的身份读写的飞书数据（文档、日历、聊天记录等），勾选允许项后输入“同意”。后续可随时在 `ovsa setup` 的“其他设置”里调整。

其余渠道（Slack、微信、QQ、OneBot、Telegram、钉钉、邮件）的接入方式见 [聊天渠道](./channels.md)。

## 确认它在工作 {#verify}

不要只看进程是否在线，直接在私聊里给它发一个会在工作区里产生实际动作的任务，例如：

> 看一下你工作区里的项目，说说怎么启动，再跑一下测试看能不能过。

收到准确回复、并且工作区里确实执行了相应检查，才算端到端接通。

在终端里可以随时检查实例状态和实时日志：

```bash
ovsa status          # 查看所有实例状态
ovsa logs primary    # 跟踪 primary 实例日志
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
| 向导里没有可选的 Runtime | 确认对应 CLI 已在当前机器完成登录；或运行 `ovsa pi` 为随包附带的 Pi 配置模型 |
| 飞书收不到消息 | 核对应用是否启用长连接、是否已订阅消息事件、应用版本是否发布或通过审批，以及是否有其他机器人服务在监听同一应用 |
| 能收消息但调用飞书工具报权限错误 | 检查应用权限与个人授权，执行 `ovsa login lark` 可自动检测并补齐缺失授权 |
| 服务启动或附件处理报错 | 查看 `ovsa logs primary` 定位具体错误 |

## 从旧版本迁移 {#migrate-from-pre-release}

早期预览版安装在 `~/.vika`、`~/.ovsa` 或 `~/.superagent`，不支持原地自动迁移。安装脚本会自动停掉旧版进程并移除旧开机自启项，再全新安装到 `~/.ov-superagent`；旧目录保持不动，确认不再需要后手动删除即可。
