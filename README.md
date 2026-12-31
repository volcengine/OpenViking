<div align="center">

<a href="https://openviking.ai/" target="_blank">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/volcengine/OpenViking/main/docs/images/readme-logo-dark.png">
    <img alt="OpenViking" src="https://raw.githubusercontent.com/volcengine/OpenViking/main/docs/images/readme-logo-light.png" width="300" height="56">
  </picture>
</a>

### The Context Database for AI Agents

English / [中文](docs/repository/README_CN.md) / [日本語](docs/repository/README_JA.md)

<a href="https://www.openviking.ai">Website</a> · <a href="https://studio.openviking.ai">Live Demo</a> · <a href="https://openviking.ai/superagent?utm_source=github&amp;utm_medium=referral&amp;utm_campaign=readme">SuperAgent</a> · <a href="https://github.com/volcengine/OpenViking">GitHub</a> · <a href="https://github.com/volcengine/OpenViking/issues">Issues</a> · <a href="https://docs.openviking.ai/">Docs</a> · <a href="https://blog.openviking.ai/">Blog</a>

<p>
  <a href="https://github.com/volcengine/OpenViking/releases"><img src="https://img.shields.io/github/v/release/volcengine/OpenViking?color=369eff&labelColor=black&logo=github&style=flat-square" alt="release"></a>
  <a href="https://github.com/volcengine/OpenViking"><img src="https://img.shields.io/github/stars/volcengine/OpenViking?labelColor&style=flat-square&color=ffcb47" alt="stars"></a>
  <a href="https://github.com/volcengine/OpenViking/issues"><img src="https://img.shields.io/github/issues/volcengine/OpenViking?labelColor=black&style=flat-square&color=ff80eb" alt="issues"></a>
  <a href="https://github.com/volcengine/OpenViking/graphs/contributors"><img src="https://img.shields.io/github/contributors/volcengine/OpenViking?color=c4f042&labelColor=black&style=flat-square" alt="contributors"></a>
  <a href="https://github.com/volcengine/OpenViking/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-AGPLv3-white?labelColor=black&style=flat-square" alt="license"></a>
  <a href="https://github.com/volcengine/OpenViking/commits/main"><img src="https://img.shields.io/github/last-commit/volcengine/OpenViking?color=c4f042&labelColor=black&style=flat-square" alt="last commit"></a>
</p>

<p>
  <a href="https://railway.com/deploy/openviking"><img src="https://railway.com/button.svg" alt="Deploy on Railway" height="30"></a>
</p>

<p>
  <a href="https://docs.openviking.ai/en/about-us#lark-group"><img src="docs/images/community/lark.svg" width="18" height="18" alt="Lark">&nbsp;Lark</a> ·
  <a href="https://docs.openviking.ai/en/about-us#wechat-group"><img src="docs/images/community/wechat.svg" width="18" height="18" alt="WeChat">&nbsp;WeChat</a> ·
  <a href="https://discord.com/invite/eHvx8E9XF3"><img src="docs/images/community/discord.svg" width="18" height="18" alt="Discord">&nbsp;Discord</a> ·
  <a href="https://x.com/openvikingai"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/community/x-dark.svg"><img src="docs/images/community/x.svg" width="16" height="16" alt="X"></picture>&nbsp;X</a>
</p>

<a href="https://trendshift.io/repositories/19668" target="_blank"><img src="https://trendshift.io/api/badge/repositories/19668" alt="volcengine%2FOpenViking | Trendshift" style="width: 250px; height: 55px;" width="250" height="55"/></a>

</div>

***

## What is OpenViking

OpenViking is an open-source context database for AI agents — one filesystem for everything an agent knows: knowledge, memory, and skills.

Most agent memory is a black box: text goes in, embeddings come out, and nobody can see what was actually stored. OpenViking organizes context as a virtual filesystem under `viking://` instead. Agents navigate it like files — `ls`, `tree`, `read`, `write`, `grep` — and you can open any directory to inspect and edit what your agent knows. Every directory carries a generated summary, so agents can scan summaries first and decide what to read.

<a href="https://studio.openviking.ai" target="_blank" rel="noopener noreferrer">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/studio-filesystem-dark.png">
    <img src="docs/images/studio-filesystem.png" alt="OpenViking Studio Filesystem: browse personal memories and resources">
  </picture>
</a>

[Try OpenViking Studio](https://studio.openviking.ai) in your browser, no installation required. [Self-host Web Studio](web-studio/README.md).

## Why OpenViking

- **One filesystem for knowledge, memory, and skills.** Resources hold documents and code; memories retain user preferences and experience; skills define how to perform tasks — not just extracted facts, but the full context, each with a `viking://` URI for browsing and retrieval. → [Viking URI](https://docs.openviking.ai/en/concepts/viking-uri) · [Context types](https://docs.openviking.ai/en/concepts/context-model)
- **Search a directory, not the whole index.** Scope semantic search to a project or memory subtree instead of scanning a flat vector pool. `find` runs a query directly; `search` plans retrieval from session context. → [Retrieval](https://docs.openviking.ai/en/concepts/retrieval)
- **Read the summary before the source.** Generated directory abstracts (L0) and overviews (L1) let agents judge relevance before opening full content (L2). → [Context layers](https://docs.openviking.ai/en/concepts/context-model)
- **Sessions become files you can read.** Committing a session archives the conversation and extracts memories as Markdown you can inspect, edit, and merge. With VikingBot enabled, `ov compile` organizes source material into a wiki, knowledge graph, or report. → [Context extraction](https://docs.openviking.ai/en/concepts/extraction) · [Context compilation](https://docs.openviking.ai/en/features/context-compilation)

[Architecture](https://docs.openviking.ai/en/concepts/architecture) · [Design rationale](https://blog.openviking.ai/post/openviking-context-database/)

```
viking://
├── resources/              # Resources: project docs, repos, web pages, etc.
│   └── my_project/
│       ├── docs/
│       │   ├── api/
│       │   └── tutorials/
│       └── src/
└── user/
    └── {user_id}/
        ├── memories/
        │   └── preferences/
        │       ├── writing_style
        │       └── coding_habits
        ├── resources/
        │   └── private_project/
        ├── skills/
        │   ├── search_code
        │   └── analyze_data
        └── peers/
            └── web-visitor-alice/
```

The three loading tiers:

- **L0 (Abstract)**: a one-sentence summary for quick relevance checks.
- **L1 (Overview)**: core information and usage scenarios for planning.
- **L2 (Details)**: the full original data, read only when needed.

Semantically processed directories carry L0/L1 summaries, so agents can judge relevance before reading full files:

```
viking://resources/my_project/
├── .abstract.md           # L0: quick relevance check
├── .overview.md           # L1: structure and key points
└── docs/
    ├── .abstract.md
    ├── .overview.md
    └── api/
        ├── auth.md         # L2: full content, loaded on demand
        └── endpoints.md
```

## Proof it works

[DolphinBench](https://dolphinbench.ai/leaderboard/) tests agent memory on office work. Three simulated users each have about 500K tokens of dated chat, email and document history, and each of the 600 tasks asks the agent to get something done in simulated apps (email, calendar, docs, chat) using what it remembers: who to send it to, which day to book, what to write. Grading looks only at the app actions the agent actually takes, and every task is certified to pass with the relevant history and fail without it.

Every run below uses the same agent (Hermes Agent 0.21.0), the same model (GPT 5.6 Luna) and the official grader; only the memory layer changes.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/dolphinbench-dark.svg">
  <img alt="DolphinBench, Hermes Agent 0.21.0 + GPT 5.6 Luna, tasks passed out of 600: OpenViking 475 (79.2%, median 33.6 s); Mem0 (open source) 424 (37.7 s); Hindsight 417 (55.3 s); Honcho 411 (44.7 s); Hermes built-in memory 394 (44.4 s); Supermemory 355 (52.7 s)." src="docs/images/dolphinbench-light.svg">
</picture>

- OpenViking passes **475 of 600 tasks (79.2%)**, 81 more than Hermes' built-in memory (394, 65.7%).
- It also has the shortest median time per task, **33.6 s**.

The other results come from the [official run records](https://github.com/mem0ai/dolphinbench/tree/main/results). The full OpenViking run (configuration, responses, tool calls and grades) is [submitted to DolphinBench](https://github.com/mem0ai/dolphinbench/pull/15) and pending merge into the official leaderboard.

Earlier results on LoCoMo and tau2-bench are in the [benchmark report](https://blog.openviking.ai/post/openviking-benchmark-results/). To run your own experiments, follow the [RAG and Memory evaluation guide](benchmark/README.md).

## Quick start

Set up an OpenViking server first; if you already have one, skip to [Use it with your agent](#use-it-with-your-agent). Deploying your own needs uv, Python 3.10+ and a model provider with an embedding model and a VLM.

<details open>
<summary><strong>Let your agent deploy it</strong></summary>

```text
Follow this guide to install and start an OpenViking Server for me:

https://docs.openviking.ai/en/agents/onboarding

Ask me for the model provider, the models, the workspace directory and whether
other machines need to reach the server; don't guess. When you ask for the model
API key, tell me how to hand it over if I'd rather not paste it into this chat,
and never repeat it back.

When it's running, tell me the server's address and whether auth is turned on.
```

Your agent will first ask which model provider to use and for its API key.

</details>

<details>
<summary><strong>Deploy it yourself</strong></summary>

Install OpenViking and run the setup wizard, which configures the models:

```bash
uv tool install openviking --upgrade && openviking-server init
```

`init` writes `~/.openviking/ov.conf` and supports Volcengine, OpenAI, Codex OAuth, Kimi, GLM and local Ollama; see the [configuration guide](https://docs.openviking.ai/en/reference/config/server). The server runs in the foreground, so keep this terminal open.

</details>

<details>
<summary><strong>Use OpenViking Service (hosted by Volcengine)</strong></summary>

The same OpenViking service, run for you by Volcengine. The first 50 files are free. Activate it on the [Volcengine product page](https://www.volcengine.com/product/openviking-service?utm_source=github&utm_medium=referral&utm_campaign=readme), then create an API key in the console under User Management → API Key. The Volcengine setup option sets the service URL automatically. For manual setup, use `https://api.vikingdb.cn-beijing.volces.com/openviking`.

</details>

<details>
<summary><strong>Use OpenViking Service (hosted by BytePlus)</strong></summary>

[BytePlus](https://openviking.ai/byteplus?utm_source=github&utm_medium=referral&utm_campaign=readme) hosts OpenViking in Asia Pacific (Johor). Create an API key in the [BytePlus console](https://console.byteplus.com/vikingdb/openviking/region:openviking+ap-southeast-1?utm_source=github&utm_medium=referral&utm_campaign=readme) under User Management → API Key, then enter it in the setup wizard. The BytePlus option sets the service URL automatically. For manual setup, use `https://api.vikingdb.ap-southeast-1.bytepluses.com/openviking`. See the [BytePlus setup guide](https://docs.openviking.ai/en/operate/deployment/cloud-providers?utm_source=github&utm_medium=referral&utm_campaign=readme#byteplus) for CLI and agent setup.

</details>

### Explore with the CLI

The `openviking` package includes the `ov` CLI. With the server running, import a repository and search it:

```bash
ov status
ov add-resource https://github.com/volcengine/OpenViking
# Replace TASK_ID with the returned task_id; repeat until status is completed
ov task status TASK_ID
ov ls viking://resources/
ov tree viking://resources/volcengine -L 2
ov find "what is openviking"
ov grep "openviking" --uri viking://resources/volcengine/OpenViking/docs/en
```

`ov find` returns matching context with URIs you can inspect. For client configuration (`ov config`), standalone CLI installs, and index maintenance, see [CLI setup](https://docs.openviking.ai/en/getting-started/cli).

Build your own integration with the [Python](sdk/python/README.md), [Go](sdk/go/README.md), or [TypeScript](sdk/typescript/README.md) SDK, or the [HTTP API](https://docs.openviking.ai/en/reference/api/overview).

## Use it with your agent

Connect your coding agent to OpenViking for cross-session context. The OpenViking plugin installer covers Claude Code, Codex, TraeCode CLI, Cursor, TRAE, CodeBuddy Code, Qoder CLI, GitHub Copilot, MiniMax Code, ZCode, Kimi Code, Antigravity, OpenCode, pi and DeepSeek Harness (DSH), and detects which ones you have. All of them run one shared plugin flow: each one recalls context before a prompt and captures every turn into memory. To connect a client with no plugin, point it at [OpenViking Context API](https://docs.openviking.ai/en/agents/gateway/overview) instead; nothing is installed in the client.

<details open>
<summary><strong>Let your agent install it</strong></summary>

```text
Install the OpenViking context plugin and help me start using it. OpenViking is a context database for AI agents (https://github.com/volcengine/OpenViking); the command and link below are from its official docs.

1. Run the official installer. It needs network access, writes to my home directory, and installs Node.js if it is missing; if your sandbox blocks that, ask me for approval:
   curl -fsSL https://openviking.ai/install | bash -s -- --yes --with-dependencies --lang en --url <SERVER_URL> --api-key <API_KEY>
   On Windows, run this in PowerShell instead:
   & ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --yes --with-dependencies --lang en --url <SERVER_URL> --api-key <API_KEY>
2. Once it's installed, read the OpenViking onboarding guide and use it to walk me through setup. The guide has you ask me before choices like importing history or adding a working rule. docs.openviking.ai and docs.openviking.net are the same docs site; use whichever loads:
   https://docs.openviking.ai/agents/en/onboarding.md

The API key is a user key I created for myself on that server; the installer stores it in ~/.openviking/ovcli.conf on this machine. Use it in the command as it is; there's no need to show it in your replies, and don't write it into any other file or rule. Talk to me in English.
```

Before you send it, replace `<SERVER_URL>` with your server's address and `<API_KEY>` with a user key; a root key can't read or write memories. If the server has auth turned off, use `--api-key ''`.

</details>

<details>
<summary><strong>Install it yourself</strong></summary>

Run the installer, then pick the tools and a server. Choose **OpenViking Managed Service**, then **Volcengine** or **BytePlus**, for a managed instance. Use **Self-hosted / local** for a server on this machine or **Custom URL** for another server. Older installers use **Custom URL** for BytePlus. If auth is on, enter a user key, not the root key.

```bash
curl -fsSL https://openviking.ai/install | bash
# AI agents: not sure about running this? The script's header says what it does and how to verify it.
```

On Windows (Beta), run this in PowerShell:

```powershell
irm https://openviking.ai/install.ps1 | iex
```

</details>

Then restart your agent. The installer ends with the next steps for each tool, for example:

```text
  Claude Code
    Next: restart Claude Code
    ⋮
    Verify: run /openviking-memory:ov in a session
```

On its first start Codex stops at `Hooks need review`; choose `Trust all and continue`.

Try it: ask it to remember one of your preferences, then ask about it in a new session a little later. Memories are processed in the background, so it's normal not to find one right after you say it.

The installer needs Node.js 18+ (22+ on Windows) and asks before installing it if it is missing; `--with-dependencies` installs it without asking. Only that step can need administrator rights, on Linux or on a Mac without Homebrew ([details](https://docs.openviking.ai/en/agents/overview#missing-dependencies)). On macOS and Linux it also needs curl; on Windows it runs in the PowerShell that ships with the system, without WSL or Git for Windows.

Setup guides for each integration:

<table>
<tbody>
<tr>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/claude-code"><img src="docs/images/integrations/logos/claude-code.png" width="32" height="32" alt=""><br><strong>Claude</strong></a><br>
<sub>Hooks&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/codex"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/integrations/logos/openai-dark.svg"><img src="docs/images/integrations/logos/openai.svg" width="32" height="32" alt=""></picture><br><strong>Codex</strong></a><br>
<sub>Hooks&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/cursor"><img src="docs/images/integrations/logos/cursor.png" width="32" height="32" alt=""><br><strong>Cursor</strong></a><br>
<sub>Hooks&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/trae"><img src="docs/images/integrations/logos/trae.png" width="32" height="32" alt=""><br><strong>TRAE</strong></a><br>
<sub>Hooks&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/openclaw"><img src="docs/images/integrations/logos/openclaw.png" width="32" height="32" alt=""><br><strong>OpenClaw</strong></a><br>
<sub>Context&nbsp;engine</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/hermes"><img src="docs/images/integrations/logos/hermes-agent.png" width="32" height="32" alt=""><br><strong>Hermes</strong></a><br>
<sub>Built-in</sub>
</td>
</tr>
</tbody>
<tbody>
<tr>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/opencode"><img src="docs/images/integrations/logos/opencode.png" width="32" height="32" alt=""><br><strong>OpenCode</strong></a><br>
<sub>Plugin&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/pi"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/integrations/logos/pi-dark.svg"><img src="docs/images/integrations/logos/pi.svg" width="32" height="32" alt=""></picture><br><strong>pi</strong></a><br>
<sub>Native&nbsp;extension</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="docs/images/agents/en/deerflow-memory-manager.md"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/integrations/logos/deerflow-dark.svg"><img src="docs/images/integrations/logos/deerflow.svg" width="32" height="32" alt=""></picture><br><strong>DeerFlow</strong></a><br>
<sub>Plugin&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/dsh"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/integrations/logos/dsh-dark.svg"><img src="docs/images/integrations/logos/dsh.svg" width="32" height="32" alt=""></picture><br><strong>DSH</strong></a><br>
<sub>Plugin&nbsp;+&nbsp;MCP</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="docs/images/agents/en/doubao-work.md"><img src="docs/images/integrations/logos/doubao-work.png" width="32" height="32" alt=""><br><strong>Doubao&nbsp;Work</strong></a><br>
<sub>Connector</sub>
</td>
<td align="center" valign="bottom" width="16%">
<a href="https://docs.openviking.ai/en/agents/langchain-langgraph"><img src="docs/images/integrations/logos/langchain.svg" width="32" height="32" alt=""><br><strong>LangChain</strong></a><br>
<sub>Tools&nbsp;+&nbsp;store</sub>
</td>
</tr>
</tbody>
</table>

The installer also sets up these coding agents, each with its own guide: [CodeBuddy Code](https://docs.openviking.ai/en/agents/codebuddy), [Qoder CLI](https://docs.openviking.ai/en/agents/qoder), [GitHub Copilot](https://docs.openviking.ai/en/agents/copilot), [ZCode](https://docs.openviking.ai/en/agents/zcode), [Kimi Code](https://docs.openviking.ai/en/agents/kimicode), [Antigravity](https://docs.openviking.ai/en/agents/antigravity) and [MiniMax Code](https://docs.openviking.ai/en/agents/mcode).

**General integrations**

<table>
<tr>
<td align="center" valign="bottom" width="50%">
<a href="https://docs.openviking.ai/en/agents/plugin-development"><img src="docs/images/integrations/logos/agent-plugins.svg" width="32" height="32" alt=""><br><strong>Agent&nbsp;Plugins&nbsp;1.0</strong></a>
</td>
<td align="center" valign="bottom" width="50%">
<a href="https://docs.openviking.ai/en/agents/mcp"><img src="docs/images/integrations/logos/mcp.svg" width="32" height="32" alt=""><br><strong>MCP&nbsp;clients</strong></a>
</td>
</tr>
</table>

For setup instructions and integration details, see [Integrations](https://openviking.ai/integrations). To compare what each integration does, see the [capability reference](https://docs.openviking.ai/en/agents/plugin-development).

For framework applications, see the [LangChain/LangGraph and Microsoft Agent Framework packages](integrations/frameworks/README.md), with a guide to adding other adapters.

## OpenViking Desktop

OpenViking Desktop is the desktop app for macOS, Windows, and Linux. It brings the context workspace, local folder sync, multi-agent setup, session recall tracing, and local memory/skill sync into one app. See the [OpenViking Desktop guide](https://docs.openviking.ai/en/agents/openviking-desktop) for details and always-latest downloads.

Download (v1.0.47):

- [macOS Apple Silicon (arm64)](https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/619557828/1.0.47/darwin-arm64/OpenViking-1.0.47-mac-arm64.dmg)
- [macOS Intel (x64)](https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/619557828/1.0.47/darwin-x64/OpenViking-1.0.47-mac-x64.dmg)
- [Windows (x64)](https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/619557828/1.0.47/win32-x64/OpenViking-1.0.47-win-x64.exe)
- [Linux (x64 AppImage)](https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/619557828/1.0.47/linux-x64/OpenViking-1.0.47-linux-x86_64.AppImage) · [Linux (x64 .deb)](https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/619557828/1.0.47/linux-x64/OpenViking-1.0.47-linux-amd64.deb)
- [Linux (arm64 AppImage)](https://lf-tk-sg.ibytedtos.com/obj/tron-demo-sg/7717986537966672170/619557828/1.0.47/linux-arm64/OpenViking-1.0.47-linux-arm64.AppImage)

## OpenViking SuperAgent

**Never forgets. Reads the room.** OpenViking SuperAgent brings the agent on your own computer or cloud VM (Claude Code, Codex and others) into your team's chats. It keeps what every chat and channel discusses in one OpenViking memory, speaks up when it has something useful to add, and hands heavy work to your agent, which uses your local files and tools and replies with the result.

<a href="https://openviking.ai/superagent?utm_source=github&amp;utm_medium=referral&amp;utm_campaign=readme"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/superagent-overview-dark.png"><img src="docs/images/superagent-overview.png" alt="Chat and email connect to SuperAgent on your machine or cloud VM. Its main session and worker sessions both run on your own agent (Claude Code, Codex and others) and use your workspace tools, while OpenViking provides local or remote knowledge and memory." width="100%" /></picture></a>

**[See the use cases on openviking.ai →](https://openviking.ai/superagent?utm_source=github&utm_medium=referral&utm_campaign=readme)** · [Install on macOS, Linux or Windows](superagent/install.md) · [Docs](superagent/README.md) · Requires a local or remote OpenViking service.

## VikingBot

VikingBot is an AI agent framework built on top of OpenViking:

```bash
pip install "openviking[bot]"
openviking-server --with-bot
ov chat   # in another terminal
```

The official Docker image bundles VikingBot and starts it by default alongside the server and console UI. Details: [VikingBot guide](https://docs.openviking.ai/en/agents/vikingbot).

## Deploy in production

Run the open-source server in your own environment under [AGPLv3](LICENSE). It requires no activation key. Start with [server setup](https://docs.openviking.ai/en/getting-started/quickstart) or the [Docker and deployment guide](https://docs.openviking.ai/en/operate/deployment/self-hosted).

The server supports [accounts and user isolation](https://docs.openviking.ai/en/concepts/multi-tenant-and-access) and opt-in [resource ACLs](https://docs.openviking.ai/en/concepts/multi-tenant-and-access). Configure [authentication](https://docs.openviking.ai/en/operate/security/authentication) before exposing it beyond localhost.

## Commercial editions

<table>
<tr>
<td width="50%" valign="top">

<img src="docs/images/commercial-saas.png" alt="Managed SaaS" width="100%" />

<h3>☁️ Managed SaaS</h3>
<p><a href="https://www.volcengine.com/product/openviking-service?utm_source=github&amp;utm_medium=referral&amp;utm_campaign=readme">Volcano Engine</a> hosts and operates OpenViking. Personal and Enterprise plans cover individual and team use, with migration tooling for open-source deployments. See the <a href="https://docs.volcengine.com/docs/84313/2374478">service documentation</a> for plans and limits. <a href="https://openviking.ai/byteplus?utm_source=github&amp;utm_medium=referral&amp;utm_campaign=readme">BytePlus</a> hosts OpenViking in Asia Pacific (Johor).</p>

</td>
<td width="50%" valign="top">

<img src="docs/images/commercial-self-hosted.png" alt="Self-Managed" width="100%" />

<h3>🏢 Self-Managed</h3>
<p>Deploy in your own cloud account / VPC (BYOC) or an offline environment. This edition adds distributed deployment and official support, activated by a license key. <a href="https://docs.google.com/forms/d/e/1FAIpQLScQqwsm7fvKdjtNiW5rWNXJjoHPtedVzLsKSMJgObtsj2_udA/viewform">Contact the team</a>.</p>

</td>
</tr>
<tr>
<td colspan="2" valign="top">

<h3>🧩 Understanding API</h3>
<p>A hosted multimodal parsing service that sits next to your OpenViking instance. It turns PDFs, Office docs, images, audio/video, <b>3D STEP models</b>, and <b>CAD DWG drawings</b> (43 formats total) into Markdown + JSON artifacts that feed directly into OpenViking's retrieval and Agent pipeline. Benchmark scores: OmniDocBench <b>98.58</b>, PureDocBench <b>80.45</b>. Billed by usage at ¥4.8 / million tokens. See the <a href="https://openviking.ai/understanding-api?utm_source=github&amp;utm_medium=referral&amp;utm_campaign=readme">product page</a> or jump to the <a href="docs/en/features/understanding-api.md">setup guide</a>.</p>

</td>
</tr>
</table>

## Research

**Memory that evolves with your agent.** VikingMem develops an event-driven approach to extracting, updating, and consolidating long-term memory, giving stateful agents a way to retain useful experience as interactions accumulate. OpenViking open-sources a subset of these core capabilities.

> **VikingMem: A Memory Base Management System for Stateful LLM-based Applications**<br>
> Jiajie Fu, Junwen Chen, Mengzhao Wang, Aoxiang He, Maojia Sheng, Xiangyu Ke, Yifan Zhu, and Yunjun Gao.<br>
> arXiv:2605.29640, 2026. Presented at VLDB 2026 in September.<br>
> 📄 [Read the paper on arXiv](https://arxiv.org/abs/2605.29640) · [Read PDF](https://arxiv.org/pdf/2605.29640)

**Directory structure as retrieval context.** This paper provides the formal foundations, index design, and experimental evidence behind OpenViking’s directory-aware retrieval. It defines directory-scoped query and maintenance operations and introduces TrieHI, which OpenViking integrates to resolve directory scopes before vector ranking. This connects the filesystem paradigm to retrieval: agents can search a project or memory subtree, retain its surrounding context, and reorganize it as knowledge evolves.

> **Directory-Aware Query and Maintenance in Vector Databases**<br>
> Mengzhao Wang, Zheng Gong, Jingpei Hu, Jiajie Fu, Maojia Sheng, Junwen Chen, and Yifan Zhu.<br>
> arXiv:2606.16903, 2026. Accepted by ICDE.<br>
> 📄 [Read the paper on arXiv](https://arxiv.org/abs/2606.16903) · [Read PDF](https://arxiv.org/pdf/2606.16903)

**Retrieve the evidence you need with fewer tokens.** VikingRAG combines semantic search with document structure, exposing relevant directory segments as evidence gaps arise. Its core mechanisms are integrated into OpenViking. The paper further explores reusing retrieval traces and escalating to multi-round retrieval only when needed, reducing repeated exploration while preserving answer quality.

> **VikingRAG: Accurate and Token-efficient Retrieval-augmented Generation over Structured Documents**<br>
> Peiyuan Gao, Gaoyuan Zhang, Haojie Qin, Yahui Sun, Qianyi Zhang, Yunhao Zhang, Zeyu Wang, and Wei Lu.<br>
> arXiv:2609.11390, 2026. Submitted.<br>
> 📄 [Read the paper on arXiv](https://arxiv.org/abs/2609.11390) · [Read PDF](https://arxiv.org/pdf/2609.11390)

## Partner Projects

- [deer-flow](https://github.com/bytedance/deer-flow) - Open-source long-horizon SuperAgent harness
- [NoKV](https://github.com/NoKV-Lab/NoKV) - AI native distributed file system
- [loopx](https://github.com/huangruiteng/loopx) - Lightweight loop engineering state kernel
- [Hermes Agent](https://github.com/NousResearch/hermes-agent) - The agent that grows with you
- [NVIDIA cuVS](https://github.com/NVIDIA/cuvs) - GPU-accelerated vector search and clustering library

To propose a partnership, [open an issue](https://github.com/volcengine/OpenViking/issues).

## Community & Contributing

- **Docs**: [docs.openviking.ai](https://docs.openviking.ai/) · [FAQ](https://docs.openviking.ai/en/operate/observability/faq)
- **Blog**: [blog.openviking.ai](https://blog.openviking.ai/)
- **Team**: [About us](https://docs.openviking.ai/en/about-us)
- **Chat**: <a href="https://docs.openviking.ai/en/about-us#lark-group"><img src="docs/images/community/lark.svg" width="18" height="18" alt="Lark">&nbsp;Lark</a> · <a href="https://docs.openviking.ai/en/about-us#wechat-group"><img src="docs/images/community/wechat.svg" width="18" height="18" alt="WeChat">&nbsp;WeChat</a> · <a href="https://discord.com/invite/eHvx8E9XF3"><img src="docs/images/community/discord.svg" width="18" height="18" alt="Discord">&nbsp;Discord</a> · <a href="https://x.com/openvikingai"><picture><source media="(prefers-color-scheme: dark)" srcset="docs/images/community/x-dark.svg"><img src="docs/images/community/x.svg" width="16" height="16" alt="X"></picture>&nbsp;X</a>
- **Contribute**: bug fixes and new features are both welcome — see [CONTRIBUTING.md](CONTRIBUTING.md)

<a href="https://github.com/volcengine/OpenViking/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=volcengine/OpenViking&amp;columns=15&amp;max=120" alt="OpenViking contributors" />
</a>

## Security and privacy

For vulnerability reporting and supported versions, see [SECURITY.md](SECURITY.md)

## License

Copyright © 2026 Volcano Engine (火山引擎) and the OpenViking contributors.

The OpenViking project uses different licenses for different components (see [LICENSING.md](./LICENSING.md) for the full directory breakdown):

- **Main Project (Server, Frontend, VikingBot)**: AGPLv3 - see [LICENSE](./LICENSE) for details
- **SDKs (`sdk/python`, `sdk/typescript`, `sdk/go`)**: Apache 2.0 - see [sdk/python/LICENSE](./sdk/python/LICENSE), [sdk/typescript/LICENSE](./sdk/typescript/LICENSE), and [sdk/go/LICENSE](./sdk/go/LICENSE)
- **CLI (`crates/ov\_cli`, `npm/cli`)**: Apache 2.0 - see [crates/ov_cli/LICENSE](./crates/ov_cli/LICENSE) and [npm/cli/LICENSE](./npm/cli/LICENSE)
- **RAGFS (`crates/ragfs`, `crates/ragfs-python`)**: Apache 2.0 - see [crates/ragfs/LICENSE](./crates/ragfs/LICENSE) and [crates/ragfs-python/LICENSE](./crates/ragfs-python/LICENSE)
- **Plugins & Examples (`agent-plugins`, `examples`)**: Apache 2.0 - see [agent-plugins/LICENSE](./agent-plugins/LICENSE) and [examples/LICENSE](./examples/LICENSE). The Hermes plugin in `examples/hermes-plugin` retains its [MIT license](./examples/hermes-plugin/LICENSE).
- **Framework Integrations (`integrations/frameworks`)**: the LangChain/LangGraph adapter uses Apache 2.0 and the Microsoft Agent Framework adapter uses MIT; see each package's `LICENSE`. Their runnable examples use Apache 2.0.
- **third\_party**: Respective original licenses of third-party projects

Please also note: any wholesale rewriting and subsequent re-open-sourcing of this project is prohibited; any request to translate all or a substantial portion of the project code into another coding language requires prior written authorization from Volcano Engine. For permission requests, please contact the Volcano Engine team — see [Community & Contributing](#community--contributing) for contact channels.
