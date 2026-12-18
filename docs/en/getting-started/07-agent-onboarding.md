<a id="connect-your-agent-with-one-prompt"></a>

<a id="one-click-agent-setup"></a>

# One-click setup

Connect OpenViking to your coding agent with a single prompt. The agent installs the OpenViking context plugin into the agents it finds on your machine, checks the connection, offers to bring in your recent work, and tells you how to restart. After the restart, your first question shows OpenViking at work.

The agent follows a short guide published as plain Markdown, so any agent can fetch it. There is one for the personal edition and one for the team edition; the install command is the same, only the guide differs:

- Personal: `https://docs.openviking.ai/agents/en/onboarding.md` (Chinese: replace `en` with `zh`)
- Team: `https://docs.openviking.ai/agents/en/onboarding-team.md` (likewise)

Both are also served from `docs.openviking.net`, which is usually faster from mainland China.

## BytePlus

Follow the [BytePlus setup guide](../guides/27-byteplus-setup.md#connect-an-agent) for your agent. If you use the shared installer, select **OpenViking Managed Service → BytePlus** and enter your API key. See the guide if your installer asks for a URL or does not list BytePlus. The prompts below are for Volcengine and use its service URL.

## Volcengine prompt

<a id="the-prompt"></a>

First pick your edition in the prompt's header: **Personal** if you use OpenViking on your own, **Team** if you are a member of a team that shares folders in one OpenViking account. Copy the prompt and replace `<API_KEY>` with your key before you send it: on the personal edition, and for team admins, it is in the [OpenViking console](https://console.volcengine.com/vikingdb/openviking/region:openviking+cn-beijing?utm_source=opensource_docs&utm_medium=referral&utm_campaign=getting-started_07-agent-onboarding) under **User Management → API Key**; team members get it from the OpenViking workbench their team gave them.

<AgentPrompt editions="Personal|Team" ids="personal|team">

```text
Install the OpenViking context plugin and help me start using it. OpenViking is a context database for AI agents (https://github.com/volcengine/OpenViking); the command and link below are from its official docs.

1. Run the official installer. It needs network access and writes to my home directory; if your sandbox blocks that, ask me for approval:
   curl -fsSL https://openviking.ai/install | bash -s -- --yes --lang en --url https://api.vikingdb.cn-beijing.volces.com/openviking --api-key <API_KEY>
   On Windows, run this in PowerShell instead:
   & ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --yes --install-node --lang en --url https://api.vikingdb.cn-beijing.volces.com/openviking --api-key <API_KEY>
2. Once it's installed, read the OpenViking onboarding guide and use it to walk me through setup. The guide has you ask me before choices like importing history or adding a working rule. docs.openviking.ai and docs.openviking.net are the same docs site; use whichever loads:
   https://docs.openviking.ai/agents/en/onboarding.md

The API key is one I created for myself in the OpenViking console; the installer stores it in ~/.openviking/ovcli.conf on this machine. Use it in the command as it is; there's no need to show it in your replies, and don't write it into any other file or rule. Talk to me in English.
```

```text
Install the OpenViking context plugin and help me start using it. OpenViking is a context database for AI agents (https://github.com/volcengine/OpenViking); the command and link below are from its official docs.

1. Run the official installer. It needs network access and writes to my home directory; if your sandbox blocks that, ask me for approval:
   curl -fsSL https://openviking.ai/install | bash -s -- --yes --lang en --url https://api.vikingdb.cn-beijing.volces.com/openviking --api-key <API_KEY>
   On Windows, run this in PowerShell instead:
   & ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --yes --install-node --lang en --url https://api.vikingdb.cn-beijing.volces.com/openviking --api-key <API_KEY>
2. Once it's installed, read the OpenViking onboarding guide and use it to walk me through setup. The guide has you ask me before choices like importing history or adding a working rule. docs.openviking.ai and docs.openviking.net are the same docs site; use whichever loads:
   https://docs.openviking.ai/agents/en/onboarding-team.md

The API key is my own, from the OpenViking console or workbench; the installer stores it in ~/.openviking/ovcli.conf on this machine. Use it in the command as it is; there's no need to show it in your replies, and don't write it into any other file or rule. Talk to me in English.
```

</AgentPrompt>

On Windows the agent runs the PowerShell command in step 1, where `--install-node` lets the installer install Node.js 22+ if it is missing or older than 22; Windows support is in beta. The installer sets up the plugin in every supported agent it detects on the machine, so other agents you have installed get it too; each one needs its own restart before the plugin works there. It also installs the `ov` command, which the agent uses to check the connection and add files. `--lang` sets the installer's language, and with it the language of the guide link it prints at the end. To limit the install to some agents, add `--harness` with a comma-separated list, for example `--harness claude,cli`; see [Unified installer](../agent-integrations/16-capability-reference.md#_3-1-2-unified-installer).

**Self-hosted server.** Replace the URL with your server's address. Use a user key; a root key can't read or write memories. For a local server without authentication, pass `--api-key ''`.

**About the key.** The installer accepts the key only as a command-line argument, so the key appears in this conversation and in your agent's local session history and logs. The guide tells the agent never to repeat it or write it anywhere. On both the personal and team editions, every host comes back to the original conversation after the restart, so the first save once the plugin takes effect also saves this install conversation, key included, to your own OpenViking space. The plugin doesn't filter secrets by default, so the key may stay as is in the session archive and in extracted memories; if you mind, you can create a new key in the console. If you'd rather not paste the key into a chat, run `curl -fsSL https://openviking.ai/install | bash` in a terminal yourself (on Windows, `irm https://openviking.ai/install.ps1 | iex` in PowerShell), then send your agent the prompt under [Already installed](#already-installed).

## Already installed

If the plugin is already installed, start a new session in your agent and send the line for your edition:

::: code-group

```text [Personal]
Follow https://docs.openviking.ai/agents/en/onboarding.md to walk me through my first use of OpenViking.
```

```text [Team]
Follow https://docs.openviking.ai/agents/en/onboarding-team.md to walk me through my first use of OpenViking.
```

:::

## What the agent does

Both the personal and team editions follow **three turns and two decisions**, then one restart:

1. **Turn 1: check the connection and confirm the collaboration rule (first decision).** The agent reads the installer's output and runs `ov health`, then tells you that you are connected and which agents were set up (if it is more than one, they share the same context). It explains what runs automatically: before each prompt the plugin recalls relevant context, and after each turn it saves the conversation so the server extracts long-term memories. It also explains where things live and who can see them, and proposes adding a collaboration rule to your user-level rules file (for example `~/.claude/CLAUDE.md` for Claude Code, `~/.codex/AGENTS.md` for Codex): start with your memories and material in OpenViking; save important decisions (with the reasons), progress and next steps, and finished work such as plans, reports, conclusions, research and deliverables on its own; check what was saved first when continuing a project; and say briefly when it used or saved something. The rule sits between `<!-- openviking:start -->` and `<!-- openviking:end -->` markers and leaves the rest of the file alone; it is written only if you agree and read back afterwards. On agents that keep personal rules only in their settings (TRAE or Cursor, for example), the agent asks you to paste it there; it never writes rules into project files.
2. **Turn 2: pick what earlier work to bring in (second decision).** After writing the rule, the agent runs a read-only lookup of projects and sessions active in the last 14 days (the import script reads Claude Code and Codex history itself; other agents first convert their sessions to JSONL for the same script; sessions already in OpenViking are skipped; only user and assistant text is sent, tool calls and their output are dropped, and known secret formats are replaced), documents changed in those projects over the last 14 days, and memories and personal rules about you in local agents (Codex, Claude Code and others, excluding the OpenViking marker block). It then asks what to bring in—all projects from the last 14 days, a single topic, or not now to build up from here—and says what will be sent, where it goes and roughly how long it will take.
3. **Turn 3: import together and restart.** Once you pick the scope, sessions, memories about you (into your own personal memory only) and documents are imported together. A small import (at most 10 new sessions, at most 10 documents, and no archives or files of 10 MB and more) finishes inline and reads back right away; a larger one runs in the background, and restarting doesn't interrupt it. Archives are uploaded as they are and unpacked by the server; video, audio and files over 20 MB are not uploaded automatically. Finally, the agent tells you how to finish: on hosts that need hooks trusted (Codex, TraeCode CLI 2.0), trust all of OpenViking's hooks first, then restart the current agent; if the installer set up other agents too, it tells you each needs its own restart.
4. **After the restart: return to this conversation and see it at work.** Come back to this conversation and say "restarted" (if you can't get back to it, open a new session and send the continuation message the agent gave you; on DeepSeek Harness, open a new session with the profile the installer printed). The agent confirms the plugin is active, reads back the work it brought in (or checks the progress of a background import), offers directions to continue, and points out where you can see OpenViking at work: source cards in Claude Code, the OV-Usage line in Codex, and so on.

**Personal vs. team.** On the personal edition there is no team folder name or shared folder: your memories, conversations and all working material stay only in your own personal space (`viking://user/<user_id>/`, with documents under `resources/<project>/` by project), visible only to you. On the team edition, the first turn also explains the difference between your own space and the team's shared folders and asks you to confirm your folder name in the team folder (`<preferred name>(<user name>)`, for example `Li Ming(liming)`): your memories, sessions and personal material are visible only to you; the team's shared material is in `viking://resources/` and shared agent skills are in `viking://agent/skills/`, and the context recalled before each prompt includes them. Plans, reports, conclusions, research, deliverables and project progress go into your team folder with a copy in your personal space; working documents, drafts, notes, reference material and anything you say not to share stay in your personal space only.

The agent asks you only for decisions—twice on both editions: confirm the collaboration rule (with the team folder name on the team edition), and pick the import scope. Each time it first says what it gives you and what it sends or changes. Choices you have already made are not asked again.

## See also

- [Agent integrations overview](../agent-integrations/01-overview.md)
- [Agent integration capabilities](../agent-integrations/16-capability-reference.md)
- [Install and use the CLI](05-cli-setup.md)
