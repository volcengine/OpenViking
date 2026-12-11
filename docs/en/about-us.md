---
description: Learn about the OpenViking team, academic collaborations, governance, and community channels.
sidebar: false
---

# About Us

## Project Overview

OpenViking is an open-source context database for AI agents, initiated and maintained by the Viking team at ByteDance's Volcengine. It organizes resources, memories, skills, and rules as browsable, searchable files that agents read on demand.

[View OpenViking on GitHub](https://github.com/volcengine/OpenViking)

## Team Background

The Viking team develops vector retrieval, knowledge base, and memory management products across distributed systems, machine learning, data engineering, and AI algorithms. OpenViking brings that production context-engineering experience to an open-source context database developed with the community.

Our core work centers on three interconnected problems: extracting searchable structure from unstructured content, retrieving relevant context across large collections, and retaining interaction experience for later tasks. OpenViking addresses these through [extraction and retrieval](concepts/extraction-and-retrieval.md) and [sessions and memory](concepts/sessions-and-memory.md).

### Evolution and Milestones

| Period | Milestone | Technical Impact |
| --- | --- | --- |
| **2019–2023** | Internal adoption of VikingDB at ByteDance | Supported unstructured retrieval across core products; established large-scale vector indexing and hybrid retrieval engineering practices |
| **2024** | Public release of VikingDB, Viking Knowledge Base, and Viking Memory Base | Launched on Volcengine public cloud, serving enterprise AI applications |
| **2025** | Expansion to AI Search and Knowledge Assistants | Validated end-to-end context engineering from infrastructure to application layer |
| **Late 2025** | Open-sourced [MineContext](https://github.com/volcengine/MineContext) | Explored proactive personal context workflows and built early open-source community practices |
| **Early 2026** | Open-sourced OpenViking | Released a filesystem-oriented context database architecture for the AI agent ecosystem |

### Academic Collaboration

Since launch, OpenViking has collaborated with universities and research institutes on context database design and agent memory systems. We thank the following scholars for their guidance and contributions:

- Associate Professor Sun Yahui, School of Information, Renmin University of China
- Professor Gao Yunjun, School of Software, Zhejiang University; Researchers Zhu Yifan and Ge Congcong
- Associate Professor Dai Guohao, School of Artificial Intelligence, Shanghai Jiao Tong University; Co-founder and Chief Scientist of Wuwen Xinqiong

### Research Papers

The following papers come from this collaboration, with core mechanisms integrated into OpenViking:

- **VikingMem: A Memory Base Management System for Stateful LLM-based Applications**<br>
  Jiajie Fu, Junwen Chen, Mengzhao Wang, Aoxiang He, Maojia Sheng, Xiangyu Ke, Yifan Zhu, and Yunjun Gao. arXiv:2605.29640, 2026. Presented at VLDB 2026.<br>
  Event-driven extraction, update, and consolidation of long-term memory for stateful agents. [arXiv](https://arxiv.org/abs/2605.29640) · [PDF](https://arxiv.org/pdf/2605.29640)
- **Directory-Aware Query and Maintenance in Vector Databases**<br>
  Mengzhao Wang, Zheng Gong, Jingpei Hu, Jiajie Fu, Maojia Sheng, Junwen Chen, and Yifan Zhu. arXiv:2606.16903, 2026. Accepted by ICDE.<br>
  Formal foundations and TrieHI index design for directory-scoped retrieval before vector ranking. [arXiv](https://arxiv.org/abs/2606.16903) · [PDF](https://arxiv.org/pdf/2606.16903)
- **VikingRAG: Accurate and Token-efficient Retrieval-augmented Generation over Structured Documents**<br>
  Peiyuan Gao, Gaoyuan Zhang, Haojie Qin, Yahui Sun, Qianyi Zhang, Yunhao Zhang, Zeyu Wang, and Wei Lu. arXiv:2609.11390, 2026. Submitted.<br>
  Combines semantic search with document structure, expanding relevant directory segments as evidence gaps arise. [arXiv](https://arxiv.org/abs/2609.11390) · [PDF](https://arxiv.org/pdf/2609.11390)

## Open-Source Governance

Development spans context storage and retrieval, agent integrations, and deployment tooling. See [GitHub Releases](https://github.com/volcengine/OpenViking/releases) for released versions and changelogs.

The governance committee oversees technical direction, release priorities, architecture and compatibility reviews, engineering standards, and ecosystem integrations. Current members:

- Maojia Sheng ([@MaojiaSheng](https://github.com/MaojiaSheng))
- Haojie Qin ([@qin-ctx](https://github.com/qin-ctx))
- Jiahui Zhou ([@zhoujh01](https://github.com/zhoujh01))
- Zhiheng Liu ([@ZaynJarvis](https://github.com/ZaynJarvis))

Eligible community contributors can join the committee through future nomination and election procedures. See the [contribution guide](https://github.com/volcengine/OpenViking/blob/main/CONTRIBUTING.md) for module contacts and active reviewers.

Feature proposals and issues are tracked in [GitHub Issues](https://github.com/volcengine/OpenViking/issues), and code or documentation changes are reviewed through pull requests. For changes affecting public interfaces, persistence, permission boundaries, or cross-module architecture, describe the current and intended behavior, concrete request or configuration examples, and compatibility impact before implementing.

## Community

### Join the Community

#### Lark Group

Scan the QR code to discuss usage questions and development plans (requires the [Lark client](https://www.feishu.cn/)):

![Join via Lark QR](/lark-group-qrcode.png)

#### WeChat Group

Scan the QR code to add the assistant and mention "OpenViking" to request an invitation:

![Join via WeChat QR](/wechat-group-qrcode.png)

You can also join [Discord](https://discord.com/invite/eHvx8E9XF3) or follow project updates on [X](https://x.com/openvikingai).

### Ways to Participate

- **Report issues or propose features**: include the use case, version, and reproduction steps in [GitHub Issues](https://github.com/volcengine/OpenViking/issues).
- **Contribute code or docs**: read the [contribution guide](https://github.com/volcengine/OpenViking/blob/main/CONTRIBUTING.md) and submit code, tests, documentation, or translations.
- **Build an integration**: create a plugin for an agent tool or framework using the [plugin development guide](guides/agents/plugin-development.md).
- **Share experience**: post usage notes, troubleshooting guides, or help other users in [GitHub Discussions](https://github.com/volcengine/OpenViking/discussions) and community chat.

Research institutions and companies interested in technical collaboration or ecosystem integrations can open a thread in [GitHub Discussions](https://github.com/volcengine/OpenViking/discussions) or contact the team via the Lark group.
