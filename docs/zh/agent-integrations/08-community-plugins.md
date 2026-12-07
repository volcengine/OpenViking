# 社区插件

社区维护的 OpenViking 集成，以及 Agent 插件之外的示例。各插件在目标平台、集成深度和维护状态上各有差异，使用前请先阅读各自的 README。

<a id="zcode-记忆集成"></a><a id="zcode-上下文集成"></a>

## ZCode

ZCode 由 OpenViking 官方维护，已移到 [ZCode](./23-zcode.md)。

<a id="kimi-code-记忆集成"></a><a id="kimi-code-上下文集成"></a>

## Kimi Code

Kimi Code 由 OpenViking 官方维护，已移到 [Kimi Code](./24-kimicode.md)。

<a id="antigravity-记忆集成"></a><a id="antigravity-上下文集成"></a>

## Antigravity

Antigravity 由 OpenViking 官方维护，已移到 [Antigravity](./25-antigravity.md)。

## AstrBot 插件

[AstrBot](https://github.com/AstrBotDevs/AstrBot) 是一个多平台 IM Bot 框架，支持 QQ、Telegram、Discord、飞书等 20+ 平台。

源码：[astrbot_plugin_openviking_memory](https://github.com/t0saki/astrbot_plugin_openviking_memory)

为 AstrBot 提供群聊/私聊的自动捕获、LLM 请求前的语义召回，以及可配置的 venue 记忆隔离。

**安装**：在 AstrBot WebUI → 插件市场搜索 **OpenViking Memory** 并安装；或从链接安装：`https://github.com/t0saki/astrbot_plugin_openviking_memory.git`

当前插件要求 AstrBot 4.23.1+ 和兼容的 OpenViking 服务。`global` 使用 User Key；`venue` 需要 Admin Key 创建用户。迁移旧配置前，先核对上方插件 README。

**主要特性**：

- 基于 hooks 的自动召回与捕获，模型不需要主动调用工具
- `self_scope=global` 共用一个 Bot 身份，`venue` 为群/私聊分别创建用户；每个人以 peer 表示。旧版 `isolation_mode` 会映射到这两种范围。
- 按消息数、token 阈值或空闲超时自动 commit
- 首次接入群聊时自动拉取平台历史消息入库

## Open WebUI tool server

[Open WebUI](https://github.com/open-webui/open-webui) 是一个自托管的 AI 聊天界面。

源码：[examples/openwebui-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/openwebui-plugin)

一个独立的 FastAPI server，把 OpenViking 的一组精选端点以 OpenAPI tools 形式暴露，让 Open WebUI 作为原生工具调用。部署与端点说明见 README。

## 更多示例

[examples/](https://github.com/volcengine/OpenViking/tree/main/examples) 目录下还有 Agent 插件之外的部署与集成示例——Grafana 面板、Kubernetes Helm chart、多租户配置、快照流程和 SDK 片段等。

## 参见

- [集成能力参考](./16-capability-reference.md)
