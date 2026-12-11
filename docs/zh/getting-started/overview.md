---
description: 了解 OpenViking 的上下文类型、使用入口与部署模式，快速选定适合的接入路径。
---

# 产品概览

OpenViking 是面向 AI Agent 的开源上下文数据库，将资料、记忆、技能和规则统一组织为 `viking://` URI 下的可浏览、可检索文件。OpenViking 负责存储与供给上下文，Agent 按需读取后生成回答或执行任务。

首次使用建议先完成[快速开始](quickstart.md)，在本地跑通一次可核对来源的问答，再按下面的任务和部署方式选择后续路径。

## 从任务出发

| 你的任务 | OpenViking 提供什么 | 延伸指南 |
| --- | --- | --- |
| 基于项目文档或代码回答问题 | 导入资料、检索相关片段并回溯原文 | [资料管理](../guides/features/resources.md) |
| 让新会话延续已有背景 | 记录会话、抽取结构化记忆并在后续任务中召回 | [记忆与会话](../guides/features/memory-and-sessions.md) |
| 复用成熟的工作方法 | 存储与检索技能（Skill），引导 Agent 按规范执行 | [技能管理](../guides/features/skills.md) |
| 按规范约束检查任务与行动 | 将规范或策略编译为规则（Rule），按任务召回适用条款 | [规则（Beta）](../guides/features/rules.md) |
| 将原始资料整理成结构化知识 | 按技能（Skill）将资料编译为 Wiki 等结构化产物 | [上下文编译](../guides/features/context-compilation.md) |

## 上下文类型

| 类型 | 保存内容 | 如何验证效果 |
| --- | --- | --- |
| **资料（Resource）** | 文档、网页、代码仓库等外部资料 | 回答中的关键结论能够直接回到原文核对 |
| **记忆（Memory）** | 从会话提取的用户偏好、背景与任务经验 | 新会话无需重复交代即可应用历史背景 |
| **技能（Skill）** | 工作流指令与配套文件 | Agent 读取 Skill 后输出符合要求的产物 |
| **规则（Rule，Beta）** | 特定条件下必须遵守的义务、禁止项和例外 | Agent 结合当前任务上下文核对召回规则，并调整行动或回答 |

所有内容均通过 `viking://` URI 定位。已知路径时可直接读取；未知位置时先检索，再按目录摘要、概览到正文的顺序按需展开。底层设计见[上下文模型](../concepts/context-model.md)与 [Viking URI](../concepts/viking-uri.md)。

## 使用入口

![CLI、已有 Agent 和 VikingBot 连接 OpenViking 上下文服务；网关为兼容客户端提供接入路径。](/quickstart/overview.zh.svg)

| 入口 | 适用场景 |
| --- | --- |
| **CLI 与 Studio** | 通过终端命令（`ov`）操作上下文，或在 Studio 中可视化浏览文件、查看检索结果与监控任务。见 [CLI 与 Studio](cli-and-studio.md)。 |
| **已有 Agent** | 为日常编程工具或 Agent 框架接入共享上下文与记忆。不同插件的捕获、提交和召回能力各有差异，见 [Agent 接入引导](agent-onboarding.md)与 [Agent 集成概览](../guides/agents/overview.md)。 |
| **VikingBot** | OpenViking 内置 Agent，用于开箱即用的问答与工具任务，[快速开始](quickstart.md)默认走这条路线。 |
| **网关（Gateway）** | 为支持 API Key 接入的客户端代理模型请求，无需开发插件即可获得记忆与 OpenViking 工具能力。见[网关概览](../guides/gateway/overview.md)。 |
| **SDK / HTTP** | 在自有应用中精细控制导入、检索、会话与管理流程。见 [API 概览](../reference/api/overview.md)。 |

## 部署模式

按数据存放位置、运维分工和支持诉求选择合适的运行方式。

| 方式 | 运行环境与数据 | 运维与支持 | 准备工作 |
| --- | --- | --- | --- |
| **开源自建** | 本机、自有服务器或云环境，存储自行配置 | 自行负责部署、升级、备份与访问控制；社区提供帮助 | 运行环境、模型凭据与存储 |
| **托管云服务** | BytePlus 或火山引擎托管（区域与数据条款以服务说明为准） | 服务方维护基础设施；用户管理接入、数据与密钥 | 开通服务并获取 API Key |
| **企业私有化部署** | 按交付方案部署到自有云账号、VPC 或离线环境 | 运维分工、技术支持与验收范围按交付协议约定 | 申请部署物料、License 并完成环境检查 |

### 开源自建

适合需要自主控制环境、本地调试或深度集成到自有应用的场景。开源服务端采用 [AGPLv3](https://github.com/volcengine/OpenViking/blob/main/LICENSE) 协议。

- 本地评估请直接跟随[快速开始](quickstart.md)。
- 团队共享前，按[自建部署指南](../operate/deployment/self-hosted.md)配置认证、持久化存储与备份。

### 托管云服务

- **BytePlus**：托管在亚太（柔佛）区域。按[云服务接入指南](../operate/deployment/cloud-providers.md)使用实例 API Key 连接，在 `ov config` 中选择 BytePlus 会自动填入服务地址。
- **火山引擎**：OpenViking Context 是基于开源内核的托管服务。在[火山引擎 OpenViking 控制台](https://console.volcengine.com/vikingdb/openviking/region:openviking+cn-beijing)获取 API Key 后，于 `ov config` 中选择 **OpenViking 托管服务 → Volcengine** 保存连接即可。套餐额度、可用区域及 VikingBot / Compile Runtime 支持范围见[官方服务文档](https://docs.volcengine.com/docs/84313/2374478)。

### 企业私有化部署

适合需要私有化交付、部署物料与官方支持的团队。通过[官方咨询表单](https://my.feishu.cn/share/base/form/shrcnMFqymCd9sq77sLk34Krxoc)确认方案并申请部署物料与 License。Kubernetes 与 VikingDB 部署要求见[企业私有化部署](../operate/deployment/private-deployment.md)。

## 下一步

- 5 分钟跑通本地闭环：[快速开始](quickstart.md)。
- 已有服务地址？直接配置 `ov` 并打开界面：[CLI 与 Studio](cli-and-studio.md)。
- 为你的日常编程工具接入记忆：[Agent 接入引导](agent-onboarding.md)。
- 用自己的真实语料评估召回效果：[检索指南](../guides/features/retrieval.md)。
