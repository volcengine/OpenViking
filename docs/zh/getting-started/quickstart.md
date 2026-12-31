---
description: 导入样例项目资料、检索原文并验证带来源引用的 Agent 回答，支持云服务与本地运行。
---

# 快速开始

本指南带你导入一份虚构的“灯塔项目”说明，完成 **导入资料 → 检索与读取 → 生成回答 → 核对来源** 全流程。你可以连接火山引擎或 BytePlus 的托管云服务，也可以在本机运行 OpenViking 与内置的 VikingBot。

## 准备工作

先选择运行方式，并准备对应工具：

| 运行方式 | 适用情况 | 准备项 |
| --- | --- | --- |
| **火山引擎云服务** | 使用托管服务，并通过已有 Agent 提问 | Node.js/npm、火山引擎账号，以及能执行本机终端命令的 Agent |
| **BytePlus 云服务** | 使用亚太（柔佛）托管服务 | Node.js/npm、BytePlus OpenViking API Key，以及能执行本机终端命令的 Agent |
| **本地服务** | 在本机运行服务并使用内置 VikingBot | Node.js/npm、`uv`、Python 3.13，以及模型访问凭据 |

### 安装 Node.js

所有方式都通过 `ov` CLI 操作资料。前往 [Node.js 下载页](https://nodejs.org/en/download)安装对应系统的 **LTS** 版本（自带 `npm`），重新打开终端确认：

```bash
node --version
npm --version
```

使用托管云服务可直接跳到[开通或启动服务](#开通或启动服务)。

### 准备本地运行环境

在 macOS / Linux 本机部署时，安装 `uv` 和 Python 3.13（Windows 或 Docker 部署见[自建部署指南](../operate/deployment/self-hosted.md)）：

```bash
curl -LsSf https://astral.sh/uv/install.sh | sh
```

重新打开终端，确认 `uv` 可用并安装 Python 3.13：

```bash
uv --version
uv python install 3.13
```

同时准备两个模型的调用信息（模型名称、Endpoint 与 API Key）：

- **Embedding 模型**：用于资料向量化与语义检索。
- **支持工具调用的 VLM**：用于内容理解与 VikingBot 问答。

可在[火山方舟模型管理页](https://console.volcengine.com/ark/region:ark+cn-beijing/model)开通模型并在 [API Key 管理页](https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey)创建密钥，完整步骤参见[云服务接入指南](../operate/deployment/cloud-providers.md)。导入和问答触发的模型调用由对应模型服务商计费。

## 开通或启动服务

按所选路径完成一项，再继续[连接 CLI](#连接-cli)。

### 火山引擎云服务

1. 打开[火山引擎 OpenViking 控制台](https://console.volcengine.com/vikingdb/openviking/region:openviking+cn-beijing)，登录并按提示开通服务。套餐与额度见[官方服务说明](https://docs.volcengine.com/docs/84313/2374478)。
2. 在控制台获取 **OpenViking API Key**。
3. 准备一个能执行本机终端命令的 Agent，在后续问答步骤中调用 `ov`。

### BytePlus 云服务

在 [BytePlus OpenViking 控制台](https://console.byteplus.com/vikingdb/openviking/region:openviking+ap-southeast-1)创建实例并获取 API Key（见[云服务接入指南](../operate/deployment/cloud-providers.md#byteplus)），再准备一个能执行本机终端命令的 Agent。

### 本地服务

安装带 VikingBot 的 OpenViking：

```bash
uv tool install --python 3.13 "openviking[bot]" --upgrade
```

运行初始化向导，选择本机访问并填入 Embedding 与 VLM 配置（VikingBot 默认复用此 VLM）：

```bash
openviking-server init
```

检查模型与服务配置；如有报错，按提示修正后重新运行直至通过：

```bash
openviking-server doctor
```

启动服务并启用 VikingBot。保持该终端运行，另开一个终端执行后续命令：

```bash
openviking-server --with-bot
```

在新终端确认数据服务和 VikingBot 均已就绪：

```bash
curl -f http://127.0.0.1:1933/health
curl -f http://127.0.0.1:1933/bot/v1/health
```

确认 `/health` 返回 `"healthy": true`、`/bot/v1/health` 返回 `"status": "healthy"` 后继续。

## 连接 CLI

安装 `@openviking/cli`（已有 `ov` 可跳过）：

```bash
npm install -g @openviking/cli
```

设置显示语言并打开连接向导：

```bash
ov language zh-CN
ov config
```

按所选服务添加、保存并激活连接：

| 运行方式 | 连接类型 | 填写内容 |
| --- | --- | --- |
| 火山引擎云服务 | OpenViking 托管服务 → Volcengine | 保留向导提供的服务地址，输入控制台 API Key |
| BytePlus 云服务 | OpenViking 托管服务 → BytePlus | 输入 API Key |
| 本地服务 | 自定义（Custom） | URL 填 `http://127.0.0.1:1933`；默认无鉴权模式下密钥留空 |

若本地服务已启用认证，填入对应的 User/Admin Key（见[身份认证](../operate/security/authentication.md)）。测试当前连接：

```bash
ov health
```

## 导入样例

<a href="/quickstart/lighthouse.zh.txt" download="lighthouse.zh.md">下载灯塔项目资料</a>，保存为 `lighthouse.zh.md`，并在终端切换到该文件所在目录。

导入到独立演示目录（`--wait` 会等待处理完成；重复体验时更换目录名即可）：

```bash
ov add-resource ./lighthouse.zh.md --to viking://resources/lighthouse-demo --wait
```

查看导入后的目录树：

```bash
ov tree viking://resources/lighthouse-demo
```

若等待超时，可用返回的任务 ID 运行 `ov task status <task_id>` 查询进度，待完成后继续（任务状态说明见[系统与运维 API](../reference/api/system-and-ops.md)）。

## 检索、提问并核对

### 1. 检索并读取原文

查找与反馈收集相关的内容：

```bash
ov find "灯塔项目第一版怎样收集用户反馈？" --uri viking://resources/lighthouse-demo
```

复制结果中的来源文件 URI，读取原文：

```bash
ov read "<来源文件 URI>"
```

确认能读到“试点环境”“反馈收集”等章节内容。

### 2. 让 Agent 生成带来源的回答

**使用云服务**：向能执行本机终端命令的 Agent 发送以下提示词（若 Agent 运行在其他主机或容器中，需先在该环境完成 CLI 配置）：

```text
请使用本机已配置的 ov CLI，根据 OpenViking 中的项目资料回答问题。
先执行 ov health 确认连接，再执行：
ov find "灯塔项目第一版怎样收集用户反馈？" --uri viking://resources/lighthouse-demo
用 ov read 读取检索结果中的相关原文，然后回答：
灯塔项目第一版应怎样收集用户反馈，需要提前准备什么？
请只依据该目录中的资料，为关键结论列出来源文件的完整 viking:// URI，
并明确指出资料未说明的内容。
```

**使用本地服务**：直接用 `ov chat` 向运行中的 VikingBot 提问：

```bash
ov chat -m "请只使用 viking://resources/lighthouse-demo 中的资料，先按问题进行语义检索，再读取相关原文并回答：灯塔项目第一版应怎样收集用户反馈，需要提前准备什么？为关键结论列出来源文件的完整 viking:// URI；资料没有说明的部分请明确指出。"
```

### 3. 核对引用依据

用 `ov read` 或在 [Web Studio](studio.md) 中打开被引用的文件，核对以下核心结论：

| 应包含的结论 | 原文依据 |
| --- | --- |
| 反馈保存在本地，由试点管理员每周导出并交给项目负责人 | “反馈收集” |
| 提前准备离线安装包和本地存储目录 | “试点环境” |
| 第一版没有云端同步，后续是否支持尚未决定 | “反馈收集” |

作为边界验证，可再追问“试点何时结束？”，确认 Agent 会明确说明日期尚未确定而非自行编造。

## 常见问题

| 现象 | 排查方式 |
| --- | --- |
| 安装后找不到 `uv`、`node` 或 `ov` | 重新打开终端，检查对应可执行目录是否已加入 `PATH`。 |
| `ov health` 连接失败 | 运行 `ov config` 核对 URL 和 API Key；本地服务需确认 `openviking-server` 正在运行。 |
| Bot 健康检查返回 `503` | 确认以 `--with-bot` 启动服务，并查看 [VikingBot](../agents/vikingbot.md) 日志。 |
| 导入失败或检索无结果 | 用 `ov task status <task_id>` 检查任务状态、模型连通性与查询目录 URI。 |
| 模型返回 `UnsupportedModel` | 核对 `ov.conf` 中的模型名、Endpoint 与套餐，见[云服务接入指南](../operate/deployment/cloud-providers.md)。 |
| Agent 无法调用 `ov` | 在 Agent 所处终端执行 `ov --version` 和 `ov health`，必要时在该环境单独安装配置 `ov`。 |

## 下一步

- 管理多套连接见 [CLI 入门](cli.md)，在浏览器界面中浏览与调试见 [Web Studio](studio.md)。
- 一键接入 Claude Code、Codex、Cursor 等编程工具：[Agent 接入引导](../agents/onboarding.md)。
- 导入并组织自己的多源项目资料：[资源导入与组织](../features/resources.md)。
