---
description: 了解 OpenViking 团队背景、学术合作、开源治理结构与社区交流渠道。
sidebar: false
---

# 关于我们

## 项目概述

OpenViking 是面向 AI Agent 的开源上下文数据库，由字节跳动火山引擎 Viking 团队发起并维护。它将资料、记忆、技能和规则组织为可浏览、可检索的文件，供 Agent 按需读取。

[在 GitHub 查看 OpenViking](https://github.com/volcengine/OpenViking)

## 团队背景

Viking 团队长期研发向量检索、知识库与记忆管理产品，覆盖分布式系统、机器学习、数据工程和 AI 算法等领域。OpenViking 将这些生产级上下文工程经验沉淀为开源上下文数据库，与社区共同演进。

核心工作围绕三个相互关联的问题展开：从非结构化内容中提取可检索结构、在海量候选中精准定位上下文，以及沉淀交互经验服务后续任务。OpenViking 通过[提取与检索](concepts/extraction-and-retrieval.md)以及[会话与记忆](concepts/sessions-and-memory.md)解决这些问题。

### 发展历程与里程碑

| 时间阶段 | 里程碑事件 | 技术与生态进展 |
| --- | --- | --- |
| **2019–2023** | VikingDB 在字节跳动内部大规模应用 | 支撑多个核心产品的非结构化检索，沉淀大规模向量索引与混合检索工程经验 |
| **2024** | 发布 VikingDB、Viking 知识库与 Viking 记忆库 | 上线火山引擎公有云，支撑企业级 AI 应用落地 |
| **2025** | 扩展至 AI 搜索与知识助手等上层应用 | 验证从底层基础设施到上层应用的端到端上下文工程闭环 |
| **2025 年末** | 开源 [MineContext](https://github.com/volcengine/MineContext) | 探索主动式个人上下文工程模式，积累开源社区运营经验 |
| **2026 年初** | 开源 OpenViking | 发布面向 AI Agent 的文件系统范式上下文数据库架构 |

### 学术合作

OpenViking 自启动起便与高校和研究机构合作，共同探索面向 AI Agent 的上下文数据库设计与工程实践。诚挚感谢以下学者的指导与贡献：

- 中国人民大学信息学院副教授孙亚辉老师
- 浙江大学软件学院教授高云君老师，研究员朱轶凡、葛丛丛老师
- 上海交通大学人工智能学院副教授、无问芯穹联合创始人兼首席科学家戴国浩老师

### 研究论文

以下论文来自上述合作，其中部分核心机制已集成到 OpenViking：

- **VikingMem: A Memory Base Management System for Stateful LLM-based Applications**<br>
  Jiajie Fu, Junwen Chen, Mengzhao Wang, Aoxiang He, Maojia Sheng, Xiangyu Ke, Yifan Zhu, and Yunjun Gao. arXiv:2605.29640, 2026。已在 VLDB 2026 发表并作报告。<br>
  以事件驱动长期记忆的提取、更新与整合，服务有状态 Agent。[arXiv](https://arxiv.org/abs/2605.29640) · [PDF](https://arxiv.org/pdf/2605.29640)
- **Directory-Aware Query and Maintenance in Vector Databases**<br>
  Mengzhao Wang, Zheng Gong, Jingpei Hu, Jiajie Fu, Maojia Sheng, Junwen Chen, and Yifan Zhu. arXiv:2606.16903, 2026。已被 ICDE 录用。<br>
  提出目录范围检索的形式化理论与 TrieHI 索引设计，在向量排序前先圈定目标目录。[arXiv](https://arxiv.org/abs/2606.16903) · [PDF](https://arxiv.org/pdf/2606.16903)
- **VikingRAG: Accurate and Token-efficient Retrieval-augmented Generation over Structured Documents**<br>
  Peiyuan Gao, Gaoyuan Zhang, Haojie Qin, Yahui Sun, Qianyi Zhang, Yunhao Zhang, Zeyu Wang, and Wei Lu. arXiv:2609.11390, 2026。投稿中。<br>
  将语义检索与文档结构结合，在证据不足时按需展开相关目录片段。[arXiv](https://arxiv.org/abs/2609.11390) · [PDF](https://arxiv.org/pdf/2609.11390)

## 开源治理

项目围绕上下文存储与检索、Agent 集成和部署运维持续迭代。已发布版本与更新日志请见 [GitHub Releases](https://github.com/volcengine/OpenViking/releases)。

开源治理委员会负责技术路线、版本与功能优先级、架构与兼容性评审、工程规范及生态集成。现任成员：

- Maojia Sheng（[@MaojiaSheng](https://github.com/MaojiaSheng)）
- Haojie Qin（[@qin-ctx](https://github.com/qin-ctx)）
- Jiahui Zhou（[@zhoujh01](https://github.com/zhoujh01)）
- Zhiheng Liu（[@ZaynJarvis](https://github.com/ZaynJarvis)）

符合条件的社区贡献者可通过后续提名与选举程序加入委员会。模块负责人与活跃评审者见[贡献指南](https://github.com/volcengine/OpenViking/blob/main/docs/repository/CONTRIBUTING_CN.md)。

功能建议和问题在 [GitHub Issues](https://github.com/volcengine/OpenViking/issues) 跟踪，代码与文档变更通过 Pull Request 评审。涉及公开接口、持久化、权限边界或跨模块架构的改动，请先说明当前行为、目标行为、请求或配置示例及兼容性影响，再开始实现。

## 社区参与

### 加入社区

<a id="lark-group"></a>

#### 飞书群

扫描二维码加入飞书群，交流使用问题与开发方案（需先安装[飞书客户端](https://www.feishu.cn/)）：

![飞书扫码加群](/lark-group-qrcode.png)

<a id="wechat-group"></a>

#### 微信群

扫描二维码添加小助手，备注“OpenViking”，申请加入交流群：

![微信扫码加群](/wechat-group-qrcode.png)

也可以加入 [Discord](https://discord.com/invite/eHvx8E9XF3)，或在 [X](https://x.com/openvikingai) 关注项目动态。

### 参与方式

- **报告问题或提建议**：在 [GitHub Issues](https://github.com/volcengine/OpenViking/issues) 提供场景、版本和复现步骤。
- **贡献代码或文档**：阅读[贡献指南](https://github.com/volcengine/OpenViking/blob/main/docs/repository/CONTRIBUTING_CN.md)，提交实现、测试、文档或翻译。
- **开发集成插件**：参考[插件开发指南](guides/agents/plugin-development.md)为 Agent 工具或框架接入 OpenViking。
- **分享实践**：在 [GitHub Discussions](https://github.com/volcengine/OpenViking/discussions) 或社区群分享案例、排障经验并协助其他用户。

希望开展技术合作或生态集成的研究机构与企业，可在 [GitHub Discussions](https://github.com/volcengine/OpenViking/discussions) 发起讨论，或通过飞书群联系团队。
