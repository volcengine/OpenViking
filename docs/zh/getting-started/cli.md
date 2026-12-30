---
description: 安装并配置 ov CLI、管理多环境连接、在终端或 Agent 中浏览 viking:// 目录并执行语义检索。
---

# CLI 入门

`ov` 是 OpenViking 的命令行客户端。它通过 HTTP 访问服务端，单独安装时无需本地 Python 环境或模型配置，资料处理由服务端配置的模型完成。完整子命令参数与多环境脚本化配置见[参考手册：`ov` CLI 参考](../reference/cli/ov.md)和 [CLI 配置与多环境管理](../reference/cli/cli-config.md)。

## 安装与设置语言

先安装 [Node.js](https://nodejs.org/en/download) LTS 版本（自带 `npm`），再全局安装 `@openviking/cli`（`ov lang` 为 `ov language` 的简写别名）：

```bash
npm install -g @openviking/cli
ov language zh-CN   # 或：ov lang zh-CN
ov --version
```

在 Linux RISC-V 上，请从发行版仓库安装 Node.js 和 npm；Node.js 官方目前不提供 `linux-riscv64` 预编译包。

在脚本或 Agent 环境中，也可以通过环境变量 `OPENVIKING_LANG=zh-CN` 或 `OPENVIKING_LANG=en` 指定语言，无需预先保存语言配置；若本地已保存语言设置，则优先于环境变量生效。

## 连接服务

打开连接向导，添加并激活一个命名连接（如 `local` 或 `cloud`）：

```bash
ov config
```

| 服务类型 | 向导连接类型 | 填写说明 |
| --- | --- | --- |
| 本机默认服务 | 自定义（Custom） | URL 填 `http://127.0.0.1:1933`；未开认证时密钥留空 |
| 远程自建服务 | 自定义（Custom） | 填写管理员提供的服务 URL 与 User/Admin Key |
| 火山引擎托管服务 | OpenViking 托管服务 → Volcengine | 使用向导地址并输入控制台获取的 API Key（见[云服务接入指南](../operate/deployment/cloud-providers.md)） |
| BytePlus 托管服务 | OpenViking 托管服务 → BytePlus | 输入实例 API Key |

通过向导输入密钥可避免明文落入终端历史。开启 API Key 认证后，日常读写使用 User/Admin Key，服务管理使用 Root Key（见[身份认证](../operate/security/authentication.md)）。

检查当前连接与服务健康状态（`ov config show` 会隐藏密钥）：

```bash
ov config show
ov config validate
ov health
```

## 浏览、读取与检索

列出资源目录、查看目录树并读取原文：

```bash
ov ls viking://resources
ov tree viking://resources/lighthouse-demo
ov read "<文件 URI>"
```

按语义在指定目录下检索（若尚未导入样例，先完成[快速开始](quickstart.md)）：

```bash
ov find "灯塔项目第一版怎样收集用户反馈？" --uri viking://resources/lighthouse-demo
```

若服务端已通过 `--with-bot` 启用 **VikingBot**，可用 `ov chat` 直接提问（见 [VikingBot](../agents/vikingbot.md)）；托管云服务默认由本地 Agent 调用 `ov find` 与 `ov read` 完成问答。

## 多连接切换与配置文件

同时使用本地与云端服务时，可随时列出并切换命名连接：

```bash
ov config list
ov config switch
ov config show
ov health
```

各环境导入的资料各自保存在对应服务端中；如需跨实例迁移数据，请参考 [OVPack](../features/ovpack.md)。

客户端与服务端配置分别由两个文件维护（详见[客户端配置](../reference/config/client.md)）：

| 配置文件 | 用途 |
| --- | --- |
| `~/.openviking/ovcli.conf` | CLI 当前连接、访问凭据与命令默认值 |
| `~/.openviking/ov.conf` | 自建服务端的模型、存储与运行参数 |

## 常用 CLI 命令

| 用途 | 命令 |
| --- | --- |
| 浏览目录 | `ov ls "<目录 URI>"`、`ov tree "<目录 URI>"` |
| 语义检索 | `ov find "问题" --uri "<目录 URI>"` |
| 读取完整原文 | `ov read "<文件 URI>"` |
| 查看目录概览 | `ov overview "<目录 URI>"` |
| 查询后台任务 | `ov task status <task_id>` |
| 查看帮助 | `ov --help`、`ov <命令> --help` |

完整子命令清单与脚本化多环境配置见 [`ov` CLI 参考](../reference/cli/ov.md)与[CLI 配置与多环境管理](../reference/cli/cli-config.md)。

## 让 Agent 帮你配置 `ov`

复制以下提示词并补充服务类型、连接名称和自建地址，即可让 Agent 完成 CLI 安装与连接校验。API Key 通过交互向导输入或由可信环境变量传入。

<AgentPrompt>

```text
请帮我安装并配置 OpenViking CLI（ov），连接我指定的 OpenViking 服务。

先检查 ov 是否已安装；需要安装时使用 npm install -g @openviking/cli。
如果缺少 Node.js/npm，请说明安装方式。将 CLI 显示语言设为 zh-CN。

根据我提供的目标，查看 ov config list -o json，复用匹配的命名连接；
新建连接前查看 ov config add ov-service --help 或 ov config add custom --help。
托管服务用 ov config add ov-service 添加，并以 --provider volcengine 或 --provider byteplus 指定提供方；
BytePlus 的 API Key 必须搭配 --provider byteplus。
使用明确的 --name 保存连接，并将已确认的目标设为当前激活连接。
如果服务类型、URL 或凭据来源缺失，请向我询问缺失项。
遇到同名但内容不同的配置，先说明差异，再询问是否替换。

API Key 使用 --api-key-env 从已有环境变量读取，或通过 --api-key-stdin 传入。
如果没有可用的安全输入方式，引导我在终端运行 ov config 输入密钥。
展示配置时使用 ov config show，避免输出凭据。

完成后运行 ov config validate 和 ov health，检查实际返回结果。
告诉我当前连接的服务地址、检查结果，以及仍需处理的问题。
本次任务只负责安装与连接配置，资料导入将在后续任务中另行指定。
```

</AgentPrompt>

## 卸载

运行：

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash -s -- --uninstall --yes --harness cli
```

```powershell [Windows PowerShell (Beta)]
& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --uninstall --yes --harness cli
```

:::

卸载会移除全局安装的 `@openviking/cli`；`~/.openviking/ovcli.conf` 和已保存的语言设置保持不变。

## 常见问题

| 现象 | 处理方式 |
| --- | --- |
| 找不到 `npm` 或 `ov` | 安装 Node.js 后重开终端，确认 npm 全局可执行目录在 `PATH` 中。 |
| npm 报权限错误（`EACCES`） | 按 [npm 权限指南](https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally)调整全局安装目录权限。 |
| 命令提示设置语言 | 运行 `ov language zh-CN` 或 `ov language en`（或设置 `OPENVIKING_LANG`）。 |
| 连接或鉴权失败 | 用 `ov config show` 和 `ov config validate` 核对地址与 Key 类型，见[身份认证](../operate/security/authentication.md)。 |
| `ov chat` 返回 `404` | 当前服务未开启 VikingBot；本地请用 `--with-bot` 启动，云服务改由外部 Agent 调用 `ov`。 |

## 下一步

- 查阅全部子命令、选项与多环境脚本化配置：[`ov` CLI 参考](../reference/cli/ov.md) · [CLI 配置与多环境管理](../reference/cli/cli-config.md)。
- 在浏览器中可视化浏览资料、验证检索与跟踪任务：[Web Studio](studio.md)。
- 一条提示词把 OpenViking 接入日常编程工具：[Agent 接入引导](../agents/onboarding.md)。
- 导入并组织自己的项目资料：[资料管理](../features/resources.md)。
