---
description: Give any API-key model client OpenViking memory by pointing it at OpenViking Context API.
---

# OpenViking Context API

OpenViking Context API is a model API proxy that gives OpenViking context to any client that lets you change its base URL. You change two settings: the base URL becomes the gateway address, and the provider's API key becomes a gateway key. There is no plugin to install and no code or prompt to change.

> Formerly OpenViking Gateway. Only the name changed: gateway keys, the `openviking-gateway` command and the `gateway` config stay the same. The address prefix changed from `/gateway` to `/context`; `/gateway` will be removed soon, so please switch to `/context`.

While it forwards a request, the gateway does three things:

| Capability | What the gateway does |
| --- | --- |
| Automatic recall | For each new user message, the gateway searches OpenViking, appends the relevant memory to that message, and then passes it to the model. |
| Model-driven memory | The model can call OpenViking tools to search, read, write and import material. The gateway runs the tools, so the client does not declare or implement any of them. |
| Saving and compaction | The gateway saves conversations to OpenViking, which extracts new memories from them. When a conversation nears the model's context window, the gateway has the same model write a summary that replaces the earlier part. |

For an animated walkthrough of how the gateway works, see [openviking.ai/gateway](https://openviking.ai/gateway). To connect a client right away, go to [Connect clients](../gateway/03-connect-clients.md); to find the page for any other task or Studio tab, see [Where to go next](#next-steps).

> **Note**: OpenViking Context API is a different component from VikingBot Gateway (`vikingbot gateway`), which handles remote access and chat platforms.

## Who it is for {#who-it-is-for}

- **For**: clients that cannot install a plugin or MCP server, such as chat apps, SDK scripts and low-code platforms, and teams that want to manage providers, keys and memory settings in one place.
- **Not for**: clients signed in directly with a subscription (use a [subscription proxy upstream](../gateway/07-upstreams.md#custom-upstreams) instead; Codex can use a ChatGPT subscription this way, see [Use a ChatGPT subscription](../gateway/03-connect-clients.md#codex-chatgpt-subscription)), and clients such as Cursor and Trae whose model calls leave from the vendor's servers.

The gateway supports three model APIs: Anthropic Messages, OpenAI Chat Completions and OpenAI Responses (when every request carries the full history; see [Client requirements](../gateway/04-openviking-tools.md#client-requirements)). It forwards each request to a model endpoint you configure, called an **upstream**. A request goes out in the same API it came in; the gateway never converts between APIs.

## Key terms {#key-terms}

Every gateway page uses these terms in exactly this sense. Users in an OpenViking account share its upstreams and context profiles; gateway keys and request logs belong to individual users.

| Term | What it means | Explained in |
| --- | --- | --- |
| Upstream | A model endpoint the gateway forwards requests to, with its API key; each upstream speaks exactly one of the three APIs. | [Upstreams](../gateway/07-upstreams.md#upstreams) |
| Context profile | A named set of memory settings, such as the recall budget, whether conversations are saved and whether OpenViking tools are offered; each gateway key uses one. | [Context profiles](../gateway/08-context-profiles.md#context-profiles) |
| Gateway key | The key (`ovgw_…`) a client uses in place of the provider API key; it binds one OpenViking user, one context profile and a set of upstreams. | [Gateway keys](../gateway/09-gateway-keys.md#gateway-keys) |
| OpenViking API key | Your OpenViking user key: it signs you in to Studio and decides which account and user memory is read and written as. | [Keys and credentials](22-gateway-operations.md#keys-and-credentials) |
| Gateway management key | An optional key (`ovgm_…`); once set, only requests that carry it can change upstreams and context profiles. Who may change what is in the [access matrix](../api/25-gateway.md#credentials-and-account-scope). | [Gateway management key](22-gateway-operations.md#gateway-management-key) |
| Conversation | The requests the gateway treats as one chat; a conversation keeps the context profile and upstream it started with. Its turns are saved to one OpenViking session, also when the client rewrites the history (see [When conversations are saved](../gateway/01-how-it-works.md#when-conversations-are-saved)). | [How conversations are recognized](../gateway/03-connect-clients.md#how-conversations-are-recognized) |
| Recall | Searching OpenViking for memory related to the current message and appending it to that message. | [What the model sees](../gateway/01-how-it-works.md#what-the-model-sees) |
| Saving | Writing each finished turn to an OpenViking session as soon as its reply ends, so a later commit can turn it into memories. | [When conversations are saved](../gateway/01-how-it-works.md#when-conversations-are-saved) |
| Commit | Telling OpenViking that the saved messages of a session are ready: it archives them and extracts memories from them in the background. The gateway commits by the context profile's commit settings, or leaves it to OpenViking with `openviking_auto_commit`. A saved turn becomes memory only after a commit. | [When conversations are saved](../gateway/01-how-it-works.md#when-conversations-are-saved) |
| Compaction | When a conversation nears the model's context window, the same model writes a summary that replaces everything before the cut. | [Long conversations in the gateway](../gateway/05-long-conversations.md#long-conversations) |
| Prompt caching | A provider billing feature: the part of a request that matches the start of the previous request is billed at the cached rate, usually a small fraction of the full rate, and everything from the first differing byte on at the full rate. | [Replay and prompt caching](../gateway/01-how-it-works.md#replay) |
| Local dev mode | An OpenViking server running in dev mode: bound to `127.0.0.1` with no `root_api_key`, so Studio needs no API key and everything runs as the `default` user. | [Local server](../gateway/02-quickstart.md#local-server-no-api-key) |
| OpenViking tools | The tools your OpenViking server provides (named `openviking_…`), which the gateway offers to the model and runs itself while the model answers. | [OpenViking tools](../gateway/04-openviking-tools.md#agentic-memory-for-any-client) |

## Architecture at a glance {#architecture-at-a-glance}

![OpenViking Context API in its two forms. Embedded: clients call the OpenViking Server port, which passes everything under /context (model APIs, uploads and gateway management) to the gateway in the same process; the gateway searches and saves memory over loopback HTTP with the user's own OpenViking key. Standalone: openviking-gateway on its own port serves the same /context paths and a gateway-only Studio, and calls an existing OpenViking service over HTTP(S). Either way the gateway forwards each request to the upstream model provider in the same API, sessions and memories live in OpenViking, and the gateway keeps its own data in two local SQLite files by default or in shared Redis, encrypted when OpenViking encryption is on](../../images/gateway/architecture.en.svg)

- **Where it runs**: once enabled, inside OpenViking Server on the server's port. You can also run `openviking-gateway` on its own against an existing OpenViking service, open source or OpenViking Cloud. Either way, every gateway URL is under `/context`, such as `/context/v1`, so clients use the same paths. See [Choose a deployment form](22-gateway-operations.md#deployment-options).
- **How it relates to OpenViking**: the gateway only calls OpenViking's public APIs. Embedding and memory extraction happen in OpenViking.
- **Where the data lives**: sessions and memories live in OpenViking. The gateway defaults to two SQLite files and can use shared Redis for multiple replicas. OpenViking encryption protects stored values in either backend. See [Security and data](../gateway/11-security-and-data.md).
- **When something fails**: if OpenViking is down, conversations go on without memory, and the next turn that ends after it is back saves what was missed. If the gateway is down, every model call that goes through it fails.

## What you get and what it costs {#what-you-get-and-what-it-costs}

What you get:

- relevant memory on every new message;
- your soul (the instructions in `soul.md`) and user profile at the start of a new conversation;
- conversations saved to OpenViking and turned into new memories;
- automatic compaction of long conversations;
- with OpenViking tools on, a model that searches, reads and writes memory itself (see [Agentic memory for any client](../gateway/04-openviking-tools.md#agentic-memory-for-any-client)).

What it costs:

- the first model call of each new message can wait up to 2 extra seconds;
- added memory is billed as input tokens, mostly at the cached rate on later requests;
- the turn that triggers compaction makes one extra model call.

For how each of these works, turn by turn, see [How OpenViking Context API works](../gateway/01-how-it-works.md).

## Gateway or plugin? {#gateway-or-plugin}

OpenViking also connects to agents through plugins, such as those for Claude Code, Codex, Cursor, TRAE, OpenCode, pi, DSH, OpenClaw and Hermes (see [Choose an integration](../agent-integrations/01-overview.md)). Both read and write the same OpenViking memory. What separates them is where they run: the gateway sits on the model call path and changes the request the model receives, while a plugin runs inside one agent and works through that agent's events. Neither is better in general; most differences below follow from that one fact, and some vary from plugin to plugin.

### Side by side {#gateway-and-plugin-compared}

| | OpenViking Context API | Agent plugin |
| --- | --- | --- |
| Where it runs | One shared service between clients and the model provider. It sees only model requests. | Inside each agent, through its hooks or extension API. It sees the agent's sessions, events and workspace. |
| Clients | Any client whose base URL and API key you can set, in Anthropic Messages, Chat Completions or Responses: chat apps, SDK scripts, low-code platforms and coding agents. Not Cursor or TRAE, whose model calls leave from the vendor's servers. | Only agents that have an OpenViking plugin. Other MCP clients can add the OpenViking tools, without automatic recall or saving. |
| Model sign-in | Needs a provider API key, held by the gateway or [sent by each client](../gateway/03-connect-clients.md#bring-your-own-provider-key). Clients cannot sign in with a subscription; use a [subscription proxy upstream](../gateway/07-upstreams.md#custom-upstreams) instead. Codex can use a ChatGPT subscription through [CLIProxyAPI](../gateway/03-connect-clients.md#codex-chatgpt-subscription); for other subscription services, check their terms yourself. | Does not touch model calls, so the agent keeps its own sign-in, subscriptions included. |
| Recall | For each new user message, appended to that message; the search waits at most 2 seconds by default. Searches memories, resources and skills by default. | On the agent's prompt event. Shared-flow plugins send the session ID so the server can expand the query from the conversation; recall includes stored context, resource summaries, and skills. |
| Saving | Finished turns, with the client's own tool calls and results, as each turn ends. Sub-agent and housekeeping requests are not saved. | On the agent's events, usually at the end of each turn. Sub-agents differ: Claude Code, OpenCode and DSH save them as separate sessions, Codex folds them into the main session, Hermes skips them. |
| OpenViking tools | The gateway runs them during the reply, so clients without tool or MCP support get them too. Every tool is selected by default. Calls [skip the client's permission prompts](../gateway/04-openviking-tools.md#risks-and-controls) and show a one-line notice. | The agent runs them as its own tools, so calls and results appear in the transcript and follow the agent's tool permissions. |
| Prompt caching | Puts each memory block back byte for byte on later requests, so the cached prefix holds. The **Overview** tab shows the cache hit rate. | Depends on the plugin. Hook-based plugins hand the block to the agent, which keeps it in its history; pi and OpenCode v2 also keep earlier recall stable; OpenClaw attaches context at `before_prompt_build` and reuses it when that prompt is rebuilt. |
| Long conversations | Compacts near the model's context window for any client, including apps that never compact. The [experimental agent-managed context windows](../gateway/05-long-conversations.md#experimental-agent-managed-context-windows) let the model start fresh windows itself. | The agent compacts; most plugins commit what they captured first. pi can optionally replace the agent's summary with OpenViking's; OpenClaw uses native host compaction. |
| Per-project memory | Cannot see the working directory. To keep projects apart, give each one a gateway key bound to a different OpenViking user. | Coding-host plugins tag context with the current repository. OpenClaw and Hermes use conversation identities; magpie can use the client directory. |
| Visibility | Added memory is invisible unless the profile turns on the [recall summary](../gateway/08-context-profiles.md#recall-summary). Studio's request log shows counts and saving status, not content. | Claude Code's status line and `/openviking-memory:ov` command show recall counts and where added context came from; pi's status line shows the connection. Other plugins have no indicator of their own. |
| Setup and operation | One service, embedded in OpenViking Server or standalone. Users change only a base URL and a key; upstreams, profiles and keys are managed in Studio. | Installed and upgraded on each machine, each with its own OpenViking credentials. |
| Teams | An admin issues one gateway key per person and can revoke each one. Users never see the provider key when the gateway holds it. | Each person installs the plugin with their own OpenViking API key. Behavior settings can be shared per repository in `.openviking/config.json`. |
| When something fails | Without OpenViking, requests go on without memory, and the next turn that ends after it is back saves what was missed; a conversation that stops meanwhile loses its last turn. If the gateway is down (for the embedded form, the OpenViking Server), every model call through it fails. It holds provider keys centrally, and adds one network hop to every model call. | Without OpenViking, the agent goes on without memory after the plugin's recall timeout (15 seconds for most, 4 for Hermes); most plugins queue failed writes on disk. Model calls never depend on OpenViking. |

The [capability reference](../agent-integrations/16-capability-reference.md) has the per-plugin details; [How OpenViking Context API works](../gateway/01-how-it-works.md) has the gateway's.

### Which to choose {#which-to-choose}

Choose the gateway when:

- the client has no OpenViking plugin: chat apps, SDK scripts, low-code platforms, or your own app that calls a model API;
- several people or clients should share one setup, with providers, memory settings and per-person keys managed in Studio and nothing installed on users' machines;
- the client lacks memory tools or compaction of its own, since the gateway adds both;
- your clients already use provider API keys, or you route model traffic through a central proxy anyway.

Choose a plugin when:

- you sign in to Claude Code with a Claude subscription;
- you use Cursor or TRAE, which only a plugin can reach;
- you want each repository's memory tagged without setup, or every OpenViking tool call shown and approved in the agent;
- you want saving to follow the agent's events, such as sub-agent sessions, a save before the agent compacts and a commit at exit;
- you do not want another service on the model call path.

Codex with a ChatGPT subscription works either way: with its plugin, or through the gateway with a [CLIProxyAPI upstream](../gateway/03-connect-clients.md#codex-chatgpt-subscription).

You can mix them: give your coding agents their plugins and send everything else through the gateway. For one client with both, see the next section.

> **Try new features early**: the gateway controls the whole model request, which allows features that a plugin cannot add through an agent's extension API. [Agent-managed context windows](../gateway/05-long-conversations.md#experimental-agent-managed-context-windows), where the model decides when to start a fresh context window, is the first of these, and more are planned for the gateway. If you want to try them early, connect a client through the gateway.

### When both are in use {#when-both-are-in-use}

When a request shows signs of an OpenViking plugin, the gateway steps aside: for that [conversation](#key-terms) it stops adding context, saving turns, and offering OpenViking tools, and only forwards requests. It recognizes:

- plugin context blocks such as `<openviking-context>`, used by the shared-flow hosts including current OpenClaw and Hermes; legacy `<relevant-memories>`, `<memory-context>`, and `<relevant-memory>` blocks are also recognized;
- an `X-OpenViking-Plugin` request header, which plugin and app authors can send explicitly.

The decision lasts for that conversation. To use gateway context again, start a new conversation without the plugin. Studio's request log marks it **OpenViking plugin in use**. The client still needs a gateway key and an upstream with a provider API key.

OpenViking MCP tools alone do not trigger this bypass. The gateway keeps recalling and saving, but withholds its own tools to avoid a duplicate set. In the **Requests** tab, **OpenViking tools** then reads **Not offered: The client already has OpenViking tools**; see [When tools are not offered](../gateway/04-openviking-tools.md#when-tools-are-not-offered).

The [magpie plugin](../agent-integrations/16-capability-reference.md#magpie) follows the same distinction between native plugins and MCP-only clients. A native plugin's context block or the configured `nativeAgents` list stops magpie recall and capture for the whole session; tool names alone do not. Magpie does not expose request headers to plugins, so it cannot use `X-OpenViking-Plugin`. It ignores its own injected blocks and tags quoted as code.

Magpie's tool list is fixed when the plugin loads. It cannot automatically hide tools per agent: when that agent also has an OpenViking plugin or MCP connection, turn off magpie's duplicate tools for it in **Magpie Library**. Recall and capture still work for an MCP-only client.

Both the gateway and magpie have a detection gap before a native plugin emits its first context block, for example when a new user's profile and recall are empty. Both integrations can capture those initial turns. An explicit gateway header or magpie's `nativeAgents` setting avoids relying on that first block.

## Where to go next {#next-steps}

### By task {#by-task}

| I want to… | Go to |
| --- | --- |
| Understand what happens in a turn, what the model sees and why it works this way | [How OpenViking Context API works](../gateway/01-how-it-works.md) |
| Try it end to end, from a gateway key to proof that memory works | [Get started](../gateway/02-quickstart.md) |
| Connect Claude Code, Codex, a chat app or an SDK | [Connect clients](../gateway/03-connect-clients.md) |
| Let the model use memory tools, or handle long conversations | [OpenViking tools](../gateway/04-openviking-tools.md) and [Long conversations in the gateway](../gateway/05-long-conversations.md) |
| Deploy, expose, upgrade and monitor the gateway | [Deployment and operations](22-gateway-operations.md) |
| Review what is stored, who can see it and how to delete it | [Security and data](../gateway/11-security-and-data.md) |
| Fix an error, a warning or missing memory | [Troubleshooting](../gateway/12-troubleshooting.md) |
| Look up a setting's name, default or range | [Configuration reference](../gateway/13-configuration.md) |
| Manage the gateway over HTTP | [Management API](../api/25-gateway.md) |

### By Studio tab {#by-studio-tab}

In Studio, open **Context API** in the sidebar. Each tab has its own page:

| Tab | What it is for | Page |
| --- | --- | --- |
| **Overview** | Requests, prompt caching, memory and the health of OpenViking at a glance | [Overview](../gateway/10-overview-and-requests.md#overview) |
| **Upstreams** | The model endpoints the gateway forwards requests to | [Upstreams](../gateway/07-upstreams.md) |
| **Profiles** | Context profiles: how conversations use memory and tools | [Context profiles](../gateway/08-context-profiles.md) |
| **Keys** | Issuing and revoking gateway keys | [Gateway keys](../gateway/09-gateway-keys.md) |
| **Requests** | Each model request and what happened to memory in it | [Request log](../gateway/10-overview-and-requests.md#requests) |
| **Connect** | The gateway address and exact settings for each client | [Connect clients](../gateway/03-connect-clients.md) |

If **Upstreams** or **Profiles** is read-only, or Studio asks you to **Enter gateway management key**, see [Who can change what](../gateway/06-manage-in-studio.md#who-can-change-what).

### Related docs {#related-docs}

- [Authentication](04-authentication.md): create accounts, users and their keys.
- [Public Access & Reverse Proxy](12-public-access.md): put OpenViking behind HTTPS.
- [Agent Integrations](../agent-integrations/01-overview.md): plugins for agents that support them.
- [MCP Integration](06-mcp-integration.md): give MCP clients OpenViking tools directly.
