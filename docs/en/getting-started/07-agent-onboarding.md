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

**About the key.** The installer accepts the key only as a command-line argument, so the key appears in this conversation and in your agent's local session history and logs. The guide tells the agent never to repeat it or write it anywhere. The plugins don't yet remove the key from the conversations they save, and the first save after the restart includes the install conversation: on the personal edition in Codex, where the hooks are trusted partway through, and on the team edition, where you come back to the install conversation after the restart, this install conversation, key included, is saved to your own OpenViking account, and memory extraction relies on the server's privacy masking. On the personal edition in Claude Code you open a new session after the restart and never go back to the install conversation, which avoids it. If you'd rather not paste the key into a chat, run `curl -fsSL https://openviking.ai/install | bash` in a terminal yourself (on Windows, `irm https://openviking.ai/install.ps1 | iex` in PowerShell), then send your agent the prompt under [Already installed](#already-installed).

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

1. **Checks the install.** It reads the installer's output and runs `ov health`, then tells you that you are connected and which agents were set up; if it is more than one, they all work from the same context.
2. **Explains what runs automatically.** Before each prompt, the plugin recalls relevant context (memories, resources and skills). After each turn, it saves the conversation, and the server extracts long-term memories in the background. You don't need to approve this separately; asking for the install is the approval.
3. **Asks whether to bring in earlier work.** The default is the current project's sessions from the last 14 days. You can also describe one kind of work, such as "the discussions about the payment refactor": the agent lists the candidate sessions with a preview of each, picks the ones that match, and shows you its picks before anything is sent. The import script reads Claude Code and Codex history itself; other agents first write a small converter that turns their own sessions into JSONL, then hand that to the same script. It tells you what it found and how much first, and imports only after you confirm; sessions that are already in OpenViking are not uploaded again. Right after the import it reads back from OpenViking where that work stands and what was decided, so you see what the import gave you before the restart. Only user and assistant text is sent; tool calls and their output are dropped and API keys are removed. If Claude Code or Codex history exists on the machine, other agents offer that too. You can also name files, such as a design doc, for the agent to add with `ov add-resource` to this project's folder in your personal resources.
4. **Offers a lasting collaboration rule.** The agent offers to add a rule to your user-level rules file (for example `~/.claude/CLAUDE.md` for Claude Code, `~/.codex/AGENTS.md` for Codex), so it applies to all your projects: use the context OpenViking recalls and search only when that isn't enough; save important decisions (with the reasons), progress and next steps, and work products such as designs, research and deliverables to OpenViking on its own initiative, in one folder per project in your personal resources (`resources/<project>/`, with progress and decisions under `notes/`); look at what was saved first when continuing a project; and say briefly when it used or saved something. You can also have it adjust the rule for your role (product, engineering, marketing, design and so on), which adds what that role should keep. The rule sits between a pair of `<!-- openviking:start -->` / `<!-- openviking:end -->` markers and the rest of the file is left alone. It is written only if you agree, and read back afterwards. On agents that keep personal rules only in their settings (TRAE or Cursor, for example), the agent asks you to paste it there. It never writes rules into project files.
5. **Tells you how to restart.** The plugin loads only when the agent starts again. The agent gives you the exact steps for the agent you are talking to. In Codex you first trust the OpenViking hooks (`/hooks` in the CLI, or the hooks icon below the input box in the desktop app), then quit, come back to the same conversation (`codex resume --last` in the CLI), and say "restarted"; if Codex still shows "Hooks need review", choose **Trust all and continue**. In Claude Code and the other agents you start a new session and send the first message it gives you. If the installer set up other agents too, it tells you they need a restart as well.
6. **Shows OpenViking at work.** After the restart, your first question gets an answer drawn from recalled context, and the agent points out where that shows up: source cards in Claude Code, the OV-Usage line in Codex, and so on.

**The team edition runs differently.** It comes down to three turns and two decisions. The first turn explains the difference between your own space and the team's shared folders: your memories, sessions and personal material are visible only to you; the team's shared material is in `viking://resources/` and shared agent skills are in `viking://agent/skills/`, and the context recalled before each prompt includes them. The same turn asks you to confirm the collaboration rule and the name of your folder in the team folder (`<preferred name>(<user name>)`, for example `Li Ming(liming)`): plans, reports, conclusions, research, deliverables and project progress go into that folder, with a copy in your personal space; working documents, drafts, notes, reference material and anything you say not to share stay in your personal space only. In the second turn the agent has already looked up which projects you worked in over the last 14 days, and asks what to bring in: those projects' sessions, the documents sorted per the rule, and the memories and personal rules about you in the local agents (Codex, Claude Code), which go only into your own memory. The third turn imports it all together: a small import is read back right away; with many sessions or documents, archives, or files of 10 MB and more it runs in the background, and the restart doesn't interrupt it. Archives are uploaded as they are and unpacked by the server; files over 20 MB, video and audio are not uploaded automatically. Only at the end are you asked to trust the hooks (Codex) and restart; after the restart you come back to this conversation and say "restarted" (if you can't get back to it, open a new session and send the continuation message the agent gave you), and the agent reads back the work it brought in and the team's content.

The agent asks you only for decisions. On the personal edition: what to bring in (with a confirmation after you see the counts) and whether to add the collaboration rule; on the team edition only twice: confirm the collaboration rule (with the folder name), and pick the import scope, whose question says what will be sent and where it goes. Each time it first says what it gives you and what it sends or changes. Choices you have already made are not asked again.

## See also

- [Agent integrations overview](../agent-integrations/01-overview.md)
- [Agent integration capabilities](../agent-integrations/16-capability-reference.md)
- [Install and use the CLI](05-cli-setup.md)
