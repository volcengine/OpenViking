---
description: "为 Hermes Agent 配置 OpenViking 持久上下文。"
---

# Hermes

> **推荐通过 [OpenViking 上下文 API](gateway/overview.md) 接入。** 关掉下面的插件，把模型的 Base URL 指向网关、API Key 换成网关密钥，网关会为新用户消息召回上下文并保存对话。[上游](gateway/studio-management.md#upstreams)要自带服务商 API Key，订阅登录无法走网关。配置见[把客户端接入 OpenViking 上下文 API](gateway/connect-clients.md#openclaw-and-hermes)，从零开始见[网关快速上手](gateway/overview.md)，两种方式的取舍见[网关还是插件](gateway/overview.md#gateway-or-plugin)，官网介绍见 [openviking.ai/gateway](https://openviking.ai/gateway)。

为 [Hermes Agent](https://hermes-agent.nousresearch.com/) 配置 OpenViking 持久上下文。

## 开始使用

在要使用的 Hermes profile 中运行：

```bash
hermes plugins install openviking --enable
hermes memory setup openviking
hermes
```

安装时接受依赖安装提示（Python 与 Node 各一个）。如果当前 Hermes 版本仍内置 OpenViking，请跳过安装命令。
该版本会使用内置副本，不提供 Quick Local。

对话历史用于理解当前聊天，OpenViking 保存有用的上下文供后续聊天使用。共享上下文不关联某个发送者。

选择 **Personal Agent** 可召回共享上下文和当前发送者的上下文，并保留现有对话历史设置。选择 **Shared Agent** 可在每个群组或话题内共享对话历史，并召回同一 OpenViking 用户下所有发送者的上下文。Shared Agent 会要求确认。

然后在 **Hermes 自己的配置菜单**中选择连接方式：

- **OpenViking Managed Service** 提供 **Volcengine** 和 **BytePlus** 两个选项。
  Volcengine 使用固定的服务地址和
  [托管服务](https://www.volcengine.com/product/openviking-service?utm_source=opensource_docs&utm_medium=referral&utm_campaign=agent-integrations_05-hermes)的 API Key。
  BytePlus 用户输入 OpenViking API Key。
  详见 [BytePlus 接入指南](../operate/deployment/cloud-providers.md)。
- **Custom** 使用服务地址和凭据连接 OpenViking，也可以复用已保存的 `ovcli.conf`。
- **Quick Local** 安装本地服务和 embedding 模型，复用受支持的 Hermes LLM 抽取上下文。
  LLM 仍可使用远程 API。

旧版插件连接 Volcengine 时使用 **OpenViking Service (VolcEngine Cloud)**，
连接 BytePlus 时使用 **Custom**。

向导还会在 profile 的 `config.yaml` 中写入 HTTP MCP 连接 `mcp_servers.openviking`，覆盖已有同名条目前会询问。API Key 通过 profile `.env` 中的变量引用，不会以明文复制到 YAML；key 仅存在于 `ovcli.conf` 时，向导提示将其移到 `.env`。

自动召回和采集由一个 **Node.js** 桥接程序完成，即与插件同版本的 npm 包 `@openviking/hermes-plugin`。Hermes 安装插件时会询问是否安装它；Node.js 或桥接程序缺失、版本不符时，向导会安装，运行时不会下载。缺少时插件提示一次并跳过这些自动操作，HTTP MCP 工具仍然可用。

## 自动上下文与身份

插件将 Hermes 回调映射到共享 OpenViking flow：`prefetch` 在模型调用前提供 `<openviking-context>`，`sync_turn` 采集本轮。首次提问包含 profile 上下文，某个发送者首次出现时补充其 peer profile。对话历史和压缩继续由 Hermes 管理；插件继续镜像 Hermes 原生上下文的新增、替换和删除。

聊天平台用户消息使用 `<平台>.<发送者>` 作为 peer，助手消息使用配置的 agent peer，CLI 轮次不带 peer。`recall_scope: peer` 召回共享用户上下文及当前发送者的上下文；`shared` 和未设置 scope 时跨 peer 检索。peer 用于组织同一 OpenViking 用户内的上下文，不承担用户间授权。

服务端默认在 **20,000 待提交 token** 时提交，也按空闲策略提交。插件在会话结束和压缩前主动提交；重置、分支和恢复会话时结束旧会话并开启新会话。空闲提交需要服务端开启 `memory.session_auto_commit.enabled=true`。采集的上下文完成抽取后才能被召回。

可重试写入进入 `$HERMES_HOME/openviking/` 下按 profile 隔离的离线队列。投递为至少一次，确认丢失后重试可能产生重复。定时任务、子代理和 flush 上下文可以召回，但跳过自动采集、提交和原生上下文镜像；MCP 工具仍可用，包括写入工具。这些显式工具调用独立于自动采集。

## 内嵌图片

在 Hermes 配置的 `memory.openviking` 下设置 `capture_images: true`，可在用户消息的文字通过采集过滤时一并发送内嵌的 PNG、JPEG、GIF 和 WebP 数据 URL。此功能默认关闭，需服务端 v0.6.0 或更新版本。Hermes 清理后的正文与记录不一致时只发送清理后的文字。文件路径、网络链接和纯图片消息会跳过。每条消息最多四张不同图片，单张上限 4 MiB，每次采集合计上限 8 MiB。

仅在图片允许发送到该服务时启用。文字过滤无法遮盖图中信息。离线重试队列可能保存图片字节，服务端可将图片长期保存在用户记忆桶中。

## 工具

服务端通过 HTTP MCP 提供全部工具，例如 `mcp__openviking__search`、`mcp__openviking__remember`、`mcp__openviking__add_skill` 和 `mcp__openviking__session_history`。各平台的工具调用使用配置的 agent peer，自动按 actor 限定的召回使用当前发送者。插件不再维护自己的工具列表或删除限制，遵循服务端权限和工具参数。

客户端打包本地文件和目录的功能已移除。远端服务使用远程 URL 或服务端上传流程；仅提供客户端本地路径不会上传文件。

## Quick Local

Quick Local 保留本地服务的安装、启动、重启和包管理。Hermes 退出后服务继续运行；正常聊天使用已安装的版本，不检查更新。向导添加 HTTP `/mcp` 连接，并将专用的 `OPENVIKING_QUICK_LOCAL_API_KEY` 写入 profile 的 `.env`。

本地服务启动期间的写入可以排队，在下次会话开始时重放。服务就绪前启动的 CLI 会话可能没有 OpenViking 工具；服务就绪后运行 `/reload-mcp`。原端口被占用导致 Quick Local 更换端口时，重新运行向导更新 MCP URL。

支持的模型、服务控制和运行环境升级说明见[插件指南](https://hermes-agent.nousresearch.com/docs/plugins/openviking)。

## 查看状态

```bash
hermes memory status
```

`available` 表示 provider 已配置，不代表服务健康，也不代表上下文抽取成功。

## 更新并迁移到 3.0 {#upgrade-notes}

```bash
hermes plugins update openviking
hermes memory setup openviking
```

**升级后必须重跑一次向导，Quick Local 用户也一样。** 向导添加 MCP 连接，替换插件原有工具。未执行这一步时，新插件没有 OpenViking 工具，并在注入的上下文中提示运行向导。配置后重启 Hermes 或 gateway；连接设置和已有服务端数据保留。

- 将提示词和 skill 中的 `viking_*` 工具名改为 `mcp__openviking__*`，具体名称和参数以服务端工具列表为准。现在提供服务端完整工具列表，包括定时任务和子代理中的写入能力。
- 自动采集现在包含插件自己的工具调用和结果；提交阈值由服务端执行，不再由客户端轮询。
- `recall_full_read_limit`、`recall_resources`、`recall_request_timeout_seconds`、`recall_max_injected_chars` 及旧的叶子命中加分已退役。
- 自动召回与其他 OpenViking 插件发送相同的请求，范围是 events、entities、preferences、experiences、resources 和 skills。case 和 trajectory 记忆（仅在服务端开启 agent evolution 时产生）不再自动注入，`search` 工具仍可检索到。
- 未设置 `recall_scope` 现在等同于 `shared`，召回不带 actor peer；此前使用 agent actor，但不显式指定范围。
- 插件保留一个迁移版本来恢复旧的待提交标记，按连接筛选后提交并删除已恢复的标记。

更新 Quick Local 服务时，重新运行向导并选择 Quick Local。Hermes 更新移除旧内置 provider 时，会为已使用 OpenViking 的 profile 尝试安装目录插件；失败时运行上面的安装命令。本页的 3.0 行为适用于目录插件，不适用于旧内置 provider。

## 更多信息

- [插件指南](https://hermes-agent.nousresearch.com/docs/plugins/openviking)
- [集成能力参考](plugin-development.md)
- [服务部署](../operate/deployment/self-hosted.md)
- [API Key](../operate/security/authentication.md)
