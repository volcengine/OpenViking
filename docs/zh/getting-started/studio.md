---
description: 在浏览器中使用 OpenViking Studio 浏览资料与记忆、测试语义检索、跟踪后台任务以及管理上下文 API 与技能。
---

# Web Studio

OpenViking Studio 是由 `openviking-server` 直接在 `/studio/` 路径提供的 Web 工作台（本地默认地址：`http://127.0.0.1:1933/studio/`），用于浏览 `viking://` 文件、验证检索结果、跟踪后台任务并核对 Agent 实际读取的上下文。

## 打开并连接服务

1. 确认 OpenViking 服务正在运行（本地执行 `openviking-server`，或准备远程服务地址）。
2. 在浏览器访问 `<服务地址>/studio/`。
3. 在连接向导中选择**开源服务**，填入服务地址（如 `http://127.0.0.1:1933`）与界面语言。
4. 在身份页面填写 User/Admin API Key（本地未开认证可留空），点击**验证连接**，核对账号（Account）和用户（User）信息后进入 Studio。

Root/Admin Key 为可选管理凭据，日常浏览与检索按用户身份范围执行。后续可随时通过左上角连接菜单或**连接设置**切换环境。

## 首页与文件系统

**首页**展示上下文数据量、今日 Token 用量、今日检索次数及提交趋势：

![首页：上下文数据量、Token 用量和检索次数](/quickstart/studio/home-zh.jpg)

进入**文件系统**可展开 `resources`（共享与项目资料）、`user`（用户记忆）和 `agent`（共享技能与工具）。选中文件可切换**预览**或**源码**、从工具栏复制完整 `viking://` URI、点击**添加资源**导入新资料，或在工具栏使用[版本快照](../features/snapshots.md)与 [OVPack](../features/ovpack.md)：

![文件系统：展开灯塔项目目录并阅读资料原文](/quickstart/studio/files-zh.jpg)

## 检索与核对原文

进入**检索**，选定检索方式与目标目录（如[快速开始](quickstart.md)中的 `viking://resources/lighthouse-demo`）即可验证召回效果：

![检索：限定灯塔项目目录，返回原文和目录摘要](/quickstart/studio/retrieval-zh.jpg)

| 方式 | 适用场景 |
| --- | --- |
| `find` | 单次问题的语义检索 |
| `search` | 结合会话上下文理解意图的增强检索 |
| `grep` | 在文件内容中匹配文本或正则表达式 |
| `glob` | 按路径模式匹配 URI |

每条结果都会展示 URI、摘要描述、上下文层级与相关度；点击即可查看原文核对事实。

## 跟踪任务与会话

资料导入、会话提交与索引重建均以异步任务执行。进入**任务中心**可按任务类型或状态筛选，查看各处理阶段进度、耗时与执行日志：

![任务详情：资料处理完成，并显示解析、语义处理和向量化进度](/quickstart/studio/task-zh.jpg)

任务变为**已完成**后，返回**文件系统**和**检索**核对结果；若任务失败，可在详情日志中定位出错阶段。

## 其他常用页面

| 页面 | 功能 | 延伸阅读 |
| --- | --- | --- |
| **会话** | 浏览对话记录并查看会话提交带来的记忆更新 | [记忆与会话](../features/memory-and-sessions.md) |
| **VikingBot** | 与内置 Agent 对话并调用资料工具（需启用 `--with-bot`） | [VikingBot](../superagent/vikingbot.md) |
| **技能** | 浏览与管理可供 Agent 复用的技能（Skill） | [技能管理](../features/skills.md) |
| **编译** | 将资料整理为 Wiki 等产物（需配置 Compile Runtime） | [上下文编译](../features/context-compilation.md) |
| **定时同步** | 管理周期性资源同步任务 | [资源与 Watch API](../reference/api/resources.md) |
| **请求日志 / 监控** | 排查调用失败、查看队列、模型和存储状态 | [监控与观测](../operate/observability/monitoring.md) |
| **上下文 API** | 管理上游模型、上下文策略与网关密钥 | [在 Studio 中管理网关](../agents/gateway/studio-management.md) |

页面可见功能与数据范围受服务端配置和身份权限控制，详见[访问控制](../features/access-control.md)。

## 常见问题

| 现象 | 处理方式 |
| --- | --- |
| 不支持的认证模式（OIDC 或 LDAP） | Web Studio 支持 `api_key`、`trusted` 和 `dev`。如果服务器使用 OIDC 或 LDAP，请使用 `ov` CLI，并在 [`ovcli.conf`](../reference/config/client.md) 中设置 `auth_mode` 和对应的凭据。 |
| 连接或鉴权失败 | 核对服务地址，并确认所用 API Key 与服务端认证模式匹配，见[身份认证](../operate/security/authentication.md)。 |
| 目录概览不存在 | 在**任务中心**检查处理状态；概览生成取决于处理模式与配置，见[上下文模型](../concepts/context-model.md)。 |
| 看不到上下文 API 或 VikingBot 页面 | 上下文 API 需在 `ov.conf` 开启 `gateway.enabled: true`，VikingBot 需以 `openviking-server --with-bot` 启动。 |

## 下一步

- 在终端或 Agent Shell 中使用命令行客户端：[CLI 入门](cli.md)。
- 一条提示词把 OpenViking 接入日常编程工具：[Agent 接入引导](../agents/onboarding.md)。
- 在自己的语料上调优并评估召回效果：[检索指南](../features/retrieval.md)。
