---
description: Understand OpenViking's context types, entry points, and deployment options.
---

# Overview

OpenViking is an open-source context database for AI agents. It organizes resources, memories, skills, rules, and live context inside a `viking://` virtual filesystem—combining path-prefix indexing, explicit tag filters, progressive L0/L1/L2 loading, and multi-tenant access boundaries to supply accurate context on demand.

If you are trying OpenViking for the first time, run the [Quickstart](quickstart.md) to get a source-backed answer locally. Then choose a workflow or deployment path below.

## Start with a Task

| Goal | What OpenViking Provides | Feature Guide |
| --- | --- | --- |
| Answer questions over project docs or code | Ingest sources, retrieve with path & tag filters, and trace back to source files | [Resources](../features/resources.md) · [Retrieval](../features/retrieval.md) |
| Carry user and task background across sessions | Record sessions, extract User/Peer long-term memory, and track experience reuse | [Memory and Sessions](../features/memory-and-sessions.md) |
| Reuse a repeatable workflow | Store and retrieve Skills so agents follow consistent procedures | [Skills](../features/skills.md) |
| Query live external system state | Mount remote MCP tools as searchable Live Context nodes | [Live Context](../features/live-context.md) |
| Enforce mandatory constraints during tasks | Compile policies into Rules and recall applicable requirements | [Rules (Beta)](../features/rules.md) |
| Distill sources into readable knowledge | Incrementally compile sources into a wiki, knowledge graph, or report | [Context Compilation](../features/context-compilation.md) |
| Ingest 3D, CAD, and multimodal sources with detail | Parse STEP, DWG, audio/video, and 38 other formats into Markdown + JSON artifacts via Understanding API | [Multimodal Content Understanding](../features/understanding-api.md) |
| Isolate teams, share directories, and protect secrets | Account/User/Peer boundaries, directory ACLs, and versioned Privacy masking | [Tenants, Users, and Peer Isolation](../features/tenancy-and-peers.md) · [Access Control](../features/access-control.md) |

## Context Types

| Type | What It Stores | How You Verify Value |
| --- | --- | --- |
| **Resource** | External documents, web pages, and code repositories | Key claims trace directly back to source files |
| **Memory** | User and Peer preferences, facts, and task experience extracted from sessions | A new session applies prior background without re-prompting |
| **Skill** | Workflow instructions and supporting files | An agent reads the Skill and produces compliant output |
| **Rule (Beta)** | Mandatory obligations, prohibitions, and exceptions under defined conditions | An agent checks task evidence against recalled rules and adjusts its output or actions |
| **Live Context** | Searchable nodes bound to remote Streamable HTTP MCP tools | Reading L2 invokes the upstream tool on demand and returns fresh output |

Every item is addressed by a `viking://` URI. Read directly when you know the path, or search first and drill down from directory abstracts and overviews into full files. See [Context Model](../concepts/context-model.md) and [Viking URI](../concepts/viking-uri.md) for the underlying design.

## Entry Points

![The CLI, existing agents, and VikingBot connect to the OpenViking context service. The gateway connects compatible clients.](/quickstart/overview.en.svg)

| Entry Point | Best For |
| --- | --- |
| **CLI & Web Studio** | Terminal operations in [CLI Setup](cli.md) (`ov`), and visual browsing, retrieval inspection, and task monitoring in [Web Studio](studio.md). |
| **Existing Agent** | Adding shared context and memory to coding agents and frameworks. Capture, commit, and recall behavior varies by plugin. See [Agent Onboarding](../agents/onboarding.md) and [Agent Integrations](../agents/overview.md). |
| **VikingBot** | Built-in agent for Q&A and tool tasks; used directly in the [Quickstart](quickstart.md). |
| **Context API** | Proxying model requests from API-key clients to add memory and OpenViking tools without writing a plugin. See [OpenViking Context API](../agents/gateway/overview.md). |
| **SDK / HTTP** | Controlling ingestion, retrieval, sessions, and administration from your own application. See [API Overview](../reference/api/overview.md). |

## Deployment Modes

Choose how to run OpenViking based on where data lives, who operates the service, and what support you need.

| Option | Environment & Data | Operations & Support | Prerequisites |
| --- | --- | --- | --- |
| **Self-hosted (Open Source)** | Your laptop, servers, or cloud account with storage you configure | You handle deployment, upgrades, backups, and access control; community support | Runtime environment, model credentials, and storage |
| **Managed Service** | Hosted on Volcengine or BytePlus (check provider terms for regions and data policies) | Provider operates infrastructure; you manage access, data, and API keys | Service activation and an API key |
| **Enterprise Deployment** | Your cloud account, VPC, or air-gapped environment under a delivery plan | Operations, support, and acceptance scope follow the delivery agreement | Deployment package, license, and environment checks |

### Self-Hosted (Open Source)

Use self-hosting when you want full control over the environment, local debugging, or custom application integration. The open-source server is licensed under [AGPLv3](https://github.com/volcengine/OpenViking/blob/main/LICENSE).

- For local evaluation, start with the [Quickstart](quickstart.md).
- Before sharing with a team, configure authentication, persistent storage, and backups using the [Self-Hosted Deployment Guide](../operate/deployment/self-hosted.md).

### Managed Service

- **Volcengine**: OpenViking Context is a managed service built on the open-source core. Obtain an API key from the [Volcengine OpenViking console](https://console.volcengine.com/vikingdb/openviking/region:openviking+cn-beijing), select **OpenViking Managed Service → Volcengine** in `ov config`, and save the connection. Check the [official Volcengine docs](https://docs.volcengine.com/docs/84313/2374478) for quotas, regions, and optional capabilities such as VikingBot and Compile Runtime.
- **BytePlus**: Hosted in Asia Pacific (Johor). Obtain an API key from the [BytePlus OpenViking console](https://console.byteplus.com/vikingdb/openviking/region:openviking+ap-southeast-1), select **OpenViking Managed Service → BytePlus** in `ov config`, and save the connection (see the [Cloud Providers Guide](../operate/deployment/cloud-providers.md#byteplus)).

### Enterprise Deployment

For private delivery with deployment packages and official support, submit the [enterprise inquiry form](https://my.feishu.cn/share/base/form/shrcnMFqymCd9sq77sLk34Krxoc) to arrange a deployment plan and license. See [Private Deployment](../operate/deployment/private-deployment.md) for Kubernetes and VikingDB deployment requirements.

## Next Steps

- Run your first local workflow in the [Quickstart](quickstart.md).
- Already have an OpenViking endpoint? Configure `ov` in [CLI Setup](cli.md) or open [Web Studio](studio.md).
- Connect your daily coding agent in [Agent Onboarding](../agents/onboarding.md).
- Explore path-prefix indexing, tag filters, BM25 keywords, and context assembly in [Retrieval](../features/retrieval.md).
