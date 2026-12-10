---
description: OpenViking SuperAgent brings the coding agent on your machine into Feishu/Lark, Slack and other team chats, keeps its memory in OpenViking, and knows when to speak in a group.
---

# OpenViking SuperAgent

OpenViking SuperAgent (command `ovsa`) is OpenViking's own team agent: it remembers what the team said and knows when to speak. It runs on your own computer or cloud VM and connects a coding agent you have already signed in to, such as Claude Code or Codex, to Feishu/Lark, Slack, WeChat and other chats. When someone asks for something in a group or a direct chat, it does the work in your workspace and answers in the same conversation.

The split is simple: OpenViking remembers, SuperAgent talks. Every chat, email and meeting note goes into one OpenViking store, so it picks up where it left off after a new session, a runtime switch or a restart. SuperAgent decides whether each message needs an answer, who should do the work, and when to send the result.

## What sets it apart {#what-is-different}

Plenty of tools already connect a local agent to a chat app. SuperAgent adds the following:

| Capability | What it means |
| --- | --- |
| Memory across conversations | Every group, direct chat, email and meeting note is synced into the instance's own OpenViking. A decision made in one group on Monday is there when someone asks in another group on Wednesday. |
| Per-person preferences | When someone says "reply to me in English from now on", that is stored under that person and applies to them only. The owner's preferences are its standing rules. See [Memory](./05-memory.md). |
| Knows when to speak | Every message gets a decision: reply, hand it to a background task, or stay silent. It keeps quiet when someone else already answered, when two people are talking, or when it is only thanked. Before sending, it checks the conversation again and reconsiders if something new arrived. |
| Per-group wake settings | Some groups wake it only when it is addressed, some let a small model judge relevance first, some show it every line. Lines that did not wake it are still stored, so it can follow the earlier discussion when it does speak. See [Group chats and boundaries](./04-groups-and-boundaries.md). |
| Several people at once, none dropped | The front-line router decides on each message in turn, answers quick ones at once, and hands research and coding to background workers that run in parallel. Each result goes back to the person who asked. |
| Your machine, your control | Code, credentials and local tools stay on your machine; only chat messages go in and out. |

## What happens in a conversation {#how-it-works}

1. **Connectors receive**: one subprocess per channel turns messages from Feishu, Slack, WeChat, email and the rest into uniform input lines.
2. **Core checks**: the daemon checks identity and authority, deduplicates and records every input, decides whether a group line wakes the model, syncs the conversation into OpenViking, and attaches the sender's and the owner's preferences.
3. **The router decides**: the front-line session takes the inputs one by one, answers what is quick, and creates a task for work that needs doing.
4. **Workers do the work**: background sessions (3 in parallel by default) work in the workspace and report back to the router.
5. **Core sends**: the router's reply goes out through Core, where authority, freshness and duplicate checks run.

Only the router talks to people; workers only report. Whatever worker produced a result, the same checks run before it is sent: is it going to the right person, has anything newer arrived in that conversation, has it been sent already.

## Runtimes and channels {#runtimes-and-channels}

**Runtimes** (the coding agent that does the work): Claude Code, Codex, TRAE CLI (TraeX), Pi (bundled), OpenCode, Antigravity, GitHub Copilot CLI, Factory Droid, Qoder and DeepSeek Harness. Choose one in setup and switch later with `/runtime` in a direct chat. Answering messages and background work can use different runtimes.

**Channels**: Feishu/Lark, Slack, WeChat, QQ (official bot, or a personal account through OneBot), Telegram, DingTalk groups and email. One instance can serve several channels with one shared memory. See [Chat channels](./03-channels.md) for the differences.

**Systems**: macOS, Linux and WSL2 (x64 or arm64), and Windows 10/11 x64 (preview).

## SuperAgent, an agent plugin or the gateway {#superagent-plugin-or-gateway}

All three read and write OpenViking memory. They differ in what you get:

| | SuperAgent | [Agent plugin](../agent-integrations/01-overview.md) | [OpenViking Gateway](../guides/15-gateway.md) |
| --- | --- | --- | --- |
| What you get | A team agent that works in chat | Memory for the agent you use in your terminal | Memory for any client that can set a base URL |
| Who uses it | Everyone in the connected groups and direct chats | You | Clients connected to the gateway |
| How memory is written | SuperAgent writes it, naming each speaker and keeping preferences per person | The plugin writes on the agent's events | The gateway writes at the end of each turn |
| Existing plugins | Runtimes it starts do not load their own OpenViking plugin, so nothing is read or written twice | — | Can be combined with plugins |

If you already use Claude Code with the OpenViking plugin in your terminal and want colleagues to hand it work in a group, use SuperAgent. Both can live on the same machine: SuperAgent switches the plugin off when it starts Claude Code, and your terminal use is unchanged.

## Before you start {#before-you-start}

- **A reachable OpenViking service**, local or remote. Setup detects existing configuration on the machine (for example `~/.openviking/ovcli.conf`). If you have none, follow the [Quickstart](../getting-started/02-quickstart.md) or use Volcengine's managed OpenViking. This step cannot be skipped.
- **A signed-in runtime**, for example Claude Code or Codex. Without one, configure a model for the bundled Pi.
- **A chat account.** Feishu needs a phone-registered or enterprise account; for other channels, prepare the bot credentials setup asks for.

Then continue with [Install and set up](./02-install.md).

> **Note**: every connected chat can make it read and write files and run commands in your workspace. Connect only direct chats and groups you trust.
