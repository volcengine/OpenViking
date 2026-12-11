---
description: Understand OpenViking's context types, entry points, and deployment options.
---

# Overview

OpenViking is an open-source context database for AI agents. It organizes resources, memories, skills, and rules as browsable, searchable files under `viking://` URIs. OpenViking stores and supplies context; agents read that context on demand to answer questions or execute tasks.

If you are trying OpenViking for the first time, run the [Quickstart](quickstart.md) to get a source-backed answer locally. Then choose a workflow or deployment path below.

## Start with a Task

| Goal | What OpenViking Provides | Next Guide |
| --- | --- | --- |
| Answer questions over project docs or code | Ingest sources, retrieve relevant sections, and inspect original files | [Resources](../guides/features/resources.md) |
| Carry user and task background across sessions | Record sessions, extract structured memory, and recall it in new sessions | [Memory and Sessions](../guides/features/memory-and-sessions.md) |
| Reuse a repeatable workflow | Store and retrieve Skills so agents follow consistent procedures | [Skills](../guides/features/skills.md) |
| Enforce mandatory constraints during tasks | Compile policies into Rules and recall applicable requirements | [Rules (Beta)](../guides/features/rules.md) |
| Distill sources into readable knowledge | Compile sources into a wiki or other Skill-defined outputs | [Context Compilation](../guides/features/context-compilation.md) |

## Context Types

| Type | What It Stores | How You Verify Value |
| --- | --- | --- |
| **Resource** | External documents, web pages, and code repositories | Key claims trace directly back to source files |
| **Memory** | User preferences, background, and task experience extracted from sessions | A new session applies prior background without re-prompting |
| **Skill** | Workflow instructions and supporting files | An agent reads the Skill and produces compliant output |
| **Rule (Beta)** | Mandatory obligations, prohibitions, and exceptions under defined conditions | An agent checks task evidence against recalled rules and adjusts its output or actions |

Every item is addressed by a `viking://` URI. Read directly when you know the path, or search first and drill down from directory abstracts and overviews into full files. See [Context Model](../concepts/context-model.md) and [Viking URI](../concepts/viking-uri.md) for the underlying design.

## Entry Points

![The CLI, existing agents, and VikingBot connect to the OpenViking context service. The gateway connects compatible clients.](/quickstart/overview.en.svg)

| Entry Point | Best For |
| --- | --- |
| **CLI & Studio** | Terminal operations (`ov`) and visual browsing, retrieval inspection, and task monitoring in Studio. See [CLI & Studio](cli-and-studio.md). |
| **Existing Agent** | Adding shared context and memory to coding agents and frameworks. Capture, commit, and recall behavior varies by plugin. See [Agent Onboarding](agent-onboarding.md) and [Agent Integrations](../guides/agents/overview.md). |
| **VikingBot** | Built-in agent for Q&A and tool tasks; used directly in the [Quickstart](quickstart.md). |
| **Gateway** | Proxying model requests from API-key clients to add memory and OpenViking tools without writing a plugin. See [Gateway Overview](../guides/gateway/overview.md). |
| **SDK / HTTP** | Controlling ingestion, retrieval, sessions, and administration from your own application. See [API Overview](../reference/api/overview.md). |

## Deployment Modes

Choose how to run OpenViking based on where data lives, who operates the service, and what support you need.

| Option | Environment & Data | Operations & Support | Prerequisites |
| --- | --- | --- | --- |
| **Self-hosted (Open Source)** | Your laptop, servers, or cloud account with storage you configure | You handle deployment, upgrades, backups, and access control; community support | Runtime environment, model credentials, and storage |
| **Managed Service** | Hosted on BytePlus or Volcengine (check provider terms for regions and data policies) | Provider operates infrastructure; you manage access, data, and API keys | Service activation and an API key |
| **Enterprise Deployment** | Your cloud account, VPC, or air-gapped environment under a delivery plan | Operations, support, and acceptance scope follow the delivery agreement | Deployment package, license, and environment checks |

### Self-Hosted (Open Source)

Use self-hosting when you want full control over the environment, local debugging, or custom application integration. The open-source server is licensed under [AGPLv3](https://github.com/volcengine/OpenViking/blob/main/LICENSE).

- For local evaluation, start with the [Quickstart](quickstart.md).
- Before sharing with a team, configure authentication, persistent storage, and backups using the [Self-Hosted Deployment Guide](../operate/deployment/self-hosted.md).

### Managed Service

- **BytePlus**: Hosted in Asia Pacific (Johor). Connect with your instance API key via the [Cloud Providers Guide](../operate/deployment/cloud-providers.md). Selecting BytePlus in `ov config` configures the service URL automatically.
- **Volcengine**: OpenViking Context is a managed service built on the open-source core. Obtain an API key from the [Volcengine OpenViking console](https://console.volcengine.com/vikingdb/openviking/region:openviking+cn-beijing), select **OpenViking Managed Service → Volcengine** in `ov config`, and save the connection. Check the [official Volcengine docs](https://docs.volcengine.com/docs/84313/2374478) for quotas, regions, and optional capabilities such as VikingBot and Compile Runtime.

### Enterprise Deployment

For private delivery with deployment packages and official support, submit the [enterprise inquiry form](https://my.feishu.cn/share/base/form/shrcnMFqymCd9sq77sLk34Krxoc) to arrange a deployment plan and license. See [Private Deployment](../operate/deployment/private-deployment.md) for Kubernetes and VikingDB deployment requirements.

## Next Steps

- Run your first local workflow in the [Quickstart](quickstart.md).
- Already have an OpenViking endpoint? Configure `ov` and open Studio in [CLI & Studio](cli-and-studio.md).
- Connect your daily coding agent in [Agent Onboarding](agent-onboarding.md).
- Evaluate retrieval quality on your own corpus in [Retrieval Guide](../guides/features/retrieval.md).
