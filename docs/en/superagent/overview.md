---
description: "Overview of OpenViking SuperAgent: its architecture, message lifecycle, supported runtimes and chat channels, and how to choose between SuperAgent, agent plugins, and OpenViking Context API."
---

# OpenViking SuperAgent

OpenViking SuperAgent (command `ovsa`) is OpenViking's local agent framework for team collaboration. It runs on your own machine or cloud VM and connects coding agents you have already signed in to—such as Claude Code or Codex—to Feishu/Lark, Slack, WeChat, and other chat platforms. When someone makes a request in a group or direct chat, it works in your chosen workspace and posts the result back to the same conversation.

The division of labor is straightforward: **OpenViking remembers; SuperAgent talks and schedules.** Every group chat, direct chat, email, and meeting note syncs into the instance's own OpenViking user space, so context stays intact across new sessions, runtime switches, and restarts. SuperAgent decides whether each group line wakes the model, whether to speak, what work to offload to parallel background tasks, and runs authority and freshness checks before sending.

## What sets it apart {#what-is-different}

Many bridges can forward chat messages to a local coding agent. For real multi-person team groups, SuperAgent adds six capabilities:

| Capability | How It Works |
| --- | --- |
| **Memory across chats and platforms** | Every group, direct chat, email, and meeting note syncs into the instance's dedicated OpenViking space. A decision made in a Feishu group on Monday is available when someone asks in a WeChat DM on Wednesday. See [Memory](./memory.md) and [Memory and Context Continuity](./memory-continuity.md). |
| **Per-person preferences** | When someone says "reply to me in English from now on", it is stored under a hash of their channel identity and applies to them alone. The owner's preferences act as standing rules across every channel. |
| **Knows when to speak, avoids stale replies** | Every routed message receives an explicit decision: reply, spawn a background task, or call `stay_silent`. It keeps quiet on thanks, side conversations, and already-answered questions, and re-checks the conversation right before sending if newer messages arrived. See [Freshness Fence and Per-Message Decisions](./freshness-and-decisions.md). |
| **Per-group wake settings** | Broadcast groups can wake only on `@mention`, core team groups can let a small model screen relevance first, and Q&A groups can inspect every line. Unwoken lines still sync to OpenViking and appear as context next time it wakes. See [Group Message Gating](./message-gating.md). |
| **Parallel work without dropping people** | The front-line Router answers quick questions immediately and hands log analysis or code edits to parallel background Workers (3 regular slots plus 1 reserved follow-up slot by default), returning each result to whoever asked. See [Router and Worker Scheduling](./router-and-workers.md). |
| **Code and credentials stay local** | Repositories, intranet tools, and CLI logins never leave your machine; only normalized chat messages go in and out. |

## What happens in a conversation {#how-it-works}

![OpenViking SuperAgent system architecture: multi-channel Connector subprocesses feed the local Core daemon (inbound ledger, message gate, inbox, global Router, and ActionService single egress), backed by OpenViking long-term memory and an isolated background Worker pool](/superagent/01-overall-architecture.en.svg)

Trace a typical request in an engineering group: Alice sends `@bot can you check why CI failed on this PR?`:

1. **Connectors receive**: Each channel runs in an isolated subprocess that translates Feishu, Slack, WeChat, email, and other events into a single uniform format. One channel reconnecting does not disrupt the others.
2. **Core checks and records**: The Core daemon verifies sender identity and conversation type, deduplicates and logs every input, applies the group's wake rules, syncs the conversation asynchronously into OpenViking, and attaches owner and sender preferences before calling the model.
3. **Router decides**: The global Router handles inputs in order and answers simple questions directly. For a CI investigation, it hands off branch checkout, log review and tests to a background task so it can respond to other chats. It skips routine acknowledgments by default. If the wait warrants it, the Router may add a temporary `OnIt` reaction on supported channels.
4. **Workers execute in isolation**: A background Worker works in its own task directory and CLI session, returning a structured summary, draft, and artifact paths back to the Router.
5. **Core delivers through one outlet**: Only the Router can message people; Workers have no outbound send tools. Every reply passes through Core's ActionService for authorization, pre-send freshness verification, and duplicate-send protection.

For a side-by-side comparison with DeepSeek's Super-agent prototype, see [Comparison with DeepSeek's Super-agent Prototype](./deepseek-comparison.md).

## Runtimes and channels {#runtimes-and-channels}

- **Runtimes (the coding agent doing the work)**: Claude Code, Codex, TRAE CLI (TraeX), Pi (bundled), OpenCode, Antigravity, GitHub Copilot CLI, Factory Droid, Qoder, and DeepSeek Harness. `ovsa setup` picks one that works, and `/runtime` in owner DM switches anytime; foreground replies and background tasks can use different runtimes and models.
- **Channels**: Feishu/Lark, Slack, WeChat, QQ (official bot, or a personal account via OneBot), Telegram, DingTalk groups, email, plus custom external Connectors. One instance can serve multiple channels with shared memory; see [Chat channels](./channels.md).
- **Platforms**: macOS, Linux, WSL2 (x64 or arm64), and Windows 10/11 x64 (preview).

## SuperAgent, an agent plugin or the gateway {#superagent-plugin-or-gateway}

![Three integration modes: SuperAgent serves team chat with centrally attributed OpenViking memory; Agent Plugin adds memory to your own terminal coding agent; OpenViking Context API adds memory to any client via a Base URL; SuperAgent and terminal plugins coexist on one machine](/superagent/11-integration-modes.en.svg)

All three read and write OpenViking memory; choose based on who uses it and where requests enter:

| | SuperAgent | [Agent plugin](../agents/overview.md) | [OpenViking Context API](../agents/gateway/overview.md) |
| --- | --- | --- | --- |
| **What you get** | A collaborative team agent inside chat apps | Memory for the coding agent you run in your terminal | Memory for any client that accepts a custom Base URL |
| **Who uses it** | Everyone in the connected direct chats and groups | You, directly in your terminal | Clients routed through the gateway |
| **How memory is written** | SuperAgent writes centrally with speaker attribution and per-person preferences | Plugin hooks follow your terminal agent's lifecycle | Gateway captures memory at the end of each turn |
| **Coexistence with plugins** | Disables the CLI's own OpenViking plugin on launch to prevent duplicate reads/writes | Applies to terminal sessions only | Can be combined with plugins |

If you already use Claude Code with the OpenViking plugin in your terminal and want teammates to collaborate with it in Feishu or Slack, install SuperAgent alongside it. SuperAgent disables Claude Code's built-in OpenViking plugin when spawning it, leaving your interactive terminal use unchanged.

## Before you start {#before-you-start}

Prepare three prerequisites before running the installer:

- **A reachable OpenViking service**: Local or remote. `ovsa setup` detects existing configs such as `~/.openviking/ovcli.conf`. If you do not have one yet, follow the [Quickstart](../getting-started/quickstart.md) or use Volcengine's managed OpenViking.
- **At least one signed-in runtime**: Such as Claude Code or Codex. If none is installed yet, configure a model for the bundled Pi.
- **A chat account or bot credentials**: Feishu requires a phone-registered or enterprise account; prepare bot credentials for other channels as prompted by setup.

Continue to [Install and set up](./install.md).

> **Note**: Any connected chat can instruct SuperAgent to read and write files and run commands in your workspace. Connect only direct chats and groups you trust.
