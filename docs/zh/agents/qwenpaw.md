---
description: "将 OpenViking 配置为 QwenPaw 的长期记忆后端，选择提交策略并验证跨会话召回。"
---

# QwenPaw

在 QwenPaw 中安装 [OpenViking 记忆插件](https://github.com/agentscope-ai/QwenPaw/tree/main/plugins/memory/openviking)后，Agent 可以在新对话中自动召回相关记忆，也可以调用 `memory_search` 主动查找记忆。插件 `1.0.1` 要求 [QwenPaw](https://github.com/agentscope-ai/QwenPaw) `2.3.0b3` 或更高版本。

插件通过 REST API 将对话文本和搜索请求发送到你指定的 OpenViking 服务。请使用可信的服务地址。

## 安装插件

```bash
qwenpaw plugin install https://download.qwenpaw.agentscope.io/files/plugins/memory/memory-openviking/memory-openviking-1.0.1.zip
```

在运行 QwenPaw 的环境中执行该命令，安装 `1.0.1` 版。也可以在 QwenPaw 控制台的 **官方插件** 中搜索 **OpenViking Memory**，安装并确认插件已启用。

如需从源码安装，请参阅 [QwenPaw 插件 README](https://github.com/agentscope-ai/QwenPaw/blob/main/plugins/memory/openviking/README_ZH.md)。

## 前置条件

- 一个 QwenPaw 可以访问的 OpenViking 服务。自行部署时，请按[快速开始](../getting-started/quickstart.md)配置向量模型（Embedding）和记忆提取模型（VLM）。
- 目标用户的 [OpenViking API Key](../operate/security/authentication.md)。不要使用模型提供商的 API Key。

## 连接 OpenViking

1. 打开目标 Agent 的 **运行配置**，将 **长期记忆管理后端** 设为 **OpenViking**。
2. 在 **OpenViking 记忆配置** 中填写 **服务端点** 和 **租户 API Key**。使用上面准备的 OpenViking 用户密钥。
3. 在 **自动记忆搜索** 中保持 **启用自动召回** 开启，选择 **提交策略**，保存配置。首次验证建议选择 **每个完成的对话轮次提交**。

如果两个服务都直接运行在同一台机器上，服务端点通常是 `http://127.0.0.1:1933`。
如果它们在同一 Docker Compose 网络中，且服务名为 `openviking`，请使用 `http://openviking:1933`。

自动召回会在模型回答前检索相关记忆。关闭它不会停止后台写入，也不会禁用 `memory_search`。
不同对话有各自的会话，但使用同一个 OpenViking 用户身份的 Agent 可能共享长期记忆。

## 选择提交策略

每轮对话结束后，插件都会在后台把新增的用户和助手文本追加到 OpenViking 会话。两种策略的区别是**何时提交这些消息**。

| 提交策略 | 何时提交 | 适用场景 |
| --- | --- | --- |
| 由 OpenViking 自动提交（`auto`，默认） | 服务端根据会话中的消息量或空闲时间等条件批量提交。 | 日常对话，减少提交次数。 |
| 每个完成的对话轮次提交（`every_turn`） | 每轮消息追加成功后，插件立即请求提交该会话的全部待提交消息。 | 短对话，或首次验证跨会话召回。 |

在 `auto` 下，消息数超过 20 条（不是 20 轮）是触发条件之一。按消息数提交时，最近 4 条消息留在活动会话中，暂不归档。
两次自动提交至少间隔 60 秒。

只有服务端开启 `memory.session_auto_commit.enabled`，空闲 300 秒的提交策略才会生效。空闲提交会归档全部待提交消息。详见[服务端配置](../reference/config/server.md)。

**提交成功不等于记忆已可检索。** 提交会归档消息并触发后台[记忆提取](../features/memory-and-sessions.md)。提取需要时间，也不是每条消息都会形成长期记忆。

## 验证跨会话召回

### 写入一条测试记忆

使用同一个 Agent 和 OpenViking 用户，选择 `every_turn` 并开启自动召回。先在一段对话中告诉 Agent：

> 我负责维护蓝杉温标，设备编号是 LS-4827，每周三检查一次。

等 Agent 回复，并给 OpenViking 留出提取记忆的时间。如果 [OpenViking CLI](../reference/cli/ov.md) 已连接到同一服务并使用同一用户身份，可以先检查能否检索到这条记忆：

```bash
ov find "蓝杉温标" --uri viking://~/memories --read-content
```

### 验证自动召回

在 QwenPaw 中**新建对话**，不要在问题中给出答案：

> 请不要调用工具。蓝杉温标的设备编号是什么？每周哪天检查？

确认回答包含 `LS-4827` 和“每周三”，并检查本轮没有调用 `memory_search`。

### 验证工具搜索

关闭自动召回并保存，再新建对话：

> 请调用 `memory_search` 查询蓝杉温标的设备编号和检查日。

如果 QwenPaw 请求审批，请确认此次搜索。展开工具调用，检查 **工具返回的内容** 是否包含编号和检查日。验证后恢复你需要的召回设置和提交策略。

## 常见问题

- **连不上服务**：从 QwenPaw 所在的环境检查服务地址。容器中的 `127.0.0.1` 指向容器自身。
- **认证失败**：确认填写的是目标用户的 OpenViking 密钥，且写入和查询使用同一个用户身份。
- **新对话中查不到记忆**：使用 `auto` 时，短对话可能尚未提交。可切换到 `every_turn` 后发送一条新事实再试。如果消息已归档，检查服务端的记忆提取任务和模型调用。仅 `/health` 正常不能证明提取成功。
