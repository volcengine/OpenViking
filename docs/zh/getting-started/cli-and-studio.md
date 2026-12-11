---
description: 安装并配置 ov CLI、管理多环境连接，以及使用 OpenViking Studio 浏览器界面浏览资料、检索和跟踪任务。
---

# CLI 与 Studio

OpenViking 为同一套上下文服务提供两种开箱即用的操作入口：

- **`ov` CLI**：在终端或 Agent Shell 中管理连接、导入资料、浏览 URI 与执行检索。
- **OpenViking Studio**：随服务端在 `/studio/` 提供的 Web 界面，用于浏览文件、验证检索结果、跟踪后台任务并核对 Agent 实际读取的上下文。

## CLI 配置与使用（`ov`）

### 安装与设置语言

CLI 通过 HTTP 访问服务端，单独安装时无需本地 Python 环境或模型配置。先安装 [Node.js](https://nodejs.org/en/download) LTS 版本（自带 `npm`），再全局安装 `@openviking/cli`：

```bash
npm install -g @openviking/cli
ov language zh-CN
ov --version
```

在脚本或 Agent 环境中，也可以通过环境变量 `OPENVIKING_LANG=zh-CN` 或 `OPENVIKING_LANG=en` 指定语言，无需预先保存语言配置；若本地已保存语言设置，则优先于环境变量生效。

### 连接服务

打开连接向导，添加并激活一个命名连接（如 `local` 或 `cloud`）：

```bash
ov config
```

| 服务类型 | 向导连接类型 | 填写说明 |
| --- | --- | --- |
| 本机默认服务 | 自定义（Custom） | URL 填 `http://127.0.0.1:1933`；未开认证时密钥留空 |
| 远程自建服务 | 自定义（Custom） | 填写管理员提供的服务 URL 与 User/Admin Key |
| BytePlus 托管服务 | OpenViking 托管服务 → BytePlus | 输入 API Key（见[云服务接入指南](../operate/deployment/cloud-providers.md)） |
| 火山引擎托管服务 | OpenViking 托管服务 → Volcengine | 使用向导地址并输入控制台获取的 API Key |

通过向导输入密钥可避免明文落入终端历史。开启 API Key 认证后，日常读写使用 User/Admin Key，服务管理使用 Root Key（见[身份认证](../operate/security/authentication.md)）。

检查当前连接与服务健康状态（`ov config show` 会隐藏密钥）：

```bash
ov config show
ov config validate
ov health
```

### 浏览、读取与检索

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

若服务端已通过 `--with-bot` 启用 **VikingBot**，可用 `ov chat` 直接提问（见 [VikingBot](../guides/vikingbot.md)）；托管云服务默认由本地 Agent 调用 `ov find` 与 `ov read` 完成问答。

### 多连接切换与配置文件

同时使用本地与云端服务时，可随时列出并切换命名连接：

```bash
ov config list
ov config switch
ov config show
ov health
```

各环境导入的资料各自保存在对应服务端中；如需跨实例迁移数据，请参考 [OVPack](../guides/features/ovpack.md)。

客户端与服务端配置分别由两个文件维护（详见[客户端配置](../reference/config/client.md)）：

| 配置文件 | 用途 |
| --- | --- |
| `~/.openviking/ovcli.conf` | CLI 当前连接、访问凭据与命令默认值 |
| `~/.openviking/ov.conf` | 自建服务端的模型、存储与运行参数 |

### 常用 CLI 命令

| 用途 | 命令 |
| --- | --- |
| 浏览目录 | `ov ls "<目录 URI>"`、`ov tree "<目录 URI>"` |
| 语义检索 | `ov find "问题" --uri "<目录 URI>"` |
| 读取完整原文 | `ov read "<文件 URI>"` |
| 查看目录概览 | `ov overview "<目录 URI>"` |
| 查询后台任务 | `ov task status <task_id>` |
| 查看帮助 | `ov --help`、`ov <命令> --help` |

### 让 Agent 帮你配置 `ov`

复制以下提示词并补充服务类型、连接名称和自建地址，即可让 Agent 完成 CLI 安装与连接校验。API Key 通过交互向导输入或由可信环境变量传入。

<AgentPrompt>

```text
请帮我安装并配置 OpenViking CLI（ov），连接我指定的 OpenViking 服务。

先检查 ov 是否已安装；需要安装时使用 npm install -g @openviking/cli。
如果缺少 Node.js/npm，请说明安装方式。将 CLI 显示语言设为 zh-CN。

根据我提供的目标，查看 ov config list -o json，复用匹配的命名连接；
新建连接前查看 ov config add ov-service --help 或 ov config add custom --help。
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

## Web Studio

OpenViking Studio 由 `openviking-server` 直接在 `/studio/` 路径提供（本地默认地址：`http://127.0.0.1:1933/studio/`）。

### 打开并连接服务

1. 确认 OpenViking 服务正在运行（本地执行 `openviking-server`，或准备远程服务地址）。
2. 在浏览器访问 `<服务地址>/studio/`。
3. 在连接向导中选择**开源服务**，填入服务地址（如 `http://127.0.0.1:1933`）与界面语言。
4. 在身份页面填写 User/Admin API Key（本地未开认证可留空），点击**验证连接**，核对账号（Account）和用户（User）信息后进入 Studio。

Root/Admin Key 为可选管理凭据，日常浏览与检索按用户身份范围执行。后续可随时通过左上角连接菜单或**连接设置**切换环境。

### 首页与文件系统

**首页**展示上下文数据量、今日 Token 用量、今日检索次数及提交趋势：

![首页：上下文数据量、Token 用量和检索次数](/quickstart/studio/home-zh.jpg)

进入**文件系统**可展开 `resources`（共享与项目资料）、`user`（用户记忆）和 `agent`（共享技能与工具）。选中文件可切换预览或源码、复制完整 `viking://` URI、点击**添加资源**导入新资料，或在工具栏使用[版本快照](../guides/features/snapshots.md)与 [OVPack](../guides/features/ovpack.md)：

![文件系统：展开灯塔项目目录并阅读资料原文](/quickstart/studio/files-zh.jpg)

### 检索与任务中心

进入**检索**，选定检索方式与范围（如 `viking://resources/lighthouse-demo`）即可验证召回效果：

![检索：限定灯塔项目目录，返回原文和目录摘要](/quickstart/studio/retrieval-zh.jpg)

| 方式 | 适用场景 |
| --- | --- |
| `find` | 单次问题的语义检索 |
| `search` | 结合会话上下文理解意图的增强检索 |
| `grep` | 在文件内容中匹配文本或正则表达式 |
| `glob` | 按路径模式匹配 URI |

每条结果都会展示 URI、摘要描述、上下文层级与相关度；点击即可查看原文核对事实。

进入**任务中心**可跟踪资料导入、会话提交与索引重建等异步任务的处理阶段进度、耗时和执行日志：

![任务详情：资料处理完成，并显示解析、语义处理和向量化进度](/quickstart/studio/task-zh.jpg)

### 其他常用页面

| 页面 | 功能 | 延伸阅读 |
| --- | --- | --- |
| **会话** | 浏览对话记录并查看会话提交带来的记忆更新 | [记忆与会话](../guides/features/memory-and-sessions.md) |
| **VikingBot** | 与内置 Agent 对话并调用资料工具（需启用 `--with-bot`） | [VikingBot](../guides/vikingbot.md) |
| **技能** | 浏览与管理可供 Agent 复用的技能（Skill） | [技能管理](../guides/features/skills.md) |
| **编译** | 将资料整理为 Wiki 等产物（需配置 Compile Runtime） | [上下文编译](../guides/features/context-compilation.md) |
| **定时同步** | 管理周期性资源同步任务 | [资源与内容 API](../reference/api/resources-and-content.md) |
| **请求日志 / 监控** | 排查调用失败、查看队列、模型和存储状态 | [监控与观测](../operate/observability/monitoring.md) |
| **网关** | 管理上游模型、上下文策略与网关密钥 | [网关概览](../guides/gateway/overview.md) |

页面可见功能与数据范围受服务端配置和身份权限控制，详见[访问控制](../operate/security/access-control.md)。

## 常见问题

| 现象 | 处理方式 |
| --- | --- |
| 找不到 `npm` 或 `ov` | 安装 Node.js 后重开终端，确认 npm 全局可执行目录在 `PATH` 中。 |
| npm 报权限错误（`EACCES`） | 按 [npm 权限指南](https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally)调整全局安装目录权限。 |
| 命令提示设置语言 | 运行 `ov language zh-CN` 或 `ov language en`（或设置 `OPENVIKING_LANG`）。 |
| 连接或鉴权失败 | 用 `ov config show` 和 `ov config validate` 核对地址与 Key 类型，见[身份认证](../operate/security/authentication.md)。 |
| `ov chat` 返回 `404` | 当前服务未开启 VikingBot；本地请用 `--with-bot` 启动，云服务改由外部 Agent 调用 `ov`。 |
| 目录概览不存在 | 在任务中心检查处理状态；概览生成取决于处理模式与配置，见[上下文模型](../concepts/context-model.md)。 |

## 下一步

- 一条提示词把 OpenViking 接入日常编程工具：[Agent 接入引导](agent-onboarding.md)。
- 导入并组织自己的项目资料：[资料管理](../guides/features/resources.md)。
- 在自己的语料上调优并评估召回效果：[检索指南](../guides/features/retrieval.md)。
