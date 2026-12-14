# Team & Org

## Project Overview

OpenViking is an open-source context database for AI agents, initiated and maintained by the Viking team at ByteDance's Volcengine. It organizes resources, memories, and skills as files that agents can browse, search, and read on demand.

[View OpenViking on GitHub](https://github.com/volcengine/OpenViking)

## Team Introduction

### Viking Team Background

The Viking team develops vector retrieval, knowledge base, and memory management products. Its dozens of engineers work across distributed systems, machine learning, data engineering, and AI algorithms, and have run context engineering in commercial production. OpenViking applies that engineering experience to a context database developed with the open-source community.

#### Core Technical Capabilities

**Large-Scale Vector Retrieval System**
- Supports real-time retrieval and similarity computation over hundreds of millions of vectors
- Delivers millisecond-level latency to meet high-concurrency business scenarios
- Supports hybrid retrieval strategies combining semantic similarity and keyword matching

**Multimodal Content Understanding Engine**
- Supports intelligent parsing for text, images, audio, video, and more
- Achieves cross-modal semantic association and content understanding
- Provides unified content abstraction and semantic representation

**Distributed System Architecture Design**
- Extensive experience building highly available, scalable distributed systems
- Supports elastic scaling and automatic failure recovery
- Balances data consistency and system performance

This work involves three related problems: extracting searchable information from unstructured content, finding relevant context among many candidates, and retaining interaction experience for later tasks. OpenViking addresses these through [resource parsing and extraction](../concepts/06-extraction.md), [context retrieval](../concepts/07-retrieval.md), and [session and memory management](../concepts/08-session.md). These pages explain the implementation and conditions for use.

### Development History and Technical Evolution

| Time Period | Milestone | Technical Breakthroughs and Industry Impact |
|-------------|-----------|---------------------------------------------|
| **2019–2023** | VikingDB vector database widely adopted inside ByteDance | Powered multiple core products’ unstructured information retrieval; accumulated engineering experience in large-scale vector retrieval; validated the technical value of vector databases in real-world business scenarios |
| **2024** | Released developer-facing product matrix: VikingDB, Viking Knowledge Base, Viking Memory Base | Officially provided on Volcano Engine public cloud; successfully supported thousands of enterprise customers building AI-native applications; marked the successful transition from internal tooling to commercial products |
| **2025** | Expanded to upper-layer applications such as AI Search and Knowledge Assistants | Built a complete product matrix from infrastructure to application layer; further validated business value across scenarios; formed a full loop from technology to product |
| **Late 2025** | Open-sourced [MineContext](https://github.com/volcengine/MineContext) project | Explored proactive AI application patterns; validated personal context engineering ideas; accumulated community operation experience for OpenViking |
| **Early 2026** | Open-sourced OpenViking project | Released a newly designed context database architecture for the global AI Agent ecosystem; marked the strategic shift from commercial product provider to open-source contributor |

### Academic Collaboration and Industry–Academia Integration

Since its launch, OpenViking has worked with universities and research institutes to explore context database design and engineering practice for AI agents, keeping research work tied to real application needs.

We sincerely thank the following scholars for their contributions and guidance in launching OpenViking:

- Associate Professor Sun Yahui, School of Information, Renmin University of China
- Professor Gao Yunjun, School of Software, Zhejiang University; Researchers Zhu Yifan and Ge Congcong
- Associate Professor Dai Guohao, School of Artificial Intelligence, Shanghai Jiao Tong University; Co‑founder and Chief Scientist of Wuwen Xinqiong

Our collaboration models include:

- **Joint research projects**: frontier research in context engineering
- **Technical workshops**: regular academic exchanges and technical reviews
- **Talent cultivation**: practice platforms and research topics for graduate students
- **Technology transfer**: turning research results into engineering practice

### Research Papers

The following papers come from this collaboration. Parts of their core mechanisms are integrated into OpenViking.

- **VikingMem: A Memory Base Management System for Stateful LLM-based Applications**<br>
  Jiajie Fu, Junwen Chen, Mengzhao Wang, Aoxiang He, Maojia Sheng, Xiangyu Ke, Yifan Zhu, and Yunjun Gao. arXiv:2605.29640, 2026. Presented at VLDB 2026.<br>
  Event-driven extraction, update, and consolidation of long-term memory for stateful agents. [arXiv](https://arxiv.org/abs/2605.29640) · [PDF](https://arxiv.org/pdf/2605.29640)
- **Directory-Aware Query and Maintenance in Vector Databases**<br>
  Mengzhao Wang, Zheng Gong, Jingpei Hu, Jiajie Fu, Maojia Sheng, Junwen Chen, and Yifan Zhu. arXiv:2606.16903, 2026. Accepted by ICDE.<br>
  Formal foundations and index design (TrieHI) for directory-scoped retrieval, which OpenViking uses to resolve directory scopes before vector ranking. [arXiv](https://arxiv.org/abs/2606.16903) · [PDF](https://arxiv.org/pdf/2606.16903)
- **VikingRAG: Accurate and Token-efficient Retrieval-augmented Generation over Structured Documents**<br>
  Peiyuan Gao, Gaoyuan Zhang, Haojie Qin, Yahui Sun, Qianyi Zhang, Yunhao Zhang, Zeyu Wang, and Wei Lu. arXiv:2609.11390, 2026. Submitted.<br>
  Combines semantic search with document structure, expanding relevant directory segments as evidence gaps arise. [arXiv](https://arxiv.org/abs/2609.11390) · [PDF](https://arxiv.org/pdf/2609.11390)

## Open-Source Organization

### Project Development Stages

Development covers context storage and retrieval, agent integrations, and deployment. See [GitHub Releases](https://github.com/volcengine/OpenViking/releases) for released changes, [GitHub Discussions](https://github.com/volcengine/OpenViking/discussions) for planned directions, and the [documentation authoring guide](https://github.com/volcengine/OpenViking/blob/main/docs/CONTRIBUTING.md) when updating docs.

### Governance Structure and Decision-Making

The governance committee oversees technical direction, release and feature priorities, architecture and compatibility reviews, engineering standards, contributor collaboration, and integrations with related projects. Members include Maojia Sheng ([@MaojiaSheng](https://github.com/MaojiaSheng)), Haojie Qin ([@qin-ctx](https://github.com/qin-ctx)), Jiahui Zhou ([@zhoujh01](https://github.com/zhoujh01)), and Zhiheng Liu ([@ZaynJarvis](https://github.com/ZaynJarvis)). Eligible community contributors can join the committee through future nomination and election procedures.

See the [contribution guide](https://github.com/volcengine/OpenViking/blob/main/CONTRIBUTING.md) for module contacts and recently active reviewers.

Feature proposals and problems are discussed in [GitHub Issues](https://github.com/volcengine/OpenViking/issues). Code and documentation changes are reviewed through pull requests. Before implementing changes to public interfaces, persistence, permission boundaries, or architecture across modules, describe the current and intended behavior, request or configuration examples, and compatibility impact.

## Community Participation

### Join the Community

#### Lark Group

Scan the QR code to discuss usage questions and development plans:

![Join via Lark QR](../../images/lark-group-qrcode.png)

Install the [Lark client](https://www.feishu.cn/) first.

#### WeChat Group

Scan the QR code to add the assistant and mention "OpenViking" to request an invitation:

![Join via WeChat QR](../../images/wechat-group-qrcode.png)

You can also join [Discord](https://discord.com/invite/eHvx8E9XF3) or follow project updates on [X](https://x.com/openvikingai).

### Ways to Participate

- **Report a problem or suggest a feature:** include the use case, version, and reproduction steps in an [issue](https://github.com/volcengine/OpenViking/issues).
- **Improve code or documentation:** read the [contribution guide](https://github.com/volcengine/OpenViking/blob/main/CONTRIBUTING.md), then submit code, tests, documentation, or translations.
- **Build an integration:** add a plugin for an agent tool or framework using the [plugin development guide](../agent-integrations/18-plugin-development.md).
- **Share experience:** post usage examples and troubleshooting notes, or help other users in the community.

For what to include in issues and pull requests, see the [contribution guide](https://github.com/volcengine/OpenViking/blob/main/CONTRIBUTING.md).

## Discussion and Collaboration

The [GitHub repository](https://github.com/volcengine/OpenViking) holds code, documentation, and review records. Use [GitHub Discussions](https://github.com/volcengine/OpenViking/discussions) for design discussions and community exchange, chat for immediate discussion, and an issue or pull request for work that needs tracking.

Research institutions and companies interested in technical collaboration or integrations can start a thread in GitHub Discussions or contact the team through the Lark group.
