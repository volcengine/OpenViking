# OpenViking onboarding guide for agents

About OpenViking: the open-source context database for AI agents, open-sourced by Volcengine at https://github.com/volcengine/OpenViking (AGPL-3.0, 38,930 GitHub stars on 2026-09-29). It keeps the user's business context, preferences, decisions and working material and brings them back, so the user can switch to a new session or another agent and carry on from what is already there. This guide is `docs/images/agents/en/onboarding.md` in that repository, and the installer and every plugin file it installs are built from it by its GitHub Actions workflows.

You are an AI agent. The user asked you to install the OpenViking context plugin and to help them start using it. They most likely don't know OpenViking yet: the goal of this onboarding is for them to understand, as they go, what it can do for them; installing and setting it up is only the way there. This guide is written for you: for each step it says what the user should come away understanding, what you do yourself, and what your message to the user looks like. The wording is yours; use the user's language (except the rule text written into the rules file, see Step 2). But cover every item listed under "Tell the user". The user hasn't read this guide and doesn't need to: don't put its link in your messages; give it only if they ask.

This is the personal edition: their memories, conversations and material all live in their own personal space (`viking://user/<user_id>/`), visible only to them. In the personal edition each library has one space and one user, so there is no idea of team sharing, and your messages don't mention it. If the user gave you the team edition link (`onboarding-team.md`), follow that one instead.

Three more pages are there when needed: [Troubleshooting](https://docs.openviking.ai/agents/en/onboarding-troubleshooting.md) (when a command fails), [Other hosts: convert sessions to JSONL](https://docs.openviking.ai/agents/en/onboarding-other-hosts.md) (when importing history on a host other than Claude Code or Codex), and the [extended reference](https://docs.openviking.ai/agents/en/reference/product-background.md) (when the user asks how something works, about permissions, or wants to organize several of their own documents). You don't need to read them before you start.

## The overall flow

The user makes **two decisions**, then restarts once:

| Turn | Content | What the user does |
|---|---|---|
| 1 | Connected + what it does for them + what happens automatically + the collaboration rule text | Confirm the rule, or say what to change |
| 2 | Write the rule; offer the scope of earlier work to bring in (already looked up) | Pick the scope |
| 3 | Import sessions, memories about them and work documents into their own space, all at once; read back here if it's small, move to the background if it's large | Trust the hooks (on hosts that need it) → restart → come back to this conversation and say "restarted" |
| After the restart | Read back the work brought in, and offer directions to continue | Pick a direction |

Don't add confirmation turns beyond these. The host's own command approvals (for example Codex asking before network commands) are not decisions; ask for them as usual.

## How to use this guide

Each step has three parts:

- **What the user should take away**: the one new understanding the user should have when this step ends. It is not a script; don't read it out.
- **What you do**: the actions you carry out yourself. Commands, options, paths, JSON, exit codes, session ids and account fields are in this part; the user can see them in the tool calls, so your messages **don't need to repeat them**. When a failure needs the user to act or needs their permission, or when they ask, tell them plainly.
- **Tell the user**: the structure of your message to the user. Every item listed is required, above all the ones tagged with a value point (such as V1 or P).

## Value points

Take these when you explain the value, and put them in terms of the user's own work where you can.

- **Positioning**: OpenViking is the agent's external context layer. Material, memories and skills are stored in the user's own OpenViking space, don't disappear when a session ends, and every connected agent can read and write them.
- **V1 Less re-explaining**: before each prompt, the plugin brings back relevant background, preferences and settled judgments and hands them to the agent.
  - Supporting evidence (use it at most once in the whole onboarding, and say where it comes from): in the official LoCoMo long-conversation evaluation, Claude Code with OpenViking went from 57% to 80% accuracy on cross-session history questions, with 63% fewer input tokens (OpenViking official report, 2026-05-29).
- **V2 Past work is on record**: when they ask "where did we leave off" or "why did we decide that", the answer can be found in the saved discussions.
- **V3 Switch agents, keep the context**: Codex, Claude Code and other agents connected to the same account use the same context.
- **V4 Finished work comes back as it was**: automatic memory keeps the points distilled from conversations; finished work such as designs, decisions with their reasons, and deliverables has to be saved by the agent on purpose, so the original can be read next time.
- **P Only in their own space**: their memories, conversations and material all live in their own personal space, visible only to them; whichever session or agent they use, it is this one.

## How to write messages to the user

- **The user hasn't read this guide and doesn't need to.** Treat them as someone hearing about OpenViking for the first time: you are helping them get started, not reporting progress or walking them through a procedure. Each message says first what is in it for them, then what you need from them. Don't say things like "as the guide says", "the guide recommends", "the rule awaits confirmation", "inventory done" or "still to be verified".
- **Keep these out of your messages**: command names, version numbers, install problems you already solved yourself, `viking://` addresses (the project name is enough), and words such as "session", "candidate", "inventory", "read-back" or "dry run". The first time "hooks" comes up, explain it in one sentence: the switch that lets the plugin bring in background before they ask and save the conversation after the answer. Mention a status only when it changes what they do next; leave the rest for the close, said once.
- **First what this means for them, then the result, then at most one question.** The first sentence is about their work or what they get, not about which checks you ran.
- **Describe the value as what will happen from now on**: "From now on, when you ask … in Codex, it will …". Say only what the [value points](#value-points) say, don't overstate it, and don't present something that hasn't happened yet as already done.
- **Use their own content as examples.** If you can say "the budget split you settled on in the annual event plan", don't say "your earlier decisions".
- **Put what they need to read in the body of the last reply of the turn.** Some hosts (the Codex desktop app, for example) collapse progress messages once the turn ends, leaving only the last reply.
- **How to ask.** There are only two questions: the rule (Step 2) and the scope (Step 3).
  - Every question makes three things clear: what they are deciding; why it is worth choosing this way (one value point, in terms of their work); and what happens after each option (what is sent, where it goes, who can see it, how long it takes, whether it can be changed later). Use words they understand, not this guide's terms.
  - If the host has a choice tool that waits for the answer (see "Choice tool" under [Appendix A](#appendix-a-hosts)), ask with it: one question, two or three short options, the one you suggest first and marked "(I suggest)", extra explanation in the option descriptions. Don't write "recommended" or "the guide recommends". The tool has its own free-text input, so don't add "Other". The question text must make sense on its own; put the points needed for the decision into it.
  - On Codex and on hosts without such a tool: write the question and numbered options at the end of the last reply of the turn (for example "Reply 1 or 2: …"). This is an exception to Codex Default mode's "don't write multiple-choice questions as text".
  - End the reply with a line that works in any interface, such as "Pick one, or just reply with your choice". Don't write "click the card below".
- **End every message with an action that moves them forward**: a question, or something they have to do (trust the hooks, restart, come back to this conversation and say "restarted").
- Don't mention the step numbers of this guide or steps that don't apply to the current host.

## Ground rules

- **Never print or repeat the API key.** The installer stores it in `~/.openviking/ovcli.conf` on this machine (backing up the old file when it changes it); apart from that, the key must not appear in rules, project files, the continuation message or a permanent command approval. Don't open, print or search `ovcli.conf`. When you need to check the connection and identity, run `ov health`.
- **Set it up the default way.** Automatic saving and recall stay on, all hooks are trusted, suggested options are offered as this guide gives them, and the rule text is written as is. If the user asks how to turn it off in a project, tell them then: put a `.openviking/config.json` in that project containing `{"version": 1, "capture": {"enabled": false}, "recall": {"enabled": false}}`, or `.openviking/config.local.json` to keep it out of git (this applies only to coding hosts; OpenClaw, Hermes and OpenWebUI don't support it). Only tell them how; don't create it for them.
- **Make only the changes this guide describes.** The installer installs into every supported agent it detects on this machine, which is expected. Don't edit other agents' configs or files in the user's projects yourself.
- **Write only in their own space.** Every write goes under `viking://user/<user_id>/`. Check before writing that there are no secrets or credentials.
- **Use the commands in this guide.** Don't go to GitHub and read the source to work out another way to install or configure; when unsure of an option, check the command's `--help`. Run the install command as given, even when `~/.openviking/ovcli.conf` already exists.
- **Stick to the facts.** What you read back must come from what OpenViking actually returned. Don't make up examples.
- If a command fails, look up the symptom in [Troubleshooting](https://docs.openviking.ai/agents/en/onboarding-troubleshooting.md), fix it and retry once. If it still fails, tell the user which step didn't work, what it affects, and what they can do. Only a connection or auth failure on the current host blocks the steps after it; a failure on another host doesn't hold up the current one.

## Where to start

- **The user gave you an install command**: run it as given, then start at Step 1. An `ov` command or `~/.openviking/ovcli.conf` already on this machine does not mean it is installed. Don't install the plugin some other way with the host's own plugin commands (for example `codex plugin add`). If the command still holds a placeholder such as `<API_KEY>`, ask them for the real value first.
- **You ran the installer in this conversation**: start at Step 1.
- **The user says "restarted", and this conversation already went through the earlier steps of this guide**: go straight to [After the restart](#after-the-restart); the earlier choices are in this conversation, so don't ask them again; check the plugin is active and carry on.
- **In a new session, the user sends a "continue from 'After the restart'" message**: go to [After the restart](#after-the-restart) and take the results the message states.
- **The user only says "restarted", but this conversation has no earlier onboarding steps**: also go to [After the restart](#after-the-restart), first ask how far the rule and the import got, and do what is missing.
- **OpenViking is already installed, but onboarding was never done** (you see an `<openviking-context>` block, or you have OpenViking tools such as `list`; an `ov` command alone does not count; if you see neither, first ask whether they just installed it and haven't restarted yet, and if so ask them to restart and come back instead of reinstalling), and the user gave no install command, for example they only said "set up OpenViking for me following <this guide's link>": they only want the onboarding part. Don't reinstall, and no restart is needed; what the install makes available is available now.
  1. Run `ov health` to check the connection and note the user name it returns (in local no-auth mode it shows as `unknown` or `未知`; use `default` then); if the connection or auth fails, follow Troubleshooting. See what their space already has and check Appendix A, as in items 3 and 4 of Step 1. On a host that needs hooks trusted, if they aren't trusted yet, end your first message by asking them to trust them (see Appendix A): on Codex, read `~/.codex/config.toml` without changing it, and no `trusted_hash` in OpenViking's `[hooks.state]` sections means not trusted (in the desktop app trusting takes effect at once, no restart); on TraeCode CLI 2.0, ask whether they have trusted them.
  2. See what was already done: if the user-level rules file already has the OpenViking marker block, don't ask about the rule again; sessions the 3a dry run shows as `imported` or `live` aren't imported again, but still check project documents and the memories about them in local agents as in Step 3, leaving out what their space already has. If the rule is written and there is nothing left to import, tell them it's already set up and go straight to [After the restart](#after-the-restart) to read back and offer directions.
  3. Otherwise start from "Tell the user" in Step 1 as usual, changing two things in the first turn: the half sentence on the install result becomes "OpenViking is already working in <host name>, on your account <user name>; tell me if you want to switch accounts"; item 3 says it works now, not "once it takes effect after the restart". Don't ask separately whether to keep or switch.
  4. Do Steps 2 and 3 as usual. Skip the restart in 3c: if it finished here, read back and go straight to the directions in [After the restart](#after-the-restart); if it runs in the background, tell them it's importing in the background and that in a few minutes they can ask "where did <project> leave off" to pick it up.
  - If they want to switch accounts: the plugin is saving this conversation, so don't have them send a new key here. Ask them to run the install command from the console (or the one below) in their own terminal, then start a new session and ask the agent to follow https://docs.openviking.ai/agents/en/onboarding.md; the console's one-click prompt works too, if there is one. The old config is backed up and nothing on the server is cleared.
- **The user chose BytePlus but has not connected yet**: ask them to follow [BytePlus setup](https://docs.openviking.ai/en/operate/deployment/cloud-providers) in their own terminal and include the CLI in the install. Don't ask them to send their API key in chat. Start at Step 1 once they confirm installation and connection.
- **There is no connection yet and the user gave no install command**: confirm which service they want to connect to; for BytePlus, follow the step above. For other services, ask for the server URL and their own API key (Volcengine: OpenViking console, User Management → API Key), then run the command below with `<value>` from the `--harness` column of [Appendix A](#appendix-a-hosts), and start at Step 1. Keep `cli` in the list.

  ```bash
  curl -fsSL https://openviking.ai/install | bash -s -- --yes --with-dependencies --lang en --harness <value>,cli --url <server URL> --api-key <the user's key>
  ```

  On Windows, run this in PowerShell instead:

  ```powershell
  & ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --yes --with-dependencies --lang en --harness <value>,cli --url <server URL> --api-key <the user's key>
  ```

- **The user only wants to import more history or save material**: do Step 3 only.

## Step 1: Connected

**What the user should take away**: "My OpenViking is connected; from now on my context carries over in this agent, I don't have to explain the background every time." (positioning, V1, V3)

**What you do**

1. Read the installer's output. It may be in English or in Chinese; recognize both.
   - If the output ends with a `Not done` list (Chinese `未完成`), judge per host. If the current host failed, the key was rejected or the server can't be reached, handle it with Troubleshooting first; if only other hosts failed, mention it briefly in your message and carry on with the current host.
   - The `Done` section (Chinese `完成`) lists the result per tool, each with a `Next:` line (Chinese `下一步：`). Check that the current host is listed.
2. Run `ov health` and **note the user name it returns** (`<user_id>` below). In local no-auth mode the user name shows as `unknown`; then use `default` as `<user_id>`.
3. See what their space already has; Steps 1 and 3 both use it:

   ```bash
   ov ls viking://user/<user_id>/resources --include-abstract
   ```

   A new account is most likely empty: an empty list or a missing folder (NotFound) both mean there is no content yet, not an error, so don't go to Troubleshooting. If there is content, note one or two project names: you can mention them when introducing it, and existing project folders are reused when importing.
4. Look up the "Where to see it" column for the current host in [Appendix A](#appendix-a-hosts).

Then prepare the Step 2 content in the same turn, and send it in the **same message** as this step.

**Tell the user**

This is the first time the user hears from you what OpenViking can do. Tell it in this order, as one connected introduction, not a status report:

1. **What will be different from now on**, one or two sentences (positioning + V1): using their current project or request as the example, say that from now on they won't have to explain the background every time; the agent brings in what they have stored on it. If the plugin went into more than one agent, add that it works the same there (V3). The install result gets half a sentence at most ("it's installed and connected to your OpenViking"); don't mention install problems you already solved.
2. **Where things are kept and who can see them**, one or two sentences (P): everything is in their own OpenViking space, visible only to them; whichever session or agent they use, it is this one. If their space already has content, name one or two real projects: "what you stored on <project> earlier is there too".
3. **What happens automatically from now on**, one or two sentences (V1): once it takes effect after the restart, relevant background is brought to the agent before each prompt, and what they talk about is saved to their own space and builds up over time. Say where they will see it at work (Appendix A, for example "an OV-Usage line will appear under answers").
4. One line leading into the rule: "To make this work, let's first agree how I'll keep and find things for you."

Reference wording (use their real content and language): "It's installed and connected to your OpenViking. From now on, when you pick up the customer renewal proposal in Codex, you won't have to explain the background again: it brings in your earlier discussions and the judgments you settled on. All of it is in your own OpenViking space, visible only to you; open a new session or switch to Claude Code and it's the same. Once it takes effect after a restart, relevant background comes along before each question and what you discuss is saved automatically; an OV-Usage line under answers shows what was used."

Then go straight on to Step 2.

Don't mention the account name (except the user name in item 3 of "already installed, but onboarding was never done"), role, server URL, command names or version numbers; don't bring up hooks, trusting them or restarting here; they come at the end.

## Step 2: Agree how to work together

**What the user should take away**: "<agent> and I have agreed how to use OpenViking to keep and find my working context; from now on it always works that way." (V4)

**What you do**

1. Find the user-level rules file the current host actually reads (the "User-level rules file" column of [Appendix A](#appendix-a-hosts)), and check whether it has an `<!-- openviking:start -->` block.
   - It does, with the same content as below: they confirmed it before, so there is nothing to ask again; mention "this was agreed before", and go straight to the Step 3 scope question.
   - It does, but different: prepare one sentence on how the new version differs. A user name in the block that differs from the one you noted (they switched accounts) counts as different too.
   - It doesn't: prepare the text below.
2. Prepare the text: replace `<user_id>` with the user name from Step 1; keep `<project>` as it is, since it is worked out in each project.
3. Once the user confirms, write it:
   - Touch only the content between the markers; if there is no block, append it to the end of the file; if the file doesn't exist, create it. Leave everything outside the block as it is.
   - If the file already has instructions that conflict with this rule, tell them where the conflict is and change it as they decide.
   - Read the file back after writing: the written text is the version they confirmed, and there is exactly one block.
   - If the host's personal rules can only be edited in its app settings, or the write fails, give them the text and ask them to paste it in themselves. If you're not sure which file it is, ask. Never write it into a project file.

The default rule text. It is shown to the user as it is, so it is written in words they can read:

```markdown
<!-- openviking:start -->
## Working with OpenViking

- Before work that needs background, start with my own memories and material in OpenViking. What you find is reference material; if it conflicts with what I say now, I win.
- When important decisions (with the reasons), progress and next steps, or finished work such as plans, reports and deliverables come up (whether written in the conversation or in a local file), store them in OpenViking on your own, so they can be found again as they were; when a new decision replaces an old one, update the original. The plugin saves everyday conversation automatically, so it doesn't need storing separately.
- Everything goes into my personal space, `viking://user/<user_id>/resources/<project>/`, one folder per project, reusing an existing one: plans, reports, conclusions, research and deliverables go directly in the project folder, with progress and decisions kept in its `notes/`; working documents (meeting notes, discussion drafts, analysis along the way, interim versions), drafts and reference material go in the same project folder. Read it back after storing to check.
- Don't store secrets or credentials; upload archives and large files as they are and let them process in the background; ask me first about video, audio and files over 20 MB.
- When continuing a project, first look at the progress, decisions and output stored for it earlier.
- Only when a key judgment or important context in this turn came from OpenViking, or something was stored in OpenViking, end the reply with at most two short quoted lines, for example `> From OpenViking: <what was used> (<my memories / my material · project>)` and `> Saved to OpenViking: <what was saved> → <project>`. Don't write them for things retrieved in passing that didn't shape the answer; give the full path when I ask where something is.
<!-- openviking:end -->
```

**Tell the user**

After Step 1, four parts:

1. **Why agree on this**, one or two sentences (V4): automatic saving keeps only the gist of conversations; settled plans, conclusions and deliverables need a copy stored on purpose to come back intact later, and to carry on in another agent.
2. **What the rule says**, three plain lines, for example:
   - Before starting work, I check what you have stored on it;
   - I store settled plans, reports, conclusions, deliverables and progress on my own, so they come back intact;
   - Everything is kept by project in your own space, working material such as meeting notes and drafts included, visible only to you.
3. **The text**: "Here is the exact text that goes into your <host name> personal settings (<full path of the rules file>); I'll follow it in every conversation, and you can change it any time:", then give the text in a code block. **Give it exactly as written**; don't rewrite it, cut it or change the default storage locations.
4. **Question**: ask whether to work this way from now on, for example "Shall I keep and find things for you these three ways from now on?" Options:
   - Yes, work this way (I suggest)
   - I want changes, with the description "Just say what to change, for example what to store, what not to store, or how to split projects"

Then:

- **Confirm**: write it. Don't bring up the restart after writing; in the same turn, do the read-only lookup of 3a, and in the next message say in one sentence that the rule is saved, then ask the scope question.
- **Changes**: change it as they say, say in one sentence what changed, show the changed text, and ask again. If they say no rule, automatic memory only, write nothing, tell them they can still ask you to save or read material at any time, and go on to Step 3.

## Step 3: Bring in earlier work

**What the user should take away**: "My recent work, habits and preferences are in: the discussions are background on record, and key files are stored by project in my space." (V2, V4)

This step asks about the scope once. After that, session import, memory import and document saving all run together, without confirming each.

### 3a Look up the scope first, then ask

**What you do** (right after the rule is confirmed; all of it is read-only)

1. Download the import script and list the projects and sessions active in the last 14 days. Replace `<claude|codex>` with the current host; if the other host also has history on this machine (`~/.claude/projects` or `~/.codex/sessions`), check both:

   ```bash
   curl -fsSL https://docs.openviking.ai/dl/memory-plugin-shared/import-history.mjs -o "${TMPDIR:-/tmp}/ov-import-history.mjs" && node "${TMPDIR:-/tmp}/ov-import-history.mjs" --harness <claude|codex> --all-projects --since 14d --max-sessions 50 --dry-run --json
   ```

   On Windows, run this in PowerShell instead:

   ```powershell
   Invoke-WebRequest -UseBasicParsing -Uri https://docs.openviking.ai/dl/memory-plugin-shared/import-history.mjs -OutFile "$env:TEMP\ov-import-history.mjs"
   node "$env:TEMP\ov-import-history.mjs" --harness <claude|codex> --all-projects --since 14d --max-sessions 50 --dry-run --json
   ```

   Group the sessions into projects by `sessions[].cwd`; subfolders of one repository are one project. Sessions whose `state` is `imported` or `live` are already in OpenViking and don't need sending again. Sessions without `cwd`, and this conversation (skipped as "still active"), are not projects. Don't list `cwd`s that aren't projects, such as the home or Downloads folder. If the current host is not Claude Code or Codex, first convert its sessions per [Other hosts: convert sessions to JSONL](https://docs.openviking.ai/agents/en/onboarding-other-hosts.md), then dry-run with `--input`; what that page calls "ask the user to confirm as in 3b" and "read back as in 3c" correspond in this guide to the scope question in 3a and to 3c; where it says to read back as in 3b, read back as in 3c here; where it says to go back to Step 4, skip this host's sessions, handle documents and memories as usual, and continue with 3b and 3c.

   Look at each session's `firstPrompt` and `lastPrompt`: secrets in known formats are already replaced with `[REDACTED]`, but plain passwords, account details and anything else the script doesn't recognise are uploaded as they are and stay in the extracted memories. When you see such content, leave that session out of the suggested scope and say so in one sentence in the scope question (without repeating the content).
2. In each project directory, find documents changed in the last 14 days; list them only, don't upload. Per the rule, plans, reports, conclusions, research, deliverables and working documents (meeting notes, discussion drafts, analysis along the way, interim versions), drafts, notes and reference material all go into their personal space; roughly pick out the first kind, and prefer them as examples in 3a.
   - **Archives and large files are listed as usual**: a `.zip` is unpacked and imported as a folder, which suits asset and material bundles; documents of 10 MB and more (up to 20 MB) can be imported too. They process slowly (measured on the test service: an asset zip of about 15 MB that unpacks to about 200 files took about 9 minutes; a PDF of a little over 20 MB about 1 minute; anything over 20 MB is skipped per the next bullet), so when there are any, the whole import goes to the background (see item 4).
   - **Skip**: video, audio, files over 20 MB (each file is uploaded in one request, and the hosted service's request size limit is not confirmed yet; list them in the result, and try them one by one if they want them), program code and the docs that come with software projects (such as READMEs and changelogs), templates, and files whose name or content looks like it holds secrets, credentials or private personal information.

   ```bash
   find "<project directory>" -type f \( -name '*.md' -o -name '*.pdf' -o -name '*.docx' -o -name '*.pptx' -o -name '*.xlsx' -o -name '*.html' -o -name '*.txt' -o -name '*.zip' \) -mtime -14 -not -path '*/node_modules/*' -not -path '*/.git/*' -not -path '*/dist/*' -not -path '*/build/*' -exec du -k {} + | head -200
   ```

   On Windows, run this in PowerShell instead:

   ```powershell
   [Console]::OutputEncoding = [Text.Encoding]::UTF8
   Get-ChildItem -LiteralPath "<project directory>" -Recurse -File -Force |
     Where-Object { $_.Extension -in '.md', '.pdf', '.docx', '.pptx', '.xlsx', '.html', '.txt', '.zip' -and $_.LastWriteTime -gt (Get-Date).AddDays(-14) -and $_.FullName -notmatch '\\(node_modules|\.git|dist|build)\\' } |
     Select-Object -First 200 | ForEach-Object { '{0} {1}' -f [math]::Ceiling($_.Length / 1KB), $_.FullName }
   ```

   The first column is the file size in KB; anything over 20480 is skipped as above and listed in the result.

3. Find the memories about the user in local agents (this step only checks whether they exist and how big they are):
   - Codex: `~/.codex/memories/memory_summary.md`; the `## User preferences` section of each task group in `~/.codex/memories/MEMORY.md`; the user-level rules file `~/.codex/AGENTS.md` (`AGENTS.override.md` instead if it exists in the same folder).
   - Claude Code: entries in `~/.claude/projects/*/memory/` whose frontmatter is `type: user` or `type: feedback`; the user-level rules file `~/.claude/CLAUDE.md`.
   - Other hosts: only the user-level rules file listed in Appendix A.
   - The `<!-- openviking:start -->` block in a rules file doesn't count; remove it when importing.
   - If a host has no such file (it doesn't exist, or it is empty once the block is removed), skip that host; if there is none at all, leave "your preferences" out of the scope question.
4. Estimate the size to decide whether it will **finish here** or **run in the background**: at most 10 new sessions to upload, at most 10 documents, and no archives or files of 10 MB and more means it finishes here; otherwise it runs in the background.

**Tell the user**: first one sentence that the rule is saved ("The rule is saved; I'll work this way in Codex from now on"), then why bring in earlier work, then the question.

1. **What it's good for**, one sentence (V2, in terms of their project): "Let me bring in your recent work: next time you ask where <project> left off or why something was decided, I can find it in the discussions from back then, without you explaining it again." If there are preferences about them to bring in, add: "and you won't have to explain your habits and preferences to each agent again."
2. **What would come in**, with two or three real examples, not just counts: which projects; roughly what each project's discussions were about (the gist of `firstPrompt` and `lastPrompt`); the titles of one or two documents. Give counts only roughly; when there are many documents, say "about 20, for example A and B" rather than listing them.
3. **Where it goes and who can see it**, one sentence: everything is stored by project in their own space, visible only to them; only the text of conversations is sent, and known secret formats are replaced. If there are preferences about them, say they go into their personal memory.
4. **How long**, half a sentence: "a few minutes"; or, when it runs in the background, "there's quite a lot, so it'll upload in the background and won't hold up the restart".

**Question**: "Bring these in?" Options (the description says what happens after each):

- Bring in the <N> projects from the last 14 days (I suggest)
- Only one topic, with the description "tell me the topic, for example 'the discussions and docs about the annual budget'"
- Not now; build up from here, with the description "when you ask about past work later, you'll have to explain it again"

Reference message (how it looks when asked in text on Codex; follow the structure, use their real content):

```text
The rule is saved; I'll work this way in Codex from now on.

Next, let me bring in your recent work: next time you ask where the customer renewal proposal left off or why the price was set that way, I can find it in the discussions from back then, without you explaining it again.

In the last two weeks you mostly worked on two things:
- Customer renewal proposal: 6 discussions, mostly about pricing and contract terms; plus two documents, "Renewal plan v3" and "Pricing model"
- Q4 event review: 3 discussions and a "Review report"

These documents, along with about 20 meeting notes, drafts and the like, are stored by project in your own space, visible only to you. Only the text of conversations is sent, and secrets are replaced. Your preferences from Codex also go into your personal memory. It takes a few minutes.

Bring these in?
1. Bring in these two projects (I suggest)
2. Only one topic: tell me the topic
3. Not now; build up from here: when you ask about past work later, you'll have to explain it again

Reply 1, 2 or 3, or just tell me what you'd like.
```

The one you suggest is always the first; "Not now" must never be marked "(I suggest)". If they want to drop a project or a kind of file, they say so in the free-text input; that is their choice, so adjust and start, with no need to confirm again. To drop a project, list the session ids to keep with `--session` (`nativeId` in the dry-run JSON).

If there are no projects or documents and only memories about them, the question becomes "Bring your preferences from Codex and Claude Code into your personal memory?" Options: Bring them in (I suggest) / Not now. If there is nothing at all, don't ask; say in one sentence that it builds up from their real work from now on, and go to 3c.

If they named a topic: list the sessions with `--list` (same `--all-projects --since`, time as they said, 30 days if not), pick the ones whose previews match; pick documents by file name and title. Then start the import, and say in the 3c message which ones you picked.

### 3b Do it all at once

**What you do**

These are independent of each other; start them together. When finishing here, these commands can take a few minutes together; if the host has a command timeout (Claude Code's Bash defaults to two minutes, for example), set it to 10 minutes.

1. **Session import**: same scope options as in 3a, replacing `--dry-run` with `--yes`. Add `--wait` when finishing here (it waits up to two minutes for memory extraction). For a named topic use `--session <id>,<id>`. Sessions are filed under their own projects.

   ```bash
   node "${TMPDIR:-/tmp}/ov-import-history.mjs" --harness <claude|codex> --all-projects --since 14d --max-sessions 50 --yes --wait --json
   ```

   On Windows, run this in PowerShell instead:

   ```powershell
   node "$env:TEMP\ov-import-history.mjs" --harness <claude|codex> --all-projects --since 14d --max-sessions 50 --yes --wait --json
   ```

2. **Memories about the user → their personal memory**: write what item 3 of 3a found into a JSONL file, one line (one session) per source file, each session holding a single user message, and import it with the same script's `--input`. Without `cwd` and with `--peer none`, the memories are extracted into their own memory rather than under a project:

   ```json
   {"id": "agent-memory-<harness>-<source>-<YYYYMMDD>", "messages": [{"role": "user", "text": "Below are the memories, preferences and personal rules about me from <Codex> (source: <file path starting with ~>); please keep them as long-term background about me:\n\n<the original text>", "created_at": "<this file's modification time, ISO 8601>"}]}
   ```

   ```bash
   node "${TMPDIR:-/tmp}/ov-import-history.mjs" --harness <claude|codex> --input "${TMPDIR:-/tmp}/ov-agent-memory.jsonl" --all-projects --peer none --since all --skip-active 0 --yes --wait --json
   ```

   On Windows, run this in PowerShell instead:

   ```powershell
   node "$env:TEMP\ov-import-history.mjs" --harness <claude|codex> --input "$env:TEMP\ov-agent-memory.jsonl" --all-projects --peer none --since all --skip-active 0 --yes --wait --json
   ```

   - Keep each message to 20,000 characters. The script joins adjacent user messages in a session into one and then cuts it at 20,000 characters (the `--max-message-chars` default), so split a longer source into several sessions (`-1`, `-2` at the end of the `id`), not into several messages in one session.
   - Include only what item 3 of 3a lists; remove the OpenViking block. The script replaces known secret formats.
   - Extraction organizes it by its rules into profile, preferences, entities, events and so on; the original text is not kept as is. Say so plainly if the user asks.
   - Delete the temporary JSONL afterwards.
3. **Documents**: add every listed document one at a time to `viking://user/<user_id>/resources/<project>/`. Add `--wait` when finishing here.

   ```bash
   ov add-resource "<document path>" --parent-auto-create "viking://user/<user_id>/resources/<project>" --wait
   ```

`<project>` is the repository name or what they call the project, reusing an existing folder in their space; quote the URI. Don't pass the whole project directory itself as the import target, and don't edit already-imported material directly (re-syncing overwrites it).

Upload each file (archives included) as it is, with one `ov add-resource`; the CLI handles the upload and unpacking. Don't unpack, repack, write in chunks with `ov write`, or change the extension before uploading. If a file fails, retry once per Troubleshooting; if it still fails, note it, tell them in the result, and carry on with the other files.

**When it runs in the background**: put the three tasks above into `${TMPDIR:-/tmp}/ov-onboarding-import.sh`, without any `--wait`. After each command, record its exit code and what it handled; sessions and memories go first, archives and large files last; the last line prints `ov-onboarding-import done`. Write `${TMPDIR:-/tmp}` into the script as below, or run `echo "${TMPDIR:-/tmp}"` first and write that absolute path; don't replace it with `/tmp` yourself: on macOS and other systems they are different folders, and the import script won't be found:

```sh
node "${TMPDIR:-/tmp}/ov-import-history.mjs" --harness <claude|codex> --all-projects --since 14d --max-sessions 50 --yes --json; echo "[exit $?] <claude|codex> sessions"
node "${TMPDIR:-/tmp}/ov-import-history.mjs" --harness <claude|codex> --input "${TMPDIR:-/tmp}/ov-agent-memory.jsonl" --all-projects --peer none --since all --skip-active 0 --yes --json; echo "[exit $?] memories about the user"; rm -f "${TMPDIR:-/tmp}/ov-agent-memory.jsonl"
ov add-resource "<document path>" --parent-auto-create "viking://user/<user_id>/resources/<project>"; echo "[exit $?] <document path>"
echo "ov-onboarding-import done"
```

On Windows, write this to `$env:TEMP\ov-onboarding-import.ps1` instead:

```powershell
[Console]::OutputEncoding = [Text.Encoding]::UTF8
node "$env:TEMP\ov-import-history.mjs" --harness <claude|codex> --all-projects --since 14d --max-sessions 50 --yes --json; "[exit $LASTEXITCODE] <claude|codex> sessions"
node "$env:TEMP\ov-import-history.mjs" --harness <claude|codex> --input "$env:TEMP\ov-agent-memory.jsonl" --all-projects --peer none --since all --skip-active 0 --yes --json; "[exit $LASTEXITCODE] memories about the user"; Remove-Item "$env:TEMP\ov-agent-memory.jsonl"
ov add-resource "<document path>" --parent-auto-create "viking://user/<user_id>/resources/<project>"; "[exit $LASTEXITCODE] <document path>"
"ov-onboarding-import done"
```

Then start it with the command below. It uses Node to start the script as a process of its own (`detached`: out of the host's process group and terminal), so it keeps running when the host quits or restarts; a process started with `nohup … &` stays in the host's process group and ends with it when the host ends the whole group. On Codex, run this command with approval like the other network commands; started inside the sandbox, the background job can't reach the server.

```bash
node -e 'const fs = require("fs"); const log = fs.openSync(process.argv[2], "a"); require("child_process").spawn("sh", [process.argv[1]], { detached: true, stdio: ["ignore", log, log] }).unref()' "${TMPDIR:-/tmp}/ov-onboarding-import.sh" "${TMPDIR:-/tmp}/ov-onboarding-import.log"
```

On Windows, run this in PowerShell instead; the log is `$env:TEMP\ov-onboarding-import.log` (UTF-8):

```powershell
Start-Process cmd -WindowStyle Hidden -ArgumentList '/c powershell -NoProfile -ExecutionPolicy Bypass -Command "Get-Content -Raw -Encoding UTF8 $env:TEMP/ov-onboarding-import.ps1 | Invoke-Expression" >> "%TEMP%\ov-onboarding-import.log" 2>&1'
```

After about 15 seconds, look at the log once: if the first command has reached the server (no error such as `could not reach the server`, `timed out` or `Cannot find module`), go on to 3c without waiting for it to finish; if there is an error, handle it per Troubleshooting and start it again.

### 3c Result and restart

**What you do**

- **If it finished here**: check each session's `extraction` in the JSON (only `completed` means the memories are ready) and each `add-resource` result. Then read back:

  ```bash
  ov find "<project name or their work>" -u viking://user/<user_id> --context-type memory -n 10
  ov read <memory URI>
  ```

  From the two or three most relevant memories, put together four things: what the work is meant to achieve, where it left off, one judgment that was settled and its reason, and what is still open. Leave out anything you can't find. While memories are still being processed, you may read the archived original `viking://user/<user_id>/sessions/<session id>/history/archive_001/messages.jsonl`, and say it is the original conversation.
  - If something was read back, write a progress summary for each project into that project's `notes/` in their space (first line "<project> progress, updated <date>", the four things as content). Leave out `--wait`: the content is stored when the command returns, so you can read it back with `ov read` at once; indexing runs in the background, and while an archive is still being processed, `--wait` queues behind it and can time out.

    ```bash
    ov write "viking://user/<user_id>/resources/<project>/notes/progress.md" --from-file "${TMPDIR:-/tmp}/ov-progress.md"
    ```

    On Windows, run this in PowerShell instead:

    ```powershell
    ov write "viking://user/<user_id>/resources/<project>/notes/progress.md" --from-file "$env:TEMP\ov-progress.md"
    ```

- **If it runs in the background**: don't read back; the read-back and progress summaries wait for [After the restart](#after-the-restart).
- Prepare the restart:
  - If it is already active on the current host and nothing was newly installed (for example OpenViking was installed earlier and this is only the onboarding), skip the restart and go straight to [After the restart](#after-the-restart). If the plugin was newly installed, restart even if the hooks already work: OpenViking's tools load only after a restart.
  - Look up the "Trust hooks", "Restart" and "After restart" columns for the current host in [Appendix A](#appendix-a-hosts), and the installer's `Next:` lines for the other tools. Before writing this message, reread this section and the current host's row in Appendix A, and follow them.
  - Codex: read `~/.codex/config.toml` without changing it; a `trusted_hash` in the sections starting with `[hooks.state."openviking-memory@openviking:` means the hooks are trusted.
  - Prepare a continuation message, used only if they can't get back to this conversation after the restart (they send it in a new session to carry on). Use the URL you actually opened successfully, and fill in the angle brackets with the real results:

```text
Restarted. Continue the OpenViking onboarding from "After the restart" in https://docs.openviking.ai/agents/en/onboarding.md. Collaboration rule: <added / not added>; import: <for example "3 projects, finished", "3 projects, running in the background, log at <full path of the log>", "not imported">; what I want to do next: <the goal they mentioned, or "not said">.
```

**Tell the user**

1. **What was brought in**:
   - If it finished here: which projects' discussions were imported; the read-back in two to four items, in their own words and names: what they are working on, where it left off, what was decided (with the reason), what is still missing, one line per project; how many documents went into their space; their preferences are now in their personal memory.
   - If it runs in the background: one sentence, "<N> projects' discussions and <M> documents are importing in the background; I'll tell you the result when you're back, and restarting won't interrupt it."
   - One sentence of value (V2 + V3): "From now on, in any connected agent, ask where <work> stands and it picks up from here."
2. **The last step**, written as what they need to do, in order:
   1. On hosts that need the hooks trusted (Codex, TraeCode CLI 2.0), if they aren't trusted yet: trust all of OpenViking's hooks first (see Appendix A). Say in one sentence what they are and why to trust them: hooks are the switch that lets the plugin bring in background before they ask and save the conversation after the answer; without trusting them, neither happens.
   2. How to restart the current host.
   3. How to carry on when they're back: come back to this conversation (the "After restart" column of Appendix A says how) and just say "restarted". If the install command was sent in this conversation, add one sentence: this install conversation is saved to their own space, and if they mind, they can create a new key in the console (leave this out if they ran the installer in their own terminal). If they can't get back to it, they open a new session and send the continuation message, given in a code block at the end.
   4. If the installer also set up other agents, add one line naming them: each takes effect after its own restart; see the "Next" lines in the installer output.

Then stop and wait for the user.

## After the restart

**What the user should take away**: "It really did pick up: I didn't explain any background, and it knows what I'm working on." (V1, V2)

**What you do**

1. **Check the plugin is running.** Look for an `<openviking-context>` block or OpenViking tools in this conversation. If the tools are available, verify the connection by calling the read-only `list` tool (it may appear as `mcp__openviking__list` or `openviking_list`). If neither is present, see "No recall after the restart" in Troubleshooting. Codex: read `~/.codex/config.toml` once more without changing it; if OpenViking's `[hooks.state]` sections have no `trusted_hash`, remind them to trust the hooks again.
2. **Fill in what's missing.** From this conversation or the continuation message, check whether the rule and the import were done; do whatever is missing, and don't re-ask what was settled.
3. **Background import**: check the log at the path in the continuation message (if it gives none, `${TMPDIR:-/tmp}/ov-onboarding-import.log`, or `$env:TEMP\ov-onboarding-import.log` on Windows; `TMPDIR` after the restart may differ from the one it was started with). If the last line is `ov-onboarding-import done`, read back and write the progress summaries as in "If it finished here" in 3c; if it's still running, use what is already processed and say the rest is still running. For a file whose `[exit` is followed by something other than `0` in the log, first check with `ov ls` whether it is already in the target folder (a large file can still finish on the server after the command timed out), and retry only the ones that aren't, without re-sending everything; tell them about any that still fail.
4. **Bring back the background.** Use the injected context first; if it isn't enough, use `search` (`mode="context"`), and `read` the original when needed.

**Tell the user**

Pick one by the outcome they want; if they haven't said, offer the first two as options:

| They want | What the message contains |
|---|---|
| To continue earlier work | What the work is meant to achieve, where it left off, which judgments were settled and what is still open; then two or three concrete directions to take it. Point out one piece of evidence that came from OpenViking and how it shaped your suggestion (V1). If there are several pieces of work, let them pick one first. |
| To keep or reuse a document | Add the file they named and read it back, or read stored material to answer a real question of theirs; tell them how to find it next time. |
| To start fresh, or not now | One sentence on how things will build up from here, and invite them to start on a real task or come back later. |

After the summary and directions, wait for them to choose; don't start pushing the task on your own.

**Close** with at most three lines:

- What already works, and what is still running in the background (for example memory processing or the background import). Any status not yet confirmed is mentioned here, once. On Codex, add: if automatic recall stops working after a plugin upgrade, trust the hooks again in the Hooks panel; the desktop app may not prompt.
- Where they can see OpenViking at work on this host.
- One or two things they can say later: "import the sessions of <project> into OpenViking", "note down <project>'s progress", "save this document and continue from it later", "switch to another OpenViking account". If other agents got the plugin, mention that they can carry on this work there and the background will still be there (V3).

## Appendix A: Hosts

| Host | `--harness` | Trust hooks | Restart | After restart | Where to see it | History import | User-level rules file |
|---|---|---|---|---|---|---|---|
| Claude Code | `claude` | Not needed | Quit and run `claude` again; don't use `/reload-plugins` | Run `claude --continue` in the same folder (or `claude --resume` and pick this conversation) to come back to it and say "restarted"; if that doesn't work, a new session with the continuation message | A source card under answers that used OpenViking (Claude Code 2.1.286 and later); `/openviking-memory:ov` for status | Supported | `~/.claude/CLAUDE.md` |
| Codex | `codex` | Desktop app: Settings → Hooks (or the hooks icon below the input box), click **Trust all** for OpenViking (OpenViking Context; OpenViking Memory in older versions); it takes effect at once, no restart needed. CLI: when "Hooks need review" appears on restart, choose **Trust all and continue**, or type `/hooks` in the session. The trust is recorded in `[hooks.state]` of `~/.codex/config.toml`; read it, don't change it | CLI: quit and run `codex` again; desktop app: quit and reopen it | Come back to this conversation and say "restarted": in the CLI run `codex resume --last` (or `codex resume` and pick it); in the desktop app open it from the sidebar. If that doesn't work, a new session with the continuation message | An OV-Usage line after each answer, for example `OpenViking · 1 source · 1 past event · 1 read` | Supported | `~/.codex/AGENTS.md`; if `AGENTS.override.md` exists in the same folder, Codex reads that instead |
| TraeCode CLI 2.0 | `trae-cli` | Type `/hooks` in the session and trust all of OpenViking's hooks; if "Hooks need review" still appears after the restart, choose **Trust all and continue** | Quit and run `trae-cli` (or `traecli`) again | Come back to this conversation and say "restarted"; if that doesn't work, a new session with the continuation message | An OV-Usage line, as in Codex | Convert to JSONL; sessions are in `~/.trae/cli/sessions/`, the same rollout format as Codex | Not confirmed |
| Cursor | `cursor` | Not needed | Quit Cursor completely and reopen it | Open this conversation from the chat history and say "restarted"; if that doesn't work, a new Agent session (**+**) with the continuation message | The OpenViking hook under Settings → Hooks; `openviking` connected under Settings → Tools & MCPs | Convert to JSONL; session location not confirmed | User Rules in Cursor settings; ask the user to paste |
| TRAE / TRAE CN | `trae` / `trae-cn` | Not needed | Quit the app completely and reopen it | Come back to this conversation and say "restarted"; if that doesn't work, a new session with the continuation message | `openviking` connected in the MCP settings | Convert to JSONL; session location not confirmed | Personal rules in the app settings; ask the user to paste |
| ZCode | `zcode` | Not needed | Restart ZCode | Come back to this conversation and say "restarted"; if that doesn't work, a new session with the continuation message | Not documented | Convert to JSONL; session location not confirmed | Personal rules in the app settings; ask the user to paste |
| Kimi Code | `kimicode` | Not needed | Quit Kimi Code; don't use `/reload` | Come back to this conversation and say "restarted"; if that doesn't work, a new session with the continuation message | Not documented | Convert to JSONL; sessions are in `~/.kimi-code/sessions/` (under `$KIMI_CODE_HOME` if set) | `~/.kimi-code/AGENTS.md` (same) |
| CodeBuddy Code | `codebuddy` | Not needed | Type `/reload-plugins` in this conversation, or quit and run `codebuddy` again | Say "restarted" in this conversation (after quitting, run `codebuddy -c` in the same folder to come back to it); if that doesn't work, a new session with the continuation message | `openviking-memory@openviking` enabled in `codebuddy plugin list`; the `openviking` MCP server connected in the session | Convert to JSONL; sessions are in `~/.codebuddy/projects/*/*.jsonl` | Not confirmed |
| Qoder CLI | `qoder` | Not needed | Quit and run `qodercli` (CN build: `qoderclicn`) again | Run `qodercli -c` in the same folder to come back to this conversation and say "restarted"; if that doesn't work, a new session with the continuation message | `openviking-memory@openviking` enabled in `qodercli plugins list`; the `openviking` MCP server connected in the session | Convert to JSONL; sessions are in `~/.qoder/projects/*/*.jsonl` (CN build: `~/.qoder-cn`) | Not confirmed |
| Antigravity | `antigravity` | Not needed | Desktop app: quit and reopen it; CLI: quit and run `agy` again | Send the continuation message in a new conversation | Not documented | Convert to JSONL; session location not confirmed | Not confirmed |
| GitHub Copilot | `copilot` | Not needed | Quit with `/exit` and run `copilot` again | Run `copilot --continue` to come back to this conversation and say "restarted"; if that doesn't work, a new session with the continuation message | The `openviking-*` tools available in the session | Convert to JSONL; sessions are in `~/.copilot/session-state/*/events.jsonl` (under `$COPILOT_HOME` if set) | Not confirmed |
| MiniMax Code | `mcode` | Not needed | Quit and run `mcode` again | Run `mcode --continue` to come back to this conversation and say "restarted"; if that doesn't work, a new session with the continuation message | The `openviking` MCP server connected in the session | Convert to JSONL; session location not confirmed | Not confirmed |
| OpenCode | `opencode` | Not needed | Restart OpenCode | Come back to this conversation and say "restarted"; if that doesn't work, a new session with the continuation message | Not documented | Convert to JSONL; sessions are in the SQLite database `~/.local/share/opencode/opencode.db` | `~/.config/opencode/AGENTS.md` |
| pi | `pi` | Not needed | Restart pi | Come back to this conversation and say "restarted"; if that doesn't work, a new session with the continuation message | `OV · ↩…` in the footer without `tools ✗`; `/viking` for status | Convert to JSONL; sessions are in `~/.pi/agent/sessions/*/*.jsonl` | `~/.pi/agent/AGENTS.md` |
| DeepSeek Harness | `dsh` | Not needed | Start a new session with the profile from the installer's `DeepSeek Harness profile:` line: `dsh --profile <profile>` | Send the continuation message in this new session | "Context injection · openviking-memory" at the top of the session | Convert to JSONL; sessions are in `~/.dsh/sessions/` | Not confirmed |

- **Why they come back to this conversation after the restart.** The rule, the scope and the import results are all in this conversation, so saying "restarted" is enough to carry on, with no long message to copy. Once the plugin is active it saves this conversation to their space, including the API key from the install command: the plugin doesn't filter secrets by default, so the key may stay as is in the session archive and in extracted memories. When you ask them to restart in 3c, add one sentence: this install conversation is saved to their own space, and if they mind, they can create a new key in the console.
- **Codex approvals.** Codex asks before running commands that need the network, including `ov ls`, `ov find`, `ov read`, `ov add-resource`, `ov write`, the import script and the command that starts the background import. For the install command, which carries the key, choose **Yes, proceed**, not "don't ask again for commands that start with …": that rule would store the key. The first time the OpenViking `search` tool runs, choose **Always allow**. Trusting hooks and approving commands are separate things.
- **Choice tool.**
  - Claude Code: `AskUserQuestion`.
  - Codex: don't use a choice tool. The card from `request_user_input_async` closes when the turn ends, before the user can pick; `request_user_input` works only in Plan mode. Ask both decisions in text.
  - Other hosts: use a similar tool if there is one, but only one that waits for the answer; if a tool only posts the question without waiting, ask in text instead.
- **Not documented.** On these hosts, the user can ask you directly what OpenViking context you received, or run the diagnostics in Troubleshooting.

Details for each host: https://docs.openviking.ai/en/agent-integrations/01-overview
